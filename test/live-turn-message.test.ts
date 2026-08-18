import type { Bot, Context } from "grammy";

import { LiveTurnMessage } from "../src/live-turn-message.js";

describe("LiveTurnMessage", () => {
  it("deletes a completed status when its quote is empty", async () => {
    const { liveMessage, api } = createLiveMessage();

    await liveMessage.start();
    await liveMessage.finish(false);

    await expect(liveMessage.deleteCompletedIfEmpty()).resolves.toBe(true);
    expect(api.deleteMessage).toHaveBeenCalledWith(123, 77);
    liveMessage.dispose();
  });

  it("keeps a completed status containing visible work", async () => {
    const { liveMessage, api } = createLiveMessage();

    await liveMessage.start();
    liveMessage.commentary("note", "Проверяю проект");
    await liveMessage.finish(false);

    await expect(liveMessage.deleteCompletedIfEmpty()).resolves.toBe(false);
    expect(api.deleteMessage).not.toHaveBeenCalled();
    liveMessage.dispose();
  });

  it("keeps an interrupted status even when its quote is empty", async () => {
    const { liveMessage, api } = createLiveMessage();

    await liveMessage.start();
    await liveMessage.finish(true);

    await expect(liveMessage.deleteCompletedIfEmpty()).resolves.toBe(false);
    expect(api.deleteMessage).not.toHaveBeenCalled();
    liveMessage.dispose();
  });
});

function createLiveMessage() {
  const api = {
    sendChatAction: vi.fn().mockResolvedValue(true),
    sendMessage: vi.fn().mockResolvedValue({ message_id: 77 }),
    editMessageText: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
  };
  const bot = { api } as unknown as Bot<Context>;
  return {
    api,
    liveMessage: new LiveTurnMessage({
      bot,
      chatId: 123,
      contextKey: "private:123",
    }),
  };
}
