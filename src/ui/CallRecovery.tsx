import type service from "../StateMachineService";
import { getCallButtonInstance } from "../buttons/CallButton";
import { getDecoratedPrompt } from "../chatbots/PromptElement";
import { chatGPTRoute } from "../chatbots/chatgpt/VoiceDraft";
import EventBus from "../events/EventBus";
import { phaseFor } from "../focus/motion";
import type { FocusHost } from "../focus/palette";
import { openCallProblemReport, type CallProblemReport } from "./CallProblemReport";
import { CallRecoveryNotice } from "./CallRecoveryNotice";
import { mountInto, unmountFrom } from "./preact/mount";

type Actor = Pick<typeof service.conversationActor, "getSnapshot" | "send" | "subscribe">;
type Reporting = { host: FocusHost; send: (details: CallProblemReport) => Promise<boolean> };

// This binding has no reporting capability by default. Only the interruption
// action can create a notice. A session ending alone is never evidence of loss.
export function bindCallRecovery(actor: Actor, reporting?: Reporting) {
  let clear: (() => void) | undefined;

  function interrupted() {
    clear?.();
    const editor = getDecoratedPrompt();
    if (!editor) return;
    // The same composer can be reused for a different thread. As in the
    // draft guard, compare the local route only for this notice's lifetime.
    const route = chatGPTRoute();
    const phase = reporting ? phaseFor(actor.getSnapshot()) : undefined;
    const slot = document.createElement("div");
    slot.className = "saypi-call-recovery-slot";
    document.body.append(slot);
    let reportStarted = false;
    let dialog: (() => void) | undefined;
    const anchor = editor.closest<HTMLElement>(".saypi-prompt-container, form") ?? editor;

    function sameChat() {
      return slot.isConnected && editor === getDecoratedPrompt() && route === chatGPTRoute();
    }

    function position() {
      if (!sameChat()) return dismiss();
      if (document.documentElement.classList.contains("immersive-view")) return;
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(440, Math.max(0, window.innerWidth - 24));
      const x = Math.max(12, Math.min(rect.left + (rect.width - width) / 2, window.innerWidth - width - 12));
      const above = rect.top;
      const below = window.innerHeight - rect.bottom;
      const useTop = above >= 200 || above >= below;
      slot.style.setProperty("--recovery-left", x + "px");
      slot.style.setProperty("--recovery-top", useTop ? "auto" : Math.max(12, rect.bottom + 10) + "px");
      slot.style.setProperty("--recovery-bottom", useTop ? Math.max(12, window.innerHeight - rect.top + 10) + "px" : "auto");
      slot.style.setProperty("--recovery-available", Math.max(80, (useTop ? above : below) - 22) + "px");
    }

    const observer = new window.MutationObserver(position);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    observer.observe(document.body, { childList: true });
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(position) : undefined;
    resize?.observe(anchor);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    window.addEventListener("popstate", position);
    window.addEventListener("pagehide", dismiss);
    // pushState doesn't dispatch popstate. Only watch while a notice exists.
    const timer = window.setInterval(() => { if (!sameChat()) dismiss(); }, 500);

    function dismiss() {
      if (clear !== dismiss) return;
      clear = undefined;
      window.clearInterval(timer);
      observer.disconnect();
      resize?.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("popstate", position);
      window.removeEventListener("pagehide", dismiss);
      dialog?.();
      unmountFrom(slot);
      slot.remove();
    }

    function ready() {
      if (!sameChat() || !actor.getSnapshot().matches("inactive")) {
        dismiss();
        return false;
      }
      return clear === dismiss && !document.body.classList.contains("locked");
    }

    function closeAndRestore() {
      const ownedFocus = slot.contains(document.activeElement);
      dismiss();
      if (ownedFocus) document.getElementById("saypi-callButton")?.focus({ preventScroll: true });
    }

    function retry() {
      if (!ready()) return;
      const handset = document.getElementById("saypi-callButton");
      if (!handset || !getCallButtonInstance()?.owns(handset)) return dismiss();
      // Restoring focus can synchronously navigate, start another call or
      // replace the editor. Revalidate after the host's focus handlers.
      if (slot.contains(document.activeElement)) handset.focus({ preventScroll: true });
      if (!ready() || !handset.isConnected || handset !== document.getElementById("saypi-callButton") ||
          !getCallButtonInstance()?.owns(handset) || !handset.onclick ||
          (handset.checkVisibility
            ? !handset.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
            : window.getComputedStyle(handset).display === "none" || window.getComputedStyle(handset).visibility === "hidden") ||
          handset.matches(":disabled, [aria-disabled=true]") || handset.closest("[hidden],[inert]")) {
        return dismiss();
      }
      dismiss();
      // Same draft guard and microphone permission path as a fresh pickup.
      // No restore point, queued utterance, host keyboard event or report.
      actor.send({ type: "saypi:call" });
    }

    function show(sent = false) {
      function report() {
        if (!ready() || !reporting || reportStarted || !phase) return;
        dialog?.();
        dialog = openCallProblemReport({
          phase, host: reporting.host,
          send: async details => {
            if (!ready() || reportStarted) return false;
            // A closed preview or lost acknowledgement cannot prove that
            // delivery failed. Never offer a second send for this incident.
            reportStarted = true;
            show();
            return reporting.send(details);
          },
          onSent: () => {
            if (!ready()) return;
            show(true);
            slot.querySelector<HTMLElement>(".saypi-call-recovery-retry")?.focus({ preventScroll: true });
          },
        });
      }
      mountInto(slot, <CallRecoveryNotice onRetry={retry} onDismiss={closeAndRestore}
        onReport={reporting && !reportStarted ? report : undefined} sent={sent} />);
    }

    clear = dismiss;
    show();
    position();
  }

  EventBus.on("saypi:callInterrupted", interrupted);
  const subscription = actor.subscribe(state => {
    if (clear && !state.matches("inactive")) clear();
  });
  return () => {
    EventBus.off("saypi:callInterrupted", interrupted);
    subscription.unsubscribe();
    clear?.();
  };
}
