import { act, cleanup, fireEvent, render } from "@testing-library/preact";
import { options } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallProblemDialog } from "../../src/ui/CallProblemDialog";
import messages from "../../_locales/en/messages.json";

vi.mock("../../src/i18n", () => ({
  default: (key: keyof typeof messages) => messages[key].message,
}));

// jsdom lacks the modal dialog methods and can't create trusted user input.
const prototype = window.HTMLDialogElement.prototype;
beforeEach(() => {
  prototype.showModal = function () { this.open = true; };
  prototype.close = function () { this.open = false; };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(prototype, "showModal");
  Reflect.deleteProperty(prototype, "close");
});

function activate(button: HTMLElement, pointer: Partial<MouseEvent> = {}) {
  const previous = options.event;
  try {
    options.event = event => ({
      currentTarget: event.currentTarget, target: event.target,
      isTrusted: true, button: 0, detail: 0, ...pointer,
      stopPropagation: () => event.stopPropagation(),
      preventDefault: () => event.preventDefault(),
    });
    fireEvent.click(button);
  } finally {
    options.event = previous;
  }
}

const example = { problem: "ended", assistant: "chatgpt", stage: "reply" } as const;

function setup(props: Partial<Parameters<typeof CallProblemDialog>[0]> = {}, ready = true) {
  const onSend = vi.fn(), onCancel = vi.fn(), host = vi.fn();
  const port = { onmessage: null as null | ((event: {data: unknown}) => void), postMessage: vi.fn(), close: vi.fn() };
  const transfer = {};
  vi.stubGlobal("MessageChannel", class { port1 = port; port2 = transfer; });
  const view = render(
    <div onKeyDown={host} onKeyUp={host} onClick={host} onSubmit={host}>
      <CallProblemDialog initial={example} onSend={onSend} onCancel={onCancel} sending={false} {...props} />
    </div>
  );
  const frame = view.getByTitle(/Anything else/) as HTMLIFrameElement;
  const handshake = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
  const receive = (data: unknown) => act(() => { port.onmessage?.({ data }); });
  fireEvent.load(frame);
  if (ready) receive({ type: "ready" });
  return {
    ...view, onSend, onCancel, host, port, frame, receive, handshake, transfer,
    dialog: view.getByRole("dialog", { name: "Report a problem" }),
    send: view.getByRole("button", { name: "Send report" }),
    choice: (name: string) => view.getByRole("combobox", { name }) as HTMLSelectElement,
  };
}

