import { watchCallRoute } from "../CallRoute";
import { findSendButton } from "./ComposerSelectors";
import { chatGPTRoute } from "./VoiceDraft";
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
let trackingRegistered = false;

// Re-rendering a completed row must not create another speech stream. Native
// playback is gated independently, since it can start after capture completes.
const capturedTurns = new Set<string>();
let currentCall: ReturnType<typeof watchCallRoute> | undefined;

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
let releasePlayback: (() => void) | undefined;

export function trackReadAloudTurn(element: HTMLElement) {
  const call = currentCall;
  const originalId = readAloudTurnId(element);
  return {
    signal: call?.signal,
    isCurrent() {
      if (!presentAtCallStart || call !== currentCall) return false;
      const id = readAloudTurnId(element);
      if (originalId && id !== originalId) return false;
      if (id && (presentAtCallStart.has(id) || readThisCall.has(id))) return false;
      return !callLeftChatGPTThread();
    },
    markRead(release?: () => void) {
      releasePlayback?.();
      releasePlayback = release;
      const id = readAloudTurnId(element);
      if (id && presentAtCallStart) readThisCall.add(id);
    },
  };
}

// A call belongs to one privacy mode. Use the same URL as voice drafts,
// but changing the model or a fragment alone should not end the call.
const temporary = "?temporary-chat=true";
const threadPath = /\/(u?c\/[^/?#]+)/;
function callRoute(route = chatGPTRoute()): string {
  if (!route.includes("?") && !route.includes("#")) return route;
  const { pathname, searchParams } = new URL(route, window.location.origin);
  const mode = searchParams.get("temporary-chat");
  if (mode === "true") return pathname + temporary;
  // Only a first thread assignment needs to distinguish an explicit
  // switch to regular chat from ChatGPT dropping the query after Send.
  if (mode === "false" && threadPath.test(pathname)) return pathname + "?temporary-chat=false";
  return pathname;
}

/** The `/c/<id>` or guest `/uc/<id>` thread in a ChatGPT path (also matches `/g/.../c/<id>`), or null. */
function threadIdFromPath(route: string, fromLanding?: string): string | null {
  const match = route.match(threadPath);
  if (!match) return null;
  const isTemporary = route.endsWith(temporary);
  if (fromLanding && route.includes("?") && fromLanding.endsWith(temporary) !== isTemporary) return null;
  return match[1] + (isTemporary ? temporary : "");
}

function confirmManualSend(prompt: HTMLElement, clicked: HTMLButtonElement | null, sent: () => void) {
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

export function trackChatGPTSubmit(prompt: HTMLElement, route?: string) {
  return currentCall?.trackSubmit(prompt, callRoute(route));
}

export function callLeftChatGPTThread(route?: string): boolean {
  return currentCall?.hasLeft(callRoute(route)) ?? false;
}

// Own the route while microphone permission is pending. Read Aloud must
// still wait for the message snapshot taken when the call actually starts.
export function startChatGPTCall(route?: string) {
  clearMessagesPresentAtCallStart();
  releasePlayback?.();
  releasePlayback = undefined;
  currentCall = watchCallRoute(callRoute(route), threadIdFromPath, confirmManualSend, callRoute);
}

/**
 * Snapshot the turn ids currently in the DOM. Called when a call starts; on a
 * brand-new chat this captures nothing, so the first reply is correctly "new".
 */
export function captureMessagesPresentAtCallStart(
  root: ParentNode = document,
  route?: string
): void {
  if (!currentCall || presentAtCallStart) startChatGPTCall(route);
  const ids = new Set<string>();
  root.querySelectorAll(`[data-turn-id], [data-turn-key], ${guestAnswer}`).forEach((el) => {
    const id = readAloudTurnId(el);
    if (id) ids.add(id);
    if (id?.startsWith("pending-") && el.matches(guestAnswer)) pendingAtCallStart.add(el);
  });
  presentAtCallStart = ids;
}

/** Drop the snapshot. Called when a call ends so stale state can't read messages. */
export function clearMessagesPresentAtCallStart(): void {
  currentCall?.abort();
  currentCall = undefined;
  capturedTurns.clear();
  readThisCall.clear();
  presentAtCallStart = null;
  pendingAtCallStart = new WeakSet();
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
  route?: string
): boolean {
  if (!presentAtCallStart) return false;
  if (callLeftChatGPTThread(route)) return false;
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
