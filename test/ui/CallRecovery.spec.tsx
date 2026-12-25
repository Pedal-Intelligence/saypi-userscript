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

it("offers to resume a forgotten call, with no problem to report", () => {
  release();
  release = bindCallRecovery(actor as any, { host: "pi", send: vi.fn() } as any);
  EventBus.emit("saypi:callForgotten");
  current = "inactive";
  publish();
  expect(document.querySelector(".saypi-call-recovery")!.textContent).toContain("callForgottenTitle");
  expect(button("report")).toBeNull();
  button("retry")!.click();
  expect(send).not.toHaveBeenCalled();
  press("retry");
  expect(send.mock.calls).toEqual([[{type: "saypi:call"}]]);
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

it("offers an editable report only on interruption and never exposes the note to page queries", async () => {
  release();
  const post = vi.fn(async () => true);
  release = bindCallRecovery(actor as any, {host:"chatgpt", send:post});
  const attach = vi.spyOn(HTMLElement.prototype,"attachShadow");
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  try {
    interrupt();
    button("report")!.click();
    expect(attach).not.toHaveBeenCalled();
    press("report");
    expect(attach).toHaveBeenCalledWith({mode:"closed"});
    const root = attach.mock.results[0].value as ShadowRoot;
    expect(root.querySelector("dialog")).toBeTruthy();
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    expect(root.querySelectorAll("select")[1].value).toBe("chatgpt");
    expect(root.querySelectorAll("select")[2].value).toBe("listening");
    expect(post).not.toHaveBeenCalled();
    window.history.pushState(null, "", "/c/second");
    window.dispatchEvent(new window.Event("popstate"));
    expect(root.querySelector("dialog")).toBeNull();
    expect(post).not.toHaveBeenCalled();
  } finally {
    attach.mockRestore();
    Reflect.deleteProperty(window.HTMLDialogElement.prototype,"showModal");
    Reflect.deleteProperty(window.HTMLDialogElement.prototype,"close");
  }
});

it("does not turn a second tap on the closed report into a call", () => {
  release();
  release = bindCallRecovery(actor as any,{host:"pi",send:vi.fn()});
  const attach = vi.spyOn(HTMLElement.prototype,"attachShadow");
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const saved = options.event;
  try {
    interrupt();
    press("report");
    const root = attach.mock.results[0].value as ShadowRoot;
    options.event = e => ({isTrusted:true, button:0, detail:1, timeStamp:e.timeStamp, currentTarget:e.currentTarget,
      stopPropagation(){},preventDefault(){}});
    root.querySelector<HTMLButtonElement>(".actions button")!.click();
    button("retry")!.click();
    expect(send).not.toHaveBeenCalled();
    options.event=saved;
    press("retry");
    expect(send).toHaveBeenCalledOnce();
  } finally {
    options.event=saved;
    attach.mockRestore();
    Reflect.deleteProperty(window.HTMLDialogElement.prototype,"showModal");
    Reflect.deleteProperty(window.HTMLDialogElement.prototype,"close");
  }
});
