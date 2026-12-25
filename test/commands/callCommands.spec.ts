import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EventBus from "../../src/events/EventBus";
import { CALL_COMMAND, CALL_PAGE_READY } from "../../src/commands/contract";
import { bindCallCommands } from "../../src/commands/callCommands";

let ours = true;
vi.mock("../../src/buttons/CallButton", () => ({ getCallButtonInstance: () => ({ owns: () => ours }) }));

let state = "inactive";
let lastState = "inactive";
let listener: (message: unknown, sender: object, reply: (value: unknown) => void) => boolean;
let release: () => void;
const remove = vi.fn();
const send = vi.fn(({ type }: any) => { state = type === "saypi:call" ? "callStarting" : "inactive"; });
const actor = { send, getSnapshot: () => ({ matches: (name: string) => state === name, context: { lastState } }) };
const worker = { id: "saypi" };
const originalOnMessage = chrome.runtime.onMessage;
const originalId = chrome.runtime.id;
const originalSend = chrome.runtime.sendMessage;

function ask(action: string, sender: object = worker, extra = {}) {
  const reply = vi.fn();
  listener({ type: CALL_COMMAND, action, ...extra }, sender, reply);
  return reply.mock.calls[0]?.[0];
}
const decorate = () => {
  document.body.innerHTML = '<textarea id="saypi-prompt"></textarea><button id="saypi-callButton"></button>';
};

beforeEach(() => {
  vi.useFakeTimers();
  ours = true;
  state = lastState = "inactive";
  document.body.replaceChildren();
  Object.assign(chrome.runtime, {
    id: "saypi",
    onMessage: { addListener: (fn: typeof listener) => { listener = fn; }, removeListener: remove },
    sendMessage: vi.fn(async () => ({ explain: false, keys: "" })),
  });
  release = bindCallCommands(actor as any);
});
afterEach(() => {
  release();
  vi.useRealTimers();
  vi.clearAllMocks();
  Object.assign(chrome.runtime, { id: originalId, onMessage: originalOnMessage, sendMessage: originalSend });
  document.body.className = "";
});

it("starts and ends a call for the worker", () => {
  decorate();
  expect(ask("status").state).toBe("ready");
  expect(ask("start")).toBe(true);
  expect(ask("status").state).toBe("live");
  ask("hangup");
  expect(send.mock.calls).toEqual([[{ type: "saypi:call" }], [{ type: "saypi:hangup" }]]);
});

it.each([
  ["another extension", { id: "other" }],
  ["one of our pages open in a tab", { id: "saypi", tab: { id: 2 } }],
  ["a sender with no identity", {}],
])("ignores %s", (_name, sender) => {
  decorate();
  expect(ask("start", sender)).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
});

it("gives the page nothing to call: DOM events and postMessage do not start a call", () => {
  decorate();
  const message = { type: CALL_COMMAND, action: "start" };
  window.dispatchEvent(new window.MessageEvent("message", { data: message, source: window }));
  document.dispatchEvent(new window.CustomEvent(CALL_COMMAND, { detail: message }));
  expect(send).not.toHaveBeenCalled();
});

it("reports a call through the reply, but not a stand-alone read-aloud", () => {
  decorate();
  state = "responding";
  expect(ask("status").state).toBe("busy");
  ask("hangup");
  expect(send).not.toHaveBeenCalled();
  lastState = "listening";
  expect(ask("status").state).toBe("live");
});

it("does not start without our own handset, or behind the screen lock", () => {
  expect(ask("status").state).toBe("starting");
  expect(ask("start")).toBe(false);
  vi.advanceTimersByTime(20_000);
  expect(ask("status").state).toBe("unavailable");
  decorate();
  document.body.classList.add("locked");
  expect(ask("status").state).toBe("busy");
  expect(ask("start")).toBe(false);
  document.body.classList.remove("locked");
  ours = false;
  expect(ask("start")).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it("says so when the page declined, for example over an unsent draft", () => {
  decorate();
  send.mockImplementationOnce(() => {});
  expect(ask("start")).toBe(false);
});

it("refuses a start that sat waiting while the page was stuck", () => {
  decorate();
  expect(ask("start", worker, { before: Date.now() - 1 })).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(ask("start", worker, { before: Date.now() + 1000 })).toBe(true);
});

it("explains when told to, but only if a call could start", async () => {
  ask("explain");
  state = "listening";
  decorate();
  ask("explain");
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  state = "inactive";
  ask("explain");
  expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({ type: CALL_PAGE_READY });
});

it("explains the shortcut once the page can take a call", async () => {
  const notify = vi.spyOn(EventBus, "emit");
  vi.mocked(chrome.runtime.sendMessage as any).mockResolvedValue({ explain: true, keys: "Alt+Shift+M" });
  await vi.advanceTimersByTimeAsync(3000);
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  decorate();
  await vi.advanceTimersByTimeAsync(3000);
  expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({ type: CALL_PAGE_READY });
  expect(notify).toHaveBeenCalledExactlyOnceWith("saypi:ui:show-notification", expect.objectContaining({ type: "text" }));
  notify.mockRestore();
});

it("stops listening when released", () => {
  release();
  expect(remove).toHaveBeenCalledWith(listener);
});
