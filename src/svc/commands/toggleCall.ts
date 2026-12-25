import type { Browser } from "wxt/browser";
import {
  ASSISTANTS, CALL_COMMAND,
  type Assistant, type CallAction, type CallCommand, type CallPageReply, type CallStatus,
} from "../../commands/contract";
import type { createMicBadge } from "../micBadge";
import { CHAT_APP_HOSTNAMES, ChatbotIdentifier } from "../../chatbots/ChatbotIdentifier";

type Tab = Browser.tabs.Tab;

/** Which assistant to open when no chat is open. Written when a call goes live. */
export const LAST_ASSISTANT_KEY = "lastCallAssistant";
const CHAT_PAGES = CHAT_APP_HOSTNAMES.map(host => `https://${host}/*`);
const REPLY_TIMEOUT_MS = 1500;
/** Shorter, because the microphone stays open for it. */
const HANGUP_TIMEOUT_MS = 750;
const SILENT = "silent";
/** Long enough to sign in first, short enough to have forgotten about it. */
const EXPLAIN_FOR_MS = 5 * 60_000;

/** What a page says, or what we make of one that can't say anything. */
interface PageStatus {
  /** `absent`: it has no script of ours, which showing it wouldn't change. */
  state: CallStatus["state"] | "asleep" | typeof SILENT | "absent";
  needsFocus: boolean;
}

interface Deps {
  tabs: Pick<typeof Browser.tabs, "query" | "sendMessage" | "update" | "create">;
  focusWindow: (windowId: number) => Promise<unknown>;
  lastAssistant: () => Promise<unknown>;
  keys: () => Promise<string>;
  /** Who has a microphone open, from the badge's ports. A page can be too busy to say. */
  mic: Pick<ReturnType<typeof createMicBadge>, "holds" | "release">;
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

export function createToggleCall({ tabs, focusWindow, lastAssistant, keys, mic }: Deps) {
  // Pages we showed that still need to say what to press, by tab.
  const explaining = new Map<number, number>();

  async function ask<T>(tab: Tab, action: CallAction, wait = REPLY_TIMEOUT_MS): Promise<T | typeof SILENT | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A page that was stuck gets to its messages later. By then, opening the
    // microphone would be a surprise. Closing it is always welcome.
    const command: CallCommand = { type: CALL_COMMAND, action,
      ...(action === "start" && { before: Date.now() + wait }) };
    try {
      return await Promise.race([
        tabs.sendMessage(tab.id!, command, { frameId: 0 }) as Promise<T>,
        new Promise<typeof SILENT>(resolve => { timer = setTimeout(() => resolve(SILENT), wait); }),
      ]);
    } catch {
      return; // Still loading, or its content script predates an update.
    } finally {
      clearTimeout(timer);
    }
  }

  async function look(tab: Tab): Promise<PageStatus> {
    const reply = await ask<CallStatus>(tab, "status");
    if (reply && reply !== SILENT) return reply;
    return { state: tab.status === "loading" ? "starting" : reply ?? "absent", needsFocus: true };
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

  async function hangUp(tab: Tab) {
    const reply = await ask<CallStatus>(tab, "hangup", HANGUP_TIMEOUT_MS);
    if (reply && reply !== SILENT || !mic.holds(tab.id!)) return;
    // The page is stuck or asleep. It ends its call once it gets the message,
    // but the microphone can't wait for that. If the page has it open itself
    // (Firefox), only the page can close it, so let the person see which one.
    if (!mic.release(tab.id!)) await show(tab).catch(() => {});
  }

  /** Ends each call as soon as we know of it, however long other pages take. */
  function hangUpAny(chats: Array<{ tab: Tab; page: Promise<PageStatus> }>): Promise<boolean> {
    return new Promise(resolve => {
      const ending = chats.map(async ({ tab, page }) => {
        // An open microphone is a call, whether or not its page can say so.
        if (!mic.holds(tab.id!) && (await page).state !== "live" && !mic.holds(tab.id!)) return;
        await hangUp(tab);
        resolve(true);
        // The microphone was open for something other than a call, such as a
        // voice edit, which carries on. Show it, or the press seems to do nothing.
        if ((await page).state === "busy") await show(tab).catch(() => {});
      });
      void Promise.all(ending).then(() => resolve(false));
    });
  }

  async function start(tab: Tab, shown: boolean) {
    const started = await ask<boolean>(tab, "start");
    // An unsent draft, for instance. The page explains, so let it be seen.
    if (started !== true && !shown) await show(tab);
    if (started === SILENT) await explainLater(tab);
  }

  /** For a page that has loaded but isn't answering. It asks when it comes round. */
  async function explainLater(tab: Tab) {
    explaining.set(tab.id!, Date.now() + EXPLAIN_FOR_MS);
    await ask(tab, "explain", 0);
  }

  /**
   * Bringing a sleeping page forward wakes it, and may be all a slow one needs.
   * False if it turns out there's nowhere to talk.
   */
  async function wake(tab: Tab): Promise<boolean> {
    await show(tab);
    const { state } = await look(tab);
    if (state === "unavailable" || state === "absent") return false;
    if (state === "live") await hangUp(tab);
    else if (state === "ready") await start(tab, true);
    else if (state !== "busy") await explainLater(tab);
    return true;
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
    const chats = open.map(tab => ({
      tab,
      // Neither can answer. Don't spend the wait finding out.
      page: tab.discarded || tab.frozen
        ? Promise.resolve<PageStatus>({ state: "asleep", needsFocus: true }) : look(tab),
    }));
    if (await hangUpAny(chats)) return;

    // The most recent chat that can take a call, now or in a moment. Never pass
    // over a slow one: the call would start in a chat nobody is looking at.
    const pages = await Promise.all(chats.map(async ({ tab, page }) => ({ tab, page: await page })));
    // Looking at a chat with nowhere to talk? Then show which one we used.
    let elsewhere = open[0]?.id === pressedIn?.id;
    for (const { tab, page } of pages) {
      if (page.state === "unavailable" || page.state === "absent") continue;
      if (page.state === "busy") return show(tab);
      if (page.state === "starting" || tab.discarded) return showAndExplain(tab);
      if (page.state === "ready") {
        const showFirst = page.needsFocus || (elsewhere && tab !== open[0]);
        if (showFirst) await show(tab);
        return start(tab, showFirst);
      }
      if (await wake(tab)) return;
      elsewhere = true;
    }
    const arriving = open.find(waiting);
    if (arriving) return showAndExplain(arriving);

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
