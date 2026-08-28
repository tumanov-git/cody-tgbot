import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export interface TranscriptionResult {
  text: string;
  backend: "cloudflare-whisper" | "faster-whisper";
  durationMs: number;
  detail?: string;
}

const CLOUDFLARE_WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";

let runCloudflareWhisper: (filePath: string) => Promise<TranscriptionResult> = runCloudflareWhisperRequest;
let runFasterWhisper: (filePath: string) => Promise<TranscriptionResult> = runFasterWhisperProcess;

export function _setCloudflareWhisperHook(
  hook: (filePath: string) => Promise<TranscriptionResult>,
): void {
  runCloudflareWhisper = hook;
}

export function _setFasterWhisperHook(
  hook: (filePath: string) => Promise<TranscriptionResult>,
): void {
  runFasterWhisper = hook;
}

export function _resetFasterWhisperHook(): void {
  runFasterWhisper = runFasterWhisperProcess;
}

export function _resetCloudflareWhisperHook(): void {
  runCloudflareWhisper = runCloudflareWhisperRequest;
}

export function buildVoiceAgentPrompt(transcript: string): string {
  return [
    "[Контекст голосового сообщения]",
    "Пользователь отправил это сообщение голосом, а текст ниже получен автоматическим распознаванием речи и может содержать ошибки.",
    "Не изобретай новые термины и не приписывай смысл искажённым словам. Если неоднозначность существенно влияет на ответ или действие, коротко переспроси пользователя.",
    "",
    "[Расшифровка]",
    transcript,
  ].join("\n");
}

export async function transcribeAudio(filePath: string): Promise<TranscriptionResult> {
  if (isCloudflareWhisperConfigured()) {
    try {
      const result = await runCloudflareWhisper(filePath);
      console.log(JSON.stringify({
        event: "voice_transcription",
        backend: result.backend,
        status: "ok",
        durationMs: result.durationMs,
      }));
      return result;
    } catch (error) {
      console.warn(JSON.stringify({
        event: "voice_transcription",
        backend: "cloudflare-whisper",
        status: "fallback",
        error: errorMessage(error).slice(0, 500),
      }));
    }
  }

  const result = await runFasterWhisper(filePath);
  console.log(JSON.stringify({
    event: "voice_transcription",
    backend: result.backend,
    status: "ok",
    durationMs: result.durationMs,
  }));
  return result;
}

async function runCloudflareWhisperRequest(filePath: string): Promise<TranscriptionResult> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_WORKERS_AI_TOKEN?.trim();
  if (!accountId || !apiToken) {
    throw new Error("Cloudflare Workers AI credentials are not configured");
  }

  const audio = await readFile(filePath);
  const startedAt = Date.now();
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${CLOUDFLARE_WHISPER_MODEL}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        audio: audio.toString("base64"),
        task: "transcribe",
      }),
      signal: AbortSignal.timeout(60_000),
    },
  );

  const responseBody = await response.text();
  if (!response.ok) {
    throw new Error(`Cloudflare Whisper HTTP ${response.status}: ${responseBody.slice(0, 500)}`);
  }

  const payload = JSON.parse(responseBody) as {
    success?: unknown;
    result?: { text?: unknown };
    errors?: unknown;
  };
  const text = payload.result?.text;
  if (payload.success === false || typeof text !== "string" || !text.trim()) {
    throw new Error(`Cloudflare Whisper returned no text: ${JSON.stringify(payload.errors ?? []).slice(0, 500)}`);
  }

  return {
    text,
    backend: "cloudflare-whisper",
    durationMs: Date.now() - startedAt,
    detail: CLOUDFLARE_WHISPER_MODEL,
  };
}

function isCloudflareWhisperConfigured(): boolean {
  return Boolean(
    process.env.CLOUDFLARE_ACCOUNT_ID?.trim()
    && process.env.CLOUDFLARE_WORKERS_AI_TOKEN?.trim(),
  );
}

async function runFasterWhisperProcess(filePath: string): Promise<TranscriptionResult> {
  const python = getFasterWhisperPython();
  const script = getFasterWhisperScript();
  if (isPathReference(python) && !existsSync(path.resolve(python))) {
    throw new Error(`faster-whisper Python не найден: ${python}`);
  }
  if (!existsSync(script)) {
    throw new Error(`faster-whisper helper не найден: ${script}`);
  }

  const model = process.env.FASTER_WHISPER_MODEL?.trim() || "medium";
  const computeType = process.env.FASTER_WHISPER_COMPUTE_TYPE?.trim() || "int8";
  const threads = process.env.FASTER_WHISPER_THREADS?.trim() || "2";
  const language = process.env.FASTER_WHISPER_LANGUAGE?.trim() || "auto";
  const modelDir = expandHome(
    process.env.FASTER_WHISPER_MODEL_DIR?.trim()
      || path.join(homedir(), ".cache", "cody-tgbot", "faster-whisper"),
  );
  const startedAt = Date.now();
  const output = await spawnAndCollect(python, [
    script,
    filePath,
    "--model",
    model,
    "--compute-type",
    computeType,
    "--threads",
    threads,
    "--language",
    language,
    "--model-dir",
    modelDir,
  ]);
  const payload = JSON.parse(output.stdout.trim()) as {
    text?: unknown;
    durationMs?: unknown;
    model?: unknown;
    language?: unknown;
  };

  if (typeof payload.text !== "string") {
    throw new Error("faster-whisper response did not include a text field");
  }

  return {
    text: payload.text,
    backend: "faster-whisper",
    durationMs: typeof payload.durationMs === "number" ? payload.durationMs : Date.now() - startedAt,
    detail: [
      typeof payload.model === "string" ? payload.model : model,
      typeof payload.language === "string" ? payload.language : language,
      computeType,
    ].join(" / "),
  };
}

function spawnAndCollect(command: string, args: string[]): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      callback();
    };

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.once("error", (error) => finish(() => reject(error)));
    child.once("close", (code, signal) => {
      finish(() => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        if (code !== 0) {
          reject(new Error(
            `faster-whisper failed: ${stderr || (signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`)}`,
          ));
          return;
        }
        resolve({ stdout });
      });
    });
  });
}

function getFasterWhisperPython(): string {
  return process.env.FASTER_WHISPER_PYTHON?.trim()
    || (process.platform === "win32" ? "python" : "python3");
}

function getFasterWhisperScript(): string {
  const configured = process.env.FASTER_WHISPER_SCRIPT?.trim();
  return path.resolve(process.cwd(), configured || path.join("tools", "faster-whisper-transcribe.py"));
}

function isPathReference(value: string): boolean {
  return path.isAbsolute(value) || value.includes("/") || value.includes("\\");
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith(`~${path.sep}`) || value.startsWith("~/")) {
    return path.join(homedir(), value.slice(2));
  }
  return path.resolve(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
