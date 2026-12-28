import { assign, fromPromise, setup } from "xstate";
import type { SpeechPlaybackOutcome, SpeechPlaybackState } from "../audio/playSpeechUrl";
import { ListenError, type ListenProblem } from "../listen/contract";

export interface ListenInput {
  /** The length of each segment in seconds, as a guess. There is at least one. */
  estimates: number[];
  speed: number;
  /** Ask first: nobody pointed at this text. */
  offer: boolean;
}

interface ListenContext {
  estimates: number[];
  /** What we know of the segments we have heard. */
  durations: (number | undefined)[];
  index: number;
  /** How far into the current segment. */
  seconds: number;
  /** The player has the current segment. Someone else can take it away. */
  loaded: boolean;
  speed: number;
  /** We stopped, or didn't start, because the microphone is in use. */
  waiting: boolean;
  /** Getting the voice takes long enough to say so. */
  slow: boolean;
  finished: boolean;
  offer: boolean;
  problem?: ListenProblem;
}

export type ListenEvent =
  | { type: "play" }
  | { type: "pause" }
  | { type: "stop" }
  | { type: "close" }
  | { type: "speed"; speed: number }
  | { type: "micOpen" }
  | { type: "micClear" }
  | { type: "heard"; state: SpeechPlaybackState }
  | { type: "progress"; seconds: number; duration?: number }
  | { type: "over"; outcome: SpeechPlaybackOutcome };

/** The worker answers at once. If it can't, don't hold up someone who only wants to listen. */
export const MIC_ANSWER_MS = 1_500;
export const LOAD_TIMEOUT_MS = 30_000;
/** Speech reports its progress about once a second. This long without any, and it isn't coming back. */
export const STALL_MS = 20_000;
/** Between two parts, a shorter wait than this isn't worth a word: a screen reader would say it over the voice. */
export const SLOW_MS = 2_000;
/** Ask for the next segment this long before it is needed. Asking costs nothing until it is played. */
export const PREPARE_AHEAD_S = 12;
/** The browser says "paused" just before it says "ended". */
const SETTLE_MS = 500;

const problemIn = (error: unknown): ListenProblem => error instanceof ListenError ? error.problem : "failed";
const unimplemented = () => { throw new Error("Provided by src/listen/listen.ts"); };

const isLast = ({ index, estimates }: ListenContext) => index === estimates.length - 1;
const sum = (numbers: number[]) => numbers.reduce((total, number) => total + number, 0);

/** Where we are in the whole listen, in seconds at normal speed. */
export function listenProgress({ estimates, durations, index, seconds, finished }: ListenContext): { elapsed: number; total: number } {
  const known = estimates.flatMap((estimate, i) => durations[i] === undefined ? [] : [{ estimate, duration: durations[i]! }]);
  // Voices differ. Correct the rest by what we have heard of this one.
  const pace = known.length ? sum(known.map(({ duration }) => duration)) / sum(known.map(({ estimate }) => estimate)) : 1;
  const lengths = estimates.map((estimate, i) => durations[i] ?? Math.max(estimate * pace, i === index ? seconds : 0));
  const total = sum(lengths);
  return { elapsed: finished ? total : Math.min(total, sum(lengths.slice(0, index)) + seconds), total };
}

/**
 * Read a text aloud, one short segment after another.
 *
 * A segment is only synthesised, and paid for, when the player loads it, so
 * leaving `running` spends nothing more. `running` is also exactly the time that
 * we watch for the microphone: we never talk over a call or into a recording.
 */
