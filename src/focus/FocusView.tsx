import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { mountInto, unmountFrom } from "../ui/preact/mount";
import getMessage from "../i18n";
import type service from "../StateMachineService";
import { getCallButtonInstance } from "../buttons/CallButton";
import { type Phase, phaseFor } from "./motion";
import type { FocusHost } from "./palette";
import { startScene } from "./scene";

interface FocusOptions {
  host: FocusHost;
  name: string;
  actor: Pick<typeof service.conversationActor, "getSnapshot" | "subscribe" | "send">;
  exit: () => void;
  unlock: () => void;
  createThemeButton: (container: HTMLElement) => HTMLButtonElement;
}

const messages: Record<Phase, string> = {
  idle: "callNotStarted", connecting: "callStarting", listening: "assistantIsListening",
  user: "assistantIsListening", interrupting: "userStartedInterrupting", transcribing: "dictationPlaceholderTranscribing",
  thinking: "assistantIsThinking", writing: "assistantIsWriting", pi: "assistantIsSpeaking",
};

// Keep the host-mounted controls and their existing click handlers. Pi's
// toolbar can be absent on startup, so Focus also needs a way out on its own.
function borrow(button: HTMLElement, slot: HTMLElement) {
  const marker = document.createComment("Say, Pi Focus");
  button.replaceWith(marker);
  slot.append(button);
  return () => marker.replaceWith(button);
}

function visible(element: HTMLElement | null): element is HTMLElement {
  return !!element && element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
}

function dialogOpen() {
  return Array.from(document.querySelectorAll<HTMLElement>(
    'dialog[open], [role="dialog"], [role="alertdialog"]'
  )).some(visible);
}

// The call and screen lock buttons live outside the canvas container. Keep
// Tab off the obscured chat while leaving dialogs their own keyboard handling.
function cycleControls(event: KeyboardEvent) {
  if (event.key !== "Tab" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || dialogOpen()) return;
  const controls = focusControls();
  if (!controls.length) return;
  if (event.shiftKey) controls.reverse();
  const index = controls.findIndex(button => button === document.activeElement);
  event.preventDefault();
  controls[(index + 1) % controls.length].focus({preventScroll: true});
}

function focusControls() {
  const unlock = document.getElementById("saypi-unlockButton");
  return visible(unlock) ? [unlock] : [
    document.getElementById("saypi-exit-button"),
    document.getElementById("saypi-themeToggleButton"),
    document.getElementById("saypi-lockButton"),
    document.getElementById("saypi-callButton"),
    ...document.querySelectorAll<HTMLElement>(
      ".saypi-auth-toast button, #saypi-notification.active button, .saypi-vad-status-indicator button"
    ),
  ].filter(visible).filter(button => !button.matches(":disabled"));
}

// ProseMirror needs to focus the real editor to insert a voice draft.
// ChatGPT also opens a portal to activate Read Aloud. Let those operations
// finish, then move the keyboard back to the control the speaker was using.
function keepFocusOnControls() {
  let previous: HTMLElement | undefined;
  let timer: ReturnType<typeof setTimeout>;
  function restore() {
    if (dialogOpen()) return;
    const controls = focusControls();
    if (controls.some(control => control === document.activeElement)) return;
    const target = previous && controls.includes(previous) ? previous : controls[0];
    target?.focus({preventScroll: true});
  }
  function onFocus(event: FocusEvent) {
    if (!(event.target instanceof HTMLElement)) return;
    clearTimeout(timer);
    if (focusControls().includes(event.target)) {
      previous = event.target;
      return;
    }
    // Allow the native menu to open and resolve before moving focus away.
    const menu = event.target.closest('[aria-haspopup="menu"], [role="menu"]');
    timer = setTimeout(restore, menu ? 400 : 0);
  }
  function onKey(event: KeyboardEvent) {
    if (event.key === "Tab") return cycleControls(event);
    if (!event.isTrusted || event.key === "Escape" || dialogOpen()) return;
    if (focusControls().some(control => control === event.target)) return;
    // Never let a real keystroke reach a hidden composer during the handoff.
    if (!event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      restore();
    }
  }
  document.addEventListener("focusin", onFocus);
  document.addEventListener("keydown", onKey, true);
  return () => {
    clearTimeout(timer);
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("keydown", onKey, true);
  };
}

