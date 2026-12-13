import { describe, it, expect } from "vitest";
import { matchesState } from "xstate";
import { phaseFor, advance, initialMotion } from "../../src/focus/motion";

describe("Pi Focus voice motion", () => {
  const phase = (...active: string[]) => phaseFor({
    matches: name => active.some(path => matchesState(name, path)),
  });
  it("uses the current conversation, including opening during a reply or overlapping transcription", () => {
    expect(phase("inactive")).toBe("idle");
    expect(phase("callStarting")).toBe("connecting");
    expect(phase("listening")).toBe("listening");
    expect(phase("listening", "listening.converting.transcribing")).toBe("transcribing");
    expect(phase("listening", "listening.converting.transcribing", "listening.recording.userSpeaking")).toBe("user");
    expect(phase("responding.piThinking")).toBe("thinking");
    expect(phase("responding.piWriting.toolUse")).toBe("thinking");
    expect(phase("responding.piWriting")).toBe("writing");
    expect(phase("responding.piSpeaking.buffering")).toBe("thinking");
    expect(phase("responding.piSpeaking")).toBe("pi");
    expect(phase("responding.waitingForPiToStopSpeaking")).toBe("listening");
  });
  it("reacts to spoken interruptions without inventing speech for a tap", () => {
    const current = phase("responding.userInterrupting");
    expect(advance(initialMotion(current), current, 0.6, 0.08).energy).toBeGreaterThan(0.3);
    expect(advance(initialMotion(current), current, null, 0.08).energy).toBe(0);
  });
  it("attacks quickly, relaxes slowly and never treats actual silence as unavailable audio", () => {
    const start = initialMotion("user");
    const loud = advance(start, "user", 1, 0.08);
    expect(loud.energy).toBeGreaterThan(0.55);
    expect(advance(loud, "user", 0, 0.08).energy).toBeGreaterThan(0.3);
    expect(advance(start, "user", 0, 0.08).energy).toBe(0);
    expect(advance(start, "pi", null, 0.08).energy).toBeGreaterThan(0);
    expect(advance(start, "listening", 1, 0.08).energy).toBe(0);
    expect(advance(start, "user", NaN, 0.08).energy).toBe(0);
    expect(advance(start, "pi", 80, 120).energy).toBeLessThanOrEqual(1);
  });
  it("keeps the same pulse envelope at different refresh rates", () => {
    function run(hz: number) {
      let m = initialMotion("pi");
      for (let i=0; i<hz / 4; i++) m = advance(m, "pi", 0.8, 1/hz);
      return m.energy;
    }
    expect(run(24)).toBeCloseTo(run(60), 4);
  });
});
