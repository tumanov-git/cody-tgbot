import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  TELEGRAM_HISTORY_DYNAMIC_TOOL,
  TelegramHistoryToolRuntime,
} from "../src/telegram-history.js";

describe("TelegramHistoryToolRuntime", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "cody-telegram-history-"));
    for (const name of ["python", "reader.py", "source.env", "session"]) {
      writeFileSync(path.join(root, name), "placeholder");
    }
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("exposes only explicitly read-only actions", () => {
    const action = (TELEGRAM_HISTORY_DYNAMIC_TOOL.inputSchema.properties as Record<string, any>).action;
    expect(action.enum).toEqual([
      "list_chats",
      "find_chat",
      "get_messages",
      "search_messages",
      "get_thread",
      "download_media",
    ]);
    expect(action.enum).not.toEqual(expect.arrayContaining([
      "send_message",
      "delete_message",
      "edit_message",
      "set_reaction",
    ]));
  });

  it("rejects every non-owner Telegram context before launching the reader", async () => {
    const runtime = new TelegramHistoryToolRuntime({
      ownerUserId: 123,
      resolveContext: () => ({ contextKey: "456" }),
      pythonPath: path.join(root, "python"),
      scriptPath: path.join(root, "reader.py"),
      sourceEnvPath: path.join(root, "source.env"),
      sessionPath: path.join(root, "session"),
      downloadDirectory: path.join(root, "downloads"),
    });

    const response = await runtime.handle({
      threadId: "thread",
      turnId: "turn",
      callId: "call",
      namespace: null,
      tool: "telegram_history",
      arguments: { action: "list_chats" },
    });

    expect(response.success).toBe(false);
    expect(JSON.parse(response.text).error).toContain("только владельцу");
  });
});
