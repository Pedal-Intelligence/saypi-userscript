// Universal dictation can have both a status panel and a copy offer.
// Stack them on the side of the screen opposite the active microphone.
// The existing mic tracker supplies the center even before audio starts.
let overlay: HTMLDivElement | undefined;
let centerY = 0;
const actions = new WeakSet<Element>();

export function registerOverlayAction(node: HTMLButtonElement | null) {
  if (node) actions.add(node);
}

export function isDictationOverlay(node: Node): boolean {
  return !!overlay?.contains(node);
}

// Only our own controls can be used without leaving the recording form.
export function isOverlayAction(node: EventTarget | null): boolean {
  return node instanceof Element && actions.has(node) && isDictationOverlay(node);
}

export function positionDictationOverlay(y: number) {
  centerY = y;
  if (!overlay) return;
  const above = y > window.innerHeight / 2;
  overlay.style.top = above ? "0" : "auto";
  overlay.style.bottom = above ? "auto" : "0";
  const space = above ? y : window.innerHeight - y;
  // The largest microphone is 28px across. Leave its whole hit area free.
  overlay.style.maxHeight = `${Math.max(0, space - 18)}px`;
}

export function attachDictationOverlay(panel: HTMLElement, kind: "notice" | "status") {
  if (overlay?.parentNode !== document.body) {
    overlay = document.createElement("div");
    overlay.style.cssText = `
      all: initial; position: fixed; z-index: 2147483647;
      right: 0; max-width: 100vw; display: flex; flex-direction: column;
      align-items: flex-end; overflow-y: auto; pointer-events: none;
    `;
    document.body.append(overlay);
    positionDictationOverlay(centerY);
  }
  if (kind === "notice") overlay.prepend(panel);
  else overlay.append(panel);
  return overlay;
}

export function detachDictationOverlay(panel: HTMLElement) {
  panel.remove();
  if (overlay && !overlay.childElementCount) {
    overlay.remove();
    overlay = undefined;
    // The same stationary mic may need another offer before the tracker moves.
  }
}
