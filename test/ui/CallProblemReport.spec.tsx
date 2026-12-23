import { fireEvent, within } from "@testing-library/preact";
import { options } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openCallProblemReport, type CallProblemReport } from "../../src/ui/CallProblemReport";
import { mountedCount } from "../../src/ui/preact/mount";

// JSDOM doesn't provide modal dialogs or trusted user activation.
const modal = window.HTMLDialogElement.prototype;
beforeEach(() => {
  Object.defineProperties(modal, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});
const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).forEach(dispose => dispose());
  Reflect.deleteProperty(modal, "showModal");
  Reflect.deleteProperty(modal, "close");
  expect(mountedCount()).toBe(0);
});

function activate(control: HTMLElement, button = 0) {
  const prior = options.event;
  try {
    options.event = event => ({
      isTrusted: true, button, currentTarget: event.currentTarget,
      stopPropagation: () => event.stopPropagation(), preventDefault: () => event.preventDefault(),
    });
    fireEvent.click(control);
  } finally {
    options.event = prior;
  }
}

function preview(overrides: Partial<Parameters<typeof openCallProblemReport>[0]> = {}) {
  const send = vi.fn(async (_report: CallProblemReport) => true);
  const onSent = vi.fn();
  const dispose = openCallProblemReport({host: "chatgpt", phase: "pi", send, onSent, ...overrides});
  cleanup.push(dispose);
  const dialog = within(document.body).getByRole("dialog", { name: "callRecoveryReport" });
  const ui = within(dialog);
  const submit = ui.getByRole("button", {name: "callReportSend"});
  const include = ui.getByRole("checkbox") as HTMLInputElement;
  return { send, onSent, dialog, ui, submit, include, dispose };
}

describe("Call problem report", () => {
  it("previews only the coarse problem and time, sending once on explicit confirmation", async () => {
    const { dialog, send, onSent, include, submit } = preview();
    expect(dialog.parentNode).toBe(document.body);
    expect(dialog.textContent).toContain("callReportEnded");
    expect(dialog.textContent).toContain("callReportSpokenReply");
    expect(dialog.textContent).toContain("callReportPrivacy");
    expect(include.checked).toBe(false);
    expect(send).not.toHaveBeenCalled();
    activate(submit);
    activate(submit);
    expect(send).toHaveBeenCalledExactlyOnceWith({ problem: "unexpected_end", when: "spoken_reply" });
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledOnce());
    expect(dialog.isConnected).toBe(false);
  });

  it("only adds a user-approved assistant shown in the preview and resets on reopen", () => {
    const { include, submit, ui, send } = preview({host: "claude", phase: "user"});
    expect(ui.queryByText("Claude")).toBeNull();
    activate(include);
    expect(ui.getByText("Claude")).toBeTruthy();
    activate(submit);
    expect(send).toHaveBeenCalledExactlyOnceWith({ problem: "unexpected_end", when: "listening", assistant: "claude" });
    expect(preview().include.checked).toBe(false);
  });

  it("drops unchecked details from the payload", () => {
    const { include, submit, send } = preview({host: "pi", phase: "writing"});
    activate(include);
    activate(include);
    activate(submit);
    expect(send).toHaveBeenCalledExactlyOnceWith({ problem: "unexpected_end", when: "waiting" });
  });

  it("ignores page clicks, script changes to the checkbox and non-primary activation", () => {
    const { include, submit, send } = preview();
    submit.click();
    activate(submit, 2);
    expect(send).not.toHaveBeenCalled();
    include.click();
    include.checked = true;
    fireEvent.change(include);
    activate(submit);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not mistake unchecking a script-selected option for agreement", () => {
    const { include, submit, send } = preview();
    include.checked = true;
    activate(include);
    activate(submit);
    expect(send.mock.calls[0]?.[0].assistant).toBeUndefined();
  });

  it("checks the preview through the initial focus event", () => {
    const original = modal.showModal;
    Object.defineProperty(modal, "showModal", { configurable: true, value(this: HTMLDialogElement) {
      original.call(this);
      this.querySelector("h2")!.textContent = "Resume";
    }});
    const send = vi.fn();
    cleanup.push(openCallProblemReport({host: "pi", phase: "pi", send, onSent: vi.fn()}));
    const submit = within(document.body).queryByRole("button", {name: "callReportSend"});
    if (submit) activate(submit);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["cancel", "close", "escape", "pagehide", "removed", "tampered", "value", "superseded", "disposed"])(
    "discards the preview without sending on %s", async reason => {
      const { ui, dialog, submit, include, send, dispose } = preview();
      if (reason === "value") include.value = "private data";
      if (reason === "cancel") activate(ui.getByRole("button", { name: "callReportCancel" }));
      if (reason === "close") activate(ui.getByRole("button", { name: "callReportClose" }));
      if (reason === "escape") fireEvent(dialog, new Event("cancel", { cancelable: true }));
      if (reason === "pagehide") window.dispatchEvent(new Event("pagehide"));
      if (reason === "removed") dialog.remove();
      if (reason === "tampered") submit.textContent = "Dismiss";
      if (reason === "superseded") preview();
      if (reason === "disposed") dispose();
      activate(submit);
      await Promise.resolve();
      expect(send).not.toHaveBeenCalled();
      expect(dialog.isConnected).toBe(false);
    }
  );

  it("ignores a stale completion after closing", async () => {
    let finish!: (ok: boolean) => void;
    const pending = new Promise<boolean>(resolve => { finish = resolve; });
    const { submit, dispose, onSent } = preview({send: () => pending});
    activate(submit);
    dispose();
    finish(true);
    await pending;
    await Promise.resolve();
    expect(onSent).not.toHaveBeenCalled();
  });

  it.each([true, false])("shows a generic delivery failure and never retries (throws %s)", async throws => {
    const send = vi.fn(async () => {
      if (throws) throw Error("secret");
      return false;
    });
    const { submit, ui, dialog, onSent } = preview({send});
    activate(submit);
    expect((await ui.findByRole("alert")).textContent).toBe("callReportFailed");
    expect(dialog.textContent).not.toContain("secret");
    activate(submit);
    expect(send).toHaveBeenCalledOnce();
    expect(onSent).not.toHaveBeenCalled();
  });
});

it("keeps keyboard focus on an enabled close control while sending and after a failure", async () => {
  const { submit, ui } = preview({ send: async () => false });
  submit.focus();
  activate(submit);
  const close = ui.getByText("callReportClose");
  expect(document.activeElement).toBe(close);
  await ui.findByRole("alert");
  expect(document.activeElement).toBe(close);
});
