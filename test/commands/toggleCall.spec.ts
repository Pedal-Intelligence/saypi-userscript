import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallStatus } from "../../src/commands/contract";
import { assistantFor, createToggleCall } from "../../src/svc/commands/toggleCall";

type Page = {
  status?: Partial<CallStatus>; start?: boolean; silent?: "rejects" | "hangs";
  /** What the page becomes once it is brought forward. */
  shown?: Page;
};

/** `mic` is the tab holding the microphone, and whether the worker can close it. */
function setup(tabs: any[], pages: Record<number, Page> = {}, saved?: unknown, mic?: { tab: number; ours: boolean }) {
  const sent: string[] = [];
  const messages: any[] = [];
  const calls = createToggleCall({
    tabs: {
      query: vi.fn(async () => tabs),
      sendMessage: vi.fn(async (id: number, message: any) => {
        const page = pages[id];
        const { action } = message;
        messages.push(message);
        if (!page || page.silent === "rejects") throw new Error("Receiving end does not exist");
        // It reaches the page, which only gets round to it later.
        if (action !== "status") sent.push(`${action} ${id}`);
        if (page.silent === "hangs") return new Promise(() => {});
        if (action === "start") return page.start ?? true;
        return { state: "ready", needsFocus: false, ...page.status };
      }),
      update: vi.fn(async (id: number) => {
        sent.push(`show ${id}`);
        pages[id] = pages[id]?.shown ?? pages[id];
      }),
      create: vi.fn(async ({ url }: any) => { sent.push(`open ${url}`); return { id: 99 }; }),
    } as any,
    focusWindow: vi.fn(async () => { sent.push("focus window"); }),
    lastAssistant: async () => saved,
    keys: async () => "Alt+Shift+M",
    mic: {
      holds: id => id === mic?.tab,
      release: id => { if (mic?.ours) sent.push(`release ${id}`); return !!mic?.ours; },
    },
  });
  /** Press, and wait out any page that doesn't answer. */
  async function press(tab?: any) {
    const done = calls.toggle(tab);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
  }
  return { ...calls, press, messages, acts: () => sent };
}
const tab = (id: number, url: string, extra = {}) =>
  ({ id, url, windowId: 1, active: false, discarded: false, status: "complete", lastAccessed: id, ...extra });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("hanging up", () => {
  it("ends a live call in any tab, without starting one in the tab in front", async () => {
    const t = setup([tab(1, "https://pi.ai/talk"), tab(2, "https://claude.ai/new")],
      { 1: { status: { state: "live" } }, 2: {} });
    await t.toggle(tab(2, "https://claude.ai/new") as any);
    expect(t.acts()).toEqual(["hangup 1"]);
  });

  // The worker sees who has the microphone, whatever the page has to say.
  it.each([
    ["stuck", { silent: "hangs" as const }, {}],
    ["asleep", { silent: "hangs" as const }, { frozen: true }],
    ["cut off by an update", { silent: "rejects" as const }, {}],
  ])("turns off the microphone of a page that is %s, and starts nothing", async (_name, page, extra) => {
    const front = tab(2, "https://claude.ai/new");
    const t = setup([tab(1, "https://pi.ai/talk", extra), front], { 1: page, 2: {} }, undefined, { tab: 1, ours: true });
    await t.press(front);
    expect(t.acts().filter(act => act !== "hangup 1")).toEqual(["release 1"]);
  });

  it("does so when that is the only chat, rather than opening another", async () => {
    const t = setup([tab(1, "https://pi.ai/talk")], { 1: { silent: "hangs" } }, undefined, { tab: 1, ours: true });
    await t.press();
    expect(t.acts()).toEqual(["hangup 1", "release 1"]);
  });

  it("notices a stuck page whose microphone opened while we were asking", async () => {
    const mic = { tab: -1, ours: true };
    const t = setup([tab(1, "https://pi.ai/talk")], { 1: { silent: "hangs" } }, undefined, mic);
    const done = t.toggle();
    await vi.advanceTimersByTimeAsync(100);
    mic.tab = 1;
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(t.acts()).toEqual(["hangup 1", "release 1"]);
  });

  it("shows a stuck page that holds the microphone itself, since only that page can close it", async () => {
    const t = setup([tab(1, "https://pi.ai/talk")], { 1: { silent: "hangs" } }, undefined, { tab: 1, ours: false });
    await t.press();
    expect(t.acts()).toEqual(["hangup 1", "show 1", "focus window"]);
  });

  it("leaves the release to a page that answers", async () => {
    const t = setup([tab(1, "https://pi.ai/talk")], { 1: { status: { state: "live" } } }, undefined, { tab: 1, ours: true });
    await t.press();
    expect(t.acts()).toEqual(["hangup 1"]);
  });

  it("is not held up by some other chat that is stuck", async () => {
    const t = setup([tab(1, "https://pi.ai/talk"), tab(2, "https://claude.ai/new")],
      { 1: { status: { state: "live" } }, 2: { silent: "hangs" } });
    await t.toggle();
    expect(t.acts()).toEqual(["hangup 1"]);
  });

  it("shows a chat whose microphone is open for a voice edit, which a hang-up doesn't end", async () => {
    const t = setup([tab(1, "https://pi.ai/talk")], { 1: { status: { state: "busy" } } }, undefined, { tab: 1, ours: true });
    await t.press();
    expect(t.acts()).toEqual(["hangup 1", "show 1", "focus window"]);
  });

  it("dictation on another site is not a call, and the chat takes over from it", async () => {
    const t = setup([tab(1, "https://pi.ai/talk")], { 1: {} }, undefined, { tab: 7, ours: true });
    await t.press();
    expect(t.acts()).toEqual(["start 1"]);
  });
});

