import { getDecoratedPrompt } from "./PromptElement";

const FIRST_URL_WINDOW_MS = 30_000;

function isCleared(editor: HTMLElement | undefined): boolean {
  return !!editor && !(editor instanceof HTMLTextAreaElement ? editor.value : editor.textContent)?.trim();
}

// React can reuse the same editor between threads. A call belongs to the
// thread in which it started, or to the first URL assigned after Send on a
// landing page. Keep only the route and transient evidence of a submit.
export function watchCallRoute(
  landingPath: string,
  threadIdFromPath: (path: string, fromLanding?: string) => string | null,
  confirmSend: (prompt: HTMLElement, clicked: HTMLButtonElement | null, sent: () => void) => void,
  currentPath = () => window.location.pathname,
) {
  const controller = new window.AbortController();
  const { signal } = controller;
  let threadId = threadIdFromPath(landingPath);
  let pendingSend: { at: number; editor?: WeakRef<HTMLElement> } | undefined;

  // Capture before dispatch. A synchronous handler may change the URL or
  // restart the call, and a guest form may fall through to a raw POST.
  function trackSubmit(prompt: HTMLElement, pathname = currentPath()) {
    if (signal.aborted || threadId || pathname !== landingPath) return;
    return () => {
      if (!signal.aborted) {
        pendingSend = { at: performance.now(), editor: isCleared(prompt) ? undefined : new WeakRef(prompt) };
      }
    };
  }

  // Settle a pending gesture before a different action can clear the draft.
  // For instance, opening history may reset an editor whose Send was cancelled.
  function settleSend(event: Event): void {
    if (!event.isTrusted || !pendingSend?.editor) return;
    if (isCleared(pendingSend.editor.deref())) pendingSend.editor = undefined;
    else pendingSend = undefined;
  }

  // A cleared draft can still be waiting for its first URL. Hosts also
  // open history from buttons, sometimes on keydown or pointerdown, before
  // the normal click. A new navigation must not inherit that pending Send.
  function observeGesture(event: MouseEvent | KeyboardEvent): void {
    if (!event.isTrusted || threadId || !(event.target instanceof Element)) return;
    settleSend(event);
    if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
    if (event instanceof MouseEvent && event.button !== 0) return;
    const target = event.target;
    if (target.closest("a[href]") && !(event instanceof KeyboardEvent && event.key === " ")) {
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !target.closest('a[target="_blank"]')) {
        pendingSend = undefined;
      }
      return;
    }
    if (pendingSend && target.closest('button, [role="button"], [role="link"], [role="menuitem"]') &&
        !target.closest('#saypi-panel, #saypi-lock-panel, .saypi-focus-entry, #saypi-callButton, ' +
          '.saypi-tts-controls, .saypi-vad-status-indicator, #saypi-notification, ' +
          '#claude-voice-selector, [data-testid="voice-play-turn-action-button"]') &&
        !getDecoratedPrompt()?.closest("form")?.contains(target)) {
      pendingSend = undefined;
    }
    if (event.type === "pointerdown") return;
    if (event instanceof KeyboardEvent && (event.key !== "Enter" || event.isComposing ||
        event.keyCode === 229 || event.repeat || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) return;
    const prompt = getDecoratedPrompt();
    if (!prompt || isCleared(prompt)) return;
    const clicked = event.target.closest("button");
    if (event instanceof KeyboardEvent ? !prompt.contains(event.target) : !clicked) return;
    const sent = trackSubmit(prompt);
    if (!sent) return;
    confirmSend(prompt, clicked, sent);
  }

  /**
   * Bind the first URL a new chat receives. Compare against the live session,
   * since a new call can start in the destination before the route poll runs.
   */
  function hasLeft(pathname = currentPath()): boolean {
    if (signal.aborted) return false;
    if (threadId) return threadIdFromPath(pathname) !== threadId;
    if (pathname === landingPath) return false;
    const thread = threadIdFromPath(pathname, landingPath);
    if (!thread || !pendingSend || performance.now() - pendingSend.at > FIRST_URL_WINDOW_MS) return true;
    // A cancelled button or Enter handled by autocomplete can leave a complete
    // draft behind. Only accept a URL after the original editor clears.
    if (pendingSend.editor && !isCleared(pendingSend.editor.deref())) return true;
    pendingSend = undefined;
    threadId = thread;
    return false;
  }

  if (!threadId) {
    const options = { capture: true, signal };
    document.addEventListener("pointerdown", observeGesture, options);
    document.addEventListener("click", observeGesture, options);
    document.addEventListener("keydown", observeGesture, options);
    // Browser history traversal is never the result of a first Send.
    window.addEventListener("popstate", event => {
      if (event.isTrusted) pendingSend = undefined;
    }, options);
    document.addEventListener("beforeinput", event => {
      if (event.target === pendingSend?.editor?.deref()) settleSend(event);
    }, options);
  }

  return { signal, abort: () => controller.abort(), hasLeft, trackSubmit };
}
