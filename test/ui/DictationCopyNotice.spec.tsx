import { positionDictationOverlay } from "../../src/ui/dictationOverlay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/preact";
import { options } from "preact";
import { readdirSync, readFileSync } from "node:fs";
import { offerDictationCopy } from "../../src/ui/DictationCopyNotice";
import { mountedCount } from "../../src/ui/preact/mount";
import en from "../../_locales/en/messages.json";

vi.mock("../../src/i18n", () => ({
  default: (key: string) => en[key as keyof typeof en]?.message,
}));

const copy = () => within(document.body).getAllByRole("button", { name: "Copy full phrase" });
const dismiss = () => within(document.body).getAllByRole("button", { name: "Dismiss" });

// jsdom cannot generate a native click. Supply trust only at the Preact
// event boundary for the user gesture tests, never in the production code.
function activate(button: HTMLElement) {
  const original = options.event;
  try {
    options.event = event => ({
      isTrusted: true, button: 0, target: event.target, currentTarget: event.currentTarget,
    });
    fireEvent.click(button);
  } finally {
    options.event = original;
  }
}

describe("Dictation copy notice (#855)", () => {
  const writeText = vi.fn<(text: string) => Promise<void>>();
  let field: HTMLInputElement;

  beforeEach(() => {
    vi.useFakeTimers();
    writeText.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    field = document.createElement("input");
    document.body.append(field);
    field.value = "draft";
    field.focus();
    field.setSelectionRange(1, 3);
  });

  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("explains the limit without moving focus, changing the draft or exposing speech", () => {
    offerDictationCopy(field, "private <speech>");
    expect(within(document.body).getByRole("alert").textContent).toMatch(/didn’t fit.*draft is unchanged/i);
    expect(document.body.innerHTML).not.toContain("private");
    expect(document.activeElement).toBe(field);
    expect([field.value, field.selectionStart, field.selectionEnd]).toEqual(["draft", 1, 3]);
    expect(writeText).not.toHaveBeenCalled();
    vi.advanceTimersByTime(600_000);
    expect(copy()).toHaveLength(1);
    expect(dismiss()).toHaveLength(1);
  });

  it("rejects page-generated clicks, key events and dismissals", () => {
    offerDictationCopy(field, "private");
    const button = copy()[0];
    button.click();
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.keyUp(button, { key: " " });
    dismiss()[0].click();
    expect(writeText).not.toHaveBeenCalled();
    expect(copy()).toHaveLength(1);
  });

  it("copies only the latest complete phrase for its field and leaves other offers intact", async () => {
    offerDictationCopy(field, "first");
    const other = document.createElement("textarea");
    document.body.append(other);
    offerDictationCopy(other, "another field");
    offerDictationCopy(field, "first and second\nline");
    expect(copy()).toHaveLength(2);
    activate(copy()[0]);
    expect(writeText).toHaveBeenCalledExactlyOnceWith("first and second\nline");
    await Promise.resolve();
    expect(document.body.textContent).toContain("Copied!");
    vi.advanceTimersByTime(10_000);
    expect(copy()).toHaveLength(1);
    activate(copy()[0]);
    expect(writeText).toHaveBeenLastCalledWith("another field");
  });

  it("keeps the full phrase available when copying is denied and retries on a new gesture", async () => {
    writeText.mockRejectedValueOnce(new Error("blocked"));
    offerDictationCopy(field, "whole phrase");
    activate(copy()[0]);
    await Promise.resolve();
    expect(document.body.textContent).toMatch(/try again/i);
    vi.advanceTimersByTime(600_000);
    activate(copy()[0]);
    expect(writeText.mock.calls).toEqual([["whole phrase"], ["whole phrase"]]);
    await Promise.resolve();
    expect(document.body.textContent).toContain("Copied!");
  });

  it.each(["copy", "dismiss"])("returns keyboard focus to the original field after %s", async action => {
    offerDictationCopy(field, "recover");
    const button = action === "copy" ? copy()[0] : dismiss()[0];
    button.focus();
    expect(document.activeElement).toBe(button);
    activate(button);
    await Promise.resolve();
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([1, 3]);
  });

  it("leaves focus alone if the user moved on before copying finished", async () => {
    const next = document.createElement("textarea");
    document.body.append(next);
    offerDictationCopy(field, "recover");
    const button = copy()[0];
    button.focus();
    activate(button);
    next.focus();
    await Promise.resolve();
    expect(document.activeElement).toBe(next);
  });

  it("distinguishes multiple offers without publishing field or phrase contents", () => {
    field.setAttribute("aria-label", "private label");
    const next = document.createElement("input");
    document.body.append(next);
    offerDictationCopy(field, "private one");
    offerDictationCopy(next, "private two");
    const messages = within(document.body).getAllByRole("alert");
    expect(messages[0].textContent).toContain("1 / 2");
    expect(messages[1].textContent).toContain("2 / 2");
    expect(document.body.textContent).not.toContain("private");
    activate(dismiss()[0]);
    expect(within(document.body).getByRole("alert").textContent).not.toContain(" / ");
  });

  it("does not dismiss a newer offer when an earlier copy finishes", async () => {
    let finish!: () => void;
    writeText.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    offerDictationCopy(field, "old");
    activate(copy()[0]);
    offerDictationCopy(field, "new");
    finish();
    await Promise.resolve();
    vi.advanceTimersByTime(600_000);
    activate(copy()[0]);
    expect(writeText.mock.calls).toEqual([["old"], ["new"]]);
  });

  it("dismisses without copying and releases mounts on host removal or navigation", async () => {
    const initial = mountedCount();
    offerDictationCopy(field, "one");
    activate(dismiss()[0]);
    expect(document.body.querySelector("button")).toBeNull();
    expect(mountedCount()).toBe(initial);
    offerDictationCopy(field, "two");
    document.body.replaceChildren(field);
    await Promise.resolve();
    expect(mountedCount()).toBe(initial);
    offerDictationCopy(field, "three");
    window.dispatchEvent(new Event("pagehide"));
    expect(mountedCount()).toBe(initial);
    expect(document.body.querySelector("button")).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("keeps a stationary bottom microphone clear after the first offer closes", () => {
    positionDictationOverlay(window.innerHeight - 40);
    offerDictationCopy(field, "one");
    activate(dismiss()[0]);
    offerDictationCopy(field, "two");
    const panel = copy()[0].closest(".saypi-dictation-copy-notice")!.parentElement!.parentElement!;
    expect(panel.style.top).toBe("0px");
    expect(panel.style.bottom).toBe("auto");
  });

  it("localizes every action, explanation and result in every supported locale", () => {
    for (const locale of readdirSync("_locales", { withFileTypes: true }).filter(dir => dir.isDirectory())) {
      const messages = JSON.parse(readFileSync(`_locales/${locale.name}/messages.json`, "utf8"));
      for (const key of ["dictationPhraseDidNotFit", "dictationCopyFullPhrase", "dictationCopyFailed", "dismissNotice", "copiedButtonTitle"]) {
        expect(messages[key]?.message, `${locale.name}/${key}`).toMatch(/\S/);
      }
    }
  });
});
