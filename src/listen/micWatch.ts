import { LISTEN_PORT, type MicStatus } from "./contract";

const RETRY_MS = 1000;

/**
 * Follows whether any tab has the microphone open, for as long as speech is
 * wanted. The worker knows, because it lights the toolbar badge (see
 * commands/micPort.ts). It can be stopped and started again at any time, which
 * drops the port, so ask the new one.
 */
export function watchMicrophone(onStatus: (micOpen: boolean) => void): () => void {
  let port: chrome.runtime.Port | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function connect() {
    try {
      const next = port = chrome.runtime.connect({ name: LISTEN_PORT });
      next.onMessage.addListener(({ micOpen }: MicStatus) => { if (port === next) onStatus(micOpen); });
      next.onDisconnect.addListener(() => { if (port === next) retry = setTimeout(connect, RETRY_MS); });
    } catch {
      port = undefined; // The extension was updated or removed under this page.
    }
  }
  connect();

  return () => {
    clearTimeout(retry);
    const last = port;
    port = undefined;
    last?.disconnect();
  };
}
