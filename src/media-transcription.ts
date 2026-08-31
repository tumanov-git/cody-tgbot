import { spawn } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  DynamicToolCallParams,
  DynamicToolCallResult,
  DynamicToolSpec,
} from "./codex-app-server.js";
import { requireWithinAnyDirectory } from "./security.js";
import { transcribeAudio, type TranscriptionResult } from "./voice.js";

const SUPPORTED_EXTENSIONS = new Set([
  ".mp3", ".m4a", ".aac", ".wav", ".ogg", ".opus", ".flac", ".wma",
  ".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi",
]);
const FFMPEG_TIMEOUT_MS = 15 * 60_000;
const MAX_SINGLE_TRANSCRIPTION_BYTES = 12 * 1024 * 1024;
const CHUNK_SECONDS = 20 * 60;

export const MEDIA_TRANSCRIPTION_DEVELOPER_INSTRUCTIONS = [
  "## Расшифровка аудио и видео",
  "Голосовые сообщения Telegram расшифровываются входящим маршрутом автоматически. Аудиофайлы и видео сохраняются как файлы и автоматически не расшифровываются.",
  "Если пользователю нужен точный текст речи из сохранённого аудио- или видеофайла, вызови transcribe_media.",
  "Используй инструмент для запросов вроде «расшифруй», «что здесь говорят», «сделай текст из ролика» или когда точная речь нужна для дальнейшей задачи.",
  "Не вызывай transcribe_media, если нужно только разместить, скопировать или преобразовать файл, а также если достаточно общего визуального анализа видео.",
  "Расшифровка может ошибаться в именах, терминах и неразборчивой речи. Не заменяй сомнительные фрагменты выдуманными словами.",
  "Для анализа сцен, объектов, текста в кадре и связи изображения со звуком используй analyze_video.",
].join("\n\n");

export const MEDIA_TRANSCRIPTION_DYNAMIC_TOOL: DynamicToolSpec = {
  type: "function",
  name: "transcribe_media",
  description: "Преобразует речь из сохранённого аудио- или видеофайла в текст.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Абсолютный путь к аудио или видео в одной из разрешённых рабочих папок.",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

export class MediaTranscriptionRuntime {
  private auditTail: Promise<void> = Promise.resolve();

  constructor(private readonly options: {
    allowedRoots: string[];
    auditPath: string;
    maxFileSize: number;
    transcribe?: (filePath: string) => Promise<TranscriptionResult>;
    normalize?: (sourcePath: string, outputPath: string) => Promise<void>;
  }) {}

  async handle(params: DynamicToolCallParams): Promise<DynamicToolCallResult> {
    const startedAt = Date.now();
    let sizeBytes = 0;
    let backend: TranscriptionResult["backend"] | undefined;
    let temporaryDirectory: string | undefined;
    try {
      const requestedPath = readString(asRecord(params.arguments).path);
      if (!requestedPath) throw new Error("Нужен путь к аудио- или видеофайлу");
      const sourcePath = requireWithinAnyDirectory(
        path.resolve(requestedPath),
        this.options.allowedRoots,
        "Медиафайл",
      );
      if (!SUPPORTED_EXTENSIONS.has(path.extname(sourcePath).toLowerCase())) {
        throw new Error("Формат файла не поддерживается для расшифровки");
      }
      const info = await stat(sourcePath);
      if (!info.isFile()) throw new Error("Медиафайл не найден");
      sizeBytes = info.size;
      if (sizeBytes > this.options.maxFileSize) {
        throw new Error("Медиафайл превышает допустимый размер");
      }

      temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "cody-transcribe-"));
      const normalizedPath = path.join(temporaryDirectory, "audio.mp3");
      await (this.options.normalize ?? normalizeMedia)(sourcePath, normalizedPath);
      const normalizedInfo = await stat(normalizedPath);
      if (!normalizedInfo.isFile() || normalizedInfo.size === 0) {
        throw new Error("В файле не удалось найти аудиодорожку");
      }

      const audioParts = normalizedInfo.size > MAX_SINGLE_TRANSCRIPTION_BYTES
        ? await splitNormalizedAudio(normalizedPath, temporaryDirectory)
        : [normalizedPath];
      const transcriptParts: string[] = [];
      for (let index = 0; index < audioParts.length; index += 1) {
        const transcription = await (this.options.transcribe ?? transcribeAudio)(audioParts[index]!);
        backend = transcription.backend;
        const text = transcription.text.trim();
        if (!text) continue;
        transcriptParts.push(audioParts.length > 1
          ? `[${formatTimestamp(index * CHUNK_SECONDS)}]\n${text}`
          : text);
      }
      const transcript = transcriptParts.join("\n\n");
      if (!transcript) throw new Error("В файле не удалось распознать речь");
      await this.audit({
        timestamp: new Date().toISOString(),
        status: "success",
        durationMs: Date.now() - startedAt,
        sourceSizeBytes: sizeBytes,
        normalizedSizeBytes: normalizedInfo.size,
        chunks: audioParts.length,
        backend,
      });
      return toolResult(true, { success: true, transcript });
    } catch (error) {
      await this.audit({
        timestamp: new Date().toISOString(),
        status: "failed",
        durationMs: Date.now() - startedAt,
        sourceSizeBytes: sizeBytes,
        backend,
        error: safeError(error),
      });
      return toolResult(false, { success: false, error: safeError(error) });
    } finally {
      if (temporaryDirectory) {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
    }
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

async function normalizeMedia(sourcePath: string, outputPath: string): Promise<void> {
  await runFfmpeg([
    "-i", sourcePath,
    "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k",
    outputPath,
  ]);
}

async function splitNormalizedAudio(sourcePath: string, temporaryDirectory: string): Promise<string[]> {
  const chunkDirectory = path.join(temporaryDirectory, "chunks");
  await mkdir(chunkDirectory, { recursive: true, mode: 0o700 });
  await runFfmpeg([
    "-i", sourcePath,
    "-c", "copy", "-f", "segment", "-segment_time", String(CHUNK_SECONDS),
    "-reset_timestamps", "1", path.join(chunkDirectory, "part-%04d.mp3"),
  ]);
  const parts = (await readdir(chunkDirectory))
    .filter((name) => /^part-\d{4}\.mp3$/u.test(name))
    .sort()
    .map((name) => path.join(chunkDirectory, name));
  if (parts.length === 0) throw new Error("Не удалось разделить длинную аудиодорожку");
  return parts;
}

async function runFfmpeg(args: string[]): Promise<void> {
  const ffmpegPath = process.env.FFMPEG_PATH?.trim() || "/usr/bin/ffmpeg";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
      ...args,
    ], { stdio: ["ignore", "ignore", "pipe"] });
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), FFMPEG_TIMEOUT_MS);
    child.stderr.on("data", (chunk: Buffer | string) => {
      if (Buffer.concat(stderr).byteLength < 16_000) {
        stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      const detail = Buffer.concat(stderr).toString("utf8").trim();
      if (/matches no streams|does not contain any stream|stream map.*matches no streams/iu.test(detail)) {
        reject(new Error("В файле нет аудиодорожки"));
        return;
      }
      reject(new Error(`Не удалось подготовить аудио${signal ? `: ${signal}` : ""}`));
    });
  });
}

function formatTimestamp(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
    .slice(0, 1_000);
}

function toolResult(success: boolean, body: Record<string, unknown>): DynamicToolCallResult {
  return { success, text: JSON.stringify(body) };
}
