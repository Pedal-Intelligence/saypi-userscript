import { afterEach, expect, it, vi } from "vitest";
import { watchReply } from "../../src/focus/replyLevel";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function playing(url: string) {
  const audio = document.createElement("audio");
  audio.src = url;
  Object.defineProperty(audio, "paused", { value: false });
  document.body.append(audio);
  const stop = vi.fn();
  const captureStream = vi.fn(() => ({getTracks: () => [{ stop }]}));
  Object.assign(audio, {captureStream});
  return { audio, stop, captureStream };
}

it("only meters audible Pi replies, never redirects playback and releases the copy on pause", () => {
  const music = playing("https://pi.ai/music");
  const muted = playing("https://pi.ai/api/chat/voice?voice=a");
  muted.audio.muted = true;
  const reply = playing("https://pi.ai/api/chat/voice?voice=b");
  const close = vi.fn(async () => {});
  const connect = vi.fn();
  let amplitude = 0.1;
  vi.stubGlobal("AudioContext", class {
    state = "running";
    close = close;
    createMediaStreamSource() { return { connect }; }
    createAnalyser() { return {
      getFloatTimeDomainData: (data: Float32Array) => data.fill(amplitude)
    }; }
  });
  const meter = watchReply();
  expect(music.captureStream).not.toHaveBeenCalled();
  expect(muted.captureStream).not.toHaveBeenCalled();
  expect(meter.read()).toBeCloseTo(0.5);
  amplitude = 0;
  expect(meter.read()).toBe(0);
  expect(connect).toHaveBeenCalledTimes(1);
  reply.audio.dispatchEvent(new Event("pause"));
  expect(meter.read()).toBeNull();
  expect(reply.stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  meter.dispose();
  reply.audio.dispatchEvent(new Event("playing"));
  expect(reply.captureStream).toHaveBeenCalledOnce();
});

it("releases a removed player even if its AudioContext never started", () => {
  const reply = playing("https://pi.ai/api/chat/voice");
  const close = vi.fn(async () => {});
  vi.stubGlobal("AudioContext", class {
    state = "suspended";
    close = close;
    createMediaStreamSource() { return { connect: vi.fn() }; }
    createAnalyser() { return {}; }
  });
  const meter = watchReply();
  expect(meter.read()).toBeNull();
  expect(reply.stop).not.toHaveBeenCalled();
  reply.audio.remove();
  expect(meter.read()).toBeNull();
  expect(reply.stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  meter.dispose();
});

it("keeps the turn animation available if the browser blocks analysis", () => {
  const {audio,captureStream} = playing("https://pi.ai/api/chat/voice");
  captureStream.mockImplementation(() => { throw new DOMException("Unsupported"); });
  const meter = watchReply();
  expect(meter.read()).toBeNull();
  expect(audio.muted).toBe(false);
  meter.dispose();
});
