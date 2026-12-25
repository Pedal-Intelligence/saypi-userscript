import { assign, fromPromise, setup } from "xstate";
import { MAX_EDIT_INSTRUCTION, VoiceEditError, type EditProblem } from "../voice-edit/contract";

/** One recorded utterance. */
export interface Clip {
  blob: Blob;
  duration: number;
}
export interface Instruction {
  instruction: string;
  spoken: boolean;
}

interface VoiceEditContext extends Instruction {
  clip?: Clip;
  /** The edited text. Held only until it is applied or the panel closes. */
  result: string;
  problem?: EditProblem;
  /** What Copy would copy, once we decided not to touch the field. */
  offer: "result" | "original";
  copyFailed: boolean;
}

export type VoiceEditEvent =
  | { type: "micReady" }
  | { type: "micLost" }
  | { type: "speechStarted" }
  /** Without a clip, it was only a noise. */
  | { type: "speechEnded"; clip?: Clip }
  /** A one-tap instruction. */
  | { type: "instruct"; instruction: string }
  | { type: "retry" }
  | { type: "undo" }
  | { type: "copy" }
  | { type: "cancel" };

/** Long enough to answer the browser's permission question. */
const MIC_TIMEOUT_MS = 60_000;
export const NO_SPEECH_TIMEOUT_MS = 15_000;
/** Someone has left a radio on, or is dictating rather than instructing. */
const LONGEST_UTTERANCE_MS = 60_000;
export const UNDO_OFFER_MS = 30_000;
const FAREWELL_MS = 2_500;

const problemIn = (error: unknown): EditProblem => error instanceof VoiceEditError ? error.problem : "failed";
const unimplemented = () => { throw new Error("Provided by src/voice-edit/voiceEdit.ts"); };

/**
 * Edit the selected text by voice: listen for one instruction, ask the server,
 * put the answer in the field, offer Undo.
 *
 * The microphone is open exactly while the machine is in `capturing`. The field
 * is only touched in `applying` and `undoing`. Leaving `transcribing` or
 * `working` drops that request, so a late answer can never reach the field.
 */
