import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { drawBloom } from "../../src/focus/drawBloom";
import { initialMotion } from "../../src/focus/motion";

const ribbon = readFileSync(new URL("../../src/styles/call-ribbon.scss", import.meta.url), "utf8");

it.each([
  [undefined, false, "#13825f", "rgba(78,180,126,0.13)"],
  [undefined, true, "#95ffdd", "rgba(60,201,158,0.12)"],
  ["claude", false, "#c85931", "rgba(213,107,55,0.12)"],
  ["claude", true, "#ff9263", "rgba(234,116,76,0.13)"],
  ["chatgpt", false, "#4d616e", "rgba(90,110,128,0.1)"],
  ["chatgpt", true, "#c5d3e2", "rgba(175,193,210,0.1)"],
] as const)("paints the %s Focus and button ribbons in the same colours (dark = %s)", (host, dark, accent, glow) => {
  const halo: string[] = [];
  const sheen: string[] = [];
  const gradient = (colors: string[]) => ({ addColorStop: (_: number, color: string) => colors.push(color) });
  const noop = () => {};
  const ctx = {
    canvas: { width: 320 },
    createRadialGradient: () => gradient(halo),
    createLinearGradient: () => gradient(sheen),
    clearRect: noop, save: noop, translate: noop, scale: noop, rotate: noop, fillRect: noop,
    beginPath: noop, lineTo: noop, closePath: noop, stroke: noop, arc: noop, fill: noop, restore: noop,
  } as unknown as CanvasRenderingContext2D;

  drawBloom(ctx, initialMotion("listening"), dark, 0, false, host);
  expect(halo[1]).toBe(glow);
  expect(sheen[1]).toBe(accent);
  const [a, b, c, d, e] = sheen;
  expect(ribbon).toContain(`linear-gradient(120deg, ${a}, ${b} 38%, ${c} 58%, ${d}, ${e})`);
});
