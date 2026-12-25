import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * #420 — The in-page VAD client (Firefox / mobile, no offscreen document) runs the
 * same admission gate as the offscreen handler, via the shared SegmentStatsTracker +
 * admitSegment. Confident segments forward their stats through onSpeechEnd; segments
 * that never clear the speech bar are dropped as a misfire (never uploaded).
 *
 * This is also the first unit coverage of OnscreenVADClient — it drives the callbacks
 * OnscreenVADClient hands to MicVAD.new directly.
 */

const { fakeVad, micVadNew } = vi.hoisted(() => {
  // The VAD clients open the mic themselves (micStreamLifecycle); JSDOM has no getUserMedia.
  Object.defineProperty(globalThis.navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [] })) },
  });
  // ...and no AudioContext; the clients create one per VAD (micStreamLifecycle).
  (globalThis as any).AudioContext = class { close = async () => {}; };
  const fakeVad = { start: vi.fn(), pause: vi.fn(), destroy: vi.fn() };
  return { fakeVad, micVadNew: vi.fn(async (_opts?: any) => fakeVad) };
});

vi.mock("@ricky0123/vad-web/dist/real-time-vad.js", () => ({ MicVAD: { new: micVadNew } }));
vi.mock("../../src/LoggingModule", () => ({
  logger: { log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), reportError: vi.fn() },
}));
vi.mock("../../src/i18n", () => ({ default: (key: string) => key }));
const { indicatorInstances } = vi.hoisted(() => ({ indicatorInstances: [] as any[] }));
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
const { browser } = vi.hoisted(() => ({ browser: { firefox: false } }));
vi.mock("../../src/UserAgentModule", () => ({
  getBrowserInfo: () => ({ name: browser.firefox ? "Firefox" : "Chrome", isMobile: false }),
  isFirefox: () => browser.firefox,
  isSafari: () => false,
}));
vi.mock("../../src/chatbots/ChatbotIdentifier", () => ({
  ChatbotIdentifier: { identifyChatbot: () => "pi", isInDictationMode: () => false },
}));

import { OnscreenVADClient } from "../../src/vad/OnscreenVADClient";
import { subscribeFocusLevel } from "../../src/vad/focusLevel";

const lastOptions = () => micVadNew.mock.calls.at(-1)![0] as any;
const frame = (isSpeech: number) => ({ isSpeech, notSpeech: 1 - isSpeech });

