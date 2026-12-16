import { attachDictationOverlay, detachDictationOverlay, registerOverlayAction } from "./dictationOverlay";
import getMessage from "../i18n";
import { mountInto, unmountFrom } from "./preact/mount";

// The phrase never enters the page DOM, accessibility tree or Preact props.
// Only a visible, pending offer needs to retain it. Do not retain the field.
type State = "ready" | "copying" | "failed" | "copied";
interface Offer {
  field: WeakRef<HTMLElement>;
  activeField?: () => HTMLElement | undefined;
  phrase: string;
  state: State;
  closeTimer?: ReturnType<typeof setTimeout>;
}
const cards = new WeakMap<HTMLElement, HTMLDivElement>();
const offers = new Map<HTMLDivElement, Offer>();
let stack: HTMLDivElement | undefined;
let observer: MutationObserver | undefined;

function releasePhrase(card: HTMLDivElement) {
  const offer = offers.get(card);
  if (!offer) return;
  offer.phrase = "";
  clearTimeout(offer.closeTimer);
}

// Return focus only when a user action would remove the focused button.
// The user may already be typing elsewhere when a clipboard prompt closes.
function focusedOrigin(card: HTMLDivElement) {
  const offer = offers.get(card);
  // A late offer for A must not redirect B's active microphone back to A.
  const field = offer?.activeField?.() ?? offer?.field.deref();
  return field?.isConnected && card.contains(document.activeElement) ? field : undefined;
}

function dismiss(card: HTMLDivElement, returnFocus = false) {
  const origin = returnFocus ? focusedOrigin(card) : undefined;
  releasePhrase(card);
  offers.delete(card);
  unmountFrom(card);
  card.remove();
  if (!offers.size) {
    observer?.disconnect();
    observer = undefined;
    window.removeEventListener("pagehide", dismissAll);
    if (stack) detachDictationOverlay(stack);
    stack = undefined;
  } else {
    renderCards();
  }
  origin?.focus({ preventScroll: true });
}

function dismissAll() {
  for (const card of offers.keys()) dismiss(card);
}

function createStack() {
  const container = document.createElement("div");
  container.style.cssText = `
    all: initial; padding: 14px; box-sizing: border-box;
    display: flex; flex: none; flex-direction: column; gap: 8px;
    width: min(390px, 100vw); max-width: 100%; pointer-events: none;
    font: 14px/1.45 system-ui, sans-serif; color: var(--saypi-ink, #0d3c26);
  `;
  const overlay = attachDictationOverlay(container, "notice");
  // A single-page app may discard the entire body or just this overlay.
  observer = new MutationObserver(() => {
    if (container.parentNode !== overlay || overlay.parentNode !== document.body) return dismissAll();
    for (const card of offers.keys()) {
      if (card.parentNode !== container) dismiss(card);
    }
  });
  for (const node of [document.documentElement, document.body, overlay, container]) {
    observer.observe(node, { childList: true });
  }
  window.addEventListener("pagehide", dismissAll);
  return container;
}

async function copyPhrase(card: HTMLDivElement) {
  const offer = offers.get(card);
  if (!offer || offer.state === "copying" || offer.state === "copied") return;
  offer.state = "copying";
  try {
    await navigator.clipboard.writeText(offer.phrase);
    // A later phrase may have arrived while the clipboard prompt was open.
    if (offers.get(card) !== offer) return;
    offer.phrase = "";
    offer.state = "copied";
    offer.closeTimer = setTimeout(() => dismiss(card), 2200);
  } catch {
    if (offers.get(card) !== offer) return;
    offer.state = "failed";
  }
  const origin = offer.state === "copied" ? focusedOrigin(card) : undefined;
  renderCards();
  origin?.focus({ preventScroll: true });
}

function renderCards() {
  let index = 0;
  for (const [card, { state }] of offers) {
    // Identify simultaneous notices without exposing labels or draft text.
    const position = offers.size > 1 ? `${++index} / ${offers.size}` : undefined;
    renderCard(card, state, position);
  }
}

function renderCard(card: HTMLDivElement, state: State, position?: string) {
  const button = `
    all: revert; box-sizing: border-box; cursor: pointer; font: inherit;
    border-radius: 8px; border: 0; padding: 8px 12px; font-weight: 600;
    outline-offset: 3px; white-space: normal; overflow-wrap: anywhere;
  `;
  const message = state === "copied" ? getMessage("copiedButtonTitle")
    : state === "failed" ? getMessage("dictationCopyFailed")
    : getMessage("dictationPhraseDidNotFit");
  mountInto(card, <>
    <div role={state === "copied" ? "status" : "alert"} aria-atomic="true" dir="auto">
      {position && <bdi style="font-weight: 600; margin-inline-end: 8px;">{position}</bdi>}
      {message}
    </div>
    {state !== "copied" && (
      <div role="group" aria-label={position} style="display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px;">
        <button type="button" ref={registerOverlayAction} style={button + "background: var(--saypi-ink, #0d3c26); color: white;"}
          onClick={event => {
            if (event.isTrusted && event.button === 0 && card.isConnected) void copyPhrase(card);
          }}>
          {getMessage("dictationCopyFullPhrase")}
        </button>
        <button type="button" ref={registerOverlayAction} style={button + "background: transparent; color: inherit;"}
          onClick={event => {
            if (event.isTrusted && event.button === 0 && card.isConnected) dismiss(card, true);
          }}>
          {getMessage("dismissNotice")}
        </button>
      </div>
    )}
  </>);
}

export function offerDictationCopy(
  field: HTMLElement, phrase: string, activeField?: () => HTMLElement | undefined
): void {
  if (!phrase || !document.body) return;
  if (stack && stack.parentNode?.parentNode !== document.body) dismissAll();
  const card = cards.get(field) ?? document.createElement("div");
  if (card.parentNode !== stack) {
    cards.set(field, card);
    card.className = "saypi-dictation-copy-notice";
    card.style.cssText = `
      box-sizing: border-box; pointer-events: auto; flex: none; padding: 14px 16px;
      background: var(--saypi-cream, #f5eedf); border: 1px solid #0d3c2629;
      border-radius: 14px; box-shadow: 0 3px 14px #0002; overflow-wrap: anywhere;
    `;
    stack ??= createStack();
    stack.append(card);
  }
  releasePhrase(card);
  offers.set(card, { field: new WeakRef(field), activeField, phrase, state: "ready" });
  renderCards();
}
