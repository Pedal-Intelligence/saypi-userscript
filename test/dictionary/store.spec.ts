import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendVocabulary, deleteTerm, readSuggestionsEnabled, readSuggestionState, readTerms, saveNewTerms,
  saveSuggestionsEnabled, saveSuggestionState, TERMS_KEY, undeleteTerm,
} from "../../src/dictionary/store";

let data: Record<string, unknown>;
const local = {
  get: vi.fn(async (keys: string[]) => Object.fromEntries(keys.filter(k => k in data).map(k => [k, structuredClone(data[k])]))),
  set: vi.fn(async (items: Record<string, unknown>) => void Object.assign(data, structuredClone(items))),
};

beforeEach(() => {
  data = {};
  vi.clearAllMocks();
  vi.stubGlobal("chrome", { storage: { local } });
});
afterEach(() => vi.unstubAllGlobals());

const vocabulary = async () => {
  const form = new FormData();
  await appendVocabulary(form);
  return form.get("vocabulary");
};

describe("the stored dictionary", () => {
  it("adds, removes and restores against the saved list", async () => {
    await saveNewTerms(["Cadogan", "Siobhan"]);
    expect(await deleteTerm("cadogan")).toEqual(["Siobhan"]);
    expect(await undeleteTerm("Cadogan", 0)).toEqual(["Cadogan", "Siobhan"]);
    expect(data[TERMS_KEY]).toEqual(["Cadogan", "Siobhan"]);
  });

  it("keeps both of two changes made at once", async () => {
    await Promise.all([saveNewTerms(["one"]), saveNewTerms(["two"]), saveNewTerms(["three"])]);
    expect(await readTerms()).toEqual(["one", "two", "three"]);
  });

  it("reports a failed save and still accepts the next one", async () => {
    local.set.mockRejectedValueOnce(new Error("quota"));
    await expect(saveNewTerms(["one"])).rejects.toThrow("quota");
    await saveNewTerms(["two"]);
    expect(await readTerms()).toEqual(["two"]);
  });

  it("never replaces a list it could not read", async () => {
    data[TERMS_KEY] = ["Cadogan"];
    local.get.mockRejectedValueOnce(new Error("busy"));
    await expect(saveNewTerms(["one"])).rejects.toThrow("busy");
    expect(data[TERMS_KEY]).toEqual(["Cadogan"]);
  });

  it("prefers the promise API that Firefox puts on `browser`", async () => {
    vi.stubGlobal("browser", { storage: { local } });
    vi.stubGlobal("chrome", { storage: { local: { get: () => undefined } } });
    data[TERMS_KEY] = ["Cadogan"];
    expect(await readTerms()).toEqual(["Cadogan"]);
  });

  it("offers suggestions until they are switched off", async () => {
    expect(await readSuggestionsEnabled()).toBe(true);
    await saveSuggestionsEnabled(false);
    expect(await readSuggestionsEnabled()).toBe(false);
  });

  it("round-trips the offer state", async () => {
    await saveSuggestionState({ notBefore: 5, declines: 2 });
    expect(await readSuggestionState()).toEqual({ notBefore: 5, declines: 2 });
  });
});

describe("changes from several pages at once", () => {
  type Store = typeof import("../../src/dictionary/store");
  const context = async (): Promise<Store> => {
    vi.resetModules();
    return import("../../src/dictionary/store");
  };
  const ours = { id: "ext" };
  /** Pages reach the worker by message, and each has a queue of its own. */
  async function connect() {
    const [worker, one, two] = [await context(), await context(), await context()];
    const sendMessage = vi.fn((message: unknown) => new Promise(resolve => {
      if (!worker.receiveChange(message, ours, "ext", resolve)) resolve(undefined);
    }));
    vi.stubGlobal("chrome", { storage: { local }, runtime: { sendMessage } });
    return { worker, one, two, sendMessage };
  }

  it("keeps them all, and tells each page what became of its own", async () => {
    data[TERMS_KEY] = ["Cadogan"];
    const { one, two } = await connect();
    const [added, left] = await Promise.all([one.saveNewTerms(["Siobhan", "cadogan"]), two.deleteTerm("Cadogan")]);
    expect(added).toMatchObject({ added: ["Siobhan"], duplicates: ["cadogan"] });
    expect(left).toEqual(["Siobhan"]);
    expect(await two.undeleteTerm("Cadogan", 0)).toEqual(["Cadogan", "Siobhan"]);
    expect(data[TERMS_KEY]).toEqual(["Cadogan", "Siobhan"]);
  });

  it("passes on a failed save instead of trying it twice", async () => {
    const { one } = await connect();
    local.set.mockRejectedValueOnce(new Error("quota"));
    await expect(one.saveNewTerms(["Siobhan"])).rejects.toThrow();
    expect(local.set).toHaveBeenCalledOnce();
  });

  it.each<[string, () => Promise<unknown>]>([
    ["is gone", async () => { throw new Error("Receiving end does not exist"); }],
    ["predates this message", async () => undefined],
    ["is stuck", () => new Promise(() => {})],
  ])("saves the change itself when the worker %s", async (_name, sendMessage) => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("chrome", { storage: { local }, runtime: { sendMessage } });
      const saved = saveNewTerms(["Siobhan"]);
      await vi.advanceTimersByTimeAsync(5000);
      expect((await saved).terms).toEqual(["Siobhan"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes changes only from us, and only well-formed ones", async () => {
    const { worker } = await connect();
    const type = worker.DICTIONARY_CHANGE;
    const reply = vi.fn();
    const good = { type, op: "add", terms: ["Siobhan"] };
    expect(worker.receiveChange({ type: "other" }, ours, "ext", reply)).toBe(false);
    for (const [message, sender] of [
      [good, { id: "another" }], [good, {}],
      [{ type }, ours], [{ type, op: "add", terms: "Siobhan" }, ours], [{ type, op: "remove", terms: [] }, ours],
      [{ type, op: "restore", terms: ["Siobhan"], index: "0" }, ours], [{ type, op: "clear", terms: ["Siobhan"] }, ours],
    ] as const) worker.receiveChange(message, sender, "ext", reply);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(local.set).not.toHaveBeenCalled();
    worker.receiveChange({ ...good, terms: ["  Siobhan\n", 3] }, ours, "ext", reply);
    await vi.waitFor(() => expect(data[TERMS_KEY]).toEqual(["Siobhan"]));
  });
});

describe("the vocabulary field", () => {
  it("is a JSON array of the saved words", async () => {
    await saveNewTerms(["Cadogan", "AT&T", "C++"]);
    expect(await vocabulary()).toBe('["Cadogan","AT&T","C++"]');
  });

  it("is absent when there are no words", async () => {
    expect(await vocabulary()).toBeNull();
    data[TERMS_KEY] = [];
    expect(await vocabulary()).toBeNull();
  });

  it("never exceeds the contract, whatever storage holds", async () => {
    data[TERMS_KEY] = [...Array.from({ length: 80 }, (_, i) => `w${i}`), 3, "W1"];
    expect(JSON.parse(await vocabulary() as string)).toHaveLength(50);
  });

  it.each([
    ["storage fails", { storage: { local: { get: async () => { throw new Error("gone"); } } } }],
    ["the extension was updated under the page", {}],
    ["storage answers nothing", { storage: { local: { get: () => undefined } } }],
  ])("is left out without an error when %s", async (_name, api) => {
    vi.stubGlobal("chrome", api);
    expect(await vocabulary()).toBeNull();
  });
});
