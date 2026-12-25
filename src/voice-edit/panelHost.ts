const MARGIN = 8;
const GAP = 8;

/** Where a panel of this size fits: below the text, else above it, else in the corner. */
export function panelPosition(
  anchor: Pick<DOMRect, "top" | "bottom" | "left"> | undefined,
  size: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number } {
  const lowest = Math.max(MARGIN, view.height - size.height - MARGIN);
  const furthest = Math.max(MARGIN, view.width - size.width - MARGIN);
  if (anchor) {
    const left = Math.min(Math.max(MARGIN, anchor.left), furthest);
    const below = anchor.bottom + GAP;
    if (below >= MARGIN && below <= lowest) return { left, top: below };
    const above = anchor.top - GAP - size.height;
    if (above >= MARGIN && above <= lowest) return { left, top: above };
  }
  return { left: furthest, top: lowest };
}

const contained = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "keydown", "keyup", "keypress", "focusin", "focusout"];

/**
 * The panel's element. It goes inside the dialog being edited, if there is one,
 * because a modal dialog makes the rest of the page unusable.
 */
export function createPanelHost(anchor: DOMRect | undefined, field: Element | null, onRemoved: () => void) {
  const element = document.createElement("div");
  element.className = "saypi-voice-edit";
  element.setAttribute("role", "dialog");
  element.dir = chrome.i18n?.getMessage?.("@@bidi_dir") === "rtl" ? "rtl" : "ltr";
  // Pressing our buttons isn't "clicking away" from the page's own popup, and
  // typing on them isn't a page shortcut.
  for (const type of contained) element.addEventListener(type, event => event.stopPropagation());
  (field?.closest("dialog[open]") ?? document.body).append(element);

  const place = () => {
    const { width, height } = element.getBoundingClientRect();
    const { left, top } = panelPosition(anchor, { width, height }, {
      width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight,
    });
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
  };
  window.addEventListener("resize", place);

  // A single-page app can throw away the part of the page we are in. Never
  // leave a microphone open with nothing on screen to show it.
  const observer = new MutationObserver(() => { if (!element.isConnected) onRemoved(); });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  return {
    element, place,
    remove() {
      observer.disconnect();
      window.removeEventListener("resize", place);
      element.remove();
    },
  };
}
