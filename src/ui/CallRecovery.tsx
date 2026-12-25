import type service from "../StateMachineService";
import { getCallButtonInstance } from "../buttons/CallButton";
import { getDecoratedPrompt } from "../chatbots/PromptElement";
import { chatGPTRoute } from "../chatbots/chatgpt/VoiceDraft";
import { FORGOTTEN_CALL_MS } from "../commands/forgottenCall";
import EventBus from "../events/EventBus";
import { phaseFor } from "../focus/motion";
import type { FocusHost } from "../focus/palette";
import { initialProblem, type CallProblem } from "../feedback/CallProblem";
import { CallProblemDialog } from "./CallProblemDialog";
import { isReportFollowupTap, registerReport } from "./reportFocus";
import { CallRecoveryNotice } from "./CallRecoveryNotice";
import { mountInto, unmountFrom } from "./preact/mount";

type Actor = Pick<typeof service.conversationActor, "getSnapshot" | "send" | "subscribe">;

// Offer recovery after a confirmed input loss, or after we ended a call that had
// gone quiet. A normal call ending stays quiet.
type Reporting = {host: FocusHost; send: (details: CallProblem) => Promise<boolean>};

export function bindCallRecovery(actor: Actor, reporting?: Reporting) {
  let clear: (() => void) | undefined;

  const interrupted = () => offer(reporting);
  // Ending a forgotten call is what we meant to do, so there's no problem to report.
  const forgotten = () => offer(undefined, FORGOTTEN_CALL_MS / 60_000);

  function offer(reporting?: Reporting, quietMinutes?: number) {
    clear?.();
    const editor = getDecoratedPrompt();
    if (!editor) return;
    // The same composer can be reused for a different thread. As in the
    // draft guard, compare the local route only for this notice's lifetime.
    const route = chatGPTRoute();
    const initial = reporting ? initialProblem(reporting.host, phaseFor(actor.getSnapshot())) : undefined;
    let closePreview: (() => void) | undefined;
    const slot = document.createElement("div");
    slot.className = "saypi-call-recovery-slot";
    document.body.append(slot);
    const anchor = editor.closest<HTMLElement>(".saypi-prompt-container, form") ?? editor;

    function sameChat() {
      return slot.isConnected && editor === getDecoratedPrompt() && route === chatGPTRoute();
    }

    function position() {
      if (!sameChat()) return dismiss();
      if (closePreview && document.body.classList.contains("locked")) closePreview();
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
    observer.observe(document.body, { childList: true, attributes: true, attributeFilter: ["class"] });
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
      closePreview?.();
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

    function retry(event: MouseEvent) {
      if (isReportFollowupTap(event) || closePreview || !ready()) return;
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
      // No restore point, queued utterance or host keyboard event.
      actor.send({ type: "saypi:call" });
    }

    let sending = false;
    let result: "sent" | "uncertain" | undefined;
    function showNotice() {
      mountInto(slot, <CallRecoveryNotice onRetry={retry} onDismiss={closeAndRestore}
        preview={reporting && !result ? preview : undefined} result={result} quietMinutes={quietMinutes} />);
    }

    function preview(event: MouseEvent) {
      if (!ready() || !initial || !reporting || sending || result || closePreview) return;
      const openingTap = event.detail > 0
        ? {x:event.clientX, y:event.clientY, time:event.timeStamp} : undefined;
      const host = document.createElement("div");
      const container = document.createElement("div");
      host.attachShadow({mode:"closed"}).append(container);
      slot.append(host);
      const release = registerReport(host);
      const removal = new window.MutationObserver(() => {
        if (host.parentElement !== slot) close();
      });
      removal.observe(slot, {childList:true});
      slot.classList.add("saypi-previewing");
      function close() {
        if (closePreview !== close) return;
        closePreview = undefined;
        removal.disconnect();
        slot.classList.remove("saypi-previewing");
        release();
        unmountFrom(container);
        host.remove();
      }
      function cancel() {
        if (sending || closePreview !== close) return;
        close();
        slot.querySelector<HTMLElement>(".saypi-call-recovery-report")?.focus();
      }
      async function submit(value: CallProblem) {
        if (sending || result || closePreview !== close || host.parentElement !== slot || !ready()) return;
        sending = true;
        draw();
        // An absent acknowledgement doesn't prove delivery failed. One
        // attempt only, with no background retry or persisted payload.
        let accepted = false;
        try { accepted = await reporting!.send(value); } catch { /* Unconfirmed */ }
        if (clear !== dismiss) return;
        result = accepted ? "sent" : "uncertain";
        sending = false;
        close();
        if (!sameChat()) return dismiss();
        showNotice();
        if (ready()) slot.querySelector<HTMLElement>(".saypi-call-recovery-retry")?.focus();
      }
      function draw() {
        mountInto(container, <CallProblemDialog initial={initial!} openingTap={openingTap}
          sending={sending} onSend={submit} onCancel={cancel} />);
      }
      closePreview = close;
      try { draw(); } catch { close(); }
    }

    clear = dismiss;
    showNotice();
    position();
  }

  EventBus.on("saypi:callInterrupted", interrupted);
  EventBus.on("saypi:callForgotten", forgotten);
  const subscription = actor.subscribe(state => {
    if (clear && !state.matches("inactive")) clear();
  });
  return () => {
    EventBus.off("saypi:callInterrupted", interrupted);
    EventBus.off("saypi:callForgotten", forgotten);
    subscription.unsubscribe();
    clear?.();
  };
}
