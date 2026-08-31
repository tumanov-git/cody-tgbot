import { randomUUID } from "node:crypto";
import { copyFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export interface StagedFile {
  originalName: string;
  safeName: string;
  localPath: string;
  mimeType: string;
  sizeBytes: number;
}

export interface StageOptions {
  workspace: string;
  turnId: string;
  maxFileSize: number;
}

const UNSAFE_FILENAME_CHARS = /[^a-zA-Z0-9._-]/g;
const PATH_TRAVERSAL = /\.\./g;

export function sanitizeFilename(name: string): string {
  if (!name) {
    return `file-${randomUUID().slice(0, 8)}`;
  }

  const basename = name.split(/[\\/]/).pop() ?? name;
  const cleaned = basename.replace(PATH_TRAVERSAL, "").replace(UNSAFE_FILENAME_CHARS, "_");
  return cleaned || `file-${randomUUID().slice(0, 8)}`;
}

export function inboxPath(workspace: string, turnId: string): string {
  return path.join(workspace, ".cody-tgbot", "inbox", turnId);
}

export function outboxPath(workspace: string, turnId: string): string {
  return path.join(workspace, ".cody-tgbot", "turns", turnId, "out");
}

export async function stageFile(
  source: Buffer | string,
  originalName: string,
  mimeType: string,
  options: StageOptions,
): Promise<StagedFile> {
  const sizeBytes = typeof source === "string" ? (await stat(source)).size : source.byteLength;
  if (sizeBytes > options.maxFileSize) {
    const sizeMB = Math.round(sizeBytes / 1024 / 1024);
    const maxMB = Math.round(options.maxFileSize / 1024 / 1024);
    throw new Error(`Файл слишком большой (${sizeMB} MB, максимум ${maxMB} MB)`);
  }

  const safeName = sanitizeFilename(originalName);
  const dir = inboxPath(options.workspace, options.turnId);
  await mkdir(dir, { recursive: true });

  const localPath = path.join(dir, safeName);
  if (typeof source === "string") await copyFile(source, localPath);
  else await writeFile(localPath, source);

  return {
    originalName,
    safeName,
    localPath,
    mimeType,
    sizeBytes,
  };
}

export async function stagePersistentUpload(
  source: Buffer | string,
  originalName: string,
  mimeType: string,
  options: Pick<StageOptions, "workspace" | "maxFileSize"> & { category: string },
): Promise<StagedFile> {
  const sizeBytes = typeof source === "string" ? (await stat(source)).size : source.byteLength;
  if (sizeBytes > options.maxFileSize) {
    const sizeMB = Math.round(sizeBytes / 1024 / 1024);
    const maxMB = Math.round(options.maxFileSize / 1024 / 1024);
    throw new Error(`Файл слишком большой (${sizeMB} MB, максимум ${maxMB} MB)`);
  }

  const safeName = sanitizeFilename(originalName);
  const storedName = `${randomUUID().slice(0, 8)}-${safeName}`;
  const category = sanitizeFilename(options.category).replace(/\.+/gu, "") || "files";
  const dir = path.join(options.workspace, ".cody-tgbot", "uploads", category);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const localPath = path.join(dir, storedName);
  if (typeof source === "string") await copyFile(source, localPath);
  else await writeFile(localPath, source);

  return { originalName, safeName, localPath, mimeType, sizeBytes };
}

export function buildFileInstructions(files: StagedFile[], outDir: string): string {
  if (files.length === 0) {
    return "";
  }

  const lines = ["The following files were uploaded by the user and staged on disk:", ""];

  for (const file of files) {
    lines.push(`- ${file.safeName} (${file.mimeType}, ${formatBytes(file.sizeBytes)}) → ${file.localPath}`);
  }

  lines.push("");
  lines.push(...buildOutputInstructions(outDir).split("\n"));

  return lines.join("\n");
}

export function buildOutputInstructions(outDir: string): string {
  return [
    `Write any output files to: ${outDir}`,
    "The Telegram bot will send files from that directory after this turn completes.",
    "Only put files there when the user asks for a file or when a file is the best deliverable.",
    "Write all text files as UTF-8; use the .md extension for Markdown documents.",
  ].join("\n");
}

export async function cleanupInbox(workspace: string, turnId: string): Promise<void> {
  const dir = inboxPath(workspace, turnId);
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup failures.
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
