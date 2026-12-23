import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * #420 — The offscreen VAD handler now runs the admission gate at the cheapest
 * possible point: BEFORE serialising the audio across the offscreen→content IPC.
 *
 *  - A confident segment is forwarded as VAD_SPEECH_END carrying the new per-segment
 *    stats (peakSpeechProb / meanSpeechProb / speechFrameCount), so downstream
 *    observers and future calibration can see them.
 *  - A low-confidence segment (one that opened but never cleared the preset's own
 *    speech bar plus the gate margin) is dropped as VAD_MISFIRE — the audio array is
 *    never even sent, which is the whole point of gating here rather than server-side.
 *
 * These tests start the VAD without a preset, so it runs the `balanced` fallback (#655):
 * bar 0.4, gate floor 0.45.
 */

const { sendMessage, micVadNew, handlers } = vi.hoisted(() => {
  // The VAD clients open the mic themselves (micStreamLifecycle); JSDOM has no getUserMedia.
  Object.defineProperty(globalThis.navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [] })) },
  });
  // ...and no AudioContext; the clients create one per VAD (micStreamLifecycle).
  (globalThis as any).AudioContext = class { close = async () => {}; };
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  (globalThis as any).chrome = {
    runtime: {
      getURL: (p: string) => `chrome-extension://test/${p}`,
      sendMessage,
    },
  };
  const fakeVad = {
    listening: false,
    start() { this.listening = true; },
    pause() { this.listening = false; },
    destroy: vi.fn(),
  };
  return {
    handlers: new Map<string, (message: { enabled: boolean }, tab: number) => void>(),
    fakeVad,
    sendMessage,
    micVadNew: vi.fn(async (_opts?: any) => fakeVad),
  };
});

vi.mock("@ricky0123/vad-web/dist/real-time-vad.js", () => ({ MicVAD: { new: micVadNew } }));
vi.mock("../../src/LoggingModule.js", () => ({
  logger: { log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), reportError: vi.fn() },
}));
vi.mock("../../src/offscreen/media_coordinator", () => ({
  incrementUsage: vi.fn(),
  decrementUsage: vi.fn(),
  resetUsageCounter: vi.fn(),
  registerMessageHandler: handlers.set.bind(handlers),
}));

import { startVAD, stopVAD, destroyVAD } from "../../src/offscreen/vad_handler";

/** Capture the callbacks vad_handler handed to MicVAD.new for the current instance. */
function activeCallbacks(): {
  onSpeechStart: () => void;
  onSpeechEnd: (audio: Float32Array) => void;
  onVADMisfire: () => void;
  onFrameProcessed: (p: { isSpeech: number; notSpeech: number }, samples?: Float32Array) => void;
} {
  const opts = micVadNew.mock.calls.at(-1)![0] as any;
  return opts;
}

const frame = (isSpeech: number) => ({ isSpeech, notSpeech: 1 - isSpeech });

function messagesOfType(type: string) {
  return sendMessage.mock.calls.map((c) => c[0]).filter((m) => m.type === type);
}

describe("#685 offscreen Focus microphone levels", () => {
  const request = (tab: number, enabled: boolean) =>
    handlers.get("VAD_SET_FOCUS_LEVEL")?.({ enabled }, tab);
  const levels = () => messagesOfType("VAD_FRAME_PROCESSED").filter(m => "focusLevel" in m);
  const step = () => {
    activeCallbacks().onFrameProcessed(frame(0.9), new Float32Array([0.1, -0.1]));
    vi.advanceTimersByTime(96);
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    destroyVAD();
    await startVAD(1);
    sendMessage.mockClear();
  });
  afterEach(() => {
    destroyVAD();
    vi.useRealTimers();
  });

  it("only sends a scalar to the requesting owner and drops a displaced tab's subscription", async () => {
    step();
    request(2, true);
    step();
    expect(levels()).toHaveLength(0);
    request(1, true);
    step();
    expect(levels()).toEqual([{
      type: "VAD_FRAME_PROCESSED", targetTabId: 1, origin: "offscreen-document",
      focusLevel: expect.any(Number),
    }]);
    await startVAD(2);
    request(1, true);
    step();
    expect(levels()).toHaveLength(1);
    request(2, true);
    request(1, false);
    await stopVAD(1);
    step();
    expect(levels().map(m => m.targetTabId)).toEqual([1, 2]);
    request(2, false);
    step();
    request(2, true);
    await stopVAD(2);
    request(2, true);
    step();
    await startVAD(2);
    step();
    expect(levels()).toHaveLength(2);
  });

  it("preserves admission and speech events if the optional visual message fails", async () => {
    request(1, true);
    sendMessage.mockRejectedValueOnce(new Error("recipient disconnected"));
    step();
    await Promise.resolve();
    const callbacks = activeCallbacks();
    callbacks.onSpeechStart();
    callbacks.onFrameProcessed(frame(0.8), new Float32Array([0.2]));
    callbacks.onSpeechEnd(new Float32Array([0.1, -0.1]));
    expect(levels()).toHaveLength(1);
    expect(messagesOfType("VAD_SPEECH_END")).toEqual([
      expect.objectContaining({ peakSpeechProb: 0.9, speechFrameCount: 2 }),
    ]);
  });

  it("limits sends to a lost tab and ignores its late rejection after takeover", async () => {
    let reject!: () => void;
    sendMessage.mockReturnValueOnce(new Promise((_, fail) => { reject = () => fail(new Error("lost tab")); }));
    request(1, true);
    step();
    await startVAD(2);
    request(2, true);
    reject();
    await Promise.resolve();
    // A vanished tab can leave a live background worker and no port to receive levels.
    for (let i = 0; i < 50; i++) step();
    expect(levels().filter(m => m.targetTabId === 2)).toHaveLength(32);
    expect(levels().filter(m => m.targetTabId === 1)).toHaveLength(1);
  });
});

