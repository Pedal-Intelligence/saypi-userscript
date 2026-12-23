import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Capture every VADStatusIndicator the client constructs so we can assert on it.
const { indicatorInstances } = vi.hoisted(() => ({ indicatorInstances: [] as any[] }));

vi.mock("../../src/LoggingModule", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/i18n", () => ({
  // Echo the message key back so assertions can match on it.
  default: (key: string) => key,
}));
vi.mock("../../src/offscreen/media_coordinator", () => ({
  sanitizeMessageForLogs: (m: any) => m,
}));
vi.mock("../../src/ui/VADStatusIndicator", () => ({
  VADStatusIndicator: class {
    updateStatus = vi.fn();
    hide = vi.fn();
    show = vi.fn();
    destroy = vi.fn();
    constructor() {
      indicatorInstances.push(this);
    }
  },
}));

import { OffscreenVADClient } from "../../src/vad/OffscreenVADClient";
import { subscribeFocusLevel } from "../../src/vad/focusLevel";

const DISCONNECT_ERROR = ["vadStatusError", "vadDetailVADServiceDisconnected"];

describe("OffscreenVADClient port disconnect", () => {
  let ports: any[];

  beforeEach(() => {
    ports = [];
    indicatorInstances.length = 0;
    (global as any).chrome = {
      runtime: {
        connect: vi.fn(() => {
          const port = {
            onMessage: { addListener: vi.fn() },
            onDisconnect: { addListener: vi.fn() },
            postMessage: vi.fn(),
            disconnect: vi.fn(),
          };
          ports.push(port);
          return port;
        }),
      },
    };
  });

  afterEach(() => {
    vi.clearAllMocks();
    delete (global as any).chrome;
  });

  const triggerDisconnect = (portIndex = 0) => {
    const listener = ports[portIndex].onDisconnect.addListener.mock.calls[0][0];
    listener();
  };

  it("signals active port loss once and ignores a replaced port after retry", async () => {
    const client = new OffscreenVADClient();
    const lost = vi.fn();
    client.on("onInputLost", lost);
    const start = client.start();
    triggerDisconnect();
    expect(lost).toHaveBeenCalledExactlyOnceWith();
    await expect(start).resolves.toMatchObject({ success: false });
    void client.initialize();
    void client.start();
    triggerDisconnect(0);
    expect(lost).toHaveBeenCalledTimes(1);
    triggerDisconnect(1);
    expect(lost).toHaveBeenCalledTimes(2);
  });

  it.each(["stop", "destroy", "preempt"])("does not report port loss after %s", action => {
    const client = new OffscreenVADClient();
    const lost = vi.fn();
    client.on("onInputLost", lost);
    void client.start();
    if (action === "stop") void client.stop();
    else if (action === "destroy") client.destroy();
    else ports[0].onMessage.addListener.mock.calls[0][0]({ origin: "offscreen-document", type: "VAD_PREEMPTED" });
    triggerDisconnect();
    expect(lost).not.toHaveBeenCalled();
  });

  it("does not let a previous start failure or old track end kill a new start on the same port", async () => {
    const client = new OffscreenVADClient();
    const lost = vi.fn();
    client.on("onInputLost", lost);
    const port = ports[0];
    const receive = (message: object) =>
      port.onMessage.addListener.mock.calls[0][0]({ origin: "offscreen-document", ...message });
    void client.start();
    const first = port.postMessage.mock.calls[0][0].messageId;
    void client.stop();
    const second = client.start();
    const current = port.postMessage.mock.calls[2][0].messageId;
    expect(first).toBeTruthy();
    expect(current).not.toBe(first);
    receive({ type: "OFFSCREEN_VAD_START_REQUEST_ERROR", requestMessageId: first, payload: { error: "late" } });
    receive({ type: "VAD_INPUT_LOST", requestMessageId: first });
    receive({ type: "OFFSCREEN_VAD_START_REQUEST_RESPONSE", requestMessageId: current, payload: { success: true } });
    await expect(second).resolves.toMatchObject({ success: true });
    expect(lost).not.toHaveBeenCalled();
    receive({ type: "VAD_INPUT_LOST", requestMessageId: current });
    triggerDisconnect();
    expect(lost).toHaveBeenCalledExactlyOnceWith();
  });

  it("rejects speech in transit from a previous call or document even on the current port", () => {
    const client = new OffscreenVADClient();
    const start = vi.fn(), end = vi.fn(), misfire = vi.fn();
    client.on("onSpeechStart", start);
    client.on("onSpeechEnd", end);
    client.on("onVADMisfire", misfire);
    const port = ports[0];
    const receive = (requestMessageId?: string) => {
      for (const type of ["VAD_SPEECH_START", "VAD_SPEECH_END", "VAD_MISFIRE"]) {
        port.onMessage.addListener.mock.calls[0][0]({
          origin: "offscreen-document", type, requestMessageId, duration: 100, audioData: [0.1],
        });
      }
    };
    void client.start();
    const first = port.postMessage.mock.calls[0][0].messageId;
    void client.stop();
    receive(first);
    void client.start();
    receive(first);
    receive();
    for (const cb of [start, end, misfire]) expect(cb).not.toHaveBeenCalled();
    receive(port.postMessage.mock.calls[2][0].messageId);
    for (const cb of [start, end, misfire]) expect(cb).toHaveBeenCalledTimes(1);
  });

  it("settles a start whose port cannot post its request", async () => {
    const client = new OffscreenVADClient();
    ports[0].postMessage.mockImplementationOnce(() => { throw new Error("disconnected"); });
    await expect(client.start()).resolves.toMatchObject({ success: false });
  }, 500);

  it("ignores an older initialization response forwarded to a retry in the same tab", async () => {
    const client = new OffscreenVADClient();
    void client.initialize();
    const previous = ports[0].postMessage.mock.calls[0][0].messageId;
    triggerDisconnect();
    const retry = client.initialize();
    const current = ports[1].postMessage.mock.calls[0][0].messageId;
    const respond = (requestMessageId: string, success: boolean) =>
      ports[1].onMessage.addListener.mock.calls[0][0]({
        origin: "offscreen-document", type: "OFFSCREEN_VAD_INITIALIZE_REQUEST_RESPONSE",
        requestMessageId, payload: { success },
      });
    respond(previous, false);
    respond(current, true);
    await expect(retry).resolves.toMatchObject({ success: true });
    expect(current).toBeTruthy();
    expect(current).not.toBe(previous);
  });

  it("settles interrupted initialization so a new activation can retry", async () => {
    const client = new OffscreenVADClient();
    const settled = vi.fn();
    void client.initialize().then(settled);
    triggerDisconnect();
    await Promise.resolve();
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    const retry = client.initialize();
    ports[1].onMessage.addListener.mock.calls[0][0]({
      origin: "offscreen-document", type: "OFFSCREEN_VAD_INITIALIZE_REQUEST_RESPONSE",
      payload: { success: true, mode: "offscreen" },
    });
    await expect(retry).resolves.toMatchObject({ success: true });
  });

  it("requests Focus levels only for the active session and keeps legacy frames separate", async () => {
    const level = vi.fn();
    const unsubscribe = subscribeFocusLevel(level);
    expect(ports).toHaveLength(0);
    const client = new OffscreenVADClient();
    const frames = vi.fn();
    client.on("onFrameProcessed", frames);
    const port = ports[0];
    const receive = (message: object) =>
      port.onMessage.addListener.mock.calls[0][0]({ origin: "offscreen-document", ...message });
    const start = () => {
      const result = client.start();
      receive({ type: "OFFSCREEN_VAD_START_REQUEST_RESPONSE", payload: { success: true } });
      return result;
    };
    const toggles = () => port.postMessage.mock.calls
      .map(([message]: any[]) => message).filter((m: any) => m.type === "VAD_SET_FOCUS_LEVEL");
    const sample = { type: "VAD_FRAME_PROCESSED", focusLevel: 0.7 };
    expect(toggles()).toHaveLength(0);
    await start();
    const second = subscribeFocusLevel(vi.fn());
    second();
    expect(toggles()).toEqual([{ type: "VAD_SET_FOCUS_LEVEL", enabled: true }]);
    receive(sample);
    expect(level).toHaveBeenCalledWith(0.7);
    for (const invalid of [-1, 2, NaN, Infinity, "0.5"]) receive({ ...sample, focusLevel: invalid });
    expect(level).toHaveBeenCalledTimes(1);
    expect(frames).not.toHaveBeenCalled();
    const probabilities = { isSpeech: 0.8, notSpeech: 0.2 };
    receive({ type: "VAD_FRAME_PROCESSED", probabilities });
    expect(frames).toHaveBeenCalledWith(probabilities);
    unsubscribe();
    unsubscribe();
    expect(toggles().map((m: any) => m.enabled)).toEqual([true, false]);

    const again = subscribeFocusLevel(level);
    receive({ type: "VAD_PREEMPTED" });
    receive(sample);
    expect(level).toHaveBeenCalledTimes(1);
    await start();
    triggerDisconnect();
    receive(sample);
    again();
    expect(level).toHaveBeenCalledTimes(1);
    expect(toggles().map((m: any) => m.enabled)).toEqual([true, false, true, true]);
  });

  it("keeps a successful microphone start even if the visual port request throws", async () => {
    const client = new OffscreenVADClient();
    const error = vi.fn();
    client.on("onError", error);
    const unsubscribe = subscribeFocusLevel(vi.fn());
    const started = client.start();
    ports[0].postMessage.mockImplementationOnce(() => { throw new Error("disconnected"); });
    ports[0].onMessage.addListener.mock.calls[0][0]({
      type: "OFFSCREEN_VAD_START_REQUEST_RESPONSE", origin: "offscreen-document",
      payload: { success: true },
    });
    await expect(started).resolves.toMatchObject({ success: true });
    expect(error).not.toHaveBeenCalled();
    client.destroy();
    unsubscribe();
  });

  it("renews level updates during a long subscription but stops on unsubscribe", async () => {
    const unsubscribe = subscribeFocusLevel(vi.fn());
    const client = new OffscreenVADClient();
    const port = ports[0];
    const receive = port.onMessage.addListener.mock.calls[0][0];
    const started = client.start();
    receive({ type: "OFFSCREEN_VAD_START_REQUEST_RESPONSE", origin: "offscreen-document", payload: { success: true } });
    await started;
    const sample = { type: "VAD_FRAME_PROCESSED", origin: "offscreen-document", focusLevel: 0.3 };
    for (let i = 0; i < 30; i++) receive(sample);
    unsubscribe();
    for (let i = 0; i < 30; i++) receive(sample);
    expect(port.postMessage.mock.calls.slice(1).map(([m]: any[]) => m.enabled)).toEqual([true, true, false]);
    client.destroy();
  });

  it("does NOT surface a 'try reloading' error when the idle port is recycled (no active call)", () => {
    new OffscreenVADClient();
    const indicator = indicatorInstances[0];

    // The MV3 service worker / offscreen document is recycled while no call is
    // active. Recovery is automatic on the next initialize(), so the user must
    // not be told to reload.
    triggerDisconnect();

    expect(indicator.updateStatus).not.toHaveBeenCalledWith(...DISCONNECT_ERROR);
    expect(indicator.hide).toHaveBeenCalled();
  });

  it("DOES surface the error when the port disconnects during an active VAD session", () => {
    const client = new OffscreenVADClient();
    const indicator = indicatorInstances[0];

    client.start(); // user is in a call → session is active
    triggerDisconnect();

    expect(indicator.updateStatus).toHaveBeenCalledWith(...DISCONNECT_ERROR);
  });

  it("treats a disconnect after stop() as idle (quiet), not an error", () => {
    const client = new OffscreenVADClient();
    const indicator = indicatorInstances[0];

    client.start();
    client.stop(); // call ended → session no longer active
    indicator.updateStatus.mockClear();
    triggerDisconnect();

    expect(indicator.updateStatus).not.toHaveBeenCalledWith(...DISCONNECT_ERROR);
  });

  it("treats a disconnect after a FAILED start() as idle (quiet), not an error", () => {
    const client = new OffscreenVADClient();
    const indicator = indicatorInstances[0];

    client.start(); // optimistically marks the session active...
    // ...but the offscreen reports the start failed, so it isn't really active.
    const onMessage = ports[0].onMessage.addListener.mock.calls[0][0];
    onMessage({
      origin: "offscreen-document",
      type: "OFFSCREEN_VAD_START_REQUEST_RESPONSE",
      payload: { success: false, error: "mic denied" },
    });
    indicator.updateStatus.mockClear();
    triggerDisconnect();

    expect(indicator.updateStatus).not.toHaveBeenCalledWith(...DISCONNECT_ERROR);
  });

  it("treats a disconnect after destroy() as idle (quiet), not an error", () => {
    const client = new OffscreenVADClient();
    const indicator = indicatorInstances[0];

    client.start();
    client.destroy(); // session torn down
    indicator.updateStatus.mockClear();
    triggerDisconnect();

    expect(indicator.updateStatus).not.toHaveBeenCalledWith(...DISCONNECT_ERROR);
  });

  it("self-heals: initialize() re-establishes the port after a disconnect", () => {
    const client = new OffscreenVADClient();
    expect((global as any).chrome.runtime.connect).toHaveBeenCalledTimes(1);

    triggerDisconnect();
    client.initialize();

    expect((global as any).chrome.runtime.connect).toHaveBeenCalledTimes(2);
  });
});