describe("starting", () => {
  it("uses the most recently used chat, in the background when it can", async () => {
    const t = setup([tab(1, "https://pi.ai/talk", { lastAccessed: 50 }), tab(2, "https://claude.ai/new", { lastAccessed: 90 })],
      { 1: {}, 2: {} });
    await t.toggle();
    expect(t.acts()).toEqual(["start 2"]);
  });

  it("prefers the chat in front over one another window changed to later", async () => {
    const front = tab(1, "https://pi.ai/talk", { lastAccessed: 50 });
    const t = setup([front, tab(2, "https://claude.ai/new", { lastAccessed: 90 })], { 1: {}, 2: {} });
    await t.toggle(front as any);
    expect(t.acts()).toEqual(["start 1"]);
  });

  it("shows the page first when the browser needs it in front", async () => {
    const t = setup([tab(1, "https://pi.ai/talk")], { 1: { status: { needsFocus: true } } });
    await t.toggle();
    expect(t.acts()).toEqual(["show 1", "focus window", "start 1"]);
  });

  it("shows the page when it declined, so its explanation can be read", async () => {
    const t = setup([tab(1, "https://pi.ai/talk")], { 1: { start: false } });
    await t.toggle();
    expect(t.acts()).toEqual(["start 1", "show 1", "focus window"]);
  });

  it("shows a busy page and leaves it alone", async () => {
    const t = setup([tab(1, "https://pi.ai/talk")], { 1: { status: { state: "busy" } } });
    await t.toggle();
    expect(t.acts()).toEqual(["show 1", "focus window"]);
  });

  it("skips a sign-in page for an older chat that is ready", async () => {
    const t = setup([tab(1, "https://pi.ai/talk"), tab(2, "https://claude.ai/login")],
      { 1: {}, 2: { status: { state: "unavailable" } } });
    await t.toggle();
    expect(t.acts()).toEqual(["start 1"]);
  });

  it("shows the older chat if a sign-in page is what the person is looking at", async () => {
    const front = tab(2, "https://claude.ai/login");
    const t = setup([tab(1, "https://pi.ai/talk"), front], { 1: {}, 2: { status: { state: "unavailable" } } });
    await t.toggle(front as any);
    expect(t.acts()).toEqual(["show 1", "focus window", "start 1"]);
  });

  it("a page that sat on the request too long must not act on it", async () => {
    const t = setup([tab(1, "https://pi.ai/talk")], { 1: {} });
    await t.toggle();
    const { before } = t.messages.find(message => message.action === "start");
    expect(before - Date.now()).toBeGreaterThan(0);
    expect(before - Date.now()).toBeLessThanOrEqual(1500);
  });
});

describe("a chat that needs a moment is never passed over for one out of sight", () => {
  it.each([
    ["loading", { status: "loading" }, undefined],
    ["discarded", { discarded: true }, undefined],
    ["settling in", {}, { status: { state: "starting" as const } }],
  ])("%s", async (_name, extra, page) => {
    const front = tab(2, "https://claude.ai/new", extra);
    const pages: Record<number, Page> = page ? { 1: {}, 2: page } : { 1: {} };
    const t = setup([tab(1, "https://pi.ai/talk"), front], pages);
    await t.press(front);
    expect(t.acts()).toEqual(["show 2", "focus window"]);
    expect((await t.pageReady(2)).explain).toBe(true);
  });

  it("stuck: waits for it in view, then says what to press once it comes round", async () => {
    const front = tab(2, "https://claude.ai/new");
    const t = setup([tab(1, "https://pi.ai/talk"), front], { 1: {}, 2: { silent: "hangs" } });
    await t.press(front);
    expect(t.acts()).toEqual(["show 2", "focus window", "explain 2"]);
    expect((await t.pageReady(2)).explain).toBe(true);
  });
});

