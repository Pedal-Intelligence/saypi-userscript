import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallStatus } from "../../src/commands/contract";
import { assistantFor, createToggleCall } from "../../src/svc/commands/toggleCall";

type Page = { status?: Partial<CallStatus>; start?: boolean; silent?: "rejects" | "hangs" };

function setup(tabs: any[], pages: Record<number, Page> = {}, saved?: unknown) {
  const sent: string[] = [];
  const calls = createToggleCall({
    tabs: {
      query: vi.fn(async () => tabs),
      sendMessage: vi.fn(async (id: number, { action }: any) => {
        const page = pages[id];
        if (!page || page.silent === "rejects") throw new Error("Receiving end does not exist");
        if (page.silent === "hangs") return new Promise(() => {});
        sent.push(`${action} ${id}`);
        if (action === "start") return page.start ?? true;
        return { state: "ready", needsFocus: false, ...page.status };
      }),
      update: vi.fn(async (id: number) => { sent.push(`show ${id}`); }),
      create: vi.fn(async ({ url }: any) => { sent.push(`open ${url}`); return { id: 99 }; }),
    } as any,
    focusWindow: vi.fn(async () => { sent.push("focus window"); }),
    lastAssistant: async () => saved,
    keys: async () => "Alt+Shift+M",
  });
  const acts = () => sent.filter(entry => !entry.startsWith("status"));
  return { ...calls, acts };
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

  it.each(["rejects", "hangs"] as const)("opens a fresh chat beside one whose script %s, never reloading it", async silent => {
    const t = setup([tab(1, "https://claude.ai/chat/1")], { 1: { silent } });
    const done = t.toggle();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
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
