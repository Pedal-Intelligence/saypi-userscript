import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createJourneyWorker } from "../../src/journey/worker";
import { JOURNEY_MESSAGE, JOURNEY_STORAGE } from "../../src/journey/contract";
import { mountJourneyChoice } from "../../src/journey/choice";
vi.mock("../../src/journey/contract", async (original) => ({
  ...(await original<typeof import("../../src/journey/contract")>()),
  JOURNEY_ENABLED: true,
}));

// The real control against the real worker (saypi-saas#435). Whatever else is
// slow or broken, a person must be able to turn sharing off.
const root = "chrome-extension://synthetic/";
const settings = { id: "synthetic", url: root + "settings.html", tab: { id: 1, incognito: false }, frameId: 0 };
const chat = { ...settings, tab: { id: 2, incognito: false }, url: "https://chatgpt.com/" };
const message = (action: string, event?: string) => ({ type: JOURNEY_MESSAGE, action, ...(event ? { event } : {}) });

function profile(values: Record<string, any> = {}, memory: Record<string, any> = {}) {
  const state = { readable: true, writable: true, online: true, ready: async () => {}, start: async () => {} };
  const area = (store: Record<string, any>) => ({
    get: async () => {
      if (!state.readable) throw Error("unreadable");
      return structuredClone(store);
    },
    set: async (items: Record<string, unknown>) => {
      if (store === values && !state.writable) throw Error("full");
      Object.assign(store, structuredClone(items));
    },
    remove: async (name: string) => void delete store[name],
  });
  const sent: string[] = [];
  const worker = createJourneyWorker({
    enabled: true,
    id: "synthetic",
    root,
    version: "1.19.0",
    storage: area(values),
    session: area(memory),
    ready: () => state.ready(),
    auth: () => null,
    owner: () => undefined,
    request: async (_url, init) => {
      const { action, event } = JSON.parse(String(init.body));
      if (!state.online) throw Error("offline");
      sent.push(event ?? action);
      if (action !== "start") return new Response(null, { status: 204 });
      await state.start();
      return Response.json({ key: crypto.randomUUID() });
    },
  });
  return {
    state,
    sent,
    values,
    open() {
      vi.mocked(chrome.runtime.sendMessage).mockImplementation(((msg: unknown) =>
        Promise.resolve(worker.receive(msg, settings))) as any);
      dispose = mountJourneyChoice(document.body);
    },
    start: () => worker.receive(message("start"), settings),
    revoke: () => worker.receive(message("revoke"), settings),
    call: () => worker.receive(message("step", "call_started"), chat),
    restart: () => profile(values, memory),
  };
}

let dispose: (() => void) | undefined;
const box = () => document.querySelector<HTMLInputElement>("#journey-share")!;
const remove = () => document.querySelector<HTMLButtonElement>("#journey-delete")!;
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const hang = () => new Promise<void>(() => {});
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it("obeys the click that also brought the page into focus", async () => {
  const p = profile();
  await p.start();
  p.open();
  await tick(20);
  expect(box().checked).toBe(true);
  p.state.ready = () => new Promise((done) => setTimeout(done, 300));
  window.dispatchEvent(new Event("focus"));
  await tick(80);
  box().click();
  await tick(1000);
  expect(box().checked).toBe(false);
  expect(p.values[JOURNEY_STORAGE]).toBeUndefined();
  p.state.ready = async () => {};
  await p.call();
  expect(p.sent).toEqual(["start", "install_confirmed", "revoke"]);
});

it("shows and ends sharing while the sign-in renewal hangs", async () => {
  const first = profile();
  await first.start();
  const p = first.restart();
  p.state.ready = hang;
  p.open();
  await tick(600);
  expect(box().disabled).toBe(false);
  expect(box().checked).toBe(true);
  box().click();
  await tick(10);
  expect(box().checked).toBe(false);
  expect(p.sent).toEqual(["revoke"]);
});

