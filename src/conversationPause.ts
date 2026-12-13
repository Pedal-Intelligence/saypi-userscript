import { calculateDelay } from "./TimerModule";

// Adjust only the patience budget. Keep the tempo discount, the minimum
// wait and every speech / outstanding-transcription guard in the machine.
const limits = { short: 4500, natural: 7000, long: 10000 } as const;
export type Pause = keyof typeof limits;

export function resolvePause(value: unknown): Pause {
  return value === "short" || value === "long" ? value : "natural";
}

export function pauseLimit(value: unknown): number {
  return limits[resolvePause(value)];
}

// A fixed example of a likely-complete sentence at a moderate tempo.
// Live turns receive their own completion and tempo estimates from STT.
export function exampleWait(mode: Pause): number {
  return calculateDelay(Date.now(), 0.7, 0.5, pauseLimit(mode));
}
