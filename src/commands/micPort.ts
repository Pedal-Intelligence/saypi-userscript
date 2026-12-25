import { MIC_PORT } from "./contract";

/**
 * Tells the worker that this document has a microphone open, for exactly as
 * long as it does (#140). Backs the toolbar badge.
 *
 * An open port is the signal, so a closed tab, a navigation or a crash clears
 * it without anyone having to send a goodbye. The caller is whoever owns the
 * device: the offscreen document on Chrome and Edge, the page elsewhere.
 *
 * Browsers keep a badge after stopping the worker that set it. `refresh` wakes
 * a new worker, which starts from a clean badge and hears about any microphone
 * that is still open.
 *
 * `onRelease` closes the device when the worker asks. Only for a document that
 * isn't the page, so a call can end even while its page is stuck or asleep.
 */
export function createMicPort(onRelease?: () => void, retryMs = 1000) {
  let port: chrome.runtime.Port | undefined;
  let held: { tabId?: number } | undefined;

  function connect() {
    try {
      const next = chrome.runtime.connect({ name: MIC_PORT });
      next.onDisconnect.addListener(() => {
        if (port !== next) return;
        port = undefined;
        setTimeout(() => { if (held && !port) connect(); }, retryMs);
      });
      if (onRelease) next.onMessage.addListener((message: { release?: boolean }) => {
        if (port === next && message?.release) onRelease();
      });
      port = next;
      port.postMessage(held);
    } catch {
      port = undefined; // The extension was updated or removed under this page.
    }
  }

  function release() {
    held = undefined;
    const previous = port;
    port = undefined;
    previous?.disconnect();
  }

  return {
    /** `tabId` is only for a document that isn't in a tab itself. */
    hold(tabId?: number) {
      if (held && held.tabId === tabId && port) return;
      // A fresh port per tab, so a handoff can't leave the previous one lit.
      release();
      held = { tabId };
      connect();
    },
    release,
    refresh() {
      if (held) return;
      try {
        chrome.runtime.connect({ name: MIC_PORT }).disconnect();
      } catch { /* No worker to wake. */ }
    },
  };
}
