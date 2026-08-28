import {
  _resetCloudflareWhisperHook,
  _resetFasterWhisperHook,
  _setCloudflareWhisperHook,
  _setFasterWhisperHook,
  buildVoiceAgentPrompt,
  transcribeAudio,
} from "../src/voice.js";

describe("voice transcription", () => {
  const originalAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const originalApiToken = process.env.CLOUDFLARE_WORKERS_AI_TOKEN;

  afterEach(() => {
    _resetCloudflareWhisperHook();
    _resetFasterWhisperHook();
    restoreEnvironment("CLOUDFLARE_ACCOUNT_ID", originalAccountId);
    restoreEnvironment("CLOUDFLARE_WORKERS_AI_TOKEN", originalApiToken);
  });

  it("uses local faster-whisper when Cloudflare is not configured", async () => {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_WORKERS_AI_TOKEN;
    _setFasterWhisperHook(async () => ({
      text: "локальная расшифровка",
      backend: "faster-whisper",
      durationMs: 25,
      detail: "medium / ru / int8",
    }));

    await expect(transcribeAudio("/tmp/voice.ogg")).resolves.toMatchObject({
      text: "локальная расшифровка",
      backend: "faster-whisper",
      detail: "medium / ru / int8",
    });
  });

  it("uses Cloudflare Whisper when it is configured", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "account-id";
    process.env.CLOUDFLARE_WORKERS_AI_TOKEN = "workers-ai-token";
    _setCloudflareWhisperHook(async () => ({
      text: "облачная расшифровка",
      backend: "cloudflare-whisper",
      durationMs: 15,
      detail: "whisper-large-v3-turbo / ru",
    }));
    _setFasterWhisperHook(async () => {
      throw new Error("local fallback must not run");
    });

    await expect(transcribeAudio("/tmp/voice.ogg")).resolves.toMatchObject({
      text: "облачная расшифровка",
      backend: "cloudflare-whisper",
    });
  });

  it("falls back to local faster-whisper when Cloudflare fails", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "account-id";
    process.env.CLOUDFLARE_WORKERS_AI_TOKEN = "workers-ai-token";
    _setCloudflareWhisperHook(async () => {
      throw new Error("Cloudflare rate limit");
    });
    _setFasterWhisperHook(async () => ({
      text: "резервная расшифровка",
      backend: "faster-whisper",
      durationMs: 25,
    }));

    await expect(transcribeAudio("/tmp/voice.ogg")).resolves.toMatchObject({
      text: "резервная расшифровка",
      backend: "faster-whisper",
    });
  });

  it("reports local recognition failures", async () => {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_WORKERS_AI_TOKEN;
    _setFasterWhisperHook(async () => {
      throw new Error("whisper unavailable");
    });

    await expect(transcribeAudio("/tmp/voice.ogg")).rejects.toThrow(
      "whisper unavailable",
    );
  });

  it("marks speech recognition text as fallible context", () => {
    const prompt = buildVoiceAgentPrompt("Radal Zayn");

    expect(prompt).toContain("автоматическим распознаванием речи");
    expect(prompt).toContain("коротко переспроси пользователя");
    expect(prompt).toContain("Radal Zayn");
  });
});

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
