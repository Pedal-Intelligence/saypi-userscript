import { browser, type Browser } from "wxt/browser";
import getMessage from "../i18n";
import { LISTEN, type ListenMessage } from "../listen/contract";
import { logger } from "../LoggingModule.js";
import { isSafari } from "../UserAgentModule";
import type { createCommandRouter } from "./commands/router";

export const LISTEN_MENU_ITEM = "listen";

/**
 * The two ways to listen to a page: the `listen` shortcut and an item in the
 * context menu of a selection. The page's content script does the rest. Install
 * with the other commands, while the worker's script is first evaluated.
 */
export function installListen(router: Pick<ReturnType<typeof createCommandRouter>, "on">) {
  async function begin(tabId: number | undefined, detail: Omit<ListenMessage, "type"> = {}): Promise<void> {
    if (tabId === undefined) return;
    const message: ListenMessage = { type: LISTEN, ...detail };
    try {
      // Embedded frames have no content script. Only the page itself answers.
      await browser.tabs.sendMessage(tabId, message, { frameId: 0 });
    } catch (error) {
      // The browser's own pages, or a tab opened before the extension was updated.
      logger.debug("[Listen] This page can't be read", error);
    }
  }

  router.on("listen", async tab => {
    // Firefox only names the tab in recent versions.
    const [front] = tab ? [tab] : await browser.tabs.query({ active: true, lastFocusedWindow: true });
    await begin(front?.id);
  });

  return {
    addMenuItem() {
      // Safari can't play anything outside the page.
      if (isSafari()) return;
      browser.contextMenus?.create({
        id: LISTEN_MENU_ITEM,
        title: getMessage("listenTitle"),
        contexts: ["selection"],
        documentUrlPatterns: ["file://*/*", "http://*/*", "https://*/*"],
      });
    },
    /** True if the click was ours. */
    menuClicked(info: Browser.contextMenus.OnClickData, tab?: Browser.tabs.Tab): boolean {
      if (info.menuItemId !== LISTEN_MENU_ITEM) return false;
      void begin(tab?.id, { fromMenu: true, selection: info.selectionText });
      return true;
    },
  };
}
