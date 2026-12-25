import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/preact";
import { DictionarySection } from "../../../entrypoints/settings/tabs/dictation/DictionarySection";
import { SUGGEST_KEY, TERMS_KEY } from "../../../src/dictionary/store";
import en from "../../../_locales/en/messages.json";

const store = vi.hoisted(() => {
  const listeners = new Set<(changes: any, area: string) => void>();
  return { data: {} as Record<string, any>, listeners, fail: false, delay: 0 };
});
vi.mock("wxt/browser", () => ({
  browser: { storage: { onChanged: {
    addListener: (f: any) => store.listeners.add(f), removeListener: (f: any) => store.listeners.delete(f),
  } } },
}));
vi.mock("../../../src/i18n", () => ({
  default: (key: string, subs: string | string[] = []) => {
    const entry = (en as any)[key];
    const values = [subs].flat();
    return entry.message.replace(/\$(\w+)\$/g, (_: string, name: string) =>
      values[Number(entry.placeholders[name].content.slice(1)) - 1]);
  },
}));

beforeEach(() => {
  store.data = {};
  store.fail = false;
  store.delay = 0;
  vi.stubGlobal("chrome", { storage: { local: {
    get: async (keys: string[]) => {
      if (store.fail) throw new Error("broken");
      return Object.fromEntries(keys.map(key => [key, store.data[key]]));
    },
    set: async (items: object) => {
      if (store.delay) await new Promise(resolve => setTimeout(resolve, store.delay));
      if (store.fail) throw new Error("broken");
      Object.assign(store.data, items);
      store.listeners.forEach(f => f(items, "local"));
    },
  } } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function open(terms: string[] = []) {
  store.data[TERMS_KEY] = terms;
  const view = render(<DictionarySection />);
  const input = view.getByLabelText("Add a word or name") as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  const chips = () => [...view.container.querySelectorAll("#dictionary-terms bdi")].map(el => el.textContent);
  const type = (value: string) => fireEvent.input(input, { target: { value } });
  const submit = () => fireEvent.submit(input.form!);
  const paste = (text: string) => fireEvent.paste(input, { clipboardData: { getData: () => text } });
  return { ...view, input, chips, type, submit, paste, note: () => view.getByRole("status").textContent };
}

describe("Your words", () => {
  it("adds a word on Enter, clears the box and updates the count", async () => {
    const ui = await open();
    expect(ui.getByText("0 of 50")).toBeTruthy();
    ui.type(" Cadogan ");
    ui.submit();
    await waitFor(() => expect(ui.chips()).toEqual(["Cadogan"]));
    expect(ui.input.value).toBe("");
    expect(ui.getByText("1 of 50")).toBeTruthy();
    expect(ui.note()).toBe("Added: Cadogan.");
    expect(store.data[TERMS_KEY]).toEqual(["Cadogan"]);
  });

  it("adds a pasted list straight away", async () => {
    const ui = await open(["Cadogan"]);
    ui.paste("Siobhan\nkubectl, cadogan");
    await waitFor(() => expect(ui.chips()).toEqual(["Cadogan", "Siobhan", "kubectl"]));
    expect(ui.note()).toBe("Added: Siobhan, kubectl. Already in your list: cadogan.");
  });

  it("leaves an ordinary paste to the browser", async () => {
    const ui = await open();
    expect(ui.paste("Cadogan")).toBe(true);
    expect(ui.chips()).toEqual([]);
  });

  it("keeps whatever did not fit in the box, and says why", async () => {
    const ui = await open(Array.from({ length: 49 }, (_, i) => `w${i}`));
    ui.paste(`one, two, ${"x".repeat(65)}`);
    await waitFor(() => expect(ui.getByText("50 of 50")).toBeTruthy());
    expect(ui.input.value).toBe(`${"x".repeat(65)}, two`);
    expect(ui.note()).toContain("64 characters");
    expect(ui.note()).toContain("full (50 words)");
  });

  it("removes a word and can bring it back to its place", async () => {
    const ui = await open(["a1", "b2", "c3"]);
    fireEvent.click(ui.getByRole("button", { name: "Remove b2" }));
    await waitFor(() => expect(ui.chips()).toEqual(["a1", "c3"]));
    expect(ui.note()).toContain("Removed b2.");
    expect(document.activeElement).toBe(ui.input);
    fireEvent.click(ui.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(ui.chips()).toEqual(["a1", "b2", "c3"]));
    expect(ui.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("shows a word remembered on a page while Settings is open", async () => {
    const ui = await open(["a1"]);
    await (globalThis as any).chrome.storage.local.set({ [TERMS_KEY]: ["a1", "Cadogan"] });
    await waitFor(() => expect(ui.chips()).toEqual(["a1", "Cadogan"]));
  });

  it("leaves the next word alone while the last one saves", async () => {
    const ui = await open();
    store.delay = 30;
    ui.type("Cadogan");
    ui.submit();
    await waitFor(() => expect(ui.input.value).toBe(""));
    ui.type("Siob");
    await waitFor(() => expect(ui.chips()).toEqual(["Cadogan"]));
    expect(ui.input.value).toBe("Siob");

    store.fail = true;
    ui.submit();
    await waitFor(() => expect(ui.input.value).toBe(""));
    ui.type("kub");
    await waitFor(() => expect(ui.note()).toContain("Couldn\u2019t save"));
    expect(ui.input.value).toBe("Siob, kub");
  });

  it("does not lose a removed word when its place has been taken", async () => {
    const words = Array.from({ length: 50 }, (_, i) => `w${i}`);
    const ui = await open(words);
    fireEvent.click(ui.getByRole("button", { name: "Remove w3" }));
    await waitFor(() => expect(ui.getByText("49 of 50")).toBeTruthy());
    const full = [...words.filter(word => word !== "w3"), "Cadogan"];
    await (globalThis as any).chrome.storage.local.set({ [TERMS_KEY]: full });
    fireEvent.click(ui.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(ui.note()).toContain("Your list is full (50 words)"));
    // Ready to add again as soon as there is room.
    expect(ui.input.value).toBe("w3");
    expect(ui.chips()).toEqual(full);
  });

  it("keeps Undo after a failed try, and when the switch changes", async () => {
    const ui = await open(["a1", "b2"]);
    fireEvent.click(ui.getByRole("button", { name: "Remove a1" }));
    await waitFor(() => expect(ui.chips()).toEqual(["b2"]));
    fireEvent.click(ui.getByLabelText("Offer to remember words I correct"));
    await waitFor(() => expect(store.data[SUGGEST_KEY]).toBe(false));
    store.fail = true;
    fireEvent.click(ui.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(ui.note()).toContain("Couldn\u2019t save"));
    store.fail = false;
    fireEvent.click(ui.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(ui.chips()).toEqual(["a1", "b2"]));
  });

  it("turns suggestions off and on", async () => {
    const ui = await open();
    const box = ui.getByLabelText("Offer to remember words I correct") as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(store.data[SUGGEST_KEY]).toBe(false));
    fireEvent.click(box);
    await waitFor(() => expect(store.data[SUGGEST_KEY]).toBe(true));
  });

  it("keeps the typed word and the list when saving fails", async () => {
    const ui = await open(["a1"]);
    store.fail = true;
    ui.type("Cadogan");
    ui.submit();
    await waitFor(() => expect(ui.note()).toBe("Couldn’t save that. Please try again."));
    expect(ui.input.value).toBe("Cadogan");
    expect(ui.chips()).toEqual(["a1"]);
    const box = ui.getByLabelText("Offer to remember words I correct") as HTMLInputElement;
    fireEvent.click(box);
    await waitFor(() => expect(box.checked).toBe(true));
  });

  it("does not present an unreadable list as an empty one", async () => {
    store.fail = true;
    const ui = render(<DictionarySection />);
    await waitFor(() => expect(ui.getByRole("status").textContent).toContain("Couldn’t"));
    expect((ui.getByLabelText("Add a word or name") as HTMLInputElement).disabled).toBe(true);
  });

  it("is plain about where the words go", async () => {
    const ui = await open();
    expect(ui.container.textContent).toContain("Saved only in this browser. Sent with your recordings");
  });
});
