import { drawBloom } from "./drawBloom";
import { initialMotion, advance, type Phase } from "./motion";
import type { FocusHost } from "./palette";
import { watchReply } from "./replyLevel";
import { subscribeFocusLevel } from "../vad/focusLevel";

interface SceneOptions {
  startMic: typeof subscribeFocusLevel;
  startReply: typeof watchReply;
  draw: typeof drawBloom;
  reduce: EventTarget & { matches: boolean };
}

export function startScene(
  ctx: CanvasRenderingContext2D,
  phase: Phase,
  {startMic, startReply, draw, reduce}: SceneOptions = {
    startMic: subscribeFocusLevel,
    startReply: watchReply,
    draw: drawBloom,
    reduce: window.matchMedia("(prefers-reduced-motion: reduce)"),
  },
  host: FocusHost = "pi",
) {
  const root = document.documentElement;
  const canvas = ctx.canvas;
  let m = initialMotion(phase);
  let frame: number | undefined;
  let lastTime = 0;
  let mic: number | null = null;
  let micTime = 0;
  let stopMic: (() => void) | undefined;
  let reply: ReturnType<typeof watchReply> | undefined;

  function paint() {
    if (!document.hidden) draw(ctx, m, root.dataset.saypiTheme === "dark", 0, false, host);
  }

  function tick(now: number) {
    frame = requestAnimationFrame(tick);
    const dt = now - lastTime;
    // Leave headroom for the call, especially on high-refresh displays.
    if (dt < 1000 / (phase === "idle" ? 20 : 30) - 1) return;
    lastTime = now;
    const level = phase === "pi" ? reply?.read() ?? null : now - micTime < 250 ? mic : null;
    m = advance(m, phase, level, dt / 1000);
    paint();
  }

  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    stopMic?.();
    stopMic = undefined;
    mic = null;
    reply?.dispose();
    reply = undefined;
  }

  function sync() {
    if (document.hidden || reduce.matches) {
      stop();
      m = initialMotion(phase);
      paint();
      return;
    }
    if (phase === "listening" || phase === "user" || phase === "interrupting") {
      stopMic ??= startMic(value => {
        mic = value;
        micTime = performance.now();
      });
    } else {
      stopMic?.();
      stopMic = undefined;
      mic = null;
    }
    // Only Pi exposes its player to this meter. Other hosts follow the
    // duration of the reply using the unmetered swell in advance().
    if (phase === "pi" && host === "pi") {
      reply ??= startReply();
    } else {
      reply?.dispose();
      reply = undefined;
    }
    if (frame === undefined) {
      lastTime = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }

  function resize() {
    const size = Math.min(1280, Math.round(canvas.clientWidth * Math.min(window.devicePixelRatio || 1, 2)));
    if (size > 0 && size !== canvas.width) {
      canvas.width = canvas.height = size;
      paint();
    }
  }

  const sizeObserver = new ResizeObserver(resize);
  sizeObserver.observe(canvas);
  const themeObserver = new MutationObserver(paint);
  themeObserver.observe(root, { attributes: true, attributeFilter: ["data-saypi-theme"] });
  document.addEventListener("visibilitychange", sync);
  reduce.addEventListener("change", sync);
  resize();
  sync();
  return {
    change(next: Phase) {
      if (next === phase) return;
      phase = next;
      sync();
    },
    dispose() {
      stop();
      sizeObserver.disconnect();
      themeObserver.disconnect();
      document.removeEventListener("visibilitychange", sync);
      reduce.removeEventListener("change", sync);
    },
  };
}
