import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { VideoAnalysisRuntime } from "../src/video-analysis.js";

describe("VideoAnalysisRuntime", () => {
  let root: string;
  let auditPath: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "cody-video-analysis-test-"));
    auditPath = path.join(root, "audit", "calls.jsonl");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("sends a temporary video URL to OpenRouter and always cleans it up", async () => {
    const source = path.join(root, "clip.mp4");
    await writeFile(source, "video-data");
    const cleanup = vi.fn(async () => undefined);
    const publish = vi.fn(async () => ({
      url: "https://files.example.test/random/video.mp4",
      cleanup,
    }));
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("qwen/qwen3.7-flash");
      expect(body.messages[0].content[1]).toEqual({
        type: "video_url",
        video_url: { url: "https://files.example.test/random/video.mp4" },
      });
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer secret-test-key");
      return new Response(JSON.stringify({
        id: "request-1",
        choices: [{ message: { content: "В ролике показан интерфейс." } }],
        usage: { cost: 0.001 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const runtime = new VideoAnalysisRuntime({
      allowedRoots: [root],
      apiKey: "secret-test-key",
      apiUrl: "https://openrouter.ai/api/v1",
      model: "qwen/qwen3.7-flash",
      auditPath,
      maxFileSize: 1_000_000,
      publicRoot: path.join(root, "public"),
      publicBaseUrl: "https://files.example.test/video",
      fetchImpl: fetchImpl as typeof fetch,
      publish,
    });

    const result = await runtime.handle(toolCall({
      path: source,
      instruction: "Опиши происходящее.",
    }));

    expect(result.success).toBe(true);
    expect(JSON.parse(result.text)).toEqual({
      success: true,
      analysis: "В ролике показан интерфейс.",
    });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(await readFile(auditPath, "utf8")).not.toContain("secret-test-key");
    expect(await readFile(auditPath, "utf8")).not.toContain("files.example.test");
  });

  it("cleans the temporary publication after a provider error", async () => {
    const source = path.join(root, "clip.mov");
    await writeFile(source, "video-data");
    const cleanup = vi.fn(async () => undefined);
    const runtime = new VideoAnalysisRuntime({
      allowedRoots: [root],
      apiKey: "secret-test-key",
      apiUrl: "https://openrouter.ai/api/v1",
      model: "qwen/qwen3.7-flash",
      auditPath,
      maxFileSize: 1_000_000,
      publicRoot: path.join(root, "public"),
      publicBaseUrl: "https://files.example.test/video",
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({
        error: { message: "bad request" },
      }), { status: 400, headers: { "content-type": "application/json" } })) as typeof fetch,
      publish: vi.fn(async () => ({
        url: "https://files.example.test/random/video.mov",
        cleanup,
      })),
    });

    const result = await runtime.handle(toolCall({ path: source, instruction: "Опиши ролик" }));

    expect(result.success).toBe(false);
    expect(cleanup).toHaveBeenCalledOnce();
  });
});

function toolCall(args: Record<string, unknown>) {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    callId: "call-1",
    namespace: null,
    tool: "analyze_video",
    arguments: args,
  };
}
