import type { Browser } from "wxt/browser";
import {
  ASSISTANTS, CALL_COMMAND,
  type Assistant, type CallAction, type CallPageReply, type CallStatus,
} from "../../commands/contract";
import { CHAT_APP_HOSTNAMES, ChatbotIdentifier } from "../../chatbots/ChatbotIdentifier";

type Tab = Browser.tabs.Tab;

/** Which assistant to open when no chat is open. Written when a call goes live. */
export const LAST_ASSISTANT_KEY = "lastCallAssistant";
const CHAT_PAGES = CHAT_APP_HOSTNAMES.map(host => `https://${host}/*`);
const REPLY_TIMEOUT_MS = 1500;
/** Long enough to sign in first, short enough to have forgotten about it. */
const EXPLAIN_FOR_MS = 5 * 60_000;

interface Deps {
  tabs: Pick<typeof Browser.tabs, "query" | "sendMessage" | "update" | "create">;
  focusWindow: (windowId: number) => Promise<unknown>;
  lastAssistant: () => Promise<unknown>;
  keys: () => Promise<string>;
}

export function assistantFor(url: string | undefined): Assistant | undefined {
  try {
    const { hostname } = new URL(url ?? "");
    if (!ChatbotIdentifier.isChatAppHost(hostname)) return;
    const id = ChatbotIdentifier.identifyChatbot(hostname);
    return id === "web" ? undefined : id;
  } catch {
    return;
  }
}

export function createToggleCall({ tabs, focusWindow, lastAssistant, keys }: Deps) {
  // Pages we showed that still need to say what to press, by tab.
  const explaining = new Map<number, number>();

  async function ask<T>(tab: Tab, action: CallAction): Promise<T | undefined> {
    let timer: number | undefined;
    try {
      return await Promise.race([
        tabs.sendMessage(tab.id!, { type: CALL_COMMAND, action }, { frameId: 0 }) as Promise<T>,
        new Promise<undefined>(resolve => { timer = setTimeout(resolve, REPLY_TIMEOUT_MS); }),
      ]);
    } catch {
      return; // Still loading, or its content script predates an update.
    } finally {
      clearTimeout(timer);
    }
  }

  async function show(tab: Tab) {
    await tabs.update(tab.id!, { active: true });
    if (tab.windowId !== undefined) await focusWindow(tab.windowId).catch(() => {});
  }

  const waiting = (tab: Tab) => (explaining.get(tab.id!) ?? 0) > Date.now();

  async function showAndExplain(tab: Tab) {
    // Before focusing: a discarded page can reload and ask straight away.
    explaining.set(tab.id!, Date.now() + EXPLAIN_FOR_MS);
    await show(tab);
  }

  async function toggle(pressedIn?: Tab): Promise<void> {
    const open = (await tabs.query({ url: CHAT_PAGES }))
      .filter(tab => tab.id !== undefined)
      // `lastAccessed` is when a tab was last switched to. The one the person
      // is looking at wins even if another window changed tab more recently.
      .sort((a, b) =>
        Number(b.id === pressedIn?.id) - Number(a.id === pressedIn?.id) ||
        (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0) ||
        Number(b.active) - Number(a.active));
    const chats = await Promise.all(open.map(async tab => ({
      tab,
      status: tab.discarded ? undefined : await ask<CallStatus>(tab, "status"),
    })));

    const live = chats.filter(({ status }) => status?.state === "live");
    if (live.length) {
      await Promise.all(live.map(({ tab }) => ask(tab, "hangup")));
      return;
    }

    const recent = chats.find(({ status }) => status?.state === "ready" || status?.state === "busy");
    if (recent) {
      const { tab, status } = recent;
      const showFirst = status!.state === "busy" || status!.needsFocus;
      if (showFirst) await show(tab);
      if (status!.state === "busy") return;
      const started = await ask<boolean>(tab, "start");
      // An unsent draft, for instance. The page explains, so let it be seen.
      if (!started && !showFirst) await show(tab);
      return;
    }

    const arriving = chats.find(({ tab, status }) =>
      tab.discarded || tab.status === "loading" || status?.state === "starting" || waiting(tab));
    if (arriving) return showAndExplain(arriving.tab);

    // Nothing can take a call: no chat, or only pages without a composer. Leave
    // those alone, since one may hold work we can't see, and open a fresh chat.
    const saved = await lastAssistant().catch(() => undefined);
    const assistant = assistantFor(open[0]?.url) ??
      (typeof saved === "string" && Object.hasOwn(ASSISTANTS, saved) ? saved as Assistant : "pi");
    const tab = await tabs.create({ url: ASSISTANTS[assistant].url, active: true });
    if (tab.id !== undefined) explaining.set(tab.id, Date.now() + EXPLAIN_FOR_MS);
  }

  return {
    toggle,
    /** A decorated chat page asks once whether the shortcut brought it here. */
    async pageReady(tabId: number | undefined): Promise<CallPageReply> {
      const until = tabId === undefined ? 0 : explaining.get(tabId) ?? 0;
      explaining.delete(tabId!);
      return until > Date.now() ? { explain: true, keys: await keys() } : { explain: false, keys: "" };
    },
    closed: (tabId: number) => void explaining.delete(tabId),
  };
}
