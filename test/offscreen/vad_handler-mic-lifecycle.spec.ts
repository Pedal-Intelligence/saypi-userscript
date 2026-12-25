import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * #655 — vad-web 0.0.27 moved mic ownership and audio-graph setup into the library's first
 * `start()`: `pause()` stops the mic tracks, `start()` re-runs getUserMedia, and a failure
 * while building the graph leaves the library stuck in "initializing" (later starts resolve
 * as if they worked; `destroy()` throws before releasing anything). These tests pin the
 * contract that keeps vad-web 0.0.24's behaviour: we open the mic and the AudioContext at
 * initialize, build the graph there (one start→pause), hold the mic across pause/resume,
 * release everything on destroy or failure, and carry the preset on START so a re-created
 * offscreen document doesn't fall back to library defaults.
 */

const { micVadNew, fakeVad, track, getUserMedia, contexts } = vi.hoisted(() => {
  (globalThis as any).chrome = {
    runtime: { getURL: (p: string) => `chrome-extension://test/${p}`, sendMessage: vi.fn() },
  };
  const track = Object.assign(new window.EventTarget(), { kind: "audio", readyState: "live", stop: vi.fn() });
  const micStream = { getTracks: () => [track] };
  const getUserMedia = vi.fn(async (_constraints?: MediaStreamConstraints) => micStream);
  Object.defineProperty(globalThis.navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  const contexts: Array<{ close: ReturnType<typeof vi.fn> }> = [];
  (globalThis as any).AudioContext = class {
    close = vi.fn(async () => {});
    constructor() {
      contexts.push(this);
    }
  };
  const fakeVad = { start: vi.fn(async () => {}), pause: vi.fn(async () => {}), destroy: vi.fn(async () => {}) };
  return { micVadNew: vi.fn(async (_opts?: any) => fakeVad), fakeVad, track, getUserMedia, contexts };
});

vi.mock("@ricky0123/vad-web/dist/real-time-vad.js", () => ({ MicVAD: { new: micVadNew } }));
vi.mock("../../src/LoggingModule.js", () => ({
  logger: { log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), reportError: vi.fn() },
}));
import { startVAD, stopVAD, destroyVAD } from "../../src/offscreen/vad_handler";
import { VAD_CONFIGS } from "../../src/vad/VADConfigs";

// The real idle counter must follow the recording even across async handoffs.
const coordinator = window.saypiMediaCoordinator!;
const handlers = coordinator.messageHandlers;
const lastOptions = () => micVadNew.mock.calls.at(-1)![0] as any;

