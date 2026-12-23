import { options } from "preact";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EventBus from "../../src/events/EventBus";
import { bindCallRecovery } from "../../src/ui/CallRecovery";
import { mountedCount } from "../../src/ui/preact/mount";

vi.mock("../../src/buttons/CallButton", () => ({
  getCallButtonInstance: () => ({ owns: () => true }),
}));

let release: () => void;
let current: string;
let publish: () => void;
const send = vi.fn();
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

it("ignores synthetic clicks and requests just a fresh pickup", () => {
  interrupt();
  expect(document.querySelectorAll(".saypi-call-recovery button")).toHaveLength(2);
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
