import { getDecoratedPrompt } from "../PromptElement";
import { findSendButton } from "./ComposerSelectors";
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
  return {
    signal: reply.signal,
    release,
    // React can keep a connected row while changing its owner. Reject the
    // old stream before it can record the new turn as already captured.
    isCurrent() {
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

// A call on a landing page has no thread yet. Opening a previous conversation
// must not make its history the first "reply". Keep no prompt text.
let landingPath = "";
let pendingSend: { at: number; editor?: WeakRef<HTMLElement> } | undefined;
const FIRST_URL_WINDOW_MS = 30_000;

function isCleared(editor: HTMLElement | undefined): boolean {
  return !!editor && !(editor instanceof HTMLTextAreaElement ? editor.value : editor.textContent)?.trim();
}

// Capture before dispatch. A synchronous handler may change the URL or
// restart the call, and a guest form may fall through to a raw POST.
export function trackChatGPTSubmit(prompt: HTMLElement, pathname = window.location.pathname) {
  if (!currentCall || callStartThreadId || pathname !== landingPath) return;
  const call = currentCall;
  return () => {
    if (call === currentCall) {
      pendingSend = { at: performance.now(), editor: isCleared(prompt) ? undefined : new WeakRef(prompt) };
    }
  };
}

// Settle a pending gesture before a different action can clear the draft.
// For instance, opening history may reset an editor whose Send was cancelled.
function settleSend(event: Event): void {
  if (!event.isTrusted || !pendingSend?.editor) return;
  if (isCleared(pendingSend.editor.deref())) pendingSend.editor = undefined;
  else pendingSend = undefined;
}

function observeManualSend(event: MouseEvent | KeyboardEvent): void {
  if (!event.isTrusted || callStartThreadId || !(event.target instanceof Element)) return;
  settleSend(event);
  if (event instanceof MouseEvent && event.target.closest("a[href]")) {
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.target.closest('a[target="_blank"]')) {
      pendingSend = undefined;
    }
    return;
  }
  if (event instanceof KeyboardEvent && (event.key !== "Enter" || event.isComposing ||
      event.keyCode === 229 || event.repeat || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) return;
  const prompt = getDecoratedPrompt();
  if (!prompt || isCleared(prompt)) return;
  const clicked = event.target.closest("button");
  if (event instanceof KeyboardEvent ? !prompt.contains(event.target) : !clicked) return;
  const sent = trackChatGPTSubmit(prompt);
  if (!sent) return;
  const send = findSendButton(prompt);
  if (send) {
    if (!clicked || clicked === send) sent();
    return;
  }

  // A translated button can be safe to use manually but unknown to automation.
  // A form can emit a trusted submit from script, so only consider it during
  // this specific gesture and only for the composer's own submit slot.
  const form = prompt.closest("form");
  if (!form) return;
  const confirm = (event: SubmitEvent) => {
    if (event.isTrusted && (!clicked || clicked === event.submitter) &&
        event.submitter?.matches('[data-composer-trailing-controls="true"] button[type="submit"]:not([data-testid])')) {
      sent();
    }
  };
  form.addEventListener("submit", confirm, { once: true, capture: true });
  setTimeout(() => form.removeEventListener("submit", confirm, true), 0);
}

/**
 * Bind the first URL a new chat receives. Compare against the live session,
 * since a new call can start in the destination before the route poll runs.
 */
export function callLeftChatGPTThread(pathname = window.location.pathname): boolean {
  if (!currentCall) return false;
  const thread = threadIdFromPath(pathname);
  if (callStartThreadId) return thread !== callStartThreadId;
  if (pathname === landingPath) return false;
  if (!thread || !pendingSend || performance.now() - pendingSend.at > FIRST_URL_WINDOW_MS) return true;
  // A cancelled button or Enter handled by autocomplete can leave a complete
  // draft behind. Only accept a URL after the original editor clears.
  if (pendingSend.editor && !isCleared(pendingSend.editor.deref())) return true;
  pendingSend = undefined;
  callStartThreadId = thread;
  return false;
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
  currentCall = new window.AbortController();
  capturedTurns.clear();
  readThisCall.clear();
  presentAtCallStart = ids;
  callStartThreadId = threadIdFromPath(pathname);
  landingPath = pathname;
  pendingSend = undefined;
  if (!callStartThreadId) {
    const options = { capture: true, signal: currentCall.signal };
    document.addEventListener("pointerdown", settleSend, options);
    document.addEventListener("click", observeManualSend, options);
    document.addEventListener("keydown", observeManualSend, options);
    // Browser history traversal is never the result of a first Send.
    window.addEventListener("popstate", event => {
      if (event.isTrusted) pendingSend = undefined;
    }, options);
    document.addEventListener("beforeinput", event => {
      if (event.target === pendingSend?.editor?.deref()) settleSend(event);
    }, options);
  }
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
  pendingSend = undefined;
  landingPath = "";
}

/**
 * True only when a call is active (a snapshot exists) and this turn was NOT present
 * when the call started. Without a snapshot, or without a usable id, returns false
 * — staying silent rather than risk re-reading an existing message (#245).
 *
 * Also returns false once the user has navigated to a DIFFERENT existing thread than
 * the one the call began in: that thread's messages predate the call and would
 * otherwise be re-read (a #245-style regression). The new-chat → `/c/<id>` and
 * project → thread transitions only belong to the call after Send.
 */
export function isMessageNewSinceCallStart(
  turnId: string | null | undefined,
  pathname: string = window.location.pathname
): boolean {
  if (!presentAtCallStart) return false;
  if (callLeftChatGPTThread(pathname)) return false;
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
