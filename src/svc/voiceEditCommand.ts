import { browser, type Browser } from "wxt/browser";
import getMessage from "../i18n";
import { logger } from "../LoggingModule.js";
import { EDIT_FIELD_SENSITIVE, EDIT_SELECTION, type EditSelectionMessage } from "../voice-edit/contract";
import type { createCommandRouter } from "./commands/router";

export const EDIT_MENU_ITEM = "edit-selection";

/** Chrome and Edge record in our own offscreen page, so it is our permission that counts. */
async function isMicrophoneBlocked(): Promise<boolean> {
  try {
    if (!browser.offscreen) return false;
    return (await navigator.permissions.query({ name: "microphone" as PermissionName })).state === "denied";
  } catch {
    return false;
  }
}

/**
 * The two ways to start a voice edit: the `edit-selection` shortcut and an item
 * in the context menu. The worker never sees the text. It only tells the page's
 * content script that the user asked. Install with the other commands, while
 * the worker's script is first evaluated.
 */
export function installVoiceEdit(router: Pick<ReturnType<typeof createCommandRouter>, "on">) {
  const menus = (browser as any).contextMenus as typeof Browser.contextMenus | undefined;

  async function begin(tabId: number | undefined, inFrame = false): Promise<void> {
    if (tabId === undefined) return;
    const message: EditSelectionMessage = {
      type: EDIT_SELECTION, inFrame, ...(await isMicrophoneBlocked() && { microphoneBlocked: true }),
    };
    try {
      // Embedded frames have no content script. Only the page itself answers.
      await browser.tabs.sendMessage(tabId, message, { frameId: 0 });
    } catch (error) {
      // The browser's own pages, or a tab opened before the extension was updated.
      logger.debug("[VoiceEdit] This page can't be edited", error);
    }
  }

  router.on("edit-selection", async tab => {
    // Firefox only names the tab in recent versions.
    const [front] = tab ? [tab] : await browser.tabs.query({ active: true, lastFocusedWindow: true });
    await begin(front?.id);
  });

  function setVisible(visible: boolean) {
    // Fails if the item was never created, as on phones.
    try {
      void Promise.resolve(menus?.update?.(EDIT_MENU_ITEM, { visible })).catch(() => {});
    } catch {}
  }
  // The page says so again when it is back in front, and at every right click.
  if (menus) browser.tabs?.onActivated?.addListener?.(() => setVisible(true));

  return {
    addMenuItem() {
      menus?.create({
        id: EDIT_MENU_ITEM,
        title: getMessage("voiceEditTitle"),
        contexts: ["editable"],
        documentUrlPatterns: ["file://*/*", "http://*/*", "https://*/*"],
      });
    },
    /** True if the click was ours. */
    menuClicked(info: Browser.contextMenus.OnClickData, tab?: Browser.tabs.Tab): boolean {
      if (info.menuItemId !== EDIT_MENU_ITEM) return false;
      void begin(tab?.id, !!info.frameId);
      return true;
    },
    /** True if the message was ours. It needs no answer. */
    message(message: any, sender: Browser.runtime.MessageSender): boolean {
      if (message?.type !== EDIT_FIELD_SENSITIVE) return false;
      if (sender.id === browser.runtime.id && sender.tab?.active) setVisible(!message.sensitive);
      return true;
    },
  };
}
