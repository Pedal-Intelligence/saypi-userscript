import { focusedElement } from "./selection";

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

export const isEscape = (event: KeyboardEvent) => event.key === "Escape" && !event.isComposing;
/** Otherwise the same key press could also close the page's own dialog. */
export function swallow(event: Event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

const contained = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "keydown", "keyup", "keypress", "focusin", "focusout"];

function closestModal(element: Element | null | undefined): Element | null {
  while (element) {
    const modal = element.closest("dialog:modal");
    if (modal) return modal;
    element = (element.getRootNode() as ShadowRoot).host; // out of a web component
  }
  return null;
}

/** The modal dialog that keeps the user from the rest of the page, if there is one. */
function modalDialog(): Element | null {
  try {
    // Only the topmost can be hit, and its backdrop, which fills the window, counts as part of it.
    let hit = document.elementFromPoint(0, 0);
    for (let inner = hit?.shadowRoot?.elementFromPoint(0, 0); inner && inner !== hit; inner = hit?.shadowRoot?.elementFromPoint(0, 0)) hit = inner;
    return closestModal(hit) ?? closestModal(focusedElement()) ?? [...document.querySelectorAll("dialog:modal")].at(-1) ?? null;
  } catch {
    return null; // An old browser that doesn't know the selector.
  }
}

function fullscreenElement(): Element | null {
  let element = document.fullscreenElement ?? null;
  while (element?.shadowRoot?.fullscreenElement) element = element.shadowRoot.fullscreenElement;
  return element === document.documentElement ? null : element;
}

/**
 * The one part of the page that can be used. A modal dialog and a full screen
 * both leave the rest without clicks, even what the browser paints on top.
 */
function usablePart(): Element {
  const modal = modalDialog(), screen = fullscreenElement();
  return (screen && (!modal || modal.contains(screen)) ? screen : modal) ?? document.body;
}

/**
 * The panel's element. It goes inside the dialog being edited, if there is one,
 * because a modal dialog makes the rest of the page unusable.
 *
 * With `follow`, for the Listen player, it isn't tied to any part of the page.
 * It stays usable while dialogs open and close, and in a full screen.
 */
export function createPanelHost(
  className: string, anchor: DOMRect | undefined, field: Element | null, onRemoved: () => void, { follow = false } = {},
) {
  const element = document.createElement("div");
  element.className = className;
  element.setAttribute("role", "dialog");
  element.dir = chrome.i18n?.getMessage?.("@@bidi_dir") === "rtl" ? "rtl" : "ltr";
  // Pressing our buttons isn't "clicking away" from the page's own popup, and
  // typing on them isn't a page shortcut.
  for (const type of contained) element.addEventListener(type, event => event.stopPropagation());
  let home: Element = field?.closest("dialog[open]") ?? document.body;
  home.append(element);

  const place = () => {
    const { width, height } = element.getBoundingClientRect();
    const { left, top } = panelPosition(anchor, { width, height }, {
      width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight,
    });
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
  };
  window.addEventListener("resize", place);

  // A video's children, say, are never shown.
  const hidesUs = new WeakSet<Element>();
  function moveTo(next: Element) {
    home = next;
    if (home !== element.parentNode) home.append(element);
    // The browser's top layer isn't clipped or shifted by what is around us. In
    // an old browser, a high z-index has to do.
    if (!element.showPopover) return;
    element.popover = "manual";
    if (!element.matches(":popover-open")) element.showPopover();
    if (home === document.body || element.getClientRects().length) return;
    hidesUs.add(home);
    moveTo(document.body);
  }
  function settle() {
    let next = usablePart();
    if (hidesUs.has(next)) next = document.body;
    if (next === element.parentNode && element.isConnected) return;
    const focused = focusedElement();
    moveTo(next);
    place();
    if (focused instanceof HTMLElement && element.contains(focused)) focused.focus({ preventScroll: true });
    if (home.getRootNode() !== document) watch(home.getRootNode()); // in a web component
  }

  // A single-page app can throw away the part of the page we are in. Never
  // leave a microphone open with nothing on screen to show it.
  const observer = new MutationObserver(changes => {
    // The page threw a dialog away, and us with it.
    const orphaned = follow && home !== document.body && !home.isConnected;
    if (!element.isConnected && !orphaned) return onRemoved();
    if (orphaned || changes.some(({ type }) => type === "attributes")) settle();
  });
  const watch = (root: Node) => observer.observe(root, {
    childList: true, subtree: true, ...(follow && { attributeFilter: ["open"] }),
  });
  watch(document.documentElement);
  if (follow) {
    moveTo(home);
    settle();
    document.addEventListener("fullscreenchange", settle);
    // A dialog inside a web component is out of the observer's sight, but takes the focus.
    window.addEventListener("focusin", settle, true);
  }

  return {
    element, place,
    remove() {
      observer.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("fullscreenchange", settle);
      window.removeEventListener("focusin", settle, true);
      element.remove();
    },
  };
}
