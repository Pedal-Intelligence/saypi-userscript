/** How often we may offer to remember a word. Pure: callers pass the time. */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface PolicyState {
  /** No offer before this time. */
  notBefore: number;
  /** "Not now" answers in a row. Any accepted word resets it. */
  declines: number;
}

export type Outcome = "shown" | "accepted" | "declined";

export function readPolicyState(stored: unknown): PolicyState {
  const { notBefore, declines } = (stored ?? {}) as Partial<PolicyState>;
  return {
    notBefore: Number.isFinite(notBefore) ? notBefore! : 0,
    declines: Number.isInteger(declines) && declines! > 0 ? declines! : 0,
  };
}

export function mayOffer(state: PolicyState, now: number): boolean {
  // A clock set far ahead and then corrected must not silence us for good.
  return now >= state.notBefore || state.notBefore - now > 8 * DAY;
}

/** An ignored offer rests for hours, a declined one for days, up to a week. */
export function afterOffer(state: PolicyState, outcome: Outcome, now: number): PolicyState {
  switch (outcome) {
    case "accepted": return { notBefore: now + 10 * MINUTE, declines: 0 };
    case "declined": {
      const declines = state.declines + 1;
      return { notBefore: now + Math.min(7 * DAY, DAY * 2 ** (declines - 1)), declines };
    }
    default: return { ...state, notBefore: now + 4 * HOUR };
  }
}
