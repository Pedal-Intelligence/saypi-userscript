import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { bridge } = vi.hoisted(() => ({
  bridge: {
    initialize: vi.fn(), loadAudio: vi.fn(),
    pauseAudio: vi.fn(), resumeAudio: vi.fn(), stopAudio: vi.fn(), setPlaybackRate: vi.fn(),
  },
}));
vi.mock("../../src/audio/OffscreenAudioBridge.js", () => ({ default: { getInstance: () => bridge } }));
vi.mock("../../src/ConfigModule", () => ({ config: { apiServerUrl: "https://api.saypi.ai" } }));

import EventBus from "../../src/events/EventBus.js";
import { playSpeechUrl, SpeechPlaybackUnavailableError } from "../../src/audio/playSpeechUrl";

const A = "https://api.saypi.ai/speak/a/stream?voice_id=nova";
const B = "https://api.saypi.ai/speak/b/stream?voice_id=nova";
const emit = (event: string, source?: string) => EventBus.emit(`audio:offscreen:${event}`, source ? { source } : {});

beforeEach(() => {
  bridge.initialize.mockResolvedValue(true);
  bridge.loadAudio.mockImplementation(async (url: string) => {
    EventBus.emit("audio:offscreen:loadrequested", { url }); // as the real bridge does
    return true;
  });
  for (const control of ["pauseAudio", "resumeAudio", "stopAudio", "setPlaybackRate"] as const) bridge[control].mockResolvedValue(true);
});
afterEach(() => {
  expect(EventBus.listeners.size, "a finished playback must not leave listeners behind").toBe(0);
  vi.clearAllMocks();
});

describe("playSpeechUrl", () => {
  it("follows one playback from loading to its end", async () => {
    const states: string[] = [];
    const speech = await playSpeechUrl(A, { onStateChange: state => states.push(state) });
    expect(bridge.loadAudio).toHaveBeenCalledWith(A, true, { standalone: true, playbackRate: undefined });

    emit("loadstart", A); emit("playing", A); emit("waiting"); emit("playing", A);
    await speech.pause(); emit("pause");
    await speech.resume(); emit("playing", A);
    emit("ended");

    expect(states).toEqual(["loading", "playing", "loading", "playing", "paused", "playing"]);
    expect(await speech.finished).toBe("ended");
    await speech.pause(); // too late: the player may be someone else's by now
    expect(bridge.pauseAudio).toHaveBeenCalledOnce();
  });

  it("ignores the tail of whatever was playing before", async () => {
    const states: string[] = [];
    const speech = await playSpeechUrl(A, { onStateChange: state => states.push(state) });
    emit("pause"); emit("ended");
    expect(states).toEqual([]);
    emit("loadstart", A); emit("ended");
    expect(await speech.finished).toBe("ended");
  });

  it("finishes when something else in the page stops the player", async () => {
    const speech = await playSpeechUrl(A);
    emit("emptied"); // the previous source making way for ours
    emit("loadstart", A); emit("playing", A); emit("pause"); emit("emptied");
    expect(await speech.finished).toBe("stopped");
  });

  it("finishes when another tab takes the player before our source starts to load", async () => {
    const speech = await playSpeechUrl(A);
    emit("ended", A);
    expect(await speech.finished).toBe("ended");
  });

  it("knows another tab taking over from reaching the end", async () => {
    const speech = await playSpeechUrl(A);
    emit("loadstart", A);
    EventBus.emit("audio:offscreen:ended", { source: A, displaced: true });
    expect(await speech.finished).toBe("replaced");
  });

  it("knows a player that went away from reaching the end", async () => {
    const paused = await playSpeechUrl(A);
    await paused.resume();
    emit("lost");
    expect(await paused.finished).toBe("lost");
    const playing = await playSpeechUrl(A);
    emit("loadstart", A);
    EventBus.emit("audio:offscreen:ended", { lost: true });
    expect(await playing.finished).toBe("lost");
  });

  it("reports its own progress and changes only its own speed", async () => {
    const heard: object[] = [];
    const speech = await playSpeechUrl(A, { speed: 1.4, onProgress: progress => heard.push(progress) });
    expect(bridge.loadAudio).toHaveBeenCalledWith(A, true, { standalone: true, playbackRate: 1.4 });
    EventBus.emit("audio:offscreen:progress", { source: B, currentTime: 30 });
    EventBus.emit("audio:offscreen:progress", { source: A, currentTime: 2, duration: 9 });
    expect(heard).toEqual([{ seconds: 2, duration: 9 }]);
    await speech.setSpeed(0.8);
    expect(bridge.setPlaybackRate).toHaveBeenCalledWith(0.8);

    await speech.stop();
    await speech.setSpeed(2);
    expect(bridge.setPlaybackRate).toHaveBeenCalledOnce();
  });

  it("gives way to a newer load in the same page", async () => {
    const first = await playSpeechUrl(A);
    const second = await playSpeechUrl(B);
    expect(await first.finished).toBe("replaced");
    await first.stop();
    expect(bridge.stopAudio).not.toHaveBeenCalled();

    await second.stop();
    expect(bridge.stopAudio).toHaveBeenCalledOnce();
    expect(await second.finished).toBe("stopped");
  });

  it("stops when the page goes away", async () => {
    const speech = await playSpeechUrl(A);
    window.dispatchEvent(new Event("pagehide"));
    expect(bridge.stopAudio).toHaveBeenCalledOnce();
    expect(await speech.finished).toBe("stopped");
  });

  it("reports a source that fails, or a load that never got through", async () => {
    const broken = await playSpeechUrl(A);
    emit("error", A);
    expect(await broken.finished).toBe("failed");

    bridge.loadAudio.mockResolvedValue(false);
    expect(await (await playSpeechUrl(A)).finished).toBe("failed");
  });

  it("refuses other addresses, and says when the browser can't do it", async () => {
    await expect(playSpeechUrl("https://evil.example/speak/a/stream")).rejects.toThrow(TypeError);
    bridge.initialize.mockResolvedValue(false);
    await expect(playSpeechUrl(A)).rejects.toThrow(SpeechPlaybackUnavailableError);
    expect(bridge.loadAudio).not.toHaveBeenCalled();
  });
});