export const voiceEditMachine = setup({
  types: {
    context: {} as VoiceEditContext,
    events: {} as VoiceEditEvent,
    /** With the microphone blocked, start with the quick edits. */
    input: {} as { microphoneBlocked?: boolean } | undefined,
  },
  actors: {
    transcribe: fromPromise<string, Clip>(unimplemented),
    edit: fromPromise<string, Instruction>(unimplemented),
    /** False if the field was left alone. */
    apply: fromPromise<boolean, string>(unimplemented),
    undo: fromPromise<boolean>(unimplemented),
    copy: fromPromise<void, { offer: "result" | "original"; result: string }>(unimplemented),
  },
  guards: {
    /** The server returned the text as it was. */
    isUnchanged: (_, _result: string) => false,
  },
  actions: {
    openMic: unimplemented,
    startListening: unimplemented,
    closeMic: unimplemented,
    askToSignIn: unimplemented,
    take: assign((_, { instruction, spoken }: Instruction) => ({ instruction, spoken })),
    setProblem: assign((_, problem: EditProblem) => ({ problem })),
  },
}).createMachine({
  id: "voiceEdit",
  initial: "opening",
  context: ({ input }) => ({
    instruction: "", spoken: false, result: "", offer: "result", copyFailed: false,
    problem: input?.microphoneBlocked ? "noMicrophone" : undefined,
  }),
  on: { cancel: ".closed" },
  states: {
    opening: {
      always: [{ guard: ({ context }) => !!context.problem, target: "failed" }, { target: "capturing" }],
    },

    capturing: {
      entry: "openMic",
      exit: "closeMic",
      initial: "starting",
      on: {
        instruct: { target: "working", actions: { type: "take", params: ({ event }) => ({ instruction: event.instruction, spoken: false }) } },
        micLost: { target: "failed", actions: { type: "setProblem", params: "noMicrophone" } },
      },
      states: {
        starting: {
          on: { micReady: "listening" },
          after: { [MIC_TIMEOUT_MS]: { target: "#voiceEdit.failed", actions: { type: "setProblem", params: "noMicrophone" } } },
        },
        listening: {
          entry: "startListening",
          initial: "waiting",
          on: {
            speechEnded: [
              {
                guard: ({ event }) => !!event.clip,
                target: "#voiceEdit.transcribing",
                actions: assign({ clip: ({ event }) => event.clip }),
              },
              { target: ".waiting" },
            ],
          },
          states: {
            waiting: {
              on: { speechStarted: "hearing" },
              after: { [NO_SPEECH_TIMEOUT_MS]: { target: "#voiceEdit.failed", actions: { type: "setProblem", params: "noSpeech" } } },
            },
            hearing: {
              after: { [LONGEST_UTTERANCE_MS]: { target: "#voiceEdit.failed", actions: { type: "setProblem", params: "longInstruction" } } },
            },
          },
        },
      },
    },

    transcribing: {
      invoke: {
        src: "transcribe",
        input: ({ context }) => context.clip!,
        onDone: [
          { guard: ({ event }) => !/[\p{L}\p{N}]/u.test(event.output), target: "failed", actions: { type: "setProblem", params: "noSpeech" } },
          { guard: ({ event }) => event.output.trim().length > MAX_EDIT_INSTRUCTION, target: "failed", actions: { type: "setProblem", params: "longInstruction" } },
          { target: "working", actions: { type: "take", params: ({ event }) => ({ instruction: event.output.trim(), spoken: true }) } },
        ],
        onError: { target: "failed", actions: { type: "setProblem", params: ({ event }) => problemIn(event.error) } },
      },
      exit: assign({ clip: undefined }),
    },

    working: {
      invoke: {
        src: "edit",
        input: ({ context: { instruction, spoken } }) => ({ instruction, spoken }),
        onDone: [
          { guard: { type: "isUnchanged", params: ({ event }) => event.output }, target: "unchanged" },
          { target: "applying", actions: assign({ result: ({ event }) => event.output }) },
        ],
        onError: [
          { guard: ({ event }) => problemIn(event.error) === "signedOut", target: "closed", actions: "askToSignIn" },
          { target: "failed", actions: { type: "setProblem", params: ({ event }) => problemIn(event.error) } },
        ],
      },
    },

    // Too short to interrupt. Leaving half-way would hide the Undo.
    applying: {
      on: { cancel: {} },
      invoke: {
        src: "apply",
        input: ({ context }) => context.result,
        onDone: [
          { guard: ({ event }) => event.output, target: "done" },
          { target: "leftAlone", actions: assign({ offer: "result" }) },
        ],
        onError: { target: "leftAlone", actions: assign({ offer: "result" }) },
      },
    },

    done: {
      on: { undo: "undoing" },
      after: { [UNDO_OFFER_MS]: "closed" },
    },

    undoing: {
      on: { cancel: {} },
      invoke: {
        src: "undo",
        onDone: [
          { guard: ({ event }) => event.output, target: "undone" },
          { target: "leftAlone", actions: assign({ offer: "original" }) },
        ],
        onError: { target: "leftAlone", actions: assign({ offer: "original" }) },
      },
    },

    undone: { after: { [FAREWELL_MS]: "closed" } },
    unchanged: { after: { [FAREWELL_MS]: "closed" } },

    leftAlone: { on: { copy: "copying" } },

    copying: {
      invoke: {
        src: "copy",
        input: ({ context: { offer, result } }) => ({ offer, result }),
        onDone: "copied",
        onError: { target: "leftAlone", actions: assign({ copyFailed: true }) },
      },
    },

    copied: { after: { [FAREWELL_MS]: "closed" } },

    failed: {
      on: {
        retry: "capturing",
        instruct: { target: "working", actions: { type: "take", params: ({ event }) => ({ instruction: event.instruction, spoken: false }) } },
      },
    },

    closed: { type: "final" },
  },
});
