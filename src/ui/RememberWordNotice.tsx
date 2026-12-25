import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import getMessage from "../i18n";
import { attachDictationOverlay, detachDictationOverlay, registerOverlayAction } from "./dictationOverlay";
import { mountInto, unmountFrom } from "./preact/mount";

/** Long enough to finish a sentence first. It waits while in use. */
export const OFFER_MS = 20_000;
const CONFIRM_MS = 3000;
/** Screen readers announce a change to a status they have already seen. */
const ANNOUNCE_MS = 100;

export interface RememberWordOffer {
  word: string;
  /** Gets focus back after a keyboard answer. */
  field: HTMLElement;
  remember: () => Promise<void>;
  decline: () => void;
  /** The offer timed out with no answer. */
  ignore: () => void;
  stopSuggesting: () => Promise<void>;
}

let panel: HTMLDivElement | undefined;

/** Take the offer down without treating it as an answer. */
export function dismissRememberWord(): void {
  if (!panel) return;
  const current = panel;
  panel = undefined;
  unmountFrom(current);
  detachDictationOverlay(current);
}

function Offer({ word, field, remember, decline, ignore, stopSuggesting }: RememberWordOffer) {
  const [state, setState] = useState<"ask" | "busy" | "added" | "failed">("ask");
  const [held, setHeld] = useState(false);
  const [ready, setReady] = useState(false);
  const card = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const timer = setTimeout(() => setReady(true), ANNOUNCE_MS);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (held || state === "busy") return;
    const timer = setTimeout(() => {
      if (state !== "added") ignore();
      dismissRememberWord();
    }, state === "added" ? CONFIRM_MS : OFFER_MS);
    return () => clearTimeout(timer);
  }, [held, state]);

  // Only move focus if answering would otherwise strand it.
  const releaseFocus = () => {
    if (card.current?.contains(document.activeElement) && field.isConnected) field.focus({ preventScroll: true });
  };
  const answer = async (action: () => Promise<void>, done: "added" | "close") => {
    setState("busy");
    try {
      await action();
      releaseFocus();
      if (done === "added") {
        setHeld(false);
        setState("added");
      } else dismissRememberWord();
    } catch {
      setState("failed");
    }
  };
  // A page can click any button in its DOM. Only the user may answer.
  const byUser = (act: () => void) => (event: MouseEvent) => {
    if (event.isTrusted && event.button === 0 && state !== "busy") act();
  };

  const button = `
    all: revert; box-sizing: border-box; cursor: pointer; font: inherit;
    border-radius: 8px; border: 0; padding: 7px 11px; font-weight: 600;
    outline-offset: 3px; white-space: normal; overflow-wrap: anywhere;
  `;
  const quiet = button + "background: transparent; color: inherit;";
  return (
    <div ref={card} class="saypi-remember-word" dir="auto" style={`
        box-sizing: border-box; pointer-events: auto; padding: 14px 16px;
        background: var(--saypi-cream, #f5eedf); color: var(--saypi-ink, #0d3c26);
        border: 1px solid #0d3c2629; border-radius: 14px; box-shadow: 0 3px 14px #0002;
        font: 14px/1.45 system-ui, sans-serif; overflow-wrap: anywhere;
        opacity: ${ready ? 1 : 0};
      `}
      onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}
      onFocusIn={() => setHeld(true)} onFocusOut={() => setHeld(false)}
      // Keep the caret in the draft when a button is pressed.
      onMouseDown={event => event.preventDefault()}
    >
      <div role="status" aria-atomic="true">
        {ready && (
          <strong style="font-weight: 600;">
            {state === "added" ? getMessage("dictionaryRemembered", word)
              : state === "failed" ? getMessage("dictionarySaveFailed")
              : getMessage("dictionaryRememberQuestion", word)}
          </strong>
        )}
        {ready && (state === "ask" || state === "busy") && (
          <div style="margin-top: 2px;">{getMessage("dictionaryRememberDetail")}</div>
        )}
      </div>
      {state !== "added" && (
        <div style="display: flex; flex-wrap: wrap; gap: 4px; margin-top: 10px;">
          <button type="button" ref={registerOverlayAction}
            style={button + "background: var(--saypi-ink, #0d3c26); color: white; margin-inline-end: 4px;"}
            onClick={byUser(() => void answer(remember, "added"))}>
            {getMessage("dictionaryRemember")}
          </button>
          <button type="button" ref={registerOverlayAction} style={quiet}
            onClick={byUser(() => { decline(); releaseFocus(); dismissRememberWord(); })}>
            {getMessage("dictionaryNotNow")}
          </button>
          <button type="button" ref={registerOverlayAction} style={quiet + "font-weight: 400; text-decoration: underline;"}
            onClick={byUser(() => void answer(stopSuggesting, "close"))}>
            {getMessage("dictionaryStopSuggesting")}
          </button>
        </div>
      )}
    </div>
  );
}

/** Ask once, beside the field and without taking focus. */
export function offerRememberWord(offer: RememberWordOffer): void {
  if (!document.body) return;
  dismissRememberWord();
  panel = document.createElement("div");
  panel.style.cssText = `
    all: initial; box-sizing: border-box; flex: none; padding: 14px;
    width: min(390px, 100vw); max-width: 100%; pointer-events: none;
  `;
  attachDictationOverlay(panel, "notice");
  mountInto(panel, <Offer {...offer} />);
}
