import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { mountInto, unmountFrom } from "../ui/preact/mount";
import getMessage from "../i18n";
import { type ConversationSnapshot, type Phase, phaseFor } from "./motion";
import { startScene } from "./scene";

interface FocusOptions {
  actor: {
    getSnapshot(): ConversationSnapshot;
    subscribe(listener: (state: ConversationSnapshot) => void): {unsubscribe(): void};
  };
  exit: () => void;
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
  const unlock = document.getElementById("saypi-unlockButton");
  const controls = visible(unlock) ? [unlock] : [
    document.getElementById("saypi-exit-button"),
    document.getElementById("saypi-themeToggleButton"),
    document.getElementById("saypi-lockButton"),
    document.getElementById("saypi-callButton"),
    ...document.querySelectorAll<HTMLElement>(".saypi-auth-toast button"),
  ].filter(visible).filter(button => !button.matches(":disabled"));
  if (!controls.length) return;
  if (event.shiftKey) controls.reverse();
  const index = controls.findIndex(button => button === document.activeElement);
  event.preventDefault();
  controls[(index + 1) % controls.length].focus({preventScroll: true});
}

function FocusView({actor, exit, createThemeButton}: FocusOptions) {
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
    if (!dialogOpen()) close?.focus({preventScroll: true});
    document.addEventListener("keydown", cycleControls);

    const ctx = canvas.current?.getContext("2d");
    const scene = ctx && startScene(ctx, phase);
    const subscription = actor.subscribe(state => {
      const current = phaseFor(state);
      scene?.change(current);
      setPhase(current);
    });

    return () => {
      document.removeEventListener("keydown", cycleControls);
      subscription.unsubscribe();
      scene?.dispose();
      if (returnClose) returnClose();
      returnTheme?.();
      if (!dialogOpen()) document.querySelector<HTMLElement>(".immersive-mode-button")?.focus({preventScroll: true});
    };
  }, []);

  return (
    <div class="saypi-focus" data-phase={phase}>
      <div class="saypi-focus-corner" ref={closeSlot}>
        {!hasExit && <button id="saypi-exit-button" type="button" aria-label={getMessage("exitImmersiveModeLong")} onClick={exit} />}
      </div>
      <div class="saypi-focus-corner saypi-focus-theme" ref={themeSlot} />
      <canvas aria-hidden="true" ref={canvas} />
      <div role="status" class="saypi-focus-status">{getMessage(messages[phase], "Pi")}</div>
    </div>
  );
}

export function bindPiFocus(container: HTMLElement, options: FocusOptions) {
  const root = document.documentElement;
  let active = false;
  function sync() {
    const show = root.classList.contains("immersive-view");
    if (show === active) return;
    active = show;
    if (show) mountInto(container, <FocusView {...options} />);
    else unmountFrom(container);
  }
  const observer = new MutationObserver(sync);
  observer.observe(root, { attributes: true, attributeFilter: ["class"] });
  sync();
  return () => {
    observer.disconnect();
    unmountFrom(container);
  };
}
