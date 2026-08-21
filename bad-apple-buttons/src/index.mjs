import { readFile } from "node:fs/promises";
import { keyboardFromHex } from "./keyboard.mjs";

const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required");

const apiRoot = `https://api.telegram.org/bot${token}`;
const frames = JSON.parse(
  await readFile(new URL("./frames.json", import.meta.url), "utf8"),
);
const asciiFrames = JSON.parse(
  await readFile(new URL("./ascii-frames.json", import.meta.url), "utf8"),
);

let updateOffset = 0;
const playbacks = new Map();

class TelegramError extends Error {
  constructor(method, response) {
    super(`${method}: ${response.description ?? "Telegram API error"}`);
    this.response = response;
  }
}

async function call(method, payload = {}, signal) {
  const response = await fetch(`${apiRoot}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  const result = await response.json();
  if (!result.ok) throw new TelegramError(method, result);
  return result.result;
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    }, { once: true });
  });

function stop(chatId) {
  const controller = playbacks.get(chatId);
  if (!controller) return false;
  controller.abort(new Error("stopped"));
  playbacks.delete(chatId);
  return true;
}

async function play(chatId) {
  stop(chatId);
  const controller = new AbortController();
  playbacks.set(chatId, controller);
  const { signal } = controller;

  const message = await call("sendMessage", {
    chat_id: chatId,
    text: "Bad Apple · 8×6\n/stop — остановить",
    reply_markup: { inline_keyboard: keyboardFromHex(frames[0]) },
  }, signal);

  let frameDelay = 1000;
  try {
    for (let index = 1; index < frames.length; index += 1) {
      await sleep(frameDelay, signal);
      try {
        await call("editMessageReplyMarkup", {
          chat_id: chatId,
          message_id: message.message_id,
          reply_markup: { inline_keyboard: keyboardFromHex(frames[index]) },
        }, signal);
      } catch (error) {
        const retryAfter = error instanceof TelegramError
          ? error.response.parameters?.retry_after
          : undefined;
        if (error instanceof TelegramError && retryAfter) {
          frameDelay = Math.max(1000, retryAfter * 1000);
          await sleep(frameDelay, signal);
          continue;
        }
        if (error instanceof TelegramError && /message is not modified/i.test(error.message)) {
          continue;
        }
        throw error;
      }
    }
    await call("editMessageText", {
      chat_id: chatId,
      message_id: message.message_id,
      text: "Bad Apple · готово.",
      reply_markup: { inline_keyboard: keyboardFromHex(frames.at(-1)) },
    }, signal);
  } finally {
    if (playbacks.get(chatId) === controller) playbacks.delete(chatId);
  }
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function asciiText(frame) {
  const fixedFrame = frame
    .split("\n")
    .map((line) => line.padEnd(32, " ").replaceAll(" ", "⠀"))
    .join("\n");
  const border = "────────────────────────────────";
  return `<code>${border}\n${escapeHtml(fixedFrame)}\n${border}</code>\n/stop — остановить`;
}

async function playAscii(chatId) {
  stop(chatId);
  const controller = new AbortController();
  playbacks.set(chatId, controller);
  const { signal } = controller;
  const message = await call("sendMessage", {
    chat_id: chatId,
    text: asciiText(asciiFrames[0]),
    parse_mode: "HTML",
  }, signal);

  let frameDelay = 1000;
  try {
    for (let index = 1; index < asciiFrames.length; index += 1) {
      await sleep(frameDelay, signal);
      try {
        await call("editMessageText", {
          chat_id: chatId,
          message_id: message.message_id,
          text: asciiText(asciiFrames[index]),
          parse_mode: "HTML",
        }, signal);
      } catch (error) {
        const retryAfter = error instanceof TelegramError
          ? error.response.parameters?.retry_after
          : undefined;
        if (error instanceof TelegramError && retryAfter) {
          frameDelay = Math.max(1000, retryAfter * 1000);
          await sleep(frameDelay, signal);
          continue;
        }
        if (error instanceof TelegramError && /message is not modified/i.test(error.message)) {
          continue;
        }
        throw error;
      }
    }
    await call("editMessageText", {
      chat_id: chatId,
      message_id: message.message_id,
      text: "ASCII Bad Apple · готово.",
    }, signal);
  } finally {
    if (playbacks.get(chatId) === controller) playbacks.delete(chatId);
  }
}

async function handleUpdate(update) {
  if (update.callback_query) {
    await call("answerCallbackQuery", { callback_query_id: update.callback_query.id });
    return;
  }
  const message = update.message;
  if (!message?.text) return;
  const command = message.text.split(/\s/, 1)[0].split("@", 1)[0].toLowerCase();
  const chatId = message.chat.id;

  if (command === "/stop") {
    await call("sendMessage", {
      chat_id: chatId,
      text: stop(chatId) ? "Остановил." : "Сейчас ничего не играет.",
    });
    return;
  }
  if (command === "/start" || command === "/badapple") {
    void play(chatId).catch(async (error) => {
      if (error?.message === "stopped") return;
      console.error("playback failed", error);
      await call("sendMessage", {
        chat_id: chatId,
        text: "Показ оборвался. Нажми /badapple ещё раз.",
      }).catch(() => {});
    });
    return;
  }
  if (command === "/ascii") {
    void playAscii(chatId).catch(async (error) => {
      if (error?.message === "stopped") return;
      console.error("ASCII playback failed", error);
      await call("sendMessage", {
        chat_id: chatId,
        text: "ASCII-показ оборвался. Нажми /ascii ещё раз.",
      }).catch(() => {});
    });
  }
}

await call("setMyCommands", {
  commands: [
    { command: "badapple", description: "Запустить Bad Apple" },
    { command: "ascii", description: "Запустить ASCII-версию" },
    { command: "stop", description: "Остановить показ" },
  ],
});

console.log(`ready: ${frames.length} frames`);
while (true) {
  try {
    const updates = await call("getUpdates", {
      offset: updateOffset,
      timeout: 30,
      allowed_updates: ["message", "callback_query"],
    });
    for (const update of updates) {
      updateOffset = update.update_id + 1;
      await handleUpdate(update);
    }
  } catch (error) {
    console.error("poll failed", error);
    await sleep(1500);
  }
}
