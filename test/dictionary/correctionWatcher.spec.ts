import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/preact";
import { options } from "preact";
import EventBus from "../../src/events/EventBus.js";
import { SETTLE_MS, TYPING_MS, WATCH_MS, watchCorrections } from "../../src/dictionary/correctionWatcher";
import { DICTIONARY_CHANGE, SUGGEST_KEY, TERMS_KEY } from "../../src/dictionary/store";
import en from "../../_locales/en/messages.json";

vi.mock("../../src/i18n", () => ({
  default: (key: string, value = "") =>
    (en as Record<string, { message: string }>)[key]?.message.replace(/\$\w+\$/g, value),
}));

const STATE = "dictionarySuggestionState";
let data: Record<string, any>;
let stop: () => void;
let field: HTMLInputElement;
const network = vi.fn();
const worker = vi.fn();
const body = within(document.body);
const offer = () => body.queryByText(/^Remember “/)?.textContent ?? null;
// Time for storage to answer and the notice to fill in, but no longer.
const SOON = 150;
const settle = (ms = TYPING_MS + SOON) => vi.advanceTimersByTimeAsync(ms);

function activate(name: string) {
  const original = options.event;
  try {
    options.event = event => ({ isTrusted: true, button: 0, target: event.target, currentTarget: event.currentTarget });
    fireEvent.click(body.getByRole("button", { name }));
  } finally {
    options.event = original;
  }
}

function dictate(target: HTMLElement, text: string, spoken = text) {
  if (target instanceof window.HTMLInputElement || target instanceof window.HTMLTextAreaElement) target.value = text;
  else target.textContent = text;
  EventBus.emit("dictation:contentUpdated", { targetElement: target, content: text, spoken, source: "dictation" });
}