describe("#420 OnscreenVADClient admission gate + stat forwarding", () => {
  beforeEach(() => {
    (global as any).chrome = {
      runtime: { getURL: (p: string) => `chrome-extension://test/${p}` },
    };
    micVadNew.mockClear();
    fakeVad.start.mockClear();
    indicatorInstances.length = 0;
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    delete (global as any).chrome;
  });

  it("reports a device ending once, even after a pause and resume, and detaches on release", async () => {
    const client = new OnscreenVADClient();
    const track = Object.assign(new window.EventTarget(), { kind: "audio", readyState: "live", stop: vi.fn() });
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({ getTracks: () => [track] } as unknown as MediaStream);
    const lost = vi.fn();
    client.on("onInputLost", lost);
    await client.initialize();
    await client.start();
    await client.stop();
    track.dispatchEvent(new Event("ended"));
    expect(lost).not.toHaveBeenCalled();
    await client.start();
    track.dispatchEvent(new Event("mute"));
    expect(lost).not.toHaveBeenCalled();
    track.dispatchEvent(new Event("ended"));
    track.dispatchEvent(new Event("ended"));
    expect(lost).toHaveBeenCalledExactlyOnceWith();
    client.destroy();
    await client.initialize();
    await client.start();
    track.dispatchEvent(new Event("ended"));
    expect(lost).toHaveBeenCalledTimes(1);
    client.destroy();
  });

  it("fails a resume when the paused track has actually ended", async () => {
    const client = new OnscreenVADClient();
    const track = Object.assign(new window.EventTarget(), { kind: "audio", readyState: "live", stop: vi.fn() });
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({ getTracks: () => [track] } as unknown as MediaStream);
    await client.initialize();
    await client.start();
    await client.stop();
    track.readyState = "ended";
    expect((await client.start()).success).toBe(false);
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("a rejected start from an abandoned recording cannot destroy the next one", async () => {
    const client = new OnscreenVADClient();
    await client.initialize();
    let fail!: (error: Error) => void;
    fakeVad.start.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const previous = client.start();
    client.destroy();
    await client.initialize();
    await client.start();
    fakeVad.destroy.mockClear();
    fail(new Error("late rejection"));
    await previous;
    expect(fakeVad.destroy).not.toHaveBeenCalled();
    client.destroy();
  });

  it("resumes processing after a stop and start in the same turn", async () => {
    const client = new OnscreenVADClient();
    await client.initialize();
    await client.start();
    // MicVAD.pause() finishes pausing the processor *after* awaiting
    // pauseStream(), while start() resumes the processor synchronously.
    let processing = true;
    fakeVad.pause.mockImplementationOnce(async () => {
      await Promise.resolve();
      processing = false;
    });
    fakeVad.start.mockImplementationOnce(async () => { processing = true; });
    const results = await Promise.all([client.stop(), client.start()]);
    expect(results.every(result => result.success)).toBe(true);
    expect(processing).toBe(true);
    client.destroy();
  });

  it("disconnects the new source if a stop arrives while the detector is connecting", async () => {
    const client = new OnscreenVADClient();
    await client.initialize();
    const connected = new Set<number>();
    let source = 0;
    // Mirroring MicVAD, start publishes the source after awaiting resumeStream.
    // pause captures the source to disconnect at the time pause is called.
    fakeVad.start.mockImplementationOnce(async () => {
      await Promise.resolve();
      connected.add(++source);
    });
    fakeVad.pause.mockImplementationOnce(async () => {
      const current = source;
      await Promise.resolve();
      connected.delete(current);
    });
    const [started, stopped] = await Promise.all([client.start(), client.stop()]);
    expect(started.success).toBe(false);
    expect(stopped.success).toBe(true);
    expect(connected.size).toBe(0);
    client.destroy();
  });

  it("pauses a detector that began listening before start settled", async () => {
    const client = new OnscreenVADClient();
    await client.initialize();
    fakeVad.pause.mockClear();
    let finish!: () => void;
    fakeVad.start.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const starting = client.start();
    const stopping = client.stop();
    finish();
    expect((await starting).success).toBe(false);
    expect((await stopping).success).toBe(true);
    expect(fakeVad.pause).toHaveBeenCalledOnce();
    client.destroy();
  });

  it("cannot pause a new recording when an abandoned start succeeds", async () => {
    const client = new OnscreenVADClient();
    await client.initialize();
    let finish!: () => void;
    fakeVad.start.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    fakeVad.pause.mockClear();
    const starting = client.start();
    const stopping = client.stop();
    const restarting = client.start();
    finish();
    expect((await starting).success).toBe(false);
    expect((await stopping).success).toBe(true);
    expect((await restarting).success).toBe(true);
    expect(fakeVad.pause).toHaveBeenCalledOnce();
    expect(fakeVad.pause.mock.invocationCallOrder[0]).toBeLessThan(fakeVad.start.mock.invocationCallOrder.at(-1)!);
    client.destroy();
  });

  it("ignores speech from a paused or replaced detector and accepts fresh speech", async () => {
    vi.useFakeTimers();
    const client = new OnscreenVADClient();
    const sent = vi.fn();
    const misfire = vi.fn();
    const heard = vi.fn();
    const level = vi.fn();
    client.on("onSpeechEnd", sent);
    client.on("onVADMisfire", misfire);
    client.on("onSpeechStart", heard);
    client.on("onFrameProcessed", level);
    await client.initialize();
    await client.start();
    const old = lastOptions();
    old.onFrameProcessed(frame(0.9));
    await client.stop();
    old.onSpeechStart();
    old.onVADMisfire();
    client.destroy();
    await client.initialize();
    await client.start();
    vi.advanceTimersByTime(110);
    expect(level).not.toHaveBeenCalled();
    old.onFrameProcessed(frame(0.9));
    old.onSpeechStart();
    old.onSpeechEnd(new Float32Array([0.75]));
    expect(heard).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(misfire).not.toHaveBeenCalled();
    const current = lastOptions();
    current.onFrameProcessed(frame(0.9));
    current.onSpeechStart();
    current.onSpeechEnd(new Float32Array([0.25]));
    expect(heard).toHaveBeenCalledOnce();
    expect(sent).toHaveBeenCalledOnce();
    expect(new Float32Array(sent.mock.calls[0][0].audioBuffer)[0]).toBe(0.25);
    client.destroy();
  });

  it("meters only subscribed, running frames while leaving speech probabilities untouched", async () => {
    vi.useFakeTimers();
    const client = new OnscreenVADClient();
    await client.initialize();
    const probabilities = vi.fn();
    client.on("onFrameProcessed", probabilities);
    const cb = lastOptions();
    const level = vi.fn();
    const stop = subscribeFocusLevel(level);
    const stopBroken = subscribeFocusLevel(() => { throw new Error("visual detached"); });
    const samples = new Float32Array([0.1, -0.1]);
    cb.onFrameProcessed(frame(0.8), samples); // warm-up
    expect(level).not.toHaveBeenCalled();
    await client.start();
    for (let i = 0; i < 30; i++) {
      cb.onFrameProcessed(frame(0.8), samples);
      vi.advanceTimersByTime(32);
    }
    expect(level).toHaveBeenCalledTimes(10);
    expect(level.mock.calls[0][0]).toBeGreaterThan(0);
    expect(level.mock.calls[0][0]).toBeLessThan(1);
    expect(probabilities).not.toHaveBeenCalled();
    cb.onFrameProcessed(frame(0.9), new Float32Array([0]));
    expect(level).toHaveBeenLastCalledWith(0);
    vi.advanceTimersByTime(100);
    expect(probabilities).toHaveBeenCalledExactlyOnceWith(frame(0.9));
    cb.onFrameProcessed(frame(0.9), new Float32Array([1]));
    expect(level).toHaveBeenLastCalledWith(1);
    await client.stop();
    vi.advanceTimersByTime(100);
    cb.onFrameProcessed(frame(0.9), samples);
    expect(level).toHaveBeenCalledTimes(12);
    stop();
    stopBroken();
    await client.start();
    const neverRead = { get length() { throw new Error("unexpected RMS"); } };
    cb.onFrameProcessed(frame(0.9), neverRead);
    expect(level).toHaveBeenCalledTimes(12);
    client.destroy();
  });

  it("forwards peak/mean/speechFrameCount on a confident segment", async () => {
    const client = new OnscreenVADClient();
    await client.initialize({ preset: "balanced" });
    await client.start();
    const opts = lastOptions();
    const onSpeechEnd = vi.fn();
    const onVADMisfire = vi.fn();
    client.on("onSpeechEnd", onSpeechEnd);
    client.on("onVADMisfire", onVADMisfire);

    opts.onFrameProcessed(frame(0.8)); // triggering frame
    opts.onSpeechStart();
    opts.onFrameProcessed(frame(0.95));
    opts.onFrameProcessed(frame(0.2)); // redemption tail
    opts.onSpeechEnd(new Float32Array([0.1, -0.1, 0.2]));

    expect(onVADMisfire).not.toHaveBeenCalled();
    expect(onSpeechEnd).toHaveBeenCalledTimes(1);
    const data = onSpeechEnd.mock.calls[0][0];
    expect(data.peakSpeechProb).toBeCloseTo(0.95, 5);
    expect(data.speechFrameCount).toBe(2); // 0.8 + 0.95 clear 0.4; 0.2 does not
    expect(data.meanSpeechProb).toBeCloseTo((0.8 + 0.95 + 0.2) / 3, 5);
  });

  it("drops a low-confidence segment as a misfire (no onSpeechEnd, no upload)", async () => {
    const client = new OnscreenVADClient();
    await client.initialize({ preset: "balanced" });
    await client.start();
    const opts = lastOptions();
    const onSpeechEnd = vi.fn();
    const onVADMisfire = vi.fn();
    client.on("onSpeechEnd", onSpeechEnd);
    client.on("onVADMisfire", onVADMisfire);

    // balanced opens at 0.4; floor = 0.4 + 0.05 = 0.45. This blip peaks 0.42 — below it.
    opts.onFrameProcessed(frame(0.41));
    opts.onSpeechStart();
    opts.onFrameProcessed(frame(0.42));
    opts.onSpeechEnd(new Float32Array([0.1, -0.1]));

    expect(onSpeechEnd).not.toHaveBeenCalled();
    expect(onVADMisfire).toHaveBeenCalledTimes(1);
    // The misfire carries gate-drop detail so it's distinguishable from a library misfire.
    const info = onVADMisfire.mock.calls[0][0];
    expect(info.reason).toMatch(/admission-gate/);
    expect(info.peakSpeechProb).toBeCloseTo(0.42, 5);

    // And it shows the distinct "too faint" status detail, not the misleading
    // "Non-speech audio detected" (the audio WAS speech-like, just below the bar).
    const indicator = indicatorInstances[0];
    expect(indicator.updateStatus).toHaveBeenCalledWith(
      "vadStatusMisfire",
      "vadDetailAudioTooFaint",
      "ready"
    );
  });
});

/**
 * #655 — the in-page client is the Firefox path, and vad-web 0.0.31 broke it twice over:
 *  - ORT 1.30 loads its `.mjs` glue with import(), which RequestInterceptor's fetch rewrite
 *    can't redirect, so the old `public/` asset base (a directory the build doesn't have)
 *    stopped being rescued. Assets must be addressed at the extension root.
 *  - vad-web ≥0.0.27 no longer falls back from AudioWorklet to ScriptProcessor when the
 *    worklet fails, which it always does in a Firefox content script. 0.0.24's silent
 *    fallback is what Firefox actually ran, so Firefox must now ask for ScriptProcessor.
 * The e2e-firefox smoke proves both in a real Firefox; these pin the options.
 */
describe("#655 OnscreenVADClient asset paths + audio processor", () => {
  beforeEach(() => {
    (global as any).chrome = {
      runtime: { getURL: (p: string) => `moz-extension://test/${p}` },
    };
    micVadNew.mockClear();
  });

  afterEach(() => {
    browser.firefox = false;
    delete (global as any).chrome;
  });

  it("loads the model, ORT and the worklet from the extension root, not public/", async () => {
    await new OnscreenVADClient().initialize({ preset: "balanced" });
    expect(lastOptions().baseAssetPath).toBe("moz-extension://test/");
    expect(lastOptions().onnxWASMBasePath).toBe("moz-extension://test/");
  });

  it("uses ScriptProcessor on Firefox, where the AudioWorklet can't run from a content script", async () => {
    browser.firefox = true;
    await new OnscreenVADClient().initialize({ preset: "balanced" });
    expect(lastOptions().processorType).toBe("ScriptProcessor");
  });

  it("runs ORT single-threaded, like the offscreen handler", async () => {
    await new OnscreenVADClient().initialize({ preset: "balanced" });
    const runtime = { env: { logLevel: "warning", wasm: { proxy: true, numThreads: 4 } } };
    lastOptions().ortConfig(runtime);
    expect(runtime.env.wasm).toEqual({ proxy: false, numThreads: 1 });
  });

  it("lets vad-web pick (AudioWorklet) in other in-page browsers", async () => {
    await new OnscreenVADClient().initialize({ preset: "balanced" });
    expect(lastOptions().processorType).toBe("auto");
  });
});
