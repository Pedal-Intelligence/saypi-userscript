import type { Motion } from "./motion";
import { focusPalettes, type FocusHost } from "./palette";

const turn = 2 * Math.PI;
const { sin, cos } = Math;

// A closed ribbon seen through its folds. Each strand runs all the way
// around the opening. The colour gathers naturally where the folds cross.
export function drawBloom(
  ctx: CanvasRenderingContext2D,
  m: Motion,
  dark: boolean,
  variant = 0,
  miniature = false,
  host: FocusHost = "pi",
) {
  const palette = focusPalettes[host][dark ? "dark" : "light"];
  const size = ctx.canvas.width;
  const { time: t, energy, warmth, curl } = m;
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.translate(size / 2, size / 2);
  ctx.scale(size / 1000, size / 1000);
  ctx.rotate(-0.45 + 0.19 * sin(0.61 * t) + 0.5 * curl);
  const breath = 1 + 0.042 * sin(t * 1.65) + energy * 0.13 - curl * 0.07;
  ctx.scale(breath, breath);
  if (miniature) ctx.scale(1.24, 1.24);

  const halo = ctx.createRadialGradient(0, 0, 58, 0, 0, 430);
  halo.addColorStop(0, "transparent");
  halo.addColorStop(0.54, palette.halo);
  halo.addColorStop(1, "transparent");
  ctx.fillStyle = halo;
  if (!miniature) ctx.fillRect(-440, -440, 880, 880);

  // The highlight travels across the weave as the speaker changes.
  const bias = 0.64 - 0.35 * warmth;
  const sheen = ctx.createLinearGradient(-230, -210, 220, 210);
  sheen.addColorStop(0, palette.stops[0]);
  sheen.addColorStop(bias * 0.65, palette.stops[1]);
  sheen.addColorStop(bias, palette.stops[2]);
  sheen.addColorStop(bias + 0.14, palette.stops[3]);
  sheen.addColorStop(1, palette.stops[4]);
  ctx.strokeStyle = sheen;
  ctx.globalCompositeOperation = dark ? "lighter" : "multiply";

  // Pitch families in the voice chooser. Focus and the central register
  // keep their original warm weave.
  if (variant) {
    const hue = [0, 211, 34, 267, 14][variant];
    const silk = ctx.createLinearGradient(-160, -250, 160, 260);
    silk.addColorStop(0, `hsl(${hue + 9} 90% ${dark ? 74 : 52}%)`);
    silk.addColorStop(0.5, `hsl(${hue} 85% ${dark ? 87 : 39}%)`);
    silk.addColorStop(1, `hsl(${hue - 12} 92% ${dark ? 70 : 50}%)`);
    ctx.strokeStyle = silk;
    ctx.rotate(0.45);
  }

  const strands = miniature ? 42 : size < 600 ? 68 : 100;
  const steps = 156;
  const drift = t * 0.54;
  const twist = 2.4 + 0.38 * sin(drift) + curl * 1.1;
  for (let i = 0; i <= strands; i++) {
    const u = i / strands;
    const v = (u - 0.5) * 2;
    const phi = v * twist;
    const radius = 254 + v * (68 + curl * 13);
    const depth = 46 + 10 * cos(phi + drift) + energy * 24;
    ctx.beginPath();
    for (let j = 0; j < steps; j++) {
      const a = turn * j / steps;
      const r = radius
        + depth * sin(2 * a + phi - drift)
        + (30 + energy * 17) * cos(3 * a - phi * 0.78 + t * 0.74)
        + 13 * cos(5 * a + phi * 0.6 - t * 0.82)
        + energy * 9 * sin(7 * a + 1.4 * phi - t * 1.32);
      // Roll off the outer peaks of a loud syllable before the canvas edge.
      const distance = r > 375 ? 375 + 48 * Math.tanh((r - 375) / 48) : r;
      const x = distance * cos(a);
      const y = distance * sin(a);
      if (variant === 1) ctx.lineTo(x, y * 0.65 + x * x / 800 - 64);
      else if (variant === 2) ctx.lineTo(x * 0.8, y + x * 0.28);
      else if (variant === 3) ctx.lineTo(x * sin(a + 0.25 * v + 0.10 * sin(t)), y);
      else if (variant === 4) ctx.lineTo(x, y * 0.35 + sin(x / 76) * 92);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    const edge = Math.abs(v);
    ctx.lineWidth = miniature ? 3.8 : (i % 9 === 0 ? 1.55 : 0.94) + 0.26 * energy;
    ctx.globalAlpha = (dark ? 0.28 : 0.45) * (1 - 0.74 * edge ** 3) + (i % 9 === 0 ? 0.085 : 0);
    ctx.stroke();
  }

  // A sparse, deterministic scattering so the still frame stays sharp.
  ctx.fillStyle = sheen;
  for (let i = 1; !miniature && i <= 160; i++) {
    const a = i * 2.39996 + t * 0.037;
    const orbit = 320 + 84 * sin(i * 39) + 16 * sin(3 * a - t);
    const light = (1 + sin(i * 17 + 1.6 * t)) / 2;
    ctx.globalAlpha = 0.10 + light * 0.58;
    ctx.beginPath();
    ctx.arc(orbit * cos(a), orbit * sin(a), 0.6 + light ** 3 * (1.55 + energy), 0, turn);
    ctx.fill();
  }
  ctx.restore();
}
