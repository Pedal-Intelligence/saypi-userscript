/** Worker → page. A page's own scripts cannot send or receive these. */
export const EDIT_SELECTION = "saypi:edit-selection";
export interface EditSelectionMessage {
  type: typeof EDIT_SELECTION;
  /** The menu was opened inside an embedded frame, which we cannot reach. */
  inFrame?: boolean;
  /**
   * The user has turned the extension's microphone off. Asking again opens a
   * tab about it, so do that only if they press "Try again".
   */
  microphoneBlocked?: boolean;
}

/** Page → worker: whether the field in use is one we never read (see sensitiveField.ts). */
export const EDIT_FIELD_SENSITIVE = "saypi:edit-field-sensitive";
export interface EditFieldMessage {
  type: typeof EDIT_FIELD_SENSITIVE;
  sensitive: boolean;
}

/** Limits of `POST /edit`. */
export const MAX_EDIT_TEXT = 8000;
export const MAX_EDIT_INSTRUCTION = 1000;

/**
 * The one-tap instructions. These are sent to the server, so they are written
 * in English for everyone. The text itself keeps its own language.
 */
export const QUICK_EDITS = {
  shorter: "Make this shorter. Keep the meaning and the important details.",
  friendlier: "Make this friendlier and warmer. Keep the meaning.",
  grammar: "Fix the grammar, spelling and punctuation. Change nothing else.",
} as const;
export type QuickEdit = keyof typeof QUICK_EDITS;

/** Why an edit could not go ahead. Each has its own plain message in the panel. */
export type EditProblem =
  | "noSelection" | "tooMuchText" | "sensitive" | "unreachable" | "chatBusy"
  | "noMicrophone" | "noSpeech" | "longInstruction"
  | "signedOut" | "limit" | "failed";

export class VoiceEditError extends Error {
  constructor(public readonly problem: EditProblem) {
    super(`Voice edit: ${problem}`);
    this.name = "VoiceEditError";
  }
}
