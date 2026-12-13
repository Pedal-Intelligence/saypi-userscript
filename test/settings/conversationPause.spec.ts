import { describe, expect, it, vi } from "vitest";
import { calculateDelay } from "../../src/TimerModule";
import {
  pauseLimit,
  resolvePause,
  exampleWait,
} from "../../src/conversationPause";

describe("hands-free patience", () => {
  it("preserves adaptive timing by default, including corrupted preferences", () => {
    for (const value of ["natural", "other", null, undefined, 0]) {
      expect(resolvePause(value)).toBe("natural");
      expect(pauseLimit(value)).toBe(7000);
    }
  });

  it("uses the same model for practice and real turns, with a floor and a credit for transcription", () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      for (const mode of ["short", "natural", "long"] as const) {
        expect(exampleWait(mode)).toBe(
          calculateDelay(now, 0.7, 0.5, pauseLimit(mode)),
        );
        expect(calculateDelay(now - 200, 1, 1, pauseLimit(mode))).toBe(300);
        expect(calculateDelay(now - 12000, 0, 0, pauseLimit(mode))).toBe(0);
      }
      expect(exampleWait("short")).toBeLessThan(exampleWait("natural"));
      expect(exampleWait("long")).toBeGreaterThan(exampleWait("natural"));
    } finally {
      vi.useRealTimers();
    }
  });
});
