import { browser } from "wxt/browser";
import type service from "../StateMachineService";
import { getCallButtonInstance } from "../buttons/CallButton";
import { getDecoratedPrompt } from "../chatbots/PromptElement";
import EventBus from "../events/EventBus";
import getMessage from "../i18n";
import { logger } from "../LoggingModule";
import { likelySupportsOffscreen } from "../UserAgentModule";
import { voiceEditActivity } from "../voice-edit/activity";
import {
  CALL_COMMAND, CALL_PAGE_READY,
  type CallCommand, type CallPageReply, type CallStatus,
} from "./contract";

type Actor = Pick<typeof service.conversationActor, "getSnapshot" | "send">;

/** Hosts add their composer late. Without one by now, this isn't a chat. */
const COMPOSER_TIMEOUT_MS = 15_000;
/** As long as the worker remembers opening a page, which allows for signing in. */
const EXPLAIN_TIMEOUT_MS = 5 * 60_000;

/** In a call, including while the assistant answers. Not a stand-alone read-aloud. */
export function isInCall(state: ReturnType<Actor["getSnapshot"]>): boolean {
  return state.matches("callStarting") || state.matches("listening") ||
    (state.matches("responding") && state.context.lastState === "listening");
}

function hasHandset(): boolean {
  const handset = document.getElementById("saypi-callButton");
  return !!handset && !!getCallButtonInstance()?.owns(handset) && !!getDecoratedPrompt();
}

/**
 * Carries out the worker's `toggle-call` on this chat page.
 *
 * The handset only accepts browser-delivered clicks (#865), so that a page can
 * never open the microphone. This is the other deliberate way in: a browser
 * keyboard command, relayed by the worker over extension messaging. The page
 * has no access to that channel, and nothing here touches the DOM's events.
 */
export function bindCallCommands(actor: Actor): () => void {
  const loaded = Date.now();

  function status(): CallStatus {
    const snapshot = actor.getSnapshot();
    const state = isInCall(snapshot) ? "live"
      : hasHandset()
        ? snapshot.matches("inactive") && !voiceEditActivity.isRecording() && !document.body.classList.contains("locked") ? "ready" : "busy"
        : Date.now() - loaded < COMPOSER_TIMEOUT_MS ? "starting" : "unavailable";
    return {
      state,
      // Firefox holds back the microphone until the page is showing. Chromium
      // records elsewhere, but only lets a page play replies once it was used.
      needsFocus: !likelySupportsOffscreen() || navigator.userActivation?.hasBeenActive === false,
    };
  }

  function perform({ action, before = Infinity }: CallCommand) {
    if (action === "hangup" && isInCall(actor.getSnapshot())) actor.send({ type: "saypi:hangup" });
    if (action === "explain" && status().state === "ready") void explainShortcut();
    if (action !== "start") return status();
    if (status().state !== "ready" || Date.now() > before) return false;
    // The same event as the handset, so the draft guard and the microphone
    // permission check still apply. False means the page declined.
    actor.send({ type: "saypi:call" });
    return isInCall(actor.getSnapshot());
  }

  const listener = (message: any, sender: chrome.runtime.MessageSender, reply: (value: unknown) => void) => {
    // Only the worker: other extension pages in tabs identify themselves.
    if (message?.type !== CALL_COMMAND || sender.id !== chrome.runtime.id || sender.tab) return false;
    reply(perform(message));
    return false;
  };
  chrome.runtime.onMessage.addListener(listener);

  const waiting = window.setInterval(() => {
    const ready = hasHandset();
    if (ready || Date.now() - loaded > EXPLAIN_TIMEOUT_MS) window.clearInterval(waiting);
    if (ready) void explainShortcut();
  }, 500);

  return () => {
    window.clearInterval(waiting);
    chrome.runtime.onMessage.removeListener(listener);
  };
}

/** If the shortcut opened this page, say what to press now that it can take a call. */
async function explainShortcut(): Promise<void> {
  try {
    // Firefox's `chrome` namespace takes a callback here and returns nothing.
    const reply: CallPageReply | undefined = await browser.runtime.sendMessage({ type: CALL_PAGE_READY });
    if (!reply?.explain) return;
    EventBus.emit("saypi:ui:show-notification", {
      message: reply.keys ? getMessage("callShortcutReady", reply.keys) : getMessage("callShortcutReadyNoKeys"),
      type: "text",
      seconds: 20,
      icon: "microphone",
    });
  } catch (error) {
    logger.debug("[Commands] Could not check for a pending shortcut", error);
  }
}
