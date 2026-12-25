import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { bridge } = vi.hoisted(() => ({
  bridge: {
    initialize: vi.fn(), loadAudio: vi.fn(),
    pauseAudio: vi.fn(), resumeAudio: vi.fn(), stopAudio: vi.fn(),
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
  for (const control of ["pauseAudio", "resumeAudio", "stopAudio"] as const) bridge[control].mockResolvedValue(true);
});
afterEach(() => {
  expect(EventBus.listeners.size, "a finished playback must not leave listeners behind").toBe(0);
  vi.clearAllMocks();
});

describe("playSpeechUrl", () => {
  it("follows one playback from loading to its end", async () => {
    const states: string[] = [];
    const speech = await playSpeechUrl(A, state => states.push(state));
    expect(bridge.loadAudio).toHaveBeenCalledWith(A, true);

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
    const speech = await playSpeechUrl(A, state => states.push(state));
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
