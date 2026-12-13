import { useEffect, useRef } from "preact/hooks";
import { drawBloom } from "../../../src/focus/drawBloom";
import { advance, initialMotion } from "../../../src/focus/motion";
import { ribbonFamily } from "./gallery";

// A still miniature for each voice. Only the large, audible preview moves.
export function Ribbon({
  id,
  playing = false,
  small = false,
}: {
  id?: string;
  playing?: boolean;
  small?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dark = matchMedia("(prefers-color-scheme: dark)");
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const variant = id ? ribbonFamily(id) : 0;
    let motion = initialMotion("idle");
    let last = 0;
    let frame = 0;
    const draw = (time: number) => {
      cancelAnimationFrame(frame);
      if (playing && !reduced.matches && !document.hidden) {
        frame = requestAnimationFrame(draw);
        if (time - last < 33) return;
        motion = advance(motion, "pi", null, (time - last) / 1000);
        last = time;
      }
      drawBloom(ctx, motion, dark.matches, variant, small);
    };
    const refresh = () => draw(performance.now());
    refresh();
    dark.addEventListener("change", refresh);
    reduced.addEventListener("change", refresh);
    return () => {
      cancelAnimationFrame(frame);
      dark.removeEventListener("change", refresh);
      reduced.removeEventListener("change", refresh);
    };
  }, [id, playing, small]);
  const size = small ? 192 : 960;
  return <canvas aria-hidden="true" ref={ref} width={size} height={size} />;
}
