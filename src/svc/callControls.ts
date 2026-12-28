import { browser, type Browser } from "wxt/browser";
import { CALL_PAGE_READY, MIC_PORT } from "../commands/contract";
import getMessage from "../i18n";
import { LISTEN_PORT, type MicStatus } from "../listen/contract";
import { logger } from "../LoggingModule.js";
import { OFFSCREEN_DOCUMENT_PATH } from "../offscreen/offscreen_manager";
import { createCommandRouter, type CommandsApi } from "./commands/router";
import { createToggleCall, LAST_ASSISTANT_KEY } from "./commands/toggleCall";
import { createMicBadge } from "./micBadge";

/**
 * Keyboard commands and the live-microphone badge (#140).
 *
 * Install while the worker's script is first evaluated: the key press that
 * wakes an MV3 worker is only delivered to listeners registered by then.
 */
export function installCallControls() {
  const optional = browser as unknown as {
    commands?: CommandsApi;
    action?: any;
    browserAction?: any;
    windows?: typeof Browser.windows;
  };
  const router = createCommandRouter(optional.commands);

  // Pages reading something aloud, which must not talk over a microphone.
  const listeners = new Set<Browser.runtime.Port>();
  const tell = (port: Browser.runtime.Port, micOpen: boolean) => port.postMessage({ micOpen } satisfies MicStatus);

  const manifest = browser.runtime.getManifest?.() as any;
  const action = optional.action ?? optional.browserAction;
  const badge = createMicBadge({
    action: action?.setBadgeText && action?.setTitle ? action : undefined,
    getTab: tabId => browser.tabs.get(tabId),
    offscreenUrl: browser.runtime.getURL(`/${OFFSCREEN_DOCUMENT_PATH}`),
    title: site => site ? getMessage("micLiveTitle", site) : getMessage("micLiveTitlePrivate"),
    idleTitle: (manifest?.action ?? manifest?.browser_action)?.default_title ?? "Say, Pi",
    onChange: live => listeners.forEach(port => tell(port, live)),
    onAssistant: assistant => {
      browser.storage.local.set({ [LAST_ASSISTANT_KEY]: assistant })
        .catch((error: unknown) => logger.debug("[Commands] Could not remember the assistant", error));
    },
  });

  const calls = createToggleCall({
    tabs: browser.tabs,
    focusWindow: async windowId => optional.windows?.update(windowId, { focused: true }),
    lastAssistant: async () => (await browser.storage.local.get(LAST_ASSISTANT_KEY))[LAST_ASSISTANT_KEY],
    keys: () => router.keys("toggle-call"),
    mic: badge,
  });
  router.on("toggle-call", calls.toggle);
  browser.tabs?.onRemoved?.addListener?.(calls.closed);

  return {
    router,
    /** True if the port was ours. */
    connect(port: Browser.runtime.Port): boolean {
      if (port.name === LISTEN_PORT) {
        listeners.add(port);
        port.onDisconnect.addListener(() => listeners.delete(port));
        tell(port, badge.isLive());
        return true;
      }
      if (port.name !== MIC_PORT) return false;
      badge.connect(port);
      return true;
    },
    /** True if the message was ours, and will be answered asynchronously. */
    message(message: any, sender: Browser.runtime.MessageSender, reply: (value: unknown) => void): boolean {
      if (message?.type !== CALL_PAGE_READY) return false;
      void calls.pageReady(sender.tab?.id).then(reply);
      return true;
    },
  };
}
