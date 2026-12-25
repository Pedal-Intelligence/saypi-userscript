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
