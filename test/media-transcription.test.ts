import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { MediaTranscriptionRuntime } from "../src/media-transcription.js";

describe("MediaTranscriptionRuntime", () => {
  let root: string;
  let auditPath: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "cody-media-transcription-test-"));
    auditPath = path.join(root, "audit", "calls.jsonl");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("normalizes and transcribes a media file inside an approved root", async () => {
    const source = path.join(root, "clip.mp4");
    await writeFile(source, "video-data");
    const normalize = vi.fn(async (_source: string, output: string) => {
      await writeFile(output, "audio-data");
    });
    const transcribe = vi.fn(async () => ({
      text: "Точная расшифровка",
      backend: "cloudflare-whisper" as const,
      durationMs: 12,
    }));
    const runtime = new MediaTranscriptionRuntime({
      allowedRoots: [root],
      auditPath,
      maxFileSize: 1_000_000,
      normalize,
      transcribe,
    });

    const result = await runtime.handle(toolCall({ path: source }));

    expect(result.success).toBe(true);
    expect(JSON.parse(result.text)).toEqual({ success: true, transcript: "Точная расшифровка" });
    expect(normalize).toHaveBeenCalledOnce();
    expect(transcribe).toHaveBeenCalledOnce();
  });

  it("rejects files outside approved roots", async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "cody-media-outside-"));
    const source = path.join(outside, "clip.mp4");
    await writeFile(source, "video-data");
    const runtime = new MediaTranscriptionRuntime({
      allowedRoots: [root],
      auditPath,
      maxFileSize: 1_000_000,
      normalize: vi.fn(),
      transcribe: vi.fn(),
    });

    const result = await runtime.handle(toolCall({ path: source }));

    expect(result.success).toBe(false);
    expect(JSON.parse(result.text).error).toContain("APPROVED_DIRECTORIES");
    await rm(outside, { recursive: true, force: true });
  });
});

function toolCall(args: Record<string, unknown>) {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    callId: "call-1",
    namespace: null,
    tool: "transcribe_media",
    arguments: args,
  };
}