function edit(target: HTMLInputElement, value: string, caret = 0) {
  target.dispatchEvent(new window.Event("beforeinput", { bubbles: true }));
  target.value = value;
  target.setSelectionRange(caret, caret);
  target.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function add(html: string): HTMLInputElement {
  document.body.insertAdjacentHTML("beforeend", html);
  return document.body.lastElementChild as HTMLInputElement;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  data = {};
  vi.stubGlobal("chrome", {
    runtime: { sendMessage: worker },
    storage: { local: {
      get: async (keys: string[]) => Object.fromEntries(keys.map(key => [key, data[key]])),
      set: async (items: object) => void Object.assign(data, items),
    } },
  });
  vi.stubGlobal("fetch", network);
  network.mockClear();
  worker.mockClear();
  document.documentElement.lang = "en";
  field = add(`<input name="subject">`);
  stop = watchCorrections();
});
afterEach(() => {
  stop();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("remembering a corrected word", () => {
  it("offers once the edit settles, and saves the word", async () => {
    const log = vi.spyOn(console, "log");
    dictate(field, "Ask Cadigan today");
    edit(field, "Ask Cadogan today");
    await settle(SETTLE_MS - 10);
    expect(offer()).toBeNull();
    await settle(SOON);
    expect(offer()).toBe("Remember “Cadogan”?");
    expect(data[TERMS_KEY]).toBeUndefined();
    expect(worker).not.toHaveBeenCalled();

    activate("Remember");
    await settle(0);
    expect(worker.mock.calls).toEqual([[{ type: DICTIONARY_CHANGE, op: "add", terms: ["Cadogan"] }]]);
    expect(data[TERMS_KEY]).toEqual(["Cadogan"]);
    expect(body.getByRole("status").textContent).toContain("Added “Cadogan”");
    await settle(3100);
    expect(document.querySelector(".saypi-remember-word")).toBeNull();
    expect(network).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(" ")).not.toMatch(/Cad[oi]gan/);
  });

  it("fills an empty live region, so that screen readers announce the offer", async () => {
    const texts: string[] = [];
    const watcher = new MutationObserver(() => {
      const region = document.querySelector(".saypi-remember-word [role=status]");
      if (region && texts.at(-1) !== region.textContent) texts.push(region.textContent!);
    });
    watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
    dictate(field, "Ask Cadigan today");
    edit(field, "Ask Cadogan today");
    await settle();
    watcher.disconnect();
    expect(texts[0]).toBe("");
    expect(texts.at(-1)).toContain("Remember “Cadogan”?");
  });

  it("does not move focus or the caret", async () => {
    dictate(field, "Ask Cadigan today");
    field.focus();
    edit(field, "Ask Cadogan today", 2);
    await settle();
    expect(offer()).not.toBeNull();
    expect(document.activeElement).toBe(field);
    expect(field.selectionStart).toBe(2);
  });

  it("waits longer while the caret is still at the end of the word", async () => {
    dictate(field, "Ask Cadigan");
    edit(field, "Ask Cado", 8);
    await settle(SETTLE_MS + 100);
    expect(offer()).toBeNull();
    edit(field, "Ask Cadogan", 11);
    await settle();
    expect(offer()).toBe("Remember “Cadogan”?");
  });

  it("replaces an offer that came in the middle of the word, without using up the turn", async () => {
    dictate(field, "Ask Cadigan");
    edit(field, "Ask Cadoga", 10);
    await settle();
    expect(offer()).toBe("Remember “Cadoga”?");
    edit(field, "Ask Cadogan", 11);
    expect(offer()).toBeNull();
    await settle();
    expect(offer()).toBe("Remember “Cadogan”?");
  });

  it("decides at once on leaving the field", async () => {
    dictate(field, "Ask Cadigan");
    edit(field, "Ask Cadogan", 11);
    field.dispatchEvent(new window.Event("blur"));
    await settle(SOON);
    expect(offer()).not.toBeNull();
  });

  it("reads the draft before Enter sends the message and clears it", async () => {
    dictate(field, "Ask Cadigan");
    edit(field, "Ask Cadogan", 11);
    field.addEventListener("keydown", () => { field.value = ""; });
    field.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle(SOON);
    expect(offer()).toBe("Remember “Cadogan”?");
    edit(field, "Next message");
    expect(offer()).not.toBeNull();
  });

  it("works in a rich editor that renders dictation late", async () => {
    const editor = add(`<div contenteditable="true" aria-label="Message"></div>`) as unknown as HTMLElement;
    dictate(editor, "");
    EventBus.emit("dictation:contentUpdated", { targetElement: editor, content: "", spoken: "Ask Cadigan today" });
    await settle(50);
    editor.textContent = "Ask Cadigan today";
    editor.dispatchEvent(new window.Event("beforeinput"));
    editor.textContent = "Ask Cadogan today";
    editor.dispatchEvent(new window.Event("input"));
    await settle();
    expect(offer()).toBe("Remember “Cadogan”?");
  });

  it("does not mistake a refinement written by dictation for a correction", async () => {
    dictate(field, "Ask Cadigan today");
    await settle(100);
    (field as any).__dictationUpdateInProgress = true;
    field.value = "Ask Cadogan today";
    field.dispatchEvent(new window.Event("input"));
    EventBus.emit("dictation:contentUpdated", { targetElement: field, spoken: "Ask Cadogan today" });
    delete (field as any).__dictationUpdateInProgress;
    await settle();
    expect(offer()).toBeNull();
  });
});

describe("staying out of the way", () => {
  const correct = async (target = field) => {
    dictate(target, "Ask Cadigan today");
    edit(target, "Ask Cadogan today");
    await settle();
  };

  it("ignores fields dictation did not write to", async () => {
    field.value = "Ask Cadigan today";
    edit(field, "Ask Cadogan today");
    await settle();
    expect(offer()).toBeNull();
  });

  it("stops watching after a while", async () => {
    dictate(field, "Ask Cadigan today");
    await settle(WATCH_MS + 10);
    edit(field, "Ask Cadogan today");
    await settle();
    expect(offer()).toBeNull();
  });

  it.each([
    `<input type="password">`, `<input autocomplete="one-time-code">`, `<input name="cardNumber">`,
    `<input type="text" autocomplete="cc-name">`,
  ])("never reads %s", async html => {
    const secret = add(html);
    const read = vi.fn(() => "Ask Cadigan today");
    Object.defineProperty(secret, "value", { get: read, set: () => {} });
    EventBus.emit("dictation:contentUpdated", { targetElement: secret, spoken: "Ask Cadigan today" });
    secret.dispatchEvent(new window.Event("beforeinput"));
    secret.dispatchEvent(new window.Event("input"));
    secret.dispatchEvent(new window.Event("blur"));
    await settle();
    expect(read).not.toHaveBeenCalled();
    expect(offer()).toBeNull();
  });

  it.each([
    `<form><label>Name as it appears on card <input name="holder" data-f></label>
      <input name="cardnumber" type="tel"><input name="cvv" type="tel"></form>`,
    `<label>Name on the card <input data-f></label>`,
    `<label>Titulaire de la carte <input data-f></label>`,
    `<label>Memorable word <input data-f></label>`,
    `<label>Enter the code we sent you <input data-f></label>`,
    `<label>Пароль <input data-f></label>`,
    `<div>Name on card</div><div><input data-f></div>`,
  ])("never offers in %s", async html => {
    add(html);
    await correct(document.querySelector<HTMLInputElement>("[data-f]")!);
    expect(offer()).toBeNull();
  });

  it("stops if a field turns private after dictation", async () => {
    dictate(field, "Ask Cadigan today");
    field.type = "password";
    edit(field, "Ask Cadogan today");
    await settle();
    expect(offer()).toBeNull();
  });

  it("respects the off switch", async () => {
    data[SUGGEST_KEY] = false;
    await correct();
    expect(offer()).toBeNull();
  });

  it("has an off switch of its own", async () => {
    await correct();
    activate("Stop asking");
    await settle(0);
    expect(data[SUGGEST_KEY]).toBe(false);
    expect(offer()).toBeNull();
  });

  it("does not offer a word that is known, or when the list is full", async () => {
    data[TERMS_KEY] = ["cadogan"];
    await correct();
    expect(offer()).toBeNull();
    data[TERMS_KEY] = Array.from({ length: 50 }, (_, i) => `w${i}`);
    await correct();
    expect(offer()).toBeNull();
  });

  it("makes no second offer straight after the first, answered or not", async () => {
    await correct();
    expect(offer()).not.toBeNull();
    await settle(20_100);
    expect(offer()).toBeNull();
    dictate(field, "Meet Shivaun later");
    edit(field, "Meet Siobhan later");
    await settle();
    expect(offer()).toBeNull();
    vi.setSystemTime(Date.now() + 4 * 3_600_000);
    dictate(field, "Meet Shivaun later");
    edit(field, "Meet Siobhan later");
    await settle();
    expect(offer()).toBe("Remember “Siobhan”?");
  });

  it("rests for a day after Not now, and keeps no record of the word", async () => {
    await correct();
    activate("Not now");
    await settle(0);
    expect(offer()).toBeNull();
    expect(data[STATE].notBefore - Date.now()).toBeGreaterThan(23 * 3_600_000);
    expect(JSON.stringify(data)).not.toContain("Cad");
  });

  it("waits for the user while they are using the offer", async () => {
    await correct();
    fireEvent.mouseEnter(document.querySelector(".saypi-remember-word")!);
    await settle(60_000);
    expect(offer()).not.toBeNull();
    fireEvent.mouseLeave(document.querySelector(".saypi-remember-word")!);
    await settle(20_100);
    expect(offer()).toBeNull();
  });

  it("ignores clicks made by the page", async () => {
    await correct();
    body.getByRole("button", { name: "Remember" }).click();
    await settle(0);
    expect(data[TERMS_KEY]).toBeUndefined();
  });

  it("says so when the word cannot be saved, and lets the user try again", async () => {
    await correct();
    const { set } = (globalThis as any).chrome.storage.local;
    (globalThis as any).chrome.storage.local.set = async () => { throw new Error("quota"); };
    activate("Remember");
    await settle(0);
    expect(body.getByRole("status").textContent).toContain("Couldn’t save that");
    (globalThis as any).chrome.storage.local.set = set;
    activate("Remember");
    await settle(0);
    expect(data[TERMS_KEY]).toEqual(["Cadogan"]);
  });

  it("does nothing when storage is gone", async () => {
    vi.stubGlobal("chrome", {});
    await correct();
    expect(offer()).toBeNull();
  });

  describe("when Edit with your voice changes the field", () => {
    const voiceEdit = (value: string) => {
      EventBus.emit("voice-edit:writing", { field, writing: true });
      edit(field, value);
      field.dispatchEvent(new window.Event("blur"));
      EventBus.emit("voice-edit:writing", { field, writing: false });
    };

    it("offers nothing for the edit or its undo", async () => {
      dictate(field, "Ask Cadigan today");
      voiceEdit("Ask Cadogan today");
      await settle();
      expect(offer()).toBeNull();
      voiceEdit("Ask Cadigan today");
      await settle();
      expect(offer()).toBeNull();
    });

    it("doesn't take the edit for part of a change made by hand just before", async () => {
      dictate(field, "Ask Cadigan today");
      edit(field, "Ask Cadigan today ");
      voiceEdit("Ask Cadogan today ");
      await settle();
      field.dispatchEvent(new window.Event("blur"));
      await settle();
      expect(offer()).toBeNull();
    });

    it("still offers for a word fixed by hand afterwards", async () => {
      dictate(field, "Ask Cadigan today");
      voiceEdit("Please ask Cadigan today");
      edit(field, "Please ask Cadogan today");
      await settle();
      expect(offer()).toBe("Remember “Cadogan”?");
    });
  });

  it("cleans up when dictation is torn down", async () => {
    await correct();
    stop();
    expect(document.querySelector(".saypi-remember-word")).toBeNull();
    dictate(field, "Meet Shivaun later");
    edit(field, "Meet Siobhan later");
    await settle();
    expect(offer()).toBeNull();
  });
});
