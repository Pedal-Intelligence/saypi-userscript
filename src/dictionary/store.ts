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

interface Api {
  storage?: { local?: StorageArea };
  runtime?: { sendMessage?(message: unknown): Promise<any> };
}

// Firefox MV2 only returns promises from `browser`, not `chrome`. Resolve on
// each call: the API disappears from a page whose extension was updated.
const scope = globalThis as unknown as Record<"browser" | "chrome", Api | undefined>;
const localArea = () => scope.browser?.storage?.local ?? scope.chrome?.storage?.local;
const runtime = () => scope.browser?.runtime ?? scope.chrome?.runtime;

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

// Two quick changes must not both start from the same list.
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

/** A page asks the worker, whose queue is the only one that every page shares. */
export const DICTIONARY_CHANGE = "saypi:dictionary-change";
type Change = { op: "add" | "remove" | "restore"; terms: string[]; index?: number };
const WORKER_TIMEOUT_MS = 2000;

function apply({ op, terms: given, index = 0 }: Change): Promise<AddResult | { terms: string[] }> {
  if (op === "add") return update(terms => addTerms(terms, given));
  const [term] = sanitizeTerms(given);
  return update(terms => ({
    terms: !term ? terms : op === "remove" ? removeTerm(terms, term) : restoreTerm(terms, term, index),
  }));
}

/** For the worker. True if the message was ours, and will be answered asynchronously. */
export function receiveChange(
  message: any, sender: { id?: string }, ourId: string, reply: (value: unknown) => void,
): boolean {
  if (message?.type !== DICTIONARY_CHANGE || !ourId || sender.id !== ourId) return false;
  const { op, terms, index = 0 } = message;
  if (!["add", "remove", "restore"].includes(op) || !Array.isArray(terms) || !Number.isInteger(index)) return false;
  const words = terms.filter((term): term is string => typeof term === "string");
  if (!sanitizeTerms(words).length) return false;
  apply({ op, terms: words, index }).then(result => reply({ result }), () => reply({ failed: true }));
  return true;
}

async function change<T extends { terms: string[] }>(wanted: Change): Promise<T> {
  let timer: number | undefined;
  const reply = await Promise.race([
    // Rejects if there is no worker to ask, or no extension any more.
    (async () => runtime()?.sendMessage?.({ type: DICTIONARY_CHANGE, ...wanted }))().catch(() => undefined),
    new Promise<undefined>(resolve => { timer = window.setTimeout(resolve, WORKER_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  if (reply?.failed) throw new Error("The dictionary could not be saved");
  return (reply?.result ?? await apply(wanted)) as T;
}

export const saveNewTerms = (terms: string[]): Promise<AddResult> => change({ op: "add", terms });

export const deleteTerm = async (term: string): Promise<string[]> =>
  (await change({ op: "remove", terms: [term] })).terms;

export const undeleteTerm = async (term: string, index: number): Promise<string[]> =>
  (await change({ op: "restore", terms: [term], index })).terms;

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
