import { guestAnswer } from "./MessageSelectors";
import EventBus from "../../events/EventBus";

/**
 * Tracks which ChatGPT assistant messages were already on screen when the current
 * voice call started, so auto-read-aloud can tell a *genuinely new* reply (which
 * should be read aloud — #200/#408) apart from a *pre-existing* message (which must
 * stay silent — #245).
 *
 * Why a call-start snapshot instead of the streaming flag alone: new replies are
 * normally marked `data-saypi-unread` while they stream in under our chat-history
 * observer. But on a brand-new chat the chat-history container is only discovered
 * by the progressive backoff search *after* the reply has finished streaming and
 * the SPA has route-changed to `/c/<id>`. The reply is then decorated through the
 * old-message path, which never sets that flag, so every auto-click path skips it
 * as "already read". The decoration path can't distinguish new from old in that
 * race; "was this turn present when the call started" can.
 *
 * Identity is the turn's `data-turn-id`, `data-turn-key` or guest row id — the same id `ChatGPTResponse.messageId`
 * uses — because it survives ChatGPT's React node replacements (an element-identity
 * snapshot would treat a re-rendered existing message as new and re-read it).
 */
let presentAtCallStart: Set<string> | null = null;
// A pending guest row can outlive a call and get its final ID after restart.
let pendingAtCallStart = new WeakSet<Element>();
// The thread the call was placed in, or null if it began on a new chat / project
// page (where the conversation only gets its `/c/<id>` once the first reply arrives).
let callStartThreadId: string | null = null;
let trackingRegistered = false;

// Re-rendering a completed row must not create another speech stream. Native
// playback is gated independently, since it can start after capture completes.
const capturedTurns = new Set<string>();
let currentCall: AbortController | undefined;

export function readAloudTurnId(element: Element): string | undefined {
  if (element.matches(guestAnswer)) {
    const id = element.id.trim();
    if (pendingAtCallStart.has(element)) presentAtCallStart?.add(id);
    return id || undefined;
  }
  return element.getAttribute("data-turn-id")?.trim() ||
    element.closest("[data-turn-key]")?.getAttribute("data-turn-key")?.trim() || undefined;
}

export function trackSpeechTurn(element: Element) {
  const id = readAloudTurnId(element);
  if (!currentCall || !id || !isMessageNewSinceCallStart(id) || capturedTurns.has(id)) return;
  const call = currentCall;
  const reply = new AbortController();
  const cancel = () => reply.abort();
  const release = () => call.signal.removeEventListener("abort", cancel);
  call.signal.addEventListener("abort", cancel, { once: true });
  callStartThreadId ??= threadIdFromPath(window.location.pathname);
  return {
    signal: reply.signal,
    release,
    // React can keep a connected row while changing its owner. Reject the
    // old stream before it can record the new turn as already captured.
    isCurrent() {
      // A new conversation can acquire its URL after the first token.
      if (call === currentCall) callStartThreadId ??= threadIdFromPath(window.location.pathname);
      if (call !== currentCall || readAloudTurnId(element) !== id || !isMessageNewSinceCallStart(id)) {
        cancel();
      }
      return !reply.signal.aborted;
    },
    markCaptured() {
      capturedTurns.add(id);
      release();
    },
  };
}

// Portal callbacks can outlive a call. Keep the identity of the call and its
// already handled turn ids independent of React's individual DOM nodes.
const readThisCall = new Set<string>();

export function trackReadAloudTurn(element: HTMLElement) {
  const call = currentCall;
  const originalId = readAloudTurnId(element);
  return {
    isCurrent() {
      if (!presentAtCallStart || call !== currentCall) return false;
      const id = readAloudTurnId(element);
      if (originalId && id !== originalId) return false;
      if (id && (presentAtCallStart.has(id) || readThisCall.has(id))) return false;
      return !callLeftChatGPTThread();
    },
    markRead() {
      const id = readAloudTurnId(element);
      if (id && presentAtCallStart) readThisCall.add(id);
    },
  };
}

/** The `/c/<id>` or guest `/uc/<id>` thread in a ChatGPT path (also matches `/g/.../c/<id>`), or null. */
function threadIdFromPath(pathname: string): string | null {
  const match = pathname.match(/\/(u?c\/[^/?#]+)/);
  return match ? match[1] : null;
}

/**
 * Bind the first URL a new chat receives. Compare against the live session,
 * since a new call can start in the destination before the route poll runs.
 */
export function callLeftChatGPTThread(pathname = window.location.pathname): boolean {
  if (!currentCall) return false;
  const thread = threadIdFromPath(pathname);
  callStartThreadId ??= thread;
  return thread !== callStartThreadId;
}

/**
 * Snapshot the turn ids currently in the DOM. Called when a call starts; on a
 * brand-new chat this captures nothing, so the first reply is correctly "new".
 */
export function captureMessagesPresentAtCallStart(
  root: ParentNode = document,
  pathname: string = window.location.pathname
): void {
  const ids = new Set<string>();
  pendingAtCallStart = new WeakSet();
  root.querySelectorAll(`[data-turn-id], [data-turn-key], ${guestAnswer}`).forEach((el) => {
    const id = readAloudTurnId(el);
    if (id) ids.add(id);
    if (id?.startsWith("pending-") && el.matches(guestAnswer)) pendingAtCallStart.add(el);
  });
  currentCall?.abort();
  currentCall = new AbortController();
  capturedTurns.clear();
  readThisCall.clear();
  presentAtCallStart = ids;
  callStartThreadId = threadIdFromPath(pathname);
}

/** Drop the snapshot. Called when a call ends so stale state can't read messages. */
export function clearMessagesPresentAtCallStart(): void {
  currentCall?.abort();
  currentCall = undefined;
  capturedTurns.clear();
  readThisCall.clear();
  presentAtCallStart = null;
  pendingAtCallStart = new WeakSet();
  callStartThreadId = null;
}

/**
 * True only when a call is active (a snapshot exists) and this turn was NOT present
 * when the call started. Without a snapshot, or without a usable id, returns false
 * — staying silent rather than risk re-reading an existing message (#245).
 *
 * Also returns false once the user has navigated to a DIFFERENT existing thread than
 * the one the call began in: that thread's messages predate the call and would
 * otherwise be re-read (a #245-style regression). The new-chat → `/c/<id>` and
 * project → thread transitions are exempt because the call began with no thread id.
 */
export function isMessageNewSinceCallStart(
  turnId: string | null | undefined,
  pathname: string = window.location.pathname
): boolean {
  if (!presentAtCallStart) return false;
  if (callStartThreadId !== null && threadIdFromPath(pathname) !== callStartThreadId) {
    return false;
  }
  const id = turnId?.trim();
  if (!id) return false;
  return !presentAtCallStart.has(id);
}

/** Idempotently wire the snapshot to the call lifecycle. */
export function initCallStartTracking(): void {
  if (trackingRegistered) return;
  trackingRegistered = true;
  EventBus.on("session:started", () => captureMessagesPresentAtCallStart());
  EventBus.on("session:ended", () => clearMessagesPresentAtCallStart());
}
