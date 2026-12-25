import type { ChatbotId } from "../chatbots/ChatbotIdentifier";

/**
 * Browser commands declared under `commands` in wxt.config.ts. The manifest
 * keeps its own literal because it is a founder-gated file. MV3 accepts at
 * most four suggested keys, so spend them carefully.
 */
export type CommandName = "toggle-call" | "edit-selection" | "listen";

/** Worker → chat page. A page's own scripts cannot send or receive these. */
export const CALL_COMMAND = "saypi:call-command";
/** `explain`: ask with CALL_PAGE_READY again, for a page that was too busy before. */
export type CallAction = "status" | "start" | "hangup" | "explain";
export interface CallCommand {
  type: typeof CALL_COMMAND;
  action: CallAction;
  /** Clock time after which a `start` is stale and must be refused. */
  before?: number;
}

/**
 * - `live`: a call is starting, listening or waiting for its reply.
 * - `ready`: the handset is showing and could start one.
 * - `busy`: it can't right now. The screen is locked, a reply is playing or
 *   voice edit has the microphone.
 * - `starting`: the page loaded moments ago and has no handset yet.
 * - `unavailable`: there is nowhere to talk here, such as a sign-in page.
 */
export interface CallStatus {
  state: "live" | "ready" | "busy" | "starting" | "unavailable";
  /** The browser only opens the microphone, or plays sound, once it is shown. */
  needsFocus: boolean;
}

/** Chat page → worker, once the composer is decorated. */
export const CALL_PAGE_READY = "saypi:call-page-ready";
/** The reply for a page the shortcut opened. `keys` is empty when unassigned. */
export interface CallPageReply {
  explain: boolean;
  keys: string;
}

/** Whichever document has the microphone open holds this port. See micPort.ts. */
export const MIC_PORT = "saypi-mic-open";

export type Assistant = Exclude<ChatbotId, "web">;
export const ASSISTANTS: Record<Assistant, { name: string; url: string }> = {
  pi: { name: "Pi", url: "https://pi.ai/talk" },
  claude: { name: "Claude", url: "https://claude.ai/new" },
  chatgpt: { name: "ChatGPT", url: "https://chatgpt.com/" },
};