export const listenMachine = setup({
  types: { context: {} as ListenContext, events: {} as ListenEvent, input: {} as ListenInput },
  actors: {
    /** Resolves with the address of a segment's speech. */
    prepare: fromPromise<string, number>(unimplemented),
  },
  guards: {
    isLast: ({ context }) => isLast(context),
    isNextDue: ({ context }) => !isLast(context) && context.loaded &&
      (context.durations[context.index] ?? context.estimates[context.index]) - context.seconds < PREPARE_AHEAD_S * Math.max(1, context.speed),
  },
  actions: {
    watchMic: unimplemented,
    unwatchMic: unimplemented,
    startPlayback: (_, _params: { url: string; speed: number }) => unimplemented(),
    resumePlayback: unimplemented,
    pausePlayback: unimplemented,
    stopPlayback: unimplemented,
    applySpeed: (_, _speed: number) => unimplemented(),
    prepareNext: (_, _index: number) => unimplemented(),
    askToSignIn: unimplemented,
    setProblem: assign((_, problem: ListenProblem) => ({ problem })),
    lose: assign({ loaded: false, seconds: 0 }),
    advance: assign(({ context }) => ({ index: context.index + 1, loaded: false, seconds: 0 })),
    rewind: assign({ index: 0, loaded: false, seconds: 0 }),
    follow: assign(({ context, event }) => event.type !== "progress" ? {} : {
      seconds: event.seconds,
      durations: context.durations.map((known, i) => i === context.index ? event.duration ?? known : known),
    }),
  },
  delays: { SLOW_MS, STALL_MS, LOAD_TIMEOUT_MS },
}).createMachine({
  id: "listen",
  initial: "opening",
  context: ({ input }) => ({
    estimates: input.estimates, durations: input.estimates.map(() => undefined), index: 0, seconds: 0,
    loaded: false, speed: input.speed, waiting: false, slow: true, finished: false, offer: input.offer,
  }),
  on: {
    close: ".closed",
    speed: {
      actions: [assign({ speed: ({ event }) => event.speed }), { type: "applySpeed", params: ({ event }) => event.speed }],
    },
  },
  states: {
    opening: { always: [{ guard: ({ context }) => context.offer, target: "offering" }, { target: "running" }] },

    offering: { on: { play: "running" } },

    running: {
      entry: [assign({ waiting: false, slow: true, finished: false, problem: undefined }), "watchMic"],
      exit: "unwatchMic",
      initial: "checking",
      on: {
        pause: "paused",
        stop: "stopped",
        micOpen: { target: "paused", actions: assign({ waiting: true }) },
        progress: { actions: "follow" },
        over: [
          { guard: ({ event }) => event.outcome === "failed" || event.outcome === "lost", target: "failed", actions: { type: "setProblem", params: "failed" } },
          // A reply, or another tab, has the player now. Don't fight over it.
          { guard: ({ event }) => event.outcome !== "ended", target: "paused", actions: "lose" },
          { guard: "isLast", target: "stopped", actions: assign({ finished: true }) },
          { target: ".preparing", actions: "advance" },
        ],
      },
      states: {
        checking: {
          on: { micClear: "going" },
          after: { [MIC_ANSWER_MS]: "going" },
        },
        going: {
          always: [
            { guard: ({ context }) => context.loaded, target: "resuming", actions: "resumePlayback" },
            { target: "preparing" },
          ],
        },
        preparing: {
          invoke: {
            src: "prepare",
            input: ({ context }) => context.index,
            onDone: {
              target: "loading",
              actions: [
                assign({ loaded: true }),
                { type: "startPlayback", params: ({ context, event }) => ({ url: event.output, speed: context.speed }) },
              ],
            },
            onError: [
              { guard: ({ event }) => problemIn(event.error) === "signedOut", target: "#listen.closed", actions: "askToSignIn" },
              { target: "#listen.failed", actions: { type: "setProblem", params: ({ event }) => problemIn(event.error) } },
            ],
          },
          after: { SLOW_MS: { actions: assign({ slow: true }) } },
        },
        resuming: {
          on: {
            heard: { guard: ({ event }) => event.state === "playing", target: "audible" },
            // The browser closed the player while we were paused. The user has
            // asked to hear this part, so get it again.
            over: { guard: ({ event }) => event.outcome === "lost", target: "preparing", actions: "lose" },
          },
          after: { LOAD_TIMEOUT_MS: { target: "#listen.failed", actions: { type: "setProblem", params: "failed" } } },
        },
        loading: {
          on: { heard: [
            { guard: ({ event }) => event.state === "playing", target: "audible" },
            { guard: ({ event }) => event.state === "paused", target: "settling" },
          ] },
          after: {
            SLOW_MS: { actions: assign({ slow: true }) },
            LOAD_TIMEOUT_MS: { target: "#listen.failed", actions: { type: "setProblem", params: "failed" } },
          },
        },
        audible: {
          entry: assign({ slow: false }),
          on: { heard: [
            { guard: ({ event }) => event.state === "loading", target: "loading" },
            { guard: ({ event }) => event.state === "paused", target: "settling" },
          ] },
          type: "parallel",
          states: {
            next: {
              initial: "early",
              states: {
                early: { always: { guard: "isNextDue", target: "late" } },
                late: { entry: { type: "prepareNext", params: ({ context }) => context.index + 1 } },
              },
            },
            pulse: {
              initial: "beating",
              states: {
                beating: {
                  on: { progress: { target: "beating", reenter: true, actions: "follow" } },
                  after: { STALL_MS: { target: "#listen.failed", actions: { type: "setProblem", params: "failed" } } },
                },
              },
            },
          },
        },
        settling: {
          on: { heard: { guard: ({ event }) => event.state === "playing", target: "audible" } },
          after: { [SETTLE_MS]: "#listen.paused" },
        },
      },
    },

    paused: {
      entry: "pausePlayback",
      on: {
        play: "running",
        stop: "stopped",
        // The last word was already out when the user pressed Pause.
        over: [
          { guard: ({ event }) => event.outcome !== "ended", actions: "lose" },
          { guard: "isLast", target: "stopped", actions: assign({ finished: true }) },
          { actions: "advance" },
        ],
      },
    },

    /** Back at the start, by request or because we reached the end. */
    stopped: {
      entry: ["stopPlayback", "rewind"],
      on: { play: "running" },
    },

    failed: {
      entry: ["stopPlayback", "lose"],
      on: { play: "running", stop: "stopped" },
    },

    closed: { type: "final", entry: "stopPlayback" },
  },
});
