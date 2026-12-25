import { addTerms, removeTerm, restoreTerm, sanitizeTerms, type AddResult } from "./terms";
import { readPolicyState, type PolicyState } from "./suggestionPolicy";

/**
 * The dictionary lives in extension storage on this device. It is read fresh
 * for each use, so a change in Settings reaches every open tab at once and
 * there is no second copy to go stale. Never log these values.
 */
export const TERMS_KEY = "dictionaryTerms";
export const SUGGEST_KEY = "dictionarySuggestions";
const POLICY_KEY = "dictionarySuggestionState";

interface StorageArea {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

// Firefox MV2 only returns promises from `browser`, not `chrome`. Resolve on
// each call: the API disappears from a page whose extension was updated.
function localArea(): StorageArea | undefined {
  const scope = globalThis as unknown as Record<"browser" | "chrome", { storage?: { local?: StorageArea } } | undefined>;
  return scope.browser?.storage?.local ?? scope.chrome?.storage?.local;
}

async function read(key: string): Promise<unknown> {
  const area = localArea();
  if (!area) throw new Error("Extension storage is unavailable");
  return (await area.get([key]))?.[key];
}

async function write(key: string, value: unknown): Promise<void> {
  const area = localArea();
  if (!area) throw new Error("Extension storage is unavailable");
  await area.set({ [key]: value });
}

export async function readTerms(): Promise<string[]> {
  return sanitizeTerms(await read(TERMS_KEY));
}

// Two quick changes on one page must not both start from the same list.
let queue: Promise<unknown> = Promise.resolve();
function update<T extends { terms: string[] }>(change: (terms: string[]) => T): Promise<T> {
  const next = queue.then(async () => {
    const result = change(await readTerms());
    await write(TERMS_KEY, result.terms);
    return result;
  });
  queue = next.catch(() => undefined);
  return next;
}

export const saveNewTerms = (incoming: string[]): Promise<AddResult> =>
  update(terms => addTerms(terms, incoming));

export const deleteTerm = async (term: string): Promise<string[]> =>
  (await update(terms => ({ terms: removeTerm(terms, term) }))).terms;

export const undeleteTerm = async (term: string, index: number): Promise<string[]> =>
  (await update(terms => ({ terms: restoreTerm(terms, term, index) }))).terms;

/** Offers to remember a corrected word are on until someone turns them off. */
export const readSuggestionsEnabled = async (): Promise<boolean> => (await read(SUGGEST_KEY)) !== false;
export const saveSuggestionsEnabled = (enabled: boolean): Promise<void> => write(SUGGEST_KEY, enabled);

/** Timestamps and counts only. The words themselves are never kept here. */
export const readSuggestionState = async (): Promise<PolicyState> => readPolicyState(await read(POLICY_KEY));
export const saveSuggestionState = (state: PolicyState): Promise<void> => write(POLICY_KEY, state);

/**
 * Add the user's words to a /transcribe upload. Every upload path calls this.
 * An empty list sends nothing, and a storage failure must never cost speech.
 */
export async function appendVocabulary(formData: FormData): Promise<void> {
  try {
    const terms = await readTerms();
    if (terms.length) formData.append("vocabulary", JSON.stringify(terms));
  } catch {
    // Transcribe without the dictionary.
  }
}
