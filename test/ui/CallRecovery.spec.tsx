import { options } from "preact";
import { openCallProblemReport } from "../../src/ui/CallProblemReport";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EventBus from "../../src/events/EventBus";
import { bindCallRecovery } from "../../src/ui/CallRecovery";
import { mountedCount } from "../../src/ui/preact/mount";

vi.mock("../../src/ui/CallProblemReport", () => ({
  openCallProblemReport: vi.fn(() => vi.fn()),
}));

vi.mock("../../src/buttons/CallButton", () => ({
  getCallButtonInstance: () => ({ owns: () => true }),
}));

let release: () => void;
let current: string;
let publish: () => void;
const send = vi.fn();
const deliver = vi.fn(async () => true);
const report = vi.mocked(openCallProblemReport);
const actor = {
  send,
  getSnapshot: () => ({matches: (state: string) => current === state}),
  subscribe: (fn: (value: unknown) => void) => {
    publish = () => fn(actor.getSnapshot());
    return {unsubscribe: vi.fn()};
  }
};

beforeEach(() => {
  current = "listening";
  document.body.innerHTML = '<textarea id="saypi-prompt"></textarea><button id="saypi-callButton"></button>';
  document.querySelector<HTMLElement>("button")!.onclick = vi.fn();
  release = bindCallRecovery(actor as any);
});

afterEach(() => {
  release();
  expect(mountedCount()).toBe(0);
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
  document.body.replaceChildren();
});

function interrupt() {
  EventBus.emit("saypi:callInterrupted");
  current = "inactive";
  publish();
}
function button(kind: string) {
  return document.querySelector<HTMLButtonElement>(".saypi-call-recovery-" + kind);
}
function press(kind: string) {
  const saved = options.event;
  try {
    options.event = e => ({isTrusted: true, button: 0, currentTarget: e.currentTarget, stopPropagation() {}});
    button(kind)!.click();
  } finally { options.event = saved; }
}

it("offers no report without a sender, ignores synthetic clicks and requests just a fresh pickup", () => {
  interrupt();
  expect(button("report")).toBeNull();
  button("retry")!.click();
  expect(send).not.toHaveBeenCalled();
  press("retry");
  expect(send.mock.calls).toEqual([[{type: "saypi:call"}]]);
  expect(button("retry")).toBeNull();
});

it.each(["navigation", "pagehide", "normal restart", "dismiss", "replaced prompt"])(
  "retires an old interruption on %s without starting another call", reason => {
    interrupt();
    if (reason === "pagehide") window.dispatchEvent(new window.Event("pagehide"));
    if (reason === "normal restart") {
      current = "callStarting";
      publish();
    }
    if (reason === "navigation") {
      window.history.replaceState(null, "", "/c/other");
      press("retry");
    }
    if (reason === "dismiss") press("dismiss");
    if (reason === "replaced prompt") {
      document.querySelector("textarea")!.replaceWith(document.createElement("textarea"));
      press("retry");
    }
    expect(send).not.toHaveBeenCalled();
    expect(button("retry")).toBeNull();
  }
);

it("does not compute a report on interruption, and closes a preview when the call restarts", () => {
  release();
  release = bindCallRecovery(actor as any, {host: "pi", send: deliver});
  interrupt();
  expect(report).not.toHaveBeenCalled();
  press("report");
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ phase: "listening", host: "pi" }));
  expect(send).not.toHaveBeenCalled();
  current = "callStarting";
  publish();
  expect(report.mock.results[0].value).toHaveBeenCalledOnce();
});

it("rejects a stale confirmation immediately after a chat change, even before any observer", async () => {
  release();
  release = bindCallRecovery(actor as any, {host: "claude", send: deliver});
  interrupt();
  press("report");
  window.history.pushState(null, "", "/chat/newthread");
  const submit = report.mock.calls[0][0].send;
  expect(await submit({problem: "unexpected_end", when: "listening"})).toBe(false);
  expect(deliver).not.toHaveBeenCalled();
});

it("does not restart the microphone if the host hid the handset", () => {
  interrupt();
  document.querySelector<HTMLElement>("#saypi-callButton")!.style.display = "none";
  press("retry");
  expect(send).not.toHaveBeenCalled();
  expect(button("retry")).toBeNull();
});

it("rechecks the chat if restoring handset focus changes the route", () => {
  interrupt();
  document.querySelector<HTMLElement>("#saypi-callButton")!.onfocus = () =>
    window.history.pushState(null, "", "/chat/newthread");
  button("retry")!.focus();
  press("retry");
  expect(send).not.toHaveBeenCalled();
  expect(button("retry")).toBeNull();
});

it("consumes the report action when sending starts, even if the dialog is closed", async () => {
  release();
  release = bindCallRecovery(actor as any, {host: "pi", send: deliver});
  interrupt();
  press("report");
  const submit = report.mock.calls[0][0].send;
  const details = {problem: "unexpected_end", when: "listening"} as const;
  const pending = submit(details);
  expect(button("report")).toBeNull();
  expect(await submit(details)).toBe(false);
  expect(await pending).toBe(true);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(button("retry")).toBeTruthy();
});