describe("#420 vad_handler admission gate", () => {
  beforeEach(async () => {
    destroyVAD(); // clear any instance from a prior test
    sendMessage.mockClear();
    micVadNew.mockClear();
    await startVAD(1);
    sendMessage.mockClear(); // drop start-time chatter; keep only the segment events
  });

  it("forwards a confident segment as VAD_SPEECH_END with per-segment stats", () => {
    const cb = activeCallbacks();
    cb.onFrameProcessed(frame(0.8)); // triggering frame
    cb.onSpeechStart();
    cb.onFrameProcessed(frame(0.95));
    cb.onFrameProcessed(frame(0.2)); // redemption-tail frame
    cb.onSpeechEnd(new Float32Array([0.1, -0.1, 0.2]));

    const speechEnds = messagesOfType("VAD_SPEECH_END");
    expect(speechEnds).toHaveLength(1);
    const msg = speechEnds[0];
    expect(msg.peakSpeechProb).toBeCloseTo(0.95, 5);
    expect(msg.speechFrameCount).toBe(2); // 0.8 + 0.95 clear the 0.4 bar; 0.2 does not
    expect(msg.meanSpeechProb).toBeCloseTo((0.8 + 0.95 + 0.2) / 3, 5);
    // No misfire for a real utterance.
    expect(messagesOfType("VAD_MISFIRE")).toHaveLength(0);
  });

  it("discards the previous tab's buffered speech and late callbacks on takeover", async () => {
    const first = activeCallbacks();
    first.onFrameProcessed(frame(0.9));
    first.onSpeechStart();
    await startVAD(2);
    first.onSpeechEnd(new Float32Array([0.75]));
    expect(messagesOfType("VAD_SPEECH_END")).toHaveLength(0);
    expect(messagesOfType("VAD_MISFIRE")).toHaveLength(0);

    const second = activeCallbacks();
    second.onFrameProcessed(frame(0.95));
    second.onSpeechStart();
    first.onVADMisfire();
    second.onSpeechEnd(new Float32Array([0.25]));
    expect(messagesOfType("VAD_SPEECH_END")).toEqual([
      expect.objectContaining({ targetTabId: 2, audioData: [0.25], speechFrameCount: 1 }),
    ]);
    expect(messagesOfType("VAD_MISFIRE")).toHaveLength(0);
  });

  it("drops a low-confidence segment as VAD_MISFIRE without ever sending the audio", () => {
    const cb = activeCallbacks();
    // A segment that opened at the 0.4 bar but only ever reached 0.43 (< floor 0.45).
    cb.onFrameProcessed(frame(0.41));
    cb.onSpeechStart();
    cb.onFrameProcessed(frame(0.43));
    cb.onFrameProcessed(frame(0.1));
    cb.onSpeechEnd(new Float32Array([0.1, -0.1, 0.2]));

    expect(messagesOfType("VAD_SPEECH_END")).toHaveLength(0); // audio never serialised
    const misfires = messagesOfType("VAD_MISFIRE");
    expect(misfires).toHaveLength(1);
    expect(misfires[0].reason).toMatch(/admission-gate/);
  });
});