describe("a chat the browser put to sleep", () => {
  const asleep = tab(1, "https://pi.ai/talk", { frozen: true });

  it("is woken by showing it, then takes the call", async () => {
    const t = setup([asleep], { 1: { silent: "hangs", shown: {} } });
    await t.press();
    expect(t.acts()).toEqual(["show 1", "focus window", "start 1"]);
    expect((await t.pageReady(1)).explain).toBe(false);
  });

  it("is left alone if it wakes with a draft or a reply playing", async () => {
    const t = setup([asleep], { 1: { silent: "hangs", shown: { status: { state: "busy" } } } });
    await t.press();
    expect(t.acts()).toEqual(["show 1", "focus window"]);
  });

  // It slept through an extension update, for instance.
  it("isn't a dead end if it wakes without our script", async () => {
    const alone = setup([asleep], { 1: { silent: "hangs", shown: { silent: "rejects" } } });
    await alone.press();
    expect(alone.acts()).toEqual(["show 1", "focus window", "open https://pi.ai/talk"]);

    const other = tab(0, "https://claude.ai/new");
    const t = setup([asleep, other], { 0: {}, 1: { silent: "hangs", shown: { silent: "rejects" } } });
    await t.press();
    expect(t.acts()).toEqual(["show 1", "focus window", "show 0", "focus window", "start 0"]);
  });

  it("is hung up if it wakes in a call", async () => {
    const t = setup([asleep], { 1: { silent: "hangs", shown: { status: { state: "live" } } } });
    await t.press();
    expect(t.acts()).toEqual(["show 1", "focus window", "hangup 1"]);
  });
});

describe("when no chat can take a call yet", () => {
  it.each([
    ["a discarded tab", { discarded: true }, undefined],
    ["a loading tab", { status: "loading" }, undefined],
    ["a page still settling in", {}, { status: { state: "starting" as const } }],
  ])("shows %s and explains once it is ready", async (_name, extra, page) => {
    const t = setup([tab(1, "https://pi.ai/talk", extra)], page ? { 1: page } : {});
    await t.toggle();
    expect(t.acts()).toEqual(["show 1", "focus window"]);
    expect(await t.pageReady(1)).toEqual({ explain: true, keys: "Alt+Shift+M" });
    expect(await t.pageReady(1)).toEqual({ explain: false, keys: "" });
  });

  it("opens a fresh chat beside one that has no script of ours, never reloading it", async () => {
    const t = setup([tab(1, "https://claude.ai/chat/1")], { 1: { silent: "rejects" } });
    await t.press();
    expect(t.acts()).toEqual(["open https://claude.ai/new"]);
  });

  it.each([
    ["chatgpt", "https://chatgpt.com/"], [undefined, "https://pi.ai/talk"],
    ["constructor", "https://pi.ai/talk"], [{}, "https://pi.ai/talk"],
  ])("opens the last assistant used (%s)", async (saved, url) => {
    const t = setup([], {}, saved);
    await t.toggle();
    expect(t.acts()).toEqual([`open ${url}`]);
    expect((await t.pageReady(99)).explain).toBe(true);
  });

  it("a second press returns to the page it opened instead of opening another", async () => {
    const tabs: any[] = [];
    const t = setup(tabs, { 99: { status: { state: "unavailable" } } });
    await t.toggle();
    tabs.push(tab(99, "https://pi.ai/onboarding"));
    await t.toggle();
    expect(t.acts()).toEqual(["open https://pi.ai/talk", "show 99", "focus window"]);
  });

  it("forgets the explanation once it is stale, or the tab closed", async () => {
    const t = setup([]);
    await t.toggle();
    t.closed(99);
    expect((await t.pageReady(99)).explain).toBe(false);
    await t.toggle();
    vi.advanceTimersByTime(6 * 60_000);
    expect((await t.pageReady(99)).explain).toBe(false);
    expect((await t.pageReady(undefined)).explain).toBe(false);
  });
});

it("recognises only the supported chat sites", () => {
  expect(assistantFor("https://claude.ai/chat/1")).toBe("claude");
  expect(assistantFor("https://chatgpt.com/c/1")).toBe("chatgpt");
  expect(assistantFor("https://pi.ai/talk")).toBe("pi");
  expect(assistantFor("https://notclaude.ai/")).toBeUndefined();
  expect(assistantFor("https://example.com/?claude.ai")).toBeUndefined();
  expect(assistantFor(undefined)).toBeUndefined();
});
