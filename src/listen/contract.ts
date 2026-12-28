/** Worker → page. A page's own scripts cannot send or receive these. */
export const LISTEN = "saypi:listen";
export interface ListenMessage {
  type: typeof LISTEN;
  /** From the menu, which only appears on a selection. The shortcut may offer the whole page. */
  fromMenu?: boolean;
  /**
   * What the browser says is selected. Only used where the page can't be read
   * for itself, such as an embedded frame.
   */
  selection?: string;
}

/**
 * Page → worker: held open while speech is wanted. The worker answers with a
 * MicStatus straight away, and again whenever that changes.
 */
export const LISTEN_PORT = "saypi-listen";
export interface MicStatus {
  /** Any tab has the microphone, for a call, dictation or a voice edit. */
  micOpen: boolean;
}

/** `chrome.storage.local` key. Absent means the recommended everyday voice. */
export const LISTEN_VOICE_KEY = "listenVoiceId";
/** `chrome.storage.local` key. Absent means the "Speaking speed" in Settings. */
export const LISTEN_SPEED_KEY = "listenSpeed";

/**
 * The most we read in one go, in characters. About a quarter of an hour of
 * English. Everyday voices spend one credit on 20 characters.
 */
export const MAX_LISTEN_TEXT = 12_000;

/** Why a listen could not go ahead or carry on. Each has its own message. */
export type ListenProblem = "nothingToRead" | "noEverydayVoice" | "signedOut" | "outOfCredit" | "failed";

export class ListenError extends Error {
  constructor(public readonly problem: ListenProblem) {
    super(`Listen: ${problem}`);
    this.name = "ListenError";
  }
}
