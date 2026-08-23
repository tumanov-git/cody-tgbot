import { vi } from "vitest";

import { mergeCodexPromptInputs, TaskController } from "../src/task-controller.js";

describe("Telegram input batching", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("merges text, images and staged files without losing their order", () => {
    expect(mergeCodexPromptInputs([
      "сделай сайт",
      { text: "вот референс", imagePaths: ["/tmp/one.png"] },
      { stagedFileInstructions: "file: /tmp/brief.pdf" },
      { text: "цвета возьми светлые", imagePaths: ["/tmp/two.png"] },
    ])).toEqual({
      text: "сделай сайт\n\nвот референс\n\nцвета возьми светлые",
      imagePaths: ["/tmp/one.png", "/tmp/two.png"],
      stagedFileInstructions: "file: /tmp/brief.pdf",
    });
  });

  it("waits one second after the latest message", async () => {
    vi.useFakeTimers();
    const controller = makeController();
    const enqueue = vi.spyOn(controller, "enqueueFromOrigin").mockResolvedValue(receipt());

    controller.enqueueUserInputFromOrigin(origin(1), "42", 42, session(), "первая");
    await vi.advanceTimersByTimeAsync(800);
    controller.enqueueUserInputFromOrigin(origin(2), "42", 42, session(), "вторая");
    await vi.advanceTimersByTimeAsync(999);
    expect(enqueue).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[4]).toEqual({ text: "первая\n\nвторая" });
  });

  it("flushes after three seconds even while messages keep arriving", async () => {
    vi.useFakeTimers();
    const controller = makeController();
    const enqueue = vi.spyOn(controller, "enqueueFromOrigin").mockResolvedValue(receipt());

    controller.enqueueUserInputFromOrigin(origin(1), "42", 42, session(), "1");
    await vi.advanceTimersByTimeAsync(900);
    controller.enqueueUserInputFromOrigin(origin(2), "42", 42, session(), "2");
    await vi.advanceTimersByTimeAsync(900);
    controller.enqueueUserInputFromOrigin(origin(3), "42", 42, session(), "3");
    await vi.advanceTimersByTimeAsync(900);
    controller.enqueueUserInputFromOrigin(origin(4), "42", 42, session(), "4");
    await vi.advanceTimersByTimeAsync(299);
    expect(enqueue).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("closes a voice burst after one second but waits for every transcription", async () => {
    vi.useFakeTimers();
    const controller = makeController();
    const enqueue = vi.spyOn(controller, "enqueueFromOrigin").mockResolvedValue(receipt());
    const first = deferred<string | undefined>();
    const second = deferred<string | undefined>();

    controller.enqueueDeferredUserInputFromOrigin(
      origin(1), "42", 42, session(), first.promise,
    );
    await vi.advanceTimersByTimeAsync(700);
    controller.enqueueDeferredUserInputFromOrigin(
      origin(2), "42", 42, session(), second.promise,
    );
    await vi.advanceTimersByTimeAsync(1_000);

    second.resolve("вторая часть");
    await vi.runAllTicks();
    expect(enqueue).not.toHaveBeenCalled();

    first.resolve("первая часть");
    await vi.advanceTimersByTimeAsync(0);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[4]).toEqual({
      text: "первая часть\n\nвторая часть",
    });
  });

  it("does not lose a voice burst when one transcription fails", async () => {
    vi.useFakeTimers();
    const controller = makeController();
    const enqueue = vi.spyOn(controller, "enqueueFromOrigin").mockResolvedValue(receipt());

    controller.enqueueDeferredUserInputFromOrigin(
      origin(1), "42", 42, session(), Promise.resolve(undefined),
    );
    controller.enqueueDeferredUserInputFromOrigin(
      origin(2), "42", 42, session(), Promise.resolve("сохранившаяся часть"),
    );
    await vi.advanceTimersByTimeAsync(1_000);

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[4]).toBe("сохранившаяся часть");
  });

  it("keeps a long voice burst open while messages arrive less than a second apart", async () => {
    vi.useFakeTimers();
    const controller = makeController();
    const enqueue = vi.spyOn(controller, "enqueueFromOrigin").mockResolvedValue(receipt());

    for (let index = 0; index < 5; index += 1) {
      controller.enqueueDeferredUserInputFromOrigin(
        origin(index + 1), "42", 42, session(), Promise.resolve(String(index + 1)),
      );
      await vi.advanceTimersByTimeAsync(900);
    }
    expect(enqueue).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[4]).toEqual({ text: "1\n\n2\n\n3\n\n4\n\n5" });
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeController(): TaskController {
  const bot = { api: {} };
  const registry = {
    get: () => ({ isProcessing: () => true }),
  };
  return new TaskController(
    bot as never,
    { workspace: "/tmp/cody-input-batching", maxParallelCodexTasks: 1 } as never,
    registry as never,
  );
}

function session() {
  return {
    getCurrentWorkspace: () => "/tmp/cody-input-batching",
    getInfo: () => ({}),
  } as never;
}

function origin(updateId: number) {
  return { updateId, privateChat: true };
}

function receipt() {
  return { id: "task-1", position: 1, startedImmediately: true, maxParallel: 1 };
}
