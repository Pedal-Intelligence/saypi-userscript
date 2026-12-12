import { computeRms, rmsToMeterPercent } from "../onboarding/audioLevel";

// Bound offscreen work if a tab vanishes while another tab keeps the document alive.
export const FOCUS_LEVEL_BATCH_SIZE = 32;

// Keep the UI independent of VAD startup. Each content script has its own listeners.
const listeners = new Set<(value: number) => void>();
let requestLevels: ((enabled: boolean) => void) | undefined;

/** Subscribe while Pi Focus is visible and motion is enabled. No microphone is opened. */
export function subscribeFocusLevel(callback: (value: number) => void): () => void {
  const listener = (value: number) => callback(value);
  listeners.add(listener);
  if (listeners.size === 1) requestLevels?.(true);
  return () => {
    if (listeners.delete(listener) && !listeners.size) requestLevels?.(false);
  };
}

/** The offscreen client attaches only after a successful start, including resumes. */
export function watchFocusLevelDemand(request: (enabled: boolean) => void): () => void {
  requestLevels = request;
  if (listeners.size) request(true);
  return () => {
    if (requestLevels === request) requestLevels = undefined;
  };
}

export function hasFocusLevelListeners(): boolean {
  return listeners.size !== 0;
}

export function reportFocusLevel(value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) return;
  for (const listener of listeners) {
    try {
      listener(value);
    } catch {
      // A detached visual must never interrupt VAD processing.
    }
  }
}

/** Read the current frame synchronously. Never queue a frame or retain microphone samples. */
export function createFocusLevelSampler(report: (value: number) => void) {
  let nextSample = 0;
  return (samples: Float32Array) => {
    const now = performance.now();
    // At 32 ms per Silero frame this normally reads every third frame (~10 Hz).
    if (now < nextSample || !samples?.length) return;
    nextSample = now + 80;
    // Use the mic meter's scale with a gentle lift for quiet speech.
    report(Math.sqrt(rmsToMeterPercent(computeRms(samples)) / 100));
  };
}