it("doesn't make a withdrawal wait behind a step that is waiting for sign-in", async () => {
  const p = profile();
  await p.start();
  p.open();
  await tick(20);
  p.state.ready = hang;
  void p.call();
  await tick(10);
  box().click();
  await tick(10);
  expect(p.sent).toEqual(["start", "install_confirmed", "revoke"]);
  expect(p.values[JOURNEY_STORAGE]).toBeUndefined();
});

it("offers deletion when the choice can't be read as the page opens", async () => {
  const p = profile();
  await p.start();
  p.state.readable = false;
  p.open();
  await tick(20);
  expect(box().disabled).toBe(true);
  expect(remove().hidden).toBe(false);
  remove().click();
  await tick(20);
  expect(box().checked).toBe(false);
  p.state.readable = true;
  await p.call();
  expect(p.sent).toEqual(["start", "install_confirmed", "revoke"]);
});

it("keeps the switch usable when a later check fails", async () => {
  const p = profile();
  await p.start();
  p.open();
  await tick(20);
  p.state.readable = false;
  window.dispatchEvent(new Event("focus"));
  await tick(20);
  expect(document.querySelector<HTMLElement>("[role=alert]")!.hidden).toBe(false);
  expect(box().disabled).toBe(false);
  box().click();
  await tick(20);
  p.state.readable = true;
  await p.call();
  expect(box().checked).toBe(false);
  expect(p.sent).toEqual(["start", "install_confirmed", "revoke"]);
});

it("offers deletion if the first answer takes too long", async () => {
  vi.mocked(chrome.runtime.sendMessage).mockImplementation((() => hang()) as any);
  dispose = mountJourneyChoice(document.body);
  await tick(500);
  expect(remove().hidden).toBe(true);
  await tick(1000);
  expect(remove().hidden).toBe(false);
  vi.mocked(chrome.runtime.sendMessage).mockImplementation((async () => false) as any);
  remove().click();
  await tick();
  expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith(message("revoke"));
  expect(remove().hidden).toBe(true);
  expect(box().disabled).toBe(false);
});

it("lets a change of mind overtake a slow start, but not a double-click", async () => {
  const p = profile();
  p.open();
  await tick(20);
  p.state.start = () => new Promise((done) => setTimeout(done, 3000));
  box().click();
  await tick(100);
  box().click();
  expect(box().checked).toBe(true);
  await tick(1000);
  box().click();
  await tick(5000);
  expect(box().checked).toBe(false);
  expect(p.sent).toEqual(["start", "revoke"]);
  expect(p.values[JOURNEY_STORAGE]).toBeUndefined();
});

it("remembers a deletion of an already stopped report across a worker restart", async () => {
  const first = profile();
  await first.start();
  first.open();
  await tick(20);
  await tick(2 * 60 * 60 * 1000 + 60000);
  expect(first.values[JOURNEY_STORAGE].stopped).toBe(true);
  // Offline with a full disk, only the session marker can record the request.
  first.state.online = first.state.writable = false;
  remove().click();
  await tick(20);
  expect(first.values[JOURNEY_STORAGE].pendingRevoke).toBeUndefined();
  dispose!();

  const p = first.restart();
  p.open();
  await tick(20);
  expect(p.sent).toEqual(["revoke"]);
  expect(p.values[JOURNEY_STORAGE]).toBeUndefined();
  expect(remove().hidden).toBe(true);
});

it("never turns a click meant to stop sharing into a new report", async () => {
  const p = profile();
  await p.start();
  p.open();
  await tick(20);
  // Sharing ended elsewhere, and the click that says so is already on its way.
  await p.revoke();
  window.dispatchEvent(new Event("focus"));
  await tick(30);
  expect(box().checked).toBe(false);
  box().click();
  await tick(20);
  expect(box().checked).toBe(false);
  expect(p.sent).toEqual(["start", "install_confirmed", "revoke"]);
  // Once the person can have seen it, a click is a fresh choice.
  await tick(1000);
  box().click();
  await tick(20);
  expect(box().checked).toBe(true);
  expect(p.sent.slice(3)).toEqual(["start", "install_confirmed"]);
});