function FocusView({actor, exit, unlock, createThemeButton, host, name}: FocusOptions) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const closeSlot = useRef<HTMLDivElement>(null);
  const themeSlot = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>(() => phaseFor(actor.getSnapshot()));
  const [hasExit] = useState(() => !!document.getElementById("saypi-exit-button"));

  useLayoutEffect(() => {
    const close = document.getElementById("saypi-exit-button");
    const theme = document.getElementById("saypi-themeToggleButton");
    const returnClose = hasExit && close && borrow(close, closeSlot.current!);
    const returnTheme = theme && borrow(theme, themeSlot.current!);
    if (!theme) createThemeButton(themeSlot.current!);
    const releaseKeyboard = keepFocusOnControls();
    if (!dialogOpen()) close?.focus({preventScroll: true});

    const ctx = canvas.current?.getContext("2d");
    const scene = ctx && startScene(ctx, phase, undefined, host);
    const subscription = actor.subscribe(state => {
      const current = phaseFor(state);
      scene?.change(current);
      setPhase(current);
    });

    return () => {
      releaseKeyboard();
      unlock();
      subscription.unsubscribe();
      scene?.dispose();
      if (returnClose) returnClose();
      returnTheme?.();
      if (!dialogOpen()) {
        const launcher = host === "pi" ? ".immersive-mode-button" : ".saypi-focus-entry";
        document.querySelector<HTMLElement>(launcher)?.focus({preventScroll: true});
      }
    };
  }, []);

  return (
    <div class="saypi-focus" data-phase={phase}>
      <div class="saypi-focus-corner" ref={closeSlot}>
        {!hasExit && <button id="saypi-exit-button" type="button" aria-label={getMessage("exitImmersiveModeLong")} onClick={exit} />}
      </div>
      <div class="saypi-focus-corner saypi-focus-theme" ref={themeSlot} />
      <canvas aria-hidden="true" ref={canvas} />
      <div role="status" class="saypi-focus-status">{getMessage(messages[phase], name)}</div>
    </div>
  );
}

// Focus can outlive the host composer. Do not leave an open mic behind
// when there is no usable handset to return to. Standalone playback has
// no microphone and does not belong to a call.
function checkReturnedHandset(actor: FocusOptions["actor"]) {
  const state = actor.getSnapshot();
  const starting = state.matches("callStarting");
  if (!starting && !state.matches("listening") &&
      !(state.matches("responding") && state.context.lastState === "listening")) return;

  const handsets = document.querySelectorAll<HTMLButtonElement>("button#saypi-callButton");
  const button = handsets[0];
  // A cloned composer copies our IDs but not the handlers. Retire both
  // copies and let bootstrap rebuild the controls from the stopped actor.
  if (button && (handsets.length > 1 || !getCallButtonInstance()?.owns(button))) {
    actor.send({ type: "saypi:hangup" });
    document.querySelectorAll("button#saypi-callButton, button.saypi-focus-entry").forEach(control => control.remove());
    return;
  }
  const box = button?.getBoundingClientRect();
  // During startup the real handset intentionally has no click handler.
  if (!box?.width || !box.height || !visible(button) || button.matches(":disabled") ||
      button.closest("[hidden], [inert]") ||
      button.checkVisibility?.({ checkOpacity: true }) === false ||
      getComputedStyle(button).pointerEvents === "none" || (!starting && !button.onclick)) {
    actor.send({ type: "saypi:hangup" });
  }
}

export function bindFocus(container: HTMLElement, options: FocusOptions) {
  const root = document.documentElement;
  let active = false;
  // The host can replace its root classes before or during Focus. Keep the
  // initial device flag since resizing a desktop window must not add Lock.
  const mobile = root.classList.contains("mobile-device");
  function sync() {
    const show = root.classList.contains("immersive-view");
    if (show === active) return;
    active = show;
    if (mobile) root.classList.add("mobile-device");
    if (show) {
      mountInto(container, <FocusView {...options} />);
    } else {
      // A host theme reset can replace the entire root class list. Return
      // the handset and remove Escape handling just as Close would.
      if (!root.classList.contains("desktop-view")) options.exit();
      unmountFrom(container);
      // A replacement row can arrive in the same mutation batch as Close.
      // Let bootstrap put the handset back before deciding to end the call.
      queueMicrotask(() => {
        if (!root.classList.contains("immersive-view")) checkReturnedHandset(options.actor);
      });
    }
  }
  const observer = new MutationObserver(sync);
  observer.observe(root, { attributes: true, attributeFilter: ["class"] });
  sync();
  return () => {
    observer.disconnect();
    unmountFrom(container);
  };
}