describe("#655 offscreen VAD owns its mic + AudioContext and builds the graph at initialize", () => {
  beforeEach(() => {
    destroyVAD();
    vi.clearAllMocks();
    contexts.length = 0;
  });

  it("routes an ended track to the current owner only, never on a pause or deliberate release", async () => {
    const start = handlers.get("VAD_START_REQUEST")!;
    lease();
    await start({ ownerId: "one", messageId: "first" }, 1);
    await stopVAD(1);
    track.dispatchEvent(new Event("ended"));
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
    await start({ ownerId: "one", messageId: "second" }, 1);
    lease();
    await start({ ownerId: "two", messageId: "third" }, 2);
    vi.mocked(chrome.runtime.sendMessage).mockClear();
    track.dispatchEvent(new Event("ended"));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({
      type: "VAD_INPUT_LOST", origin: "offscreen-document", targetTabId: 2, requestMessageId: "third",
    });
    destroyVAD(2);
    track.dispatchEvent(new Event("ended"));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });

  function lease() {
    const port = {
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: vi.fn() },
      postMessage: vi.fn(() => port.onMessage.addListener.mock.calls[0][0]({ active: true })),
      disconnect: vi.fn(),
    };
    chrome.runtime.connect = vi.fn(() => port) as any;
    return () => port.onDisconnect.addListener.mock.calls[0][0]();
  }

  it.each(["acquired", "listening", "paused"])("releases a %s mic even if the worker vanishes before the tab can respond", async (phase) => {
    const disconnect = lease();
    const init = handlers.get("VAD_INITIALIZE_REQUEST")!;
    const start = handlers.get("VAD_START_REQUEST")!;
    const request = { ownerId: "owner", messageId: "recording" };
    await init(request, 1);
    if (phase !== "acquired") await start(request, 1);
    if (phase === "paused") await stopVAD(1);
    disconnect();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(contexts[0].close).toHaveBeenCalledOnce();
    expect(fakeVad.destroy).toHaveBeenCalledOnce();
  });

  // #140 — the toolbar badge follows this port, so it must track the device
  // itself: open across a pause, handed over with the tab, shut on every exit.
  it("holds the badge's port for exactly as long as the mic, naming the tab that has it", async () => {
    const mics: any[] = [];
    const start = (ownerId: string, tabId: number) => {
      lease();
      const connectOwner = chrome.runtime.connect as any;
      chrome.runtime.connect = vi.fn((info: any) => {
        if (info?.name !== "saypi-mic-open") return connectOwner(info);
        const port = { onDisconnect: { addListener: vi.fn() }, onMessage: { addListener: vi.fn() }, postMessage: vi.fn(), disconnect: vi.fn() };
        mics.push(port);
        return port;
      }) as any;
      return handlers.get("VAD_START_REQUEST")!({ ownerId, messageId: ownerId }, tabId);
    };
    const open = () => mics.filter(mic => !mic.disconnect.mock.calls.length)
      .map(mic => mic.postMessage.mock.calls[0][0].tabId);

    await start("one", 1);
    expect(open()).toEqual([1]);
    await stopVAD(1);
    expect(open()).toEqual([1]);
    await start("two", 2);
    expect(open()).toEqual([2]);
    destroyVAD(2);
    expect(open()).toEqual([]);

    micVadNew.mockRejectedValueOnce(new Error("model failed to load"));
    await start("three", 1);
    expect(open()).toEqual([]);

    getUserMedia.mockRejectedValueOnce(new Error("NotAllowedError"));
    await start("four", 1);
    expect(open()).toEqual([]);
    destroyVAD(1);
  });

  // #140 — hanging up must work even when the page in the call can't answer.
  it("closes the mic when the worker says so, whatever state the page is in", async () => {
    let tell!: (message: object) => void;
    lease();
    const connectOwner = chrome.runtime.connect as any;
    const badge = {
      onDisconnect: { addListener: vi.fn() }, postMessage: vi.fn(), disconnect: vi.fn(),
      onMessage: { addListener: (fn: typeof tell) => { tell = fn; } },
    };
    chrome.runtime.connect = vi.fn((info: any) => info?.name === "saypi-mic-open" ? badge : connectOwner(info)) as any;
    await handlers.get("VAD_START_REQUEST")!({ ownerId: "stuck", messageId: "stuck" }, 1);
    expect(track.stop).not.toHaveBeenCalled();
    tell({ release: true });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(badge.disconnect).toHaveBeenCalledOnce();
  });

  it.each(["VAD_STOP_REQUEST", "VAD_DESTROY_REQUEST"])(
    "%s cancels a pending handoff before the new owner has been confirmed", async command => {
      const firstDisconnect = lease();
      const start = handlers.get("VAD_START_REQUEST")!;
      await start({ ownerId: "first", messageId: "a" }, 1);
      lease();
      const next = chrome.runtime.connect();
      vi.mocked(next.postMessage).mockImplementation(() => {});
      const pending = start({ ownerId: "second", messageId: "b" }, 2);
      await handlers.get(command)!({ ownerId: "second" }, 2);
      // Even if an acknowledgement is already on its way, the first tab
      // still owns the mic. The cancelled tab must never begin recording.
      vi.mocked(next.onMessage.addListener).mock.calls[0][0]({active: true}, next);
      expect((await pending).success).toBe(false);
      expect(micVadNew).toHaveBeenCalledOnce();
      expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "VAD_PREEMPTED" }),
      );
      firstDisconnect();
      expect(track.stop).toHaveBeenCalledOnce();
    },
  );

  it("a delayed disconnect cannot stop another tab's recording", async () => {
    const first = lease();
    const start = handlers.get("VAD_START_REQUEST")!;
    await start({ ownerId: "first" }, 1);
    const second = lease();
    await start({ ownerId: "second" }, 2);
    first();
    expect(track.stop).not.toHaveBeenCalled();
    second();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it.each(["start", "pause"])("a late %s cannot arm idle shutdown for a new owner", async phase => {
    const start = handlers.get("VAD_START_REQUEST")!;
    const disconnect = lease();
    let finish!: () => void;
    if (phase === "pause") {
      await start({ ownerId: "first" }, 1);
      fakeVad.pause.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    } else {
      micVadNew.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(fakeVad); }));
    }
    const pending = phase === "pause" ? stopVAD(1) : start({ ownerId: "first" }, 1);
    await vi.waitFor(() => expect(finish).toBeDefined());
    disconnect();
    lease();
    expect((await start({ ownerId: "second" }, 2)).success).toBe(true);
    finish();
    await pending;
    expect(coordinator.usageCounter.vad).toBe(1);
    expect(coordinator.autoShutdownTimer).toBeNull();
    await stopVAD(2);
    expect(coordinator.usageCounter.vad).toBe(0);
    expect(coordinator.autoShutdownTimer).not.toBeNull();
  });

  it("keeps a single active usage count across a live handoff", async () => {
    const start = handlers.get("VAD_START_REQUEST")!;
    lease();
    await start({ ownerId: "one" }, 1);
    lease();
    await start({ ownerId: "two" }, 2);
    expect(coordinator.usageCounter.vad).toBe(1);
    await stopVAD(2);
    expect(coordinator.usageCounter.vad).toBe(0);
  });

  it("isolates speech when a new page in the same tab takes over a live mic", async () => {
    lease();
    const start = handlers.get("VAD_START_REQUEST")!;
    await start({ ownerId: "previous", messageId: "original" }, 1);
    const previous = lastOptions();
    previous.onFrameProcessed({ isSpeech: 0.9, notSpeech: 0.1 });
    previous.onSpeechStart();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "VAD_SPEECH_START", requestMessageId: "original" }),
    );
    lease();
    await start({ ownerId: "replacement" }, 1);
    previous.onSpeechEnd(new Float32Array([0.75]));
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "VAD_SPEECH_END" }),
    );
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(micVadNew).toHaveBeenCalledTimes(2);
  });

  it("does not keep a track that is granted after its worker dies", async () => {
    const disconnect = lease();
    let grant!: () => void;
    getUserMedia.mockImplementationOnce(() => new Promise(resolve => {
      grant = () => resolve({ getTracks: () => [track] });
    }));
    const pending = handlers.get("VAD_INITIALIZE_REQUEST")!({ ownerId: "owner" }, 1);
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
    disconnect();
    grant();
    expect((await pending).success).toBe(false);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(micVadNew).not.toHaveBeenCalled();
  });

  it("never opens the mic until the requesting tab is confirmed", async () => {
    const disconnect = lease();
    const port = chrome.runtime.connect();
    vi.mocked(port.postMessage).mockImplementation(() => {});
    const pending = handlers.get("VAD_INITIALIZE_REQUEST")!({ ownerId: "owner" }, 1);
    expect(port.postMessage).toHaveBeenCalledWith({ tabId: 1, ownerId: "owner" });
    disconnect();
    expect((await pending).success).toBe(false);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("releases a warming graph immediately and never reuses it on a retry", async () => {
    const disconnect = lease();
    let finish!: () => void;
    micVadNew.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(fakeVad);
    }));
    const pending = handlers.get("VAD_INITIALIZE_REQUEST")!({ ownerId: "owner" }, 1);
    await vi.waitFor(() => expect(micVadNew).toHaveBeenCalledOnce());
    disconnect();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(contexts[0].close).toHaveBeenCalledOnce();
    finish();
    expect((await pending).success).toBe(false);
    expect(fakeVad.destroy).toHaveBeenCalledOnce();
    lease();
    expect((await handlers.get("VAD_START_REQUEST")!({ ownerId: "retry" }, 1)).success).toBe(true);
    expect(micVadNew).toHaveBeenCalledTimes(2);
  });

  it("releases a displaced warming mic without waiting on the new tab's permission", async () => {
    lease();
    let finish!: () => void;
    micVadNew.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(fakeVad);
    }));
    const init = handlers.get("VAD_INITIALIZE_REQUEST")!;
    const pending = init({ ownerId: "first" }, 1);
    await vi.waitFor(() => expect(micVadNew).toHaveBeenCalledOnce());
    lease();
    getUserMedia.mockRejectedValueOnce(new Error("second acquisition failed"));
    expect((await init({ ownerId: "second" }, 2)).success).toBe(false);
    finish();
    expect((await pending).success).toBe(false);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(contexts[0].close).toHaveBeenCalledOnce();
  });

  it("opens the mic (vad-web's constraints) and an AudioContext, and hands both to MicVAD", async () => {
    await startVAD(1);

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia.mock.calls[0][0]).toEqual({
      audio: { channelCount: 1, echoCancellation: true, autoGainControl: true, noiseSuppression: true },
    });
    const opts = lastOptions();
    expect(opts.startOnLoad).toBe(false);
    expect(opts.audioContext).toBe(contexts[0]);
    const stream = await opts.getStream();
    expect(await opts.resumeStream(stream)).toBe(stream);
  });

  it("builds the audio graph at initialize: start→pause before the real start", async () => {
    await startVAD(1);

    const calls = [...fakeVad.start.mock.invocationCallOrder.map((n) => [n, "start"]),
      ...fakeVad.pause.mock.invocationCallOrder.map((n) => [n, "pause"])]
      .sort((a, b) => (a[0] as number) - (b[0] as number))
      .map((c) => c[1]);
    expect(calls).toEqual(["start", "pause", "start"]);
  });

  it("keeps the mic open across pause/resume and releases mic + context only on destroy", async () => {
    await startVAD(1);
    const opts = lastOptions();

    await opts.pauseStream(await opts.getStream());
    await stopVAD(1);
    expect(track.stop).not.toHaveBeenCalled();
    expect(contexts[0].close).not.toHaveBeenCalled();

    destroyVAD(1);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    expect(fakeVad.destroy).toHaveBeenCalledTimes(1);
  });

  it("reports a failure to build the audio graph at initialize, and releases everything", async () => {
    fakeVad.start.mockRejectedValueOnce(new Error("worklet blocked"));

    const result = await startVAD(1);

    expect(result).toMatchObject({ success: false, error: "worklet blocked" });
    expect(fakeVad.destroy).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
  });

  it("drops an instance whose start failed, so the next start builds a fresh one", async () => {
    fakeVad.start
      .mockResolvedValueOnce(undefined) // warm-up start
      .mockRejectedValueOnce(new Error("start failed")); // the real start

    expect((await startVAD(1)).success).toBe(false);
    expect(track.stop).toHaveBeenCalledTimes(1);

    expect((await startVAD(1)).success).toBe(true);
    expect(micVadNew).toHaveBeenCalledTimes(2);
  });

  it("releases the mic if the model fails to load", async () => {
    micVadNew.mockRejectedValueOnce(new Error("model failed to load"));

    const result = await startVAD(1);

    expect(result.success).toBe(false);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
  });

  it("builds a re-created VAD with the preset carried on START, and falls back to balanced", async () => {
    await startVAD(1, { preset: "highSensitivity" });
    expect(lastOptions()).toMatchObject(VAD_CONFIGS.highSensitivity);

    destroyVAD(1);
    await startVAD(1);
    expect(lastOptions()).toMatchObject(VAD_CONFIGS.balanced);
  });
});
