import { randomBytes } from "node:crypto";
import { appendFile, chmod, copyFile, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import type {
  DynamicToolCallParams,
  DynamicToolCallResult,
  DynamicToolSpec,
} from "./codex-app-server.js";
import { requireWithinAnyDirectory } from "./security.js";

const MAX_INSTRUCTION_CHARS = 8_000;
const REQUEST_TIMEOUT_MS = 8 * 60_000;
const SUPPORTED_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".webm", ".mkv"]);

const ANALYSIS_GUARDRAILS = [
  "Проанализируй исходный видеофайл полностью, включая аудиодорожку и визуальный ряд.",
  "Выполняй только поставленную задачу. Если запрошена транскрипция, слушай аудио и не подменяй речь экранными субтитрами. Не утверждай, что аудио отсутствует, если это не подтверждено содержимым файла.",
  "Не додумывай нечитаемый текст, невидимые объекты и события между кадрами. Неуверенные фрагменты отмечай явно. Для временных событий указывай таймкоды.",
].join("\n\n");

export const ANALYZE_VIDEO_DEVELOPER_INSTRUCTIONS = [
  "## Работа с видео",
  "Когда пользователь присылает видео или кружок, файл сохраняется в разрешённой рабочей папке и остаётся доступен для дальнейшей работы. Не анализируй видео автоматически.",
  "Если задача требует понять содержимое ролика, вызови analyze_video и сформулируй, что именно нужно получить: описание сцен, OCR, таймкоды, поиск момента, сравнение звука с изображением или другую конкретную задачу.",
  "Если нужен только точный текст речи, предпочитай transcribe_media. Если требуется одновременно понять визуал и звук — используй analyze_video.",
  "Если пользователю нужно только разместить, скопировать, преобразовать или использовать видео как файл, не вызывай анализ.",
  "Используй результат как источник наблюдений, но не выдавай предположения видеомодели за достоверные факты. Неуверенные детали обозначай честно.",
  "Если результат явно ошибочен, уточни инструкцию и можешь вызвать инструмент повторно.",
].join("\n\n");

export const ANALYZE_VIDEO_DYNAMIC_TOOL: DynamicToolSpec = {
  type: "function",
  name: "analyze_video",
  description: "Анализирует сохранённый видеофайл: визуал, аудио, речь, текст в кадре, события и таймкоды.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Абсолютный путь к видео в одной из разрешённых рабочих папок.",
      },
      instruction: {
        type: "string",
        description: "Конкретная задача анализа видео.",
      },
    },
    required: ["path", "instruction"],
    additionalProperties: false,
  },
};

interface OpenRouterResponse {
  id?: unknown;
  choices?: unknown;
  usage?: { cost?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown };
}

type PublishedVideo = { url: string; cleanup: () => Promise<void> };

export class VideoAnalysisRuntime {
  private auditTail: Promise<void> = Promise.resolve();

  constructor(private readonly options: {
    allowedRoots: string[];
    apiKey: string;
    apiUrl: string;
    model: string;
    auditPath: string;
    maxFileSize: number;
    publicRoot: string;
    publicBaseUrl: string;
    fetchImpl?: typeof fetch;
    publish?: (videoPath: string) => Promise<PublishedVideo>;
  }) {}