describe("Call problem report", () => {
  it("shows facts but never embeds a note field in the host or reveals text over window messaging", () => {
    const { frame, dialog, send, onSend, choice, host, receive, handshake, transfer, port } = setup();
    expect(choice("Problem").value).toBe("ended");
    expect(choice("Assistant").value).toBe("chatgpt");
    expect(choice("When").value).toBe("reply");
    expect(dialog.querySelector("textarea")).toBeNull();
    expect(frame.src).toMatch(/^chrome-extension:\/\/mockextensionid\/call-note\.html#[a-f0-9-]{36}$/);
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(handshake.mock.calls).toEqual([[{
      type: "open-call-note", nonce: new URL(frame.src).hash.slice(1), dark: false,
    }, "chrome-extension://mockextensionid", [transfer]]]);
    expect(dialog.textContent).toContain("No audio or chat messages are attached.");
    receive({ type: "note", text: "unsolicited" });
    expect(onSend).not.toHaveBeenCalled();
    activate(send);
    expect(port.postMessage.mock.calls).toEqual([["read"]]);
    expect(onSend).not.toHaveBeenCalled();
    receive({ type: "note", text: "" });
    expect(onSend.mock.calls).toEqual([[example]]);
    expect(host).not.toHaveBeenCalled();
  });

  it("takes a fresh snapshot after Send and never submits a duplicate", () => {
    const { choice, send, onSend, host, port, receive, dialog } = setup({ initial: { problem: "ended" } });
    expect(choice("When").value).toBe("");
    expect(choice("Assistant").value).toBe("");
    fireEvent.change(choice("Problem"), { target: { value: "other" } });
    fireEvent.change(choice("Assistant"), { target: { value: "pi" } });
    receive({ type: "length", length: 10 });
    expect(dialog.textContent).toContain("10 / 500");
    expect(port.postMessage).not.toHaveBeenCalled();
    activate(send);
    activate(send);
    expect(port.postMessage).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
    receive({ type: "note", text: "  Switched\nheadphones.  " });
    receive({ type: "note", text: "extra" });
    expect(onSend.mock.calls).toEqual([[{ problem: "other", assistant: "pi", note: "Switched\nheadphones." }]]);
    expect(host).not.toHaveBeenCalled();
  });

  it("ignores delayed replies after unmount, closes the port and rotates the next nonce", () => {
    const { port, unmount, send, onSend, frame } = setup();
    const first = frame.src;
    const stale = port.onmessage!;
    activate(send);
    unmount();
    expect(port.close).toHaveBeenCalled();
    stale({ data: {type:"note", text:"stale"} });
    expect(onSend).not.toHaveBeenCalled();
    expect(setup().frame.src).not.toBe(first);
  });

  it("allows structured reporting if the frame is blocked", () => {
    vi.useFakeTimers();
    const { send, dialog, onSend } = setup({}, false);
    act(() => { vi.advanceTimersByTime(6000); });
    expect(dialog.querySelector("iframe,textarea")).toBeNull();
    expect(dialog.textContent).toContain("You can still send the details above.");
    activate(send);
    expect(onSend.mock.calls).toEqual([[example]]);
  });

  it("never silently drops a note when the child becomes unresponsive after typing", () => {
    vi.useFakeTimers();
    const { send, dialog, onSend, receive } = setup();
    receive({ type: "length", length: 10 });
    activate(send);
    act(() => { vi.advanceTimersByTime(6000); });
    expect(onSend).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain("You can still send the details above.");
    activate(send);
    expect(onSend.mock.calls).toEqual([[example]]);
  });

  it("lets someone omit both detected fields and skips a whitespace-only note", () => {
    const { choice, send, onSend, receive } = setup();
    fireEvent.change(choice("Assistant"), { target: { value: "" } });
    fireEvent.change(choice("When"), { target: { value: "" } });
    activate(send);
    receive({ type: "note", text: "  " });
    expect(onSend.mock.calls).toEqual([[{ problem: "ended" }]]);
  });

  it("rejects synthetic clicks, implicit submission, non-primary clicks and accidental double taps", () => {
    const { send, onSend, onCancel, host, receive, port } = setup({ openingTap: { x: 202, y: 460, time: 200 } });
    send.click();
    expect(fireEvent.submit(send.closest("form")!)).toBe(false);
    activate(send, { button: 1 });
    activate(send, { button: 2 });
    activate(send, { detail: 1, clientX: 203, clientY: 462, timeStamp: 400 });
    expect(onSend).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(host).not.toHaveBeenCalled();
    expect(port.postMessage).not.toHaveBeenCalled();
    activate(send, { detail: 1, clientX: 203, clientY: 462, timeStamp: 900 });
    receive({ type: "note", text: "" });
    expect(onSend).toHaveBeenCalledOnce();
  });

  it("does not interfere with a deliberate keyboard activation after opening", () => {
    const { send, onSend, receive } = setup({ openingTap: { x: 1, y: 1, time: 200 } });
    expect(fireEvent.keyDown(send, { key: "Enter", repeat: true })).toBe(false);
    activate(send, { detail: 0, timeStamp: 330 });
    receive({ type: "note", text: "" });
    expect(onSend).toHaveBeenCalledOnce();
  });

  it.each(["Close", "Cancel", "Escape", "Escape in note"])("cancels via %s without sending", action => {
    const { getByRole, dialog, receive, onSend, onCancel } = setup();
    if (action === "Escape") {
      expect(fireEvent(dialog, new Event("cancel", { cancelable: true }))).toBe(false);
    } else if (action === "Escape in note") receive({type:"escape"});
    else activate(getByRole("button", { name: action }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps the original details while sending, with no second send or cancel", () => {
    const { rerender, dialog, onSend, onCancel, getByRole } = setup();
    rerender(<div><CallProblemDialog initial={example} sending onSend={onSend} onCancel={onCancel} /></div>);
    expect((dialog.querySelector("select") as HTMLSelectElement).disabled).toBe(true);
    activate(getByRole("button", { name: "Sending…" }));
    expect(fireEvent(dialog, new Event("cancel", { cancelable: true }))).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });
});

describe("extension-origin note editor", () => {
  it("binds only the opening parent and nonce, returns a single snapshot over the transferred port and clears on pagehide", async () => {
    const { attachNoteEditor } = await import("../../entrypoints/call-note/editor");
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = '<textarea disabled></textarea><span id="hint"></span>';
    const field = doc.querySelector("textarea")!;
    const parent = { postMessage: vi.fn() };
    const listeners = new Map<string, (event: unknown) => void>();
    const nonce = crypto.randomUUID();
    const child = {
      document: doc, parent, top: parent, location: { hash: "#" + nonce },
      addEventListener: (key: string, handler: (event: unknown) => void) => listeners.set(key, handler),
      removeEventListener: (key: string) => listeners.delete(key),
    };
    const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null as null | ((event: {data: unknown}) => void) };
    attachNoteEditor(child as unknown as Window);
    const open = {
      source: parent, origin: "https://chatgpt.com", isTrusted: true, ports: [port],
      data: { type: "open-call-note", nonce, dark: true },
    };
    for (const changes of [{ isTrusted: false }, { source: {} }, { origin: "https://chatgpt.com.example" },
      { origin: "http://chatgpt.com" }, { ports: [] }, { data: { ...open.data, nonce: crypto.randomUUID() } }]) {
      listeners.get("message")!({ ...open, ...changes });
    }
    expect(port.postMessage).not.toHaveBeenCalled();
    expect(field.disabled).toBe(true);
    listeners.get("message")!(open);
    expect(listeners.has("message")).toBe(false);
    expect(doc.documentElement.classList.contains("dark")).toBe(true);
    expect(field.disabled).toBe(false);
    field.value = "Hello";
    field.dispatchEvent(new Event("input"));
    expect(port.postMessage.mock.calls).toEqual([[{type:"ready"}], [{type:"length",length:5}]]);
    field.value = "Hello there";
    port.onmessage!({data:"read"});
    port.onmessage!({data:"read"});
    expect(port.postMessage).toHaveBeenLastCalledWith({type:"note", text:"Hello there"});
    expect(port.postMessage).toHaveBeenCalledTimes(3);
    expect(parent.postMessage).not.toHaveBeenCalled();
    listeners.get("pagehide")!(null);
    expect(port.close).toHaveBeenCalled();
    expect(field.value).toBe("");
  });
});
