import { expect, it, vi } from "vitest";
import { createMicBadge } from "../../src/svc/micBadge";

const OFFSCREEN = "chrome-extension://saypi/offscreen.html";

function port(sender: object) {
  let gone!: () => void;
  let receive: (message: object) => void = () => {};
  return {
    sender, disconnect: vi.fn(), postMessage: vi.fn(),
    onDisconnect: { addListener: (fn: () => void) => { gone = fn; } },
    onMessage: { addListener: (fn: (message: object) => void) => { receive = fn; } },
    drop: () => gone(),
    say: (message: object) => receive(message),
  } as any;
}

function setup(tabs: Record<number, object> = {}) {
  const shown = { text: "stale", title: "stale" };
  const onAssistant = vi.fn();
  const badge = createMicBadge({
    action: {
      setBadgeText: ({ text }) => { shown.text = text; },
      setTitle: ({ title }) => { shown.title = title; },
    },
    getTab: async id => { if (!tabs[id]) throw new Error("no tab"); return tabs[id] as any; },
    offscreenUrl: OFFSCREEN,
    title: site => `on:${site}`,
    idleTitle: "Say, Pi",
    onAssistant,
  });
  return { badge, shown, onAssistant };
}

it("clears whatever a stopped worker left behind", async () => {
  const { shown } = setup();
  await vi.waitFor(() => expect(shown).toEqual({ text: "", title: "Say, Pi" }));
});

it("names the assistant while the offscreen document records for its tab, then clears", async () => {
  const { badge, shown, onAssistant } = setup({ 7: { url: "https://claude.ai/chat/1", incognito: false } });
  const offscreen = port({ url: OFFSCREEN });
  badge.connect(offscreen);
  expect(shown.text).toBe("");
  offscreen.say({ tabId: 7 });
  await vi.waitFor(() => expect(shown).toEqual({ text: "●", title: "on:Claude" }));
  expect(onAssistant).toHaveBeenCalledWith("claude");
  offscreen.drop();
  await vi.waitFor(() => expect(shown).toEqual({ text: "", title: "Say, Pi" }));
});

it("names the site for dictation, using the page's own tab", async () => {
  const { badge, shown, onAssistant } = setup({ 3: { url: "https://docs.example.com/a?b", incognito: false } });
  badge.connect(port({ tab: { id: 3 } }));
  await vi.waitFor(() => expect(shown.title).toBe("on:docs.example.com"));
  expect(onAssistant).not.toHaveBeenCalled();
});

it("never names a private page or remembers its assistant", async () => {
  const { badge, shown, onAssistant } = setup({ 3: { url: "https://claude.ai/new", incognito: true } });
  badge.connect(port({ tab: { id: 3 } }));
  await vi.waitFor(() => expect(shown).toEqual({ text: "●", title: "on:" }));
  expect(onAssistant).not.toHaveBeenCalled();
});

it("stays lit until the last microphone closes", async () => {
  const { badge, shown } = setup({ 1: { url: "https://pi.ai/talk" }, 2: { url: "https://claude.ai/new" } });
  const first = port({ tab: { id: 1 } });
  const second = port({ tab: { id: 2 } });
  badge.connect(first);
  badge.connect(second);
  await vi.waitFor(() => expect(shown.title).toBe("on:Claude"));
  second.drop();
  await vi.waitFor(() => expect(shown).toEqual({ text: "●", title: "on:Pi" }));
  first.drop();
  await vi.waitFor(() => expect(shown.text).toBe(""));
});

it("a slow tab lookup cannot restore the tooltip after the microphone closed", async () => {
  const { badge, shown } = setup({ 1: { url: "https://pi.ai/talk" } });
  const mic = port({ tab: { id: 1 } });
  badge.connect(mic);
  mic.drop();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(shown).toEqual({ text: "", title: "Say, Pi" });
});

it("knows which tab has the microphone, and can only close one held outside a page", () => {
  const { badge } = setup();
  const offscreen = port({ url: OFFSCREEN });
  const page = port({ tab: { id: 3 } });
  badge.connect(offscreen);
  offscreen.say({ tabId: 7 });
  badge.connect(page);
  expect([7, 3, 4].map(badge.holds)).toEqual([true, true, false]);

  expect(badge.release(7)).toBe(true);
  expect(offscreen.postMessage).toHaveBeenCalledExactlyOnceWith({ release: true });
  expect(badge.release(3)).toBe(false);
  expect(badge.release(4)).toBe(false);
  expect(page.postMessage).not.toHaveBeenCalled();
  offscreen.drop();
  expect(badge.holds(7)).toBe(false);
});

it("turns away any other extension page", () => {
  const { badge, shown } = setup();
  const other = port({ url: "chrome-extension://saypi/settings.html" });
  badge.connect(other);
  expect(other.disconnect).toHaveBeenCalledOnce();
  expect(shown.text).toBe("");
});

it("does without a toolbar button", () => {
  const badge = createMicBadge({
    action: undefined, getTab: vi.fn(), offscreenUrl: OFFSCREEN, title: String, idleTitle: "", onAssistant: vi.fn(),
  });
  expect(() => badge.connect(port({ tab: { id: 1 } }))).not.toThrow();
});

it("tells whoever is reading aloud when the first microphone opens and the last one closes", () => {
  const onChange = vi.fn();
  const badge = createMicBadge({
    action: undefined, getTab: async () => ({ url: "", incognito: false }), offscreenUrl: OFFSCREEN,
    title: String, idleTitle: "", onAssistant: () => {}, onChange,
  });
  expect(badge.isLive()).toBe(false);
  const [one, two] = [port({ tab: { id: 1 } }), port({ tab: { id: 2 } })];
  badge.connect(one);
  badge.connect(two);
  expect(badge.isLive()).toBe(true);
  one.drop();
  expect(onChange).toHaveBeenLastCalledWith(true);
  two.drop();
  expect(onChange).toHaveBeenLastCalledWith(false);
});
