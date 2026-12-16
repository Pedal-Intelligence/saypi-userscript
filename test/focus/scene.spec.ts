import { expect, it, vi } from "vitest";
import { startScene } from "../../src/focus/scene";

it("runs one loop and relinquishes audio and motion on hide, reduced motion and exit", () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const reduce = Object.assign(new window.EventTarget(), { matches: false });
  const canvas = document.createElement("canvas");
  const ctx = { canvas } as CanvasRenderingContext2D;
  const draw = vi.fn();
  const dispose = vi.fn();
  const releaseMic = vi.fn();
  const startMic = vi.fn(() => releaseMic);
  const startReply = vi.fn(() => ({ read: () => 0.3, dispose }));
  const schedule = vi.fn(() => 32);
  vi.stubGlobal("requestAnimationFrame", schedule);
  const cancel = vi.fn();
  vi.stubGlobal("cancelAnimationFrame", cancel);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  try {
    const scene = startScene(ctx, "listening", { startMic, startReply, draw, reduce });
    expect(startMic).toHaveBeenCalledOnce();
    scene.change("user");
    expect(startMic).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledOnce();
    scene.change("pi");
    expect(releaseMic).toHaveBeenCalledOnce();
    expect(startReply).toHaveBeenCalledOnce();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(dispose).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith(32);
    hidden.mockReturnValue(false);
    reduce.matches = true;
    document.dispatchEvent(new Event("visibilitychange"));
    scene.change("user");
    expect(draw).toHaveBeenCalled();
    expect(startMic).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledOnce();
    reduce.matches = false;
    reduce.dispatchEvent(new Event("change"));
    expect(startMic).toHaveBeenCalledTimes(2);
    scene.dispose();
    expect(releaseMic).toHaveBeenCalledTimes(2);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(startMic).toHaveBeenCalledTimes(2);
  } finally {
    hidden.mockRestore();
    vi.unstubAllGlobals();
  }
});

it.each(["claude", "chatgpt"] as const)("animates a %s reply without watching Pi's player", host => {
  const ctx = { canvas: document.createElement("canvas") } as CanvasRenderingContext2D;
  const reduce = Object.assign(new window.EventTarget(), { matches: false });
  const draw = vi.fn();
  const startReply = vi.fn(() => ({ read: () => 0, dispose: vi.fn() }));
  const schedule = vi.fn((_tick: FrameRequestCallback) => 1);
  vi.stubGlobal("requestAnimationFrame", schedule);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const scene = startScene(ctx, "writing", { startMic: vi.fn(), startReply, draw, reduce }, host);
  try {
    scene.change("pi");
    schedule.mock.calls[0][0](performance.now() + 50);
    expect(startReply).not.toHaveBeenCalled();
    expect(draw.mock.calls[0][1].energy).toBeGreaterThan(0);
    expect(draw.mock.calls[0][5]).toBe(host);
  } finally {
    scene.dispose();
    vi.unstubAllGlobals();
  }
});
