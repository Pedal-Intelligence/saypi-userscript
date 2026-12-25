import type { Browser } from "wxt/browser";
import { ASSISTANTS, type Assistant } from "../commands/contract";
import { assistantFor } from "./commands/toggleCall";

interface ActionApi {
  setBadgeText(details: { text: string }): unknown;
  setBadgeBackgroundColor?(details: { color: string }): unknown;
  setTitle(details: { title: string }): unknown;
}

interface Deps {
  action: ActionApi | undefined;
  getTab: (tabId: number) => Promise<Pick<Browser.tabs.Tab, "url" | "incognito">>;
  /** The one document outside a tab that may hold the microphone. */
  offscreenUrl: string;
  /** "" for a private window, or a page we can't name. */
  title: (site: string) => string;
  idleTitle: string;
  onAssistant: (assistant: Assistant) => void;
  onChange?: (live: boolean) => void;
}

const LIVE_COLOUR = "#c5221f";

/**
 * Lights the toolbar button while any tab has the microphone, for a call or for
 * dictation. State is the set of open ports (see commands/micPort.ts), so there
 * is nothing to persist: a new worker starts clean and the owners reconnect.
 */
export function createMicBadge({ action, getTab, offscreenUrl, title, idleTitle, onAssistant, onChange }: Deps) {
  const live = new Map<Browser.runtime.Port, number>();
  let revision = 0;

  // Firefox for Android and older browsers lack parts of this API.
  const attempt = async (run: () => unknown) => { try { await run(); } catch { /* cosmetic */ } };

  async function describe(tabId: number): Promise<string> {
    try {
      const tab = await getTab(tabId);
      // The button is shared with ordinary windows. Don't name a private page.
      if (tab.incognito || !tab.url) return title("");
      const assistant = assistantFor(tab.url);
      if (assistant) onAssistant(assistant);
      return title(assistant ? ASSISTANTS[assistant].name : new URL(tab.url).hostname);
    } catch {
      return title("");
    }
  }

  async function render() {
    if (!action) return;
    const mine = ++revision;
    const tabId = [...live.values()].at(-1);
    void attempt(() => action.setBadgeText({ text: tabId === undefined ? "" : "●" }));
    if (tabId === undefined) return attempt(() => action.setTitle({ title: idleTitle }));
    void attempt(() => action.setBadgeBackgroundColor?.({ color: LIVE_COLOUR }));
    const text = await describe(tabId);
    // The microphone may have closed, or moved, while we looked the tab up.
    if (mine === revision) await attempt(() => action.setTitle({ title: text }));
  }

  function changed() {
    onChange?.(live.size > 0);
    void render();
  }

  // Browsers keep the badge of a worker they stopped. Nobody holds a port yet.
  void render();

  return {
    /** In any tab. */
    isLive: () => live.size > 0,
    /** For a call or for dictation, whatever the page itself reports. */
    holds: (tabId: number) => [...live.values()].includes(tabId),
    /**
     * Closes a tab's microphone without the page's help. False if the page has
     * it open itself, where nothing outside the page can.
     */
    release(tabId: number): boolean {
      const port = [...live.keys()].find(port => live.get(port) === tabId && !port.sender?.tab);
      port?.postMessage({ release: true });
      return !!port;
    },
    connect(port: Browser.runtime.Port) {
      port.onDisconnect.addListener(() => { if (live.delete(port)) changed(); });
      const add = (tabId: unknown) => {
        if (typeof tabId !== "number") return;
        live.delete(port);
        live.set(port, tabId);
        changed();
      };
      // A page speaks for its own tab only.
      if (port.sender?.tab) return add(port.sender.tab.id);
      if (port.sender?.url !== offscreenUrl) return port.disconnect();
      port.onMessage.addListener((message: { tabId?: unknown }) => add(message?.tabId));
    },
  };
}
