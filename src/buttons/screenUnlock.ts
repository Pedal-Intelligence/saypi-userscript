import type { ActorRefFrom } from "xstate";
import type { machine } from "../state-machines/ScreenLockMachine";
import getMessage from "../i18n";

// A touch shield and a Tab loop do not cover a screen reader's button list.
// Leave the live status, the host editor and any foreground dialog available.
export function coverForScreenLock(control: HTMLElement) {
  if (control.inert) return;
  control.inert = true;
  control.dataset.saypiLockCover = "";
}

export function uncoverAfterScreenLock() {
  document.querySelectorAll<HTMLElement>(":is(.saypi-focus-corner, #saypi-callButton)[data-saypi-lock-cover]").forEach(control => {
    control.inert = false;
    delete control.dataset.saypiLockCover;
  });
}

// Keyboard activation is immediate. A pointer must stay on Unlock for the
// whole hold, within the same locked session, even if Focus is reopened.
export function bindUnlockHold(
  button: HTMLButtonElement,
  actor: ActorRefFrom<typeof machine>,
  unlock: () => void,
) {
  // Once the hold completes, Lock replaces Unlock under the finger. Suppress
  // the compatibility click on lift so it cannot lock the screen again.
  button.addEventListener("touchstart", event => event.preventDefault(), { passive: false });

  let holding = false;
  button.addEventListener("pointerdown", event => {
    if (!event.isTrusted || holding || !event.isPrimary || event.button !== 0 || !actor.getSnapshot().matches("Locked")) return;
    const { pointerId } = event;
    button.setPointerCapture(pointerId);
    holding = true;

    const hint = document.getElementById("saypi-unlock-instruction");
    if (hint) hint.textContent = getMessage("continueUnlocking");
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      const completed = button.hasPointerCapture(pointerId) && button.isConnected && !document.hidden;
      cancel();
      if (completed) unlock();
    }, 1500);

    // Exiting Focus unlocks the actor without necessarily ending the pointer.
    const subscription = actor.subscribe(state => {
      if (!state.matches("Locked")) cancel();
    });
    function cancel() {
      clearTimeout(timer);
      subscription.unsubscribe();
      controller.abort();
      holding = false;
      if (button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId);
      if (hint) hint.textContent = getMessage("unlockInstruction");
    }

    const end = (e: PointerEvent) => {
      if (e.pointerId === pointerId) cancel();
    };
    button.addEventListener("pointerup", end, { signal });
    button.addEventListener("pointercancel", end, { signal });
    button.addEventListener("lostpointercapture", end, { signal });
    // Captured pointers still deliver moves to this button when dragged off it.
    button.addEventListener("pointermove", e => {
      if (e.pointerId === pointerId && !button.contains(document.elementFromPoint(e.clientX, e.clientY))) cancel();
    }, { signal });
    window.addEventListener("blur", cancel, { signal });
    document.addEventListener("visibilitychange", cancel, { signal });
  });
}
