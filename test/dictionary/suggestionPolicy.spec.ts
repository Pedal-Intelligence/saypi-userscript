import { describe, expect, it } from "vitest";
import { afterOffer, mayOffer, readPolicyState } from "../../src/dictionary/suggestionPolicy";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = 1_800_000_000_000;
const fresh = readPolicyState(undefined);

describe("how often to offer", () => {
  it("allows the first offer, and reads damaged state as fresh", () => {
    expect(mayOffer(fresh, now)).toBe(true);
    for (const bad of [null, {}, { notBefore: "x", declines: -2 }, { notBefore: NaN, declines: 1.5 }]) {
      expect(readPolicyState(bad)).toEqual({ notBefore: 0, declines: 0 });
    }
  });

  it("rests for hours after an offer that was ignored", () => {
    const state = afterOffer(fresh, "shown", now);
    expect(mayOffer(state, now + 4 * HOUR - 1)).toBe(false);
    expect(mayOffer(state, now + 4 * HOUR)).toBe(true);
  });

  it("backs off further each time the answer is no, up to a week", () => {
    let state = fresh;
    const waits = Array.from({ length: 6 }, () => {
      state = afterOffer(state, "declined", now);
      return (state.notBefore - now) / DAY;
    });
    expect(waits).toEqual([1, 2, 4, 7, 7, 7]);
  });

  it("forgets earlier refusals once a word is accepted", () => {
    const state = afterOffer({ notBefore: 0, declines: 3 }, "accepted", now);
    expect(state.declines).toBe(0);
    expect(mayOffer(state, now + 5 * 60_000)).toBe(false);
    expect(mayOffer(state, now + 10 * 60_000)).toBe(true);
  });

  it("recovers from a clock that was set far ahead", () => {
    expect(mayOffer({ notBefore: now + 400 * DAY, declines: 0 }, now)).toBe(true);
  });
});