  async handle(params: DynamicToolCallParams): Promise<DynamicToolCallResult> {
    const startedAt = Date.now();
    let attempts = 0;
    let sizeBytes = 0;
    try {
      const args = asRecord(params.arguments);
      const requestedPath = readString(args.path);
      const instruction = readString(args.instruction);
      if (!requestedPath || !instruction || instruction.length > MAX_INSTRUCTION_CHARS) {
        throw new Error("Нужны путь к видео и конкретная инструкция длиной до 8000 символов");
      }
      const videoPath = requireWithinAnyDirectory(
        path.resolve(requestedPath),
        this.options.allowedRoots,
        "Видео",
      );
      if (!SUPPORTED_EXTENSIONS.has(path.extname(videoPath).toLowerCase())) {
        throw new Error("Поддерживаются MP4, MOV, M4V, WebM и MKV");
      }
      const info = await stat(videoPath);
      if (!info.isFile()) throw new Error("Видео не найдено");
      sizeBytes = info.size;
      if (sizeBytes > this.options.maxFileSize) throw new Error("Видео превышает допустимый размер");

      const published = await (this.options.publish ?? ((filePath) => this.publish(filePath)))(videoPath);
      try {
        const response = await this.request(published.url, instruction, (value) => {
          attempts = value;
        });
        const analysis = extractText(response);
        if (!analysis) throw new Error("Модель вернула пустой результат");
        await this.audit({
          timestamp: new Date().toISOString(),
          status: "success",
          model: this.options.model,
          durationMs: Date.now() - startedAt,
          attempts,
          sizeBytes,
          requestId: readString(response.id),
          costUsd: readFiniteNumber(response.usage?.cost),
          promptTokens: readFiniteNumber(response.usage?.prompt_tokens),
          completionTokens: readFiniteNumber(response.usage?.completion_tokens),
        });
        return toolResult(true, { success: true, analysis });
      } finally {
        await published.cleanup();
      }
    } catch (error) {
      await this.audit({
        timestamp: new Date().toISOString(),
        status: "failed",
        model: this.options.model,
        durationMs: Date.now() - startedAt,
        attempts,
        sizeBytes,
        error: safeError(error),
      });
      return toolResult(false, { success: false, error: safeError(error) });
    }
  }

  private async publish(videoPath: string): Promise<PublishedVideo> {
    const token = randomBytes(24).toString("hex");
    const publicDirectory = path.join(this.options.publicRoot, token);
    const filename = `video${path.extname(videoPath).toLowerCase()}`;
    const publishedPath = path.join(publicDirectory, filename);
    try {
      await mkdir(publicDirectory, { recursive: true, mode: 0o755 });
      await copyFile(videoPath, publishedPath);
      await chmod(publishedPath, 0o644);
      return {
        url: `${this.options.publicBaseUrl.replace(/\/$/u, "")}/${token}/${filename}`,
        cleanup: () => rm(publicDirectory, { recursive: true, force: true }),
      };
    } catch (error) {
      await rm(publicDirectory, { recursive: true, force: true });
      throw error;
    }
  }

  private async request(
    url: string,
    instruction: string,
    setAttempts: (attempts: number) => void,
  ): Promise<OpenRouterResponse> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      setAttempts(attempt);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetchImpl(`${this.options.apiUrl.replace(/\/$/u, "")}/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.options.apiKey}`,
            "content-type": "application/json",
            "x-title": "Cody private video analysis",
          },
          body: JSON.stringify({
            model: this.options.model,
            temperature: 0,
            max_tokens: 6_000,
            reasoning: { enabled: false },
            messages: [{
              role: "user",
              content: [
                { type: "text", text: `${ANALYSIS_GUARDRAILS}\n\nЗадача:\n${instruction}` },
                { type: "video_url", video_url: { url } },
              ],
            }],
          }),
          signal: controller.signal,
        });
        const payload = await response.json().catch(() => ({})) as OpenRouterResponse & {
          error?: { message?: unknown };
        };
        if (response.ok) return payload;
        const message = readString(payload.error?.message) || `OpenRouter HTTP ${response.status}`;
        if (attempt < 2 && (response.status === 429 || response.status >= 500)) {
          lastError = new Error(message);
          continue;
        }
        throw new Error(message);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const retryable = lastError.name === "AbortError"
          || /fetch|network|socket|timed? ?out/iu.test(lastError.message);
        if (attempt >= 2 || !retryable) throw lastError;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError ?? new Error("Не удалось выполнить анализ");
  }

  private async audit(event: Record<string, unknown>): Promise<void> {
    const write = async (): Promise<void> => {
      await mkdir(path.dirname(this.options.auditPath), { recursive: true, mode: 0o700 });
      await appendFile(this.options.auditPath, `${JSON.stringify(event)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await chmod(this.options.auditPath, 0o600);
    };
    this.auditTail = this.auditTail.then(write, write);
    await this.auditTail;
  }
}

function extractText(response: OpenRouterResponse): string {
  if (!Array.isArray(response.choices)) return "";
  const choice = asRecord(response.choices[0]);
  const message = asRecord(choice.message);
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => readString(asRecord(part).text))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : {};
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
    .replace(/https:\/\/[^\s]+\.cody-video-analysis\/[^\s]+/giu, "[temporary-video-url]")
    .slice(0, 1_000);
}

function toolResult(success: boolean, body: Record<string, unknown>): DynamicToolCallResult {
  return { success, text: JSON.stringify(body) };
}
