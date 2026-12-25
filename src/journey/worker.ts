import { CHAT_APP_HOSTNAMES, ChatbotIdentifier } from "../chatbots/ChatbotIdentifier";
import {
  EXTENSION_STEPS,
  JOURNEY_APPS,
  JOURNEY_DAYS,
  JOURNEY_GUEST_HOURS,
  JOURNEY_MESSAGE,
  JOURNEY_STORAGE,
  type JourneyApp,
  type JourneyStatus,
  type JourneyStep,
} from "./contract";

const endpoint = "https://www.saypi.ai/api/journey";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const lifetime = JOURNEY_DAYS * 86400000;
const guestLifetime = JOURNEY_GUEST_HOURS * 3600000;
// Written over the session marker, so a withdrawal outlives the worker even
// when the receipt itself could not be read or updated.
const WITHDRAWN = "withdrawn";
// The latest time sharing was checked, kept beside the session marker. A
// clock set back further than an ordinary correction can't be trusted.
const CHECKED = JOURNEY_STORAGE + "Checked";
const correction = 60000;
type Sender = { id?: string; url?: string; tab?: { id?: number; incognito?: boolean }; frameId?: number };
interface Area {
  get(key: string): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}
interface Dependencies {
  enabled: boolean;
  id: string;
  root: string;
  version: string;
  auth(): string | null;
  owner(): string | undefined;
  request(url: string, init: RequestInit): Promise<Response>;
  storage: Area;
  // In-memory browser storage. Outlives a suspended worker, not a browser
  // restart. Without it, sharing ends with the worker that started it.
  session?: Area;
  // Settles once the worker knows whether someone is signed in.
  ready?(): Promise<void>;
}

type Session = {
  key: string;
  until: number;
  count: number;
  linked: boolean;
  // A digest salted with the key. It can recognize the same account after a
  // restart but does not name it, and never leaves this device.
  account?: string;
  stopped?: boolean;
  pendingRevoke?: boolean;
};
type State = "off" | "active" | "stopped" | "deleting";
type Attempt = { ordinal: number; app: JourneyApp; seen: Set<JourneyStep> };
type Message = { type: string; action: string; event?: JourneyStep; app?: JourneyApp };

function source(sender: Sender, deps: Dependencies) {
  if (
    !sender.id ||
    sender.id !== deps.id ||
    sender.tab?.incognito !== false ||
    sender.frameId !== 0 ||
    typeof sender.tab.id !== "number" ||
    !sender.url
  )
    return;
  const path = sender.url.split(/[?#]/, 1)[0];
  if (path === deps.root + "onboarding.html") return "guide";
  if (path === deps.root + "settings.html") return "settings";
  // Never send or store a URL, title, arbitrary host or field identifier.
  try {
    const { protocol, hostname } = new URL(sender.url);
    if (protocol !== "https:" && protocol !== "http:") return;
    if (!CHAT_APP_HOSTNAMES.some((host) => host === hostname)) return "dictation";
    const app = ChatbotIdentifier.identifyChatbot(hostname);
    if (app && app !== "web") return app;
  } catch {
    /* Invalid sender. */
  }
}

function validMessage(value: unknown, from: string): value is Message {
  if (!value || typeof value !== "object") return false;
  const message = value as Message;
  if (message?.type !== JOURNEY_MESSAGE) return false;
  const fields = Object.keys(message).sort().join();
  if (message.action !== "step") {
    return (
      (from === "guide" || from === "settings") &&
      fields === "action,type" &&
      ["status", "start", "revoke"].includes(message.action)
    );
  }
  if (!message.event || !EXTENSION_STEPS.includes(message.event)) return false;
  if (message.event === "assistant_link") {
    return (
      from === "guide" &&
      fields === "action,app,event,type" &&
      !!message.app &&
      message.app !== "dictation" &&
      JOURNEY_APPS.includes(message.app)
    );
  }
  if (fields !== "action,event,type") return false;
  if (message.event.startsWith("guide_")) return from === "guide";
  if (message.event === "signin_started") return from !== "guide";
  if (from === "guide" || from === "settings" || ["install_confirmed", "connected"].includes(message.event))
    return false;
  if (message.event.startsWith("write_") || message.event === "dictation_started")
    return from === "dictation";
  if (
    [
      "call_started",
      "draft_blocked",
      "submit_attempted",
      "reply_seen",
      "reply_audio_started",
      "no_reply",
    ].includes(message.event)
  )
    return from !== "dictation";
  return true;
}

// The clock starts before the request that creates the report, so this is
// never later than the service's own deadline.
function deadline(session: Session) {
  return session.linked ? session.until : session.until - lifetime + guestLifetime;
}

async function fingerprint(key: string, account: string) {
  const bytes = new TextEncoder().encode(`${key}:${account}`);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createJourneyWorker(deps: Dependencies) {
  // Transient only. A worker restart loses an unfinished attempt rather than
  // attributing a late result to a new page. No page identifiers on disk.
  const attempts = new Map<number, Attempt>();
  const testing = new Set<number>();
  // Ephemeral comparison only. Never save or transmit an account identifier.
  let owner: string | undefined;
  // The stored receipt is only a deletion handle. Sending also needs this
  // key, held in memory and in session storage. A failed withdrawal then
  // can't come back to life from whatever was left on disk.
  let armed: string | undefined;
  let suspended = false;
  // A stopped or withdrawn receipt that may not have reached the disk, and
  // the last one read in case a later read fails.
  let held: Session | undefined;
  let known: Session | undefined;
  let generation = 0;
  let running = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let active: AbortController | undefined;
  // Ends a wait for sign-in early, so a withdrawal never queues behind it.
  let hurry: (() => void) | undefined;
  let checked = 0;

  function enqueue<T>(task: () => Promise<T>, always = false): Promise<T | false | null> {
    const turn = generation;
    const run = queue
      .then(async () => {
        if (!always && turn !== generation) return false;
        running = generation;
        return await task();
      })
      .catch(() => null);
    queue = run;
    return run;
  }

  // Whether the worker found out who is signed in within the limit.
  async function initialized(limit = 4000): Promise<boolean> {
    if (!deps.ready) return true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        deps.ready().then(() => true, () => false),
        new Promise<boolean>((resolve) => {
          hurry = () => resolve(false);
          timeout = setTimeout(hurry, limit);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
      hurry = undefined;
    }
  }

  // The time limit covers reading the answer as well as getting it.
  async function post<T>(
    body: { action: string; [field: string]: unknown },
    bearer: string | null,
    answer: (response: Response) => T | Promise<T>,
  ): Promise<T> {
    if (body.action !== "revoke" && running !== generation) throw Error();
    const abort = new AbortController();
    // Only a step can be cancelled. The answer to a start holds the only
    // handle that can delete the report it created.
    if (body.action === "step") active = abort;
    const timeout = setTimeout(() => abort.abort(), 4000);
    try {
      const response = await deps.request(endpoint, {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: bearer } : {}) },
        body: JSON.stringify(body),
        signal: abort.signal,
      });
      return await answer(response);
    } finally {
      clearTimeout(timeout);
      if (active === abort) active = undefined;
    }
  }

  function disarm() {
    owner = undefined;
    armed = undefined;
    attempts.clear();
    testing.clear();
  }

  async function clear() {
    disarm();
    // Keep the marker until the receipt is gone, so a failure here still
    // reads as withdrawn after a restart.
    await deps.storage.remove(JOURNEY_STORAGE);
    held = undefined;
    known = undefined;
    checked = 0;
    await deps.session?.remove(JOURNEY_STORAGE).catch(() => {});
    await deps.session?.remove(CHECKED).catch(() => {});
  }

  // Leaves no marker that a later worker could take for a live choice.
  // Rejects only if neither write got through.
  async function unmark(marker?: string) {
    if (marker)
      try {
        return await deps.session?.set({ [JOURNEY_STORAGE]: marker });
      } catch {
        /* Removing it still stops sharing. */
      }
    await deps.session?.remove(JOURNEY_STORAGE);
  }

  const save = (session: Session) => deps.storage.set({ [JOURNEY_STORAGE]: session });

  async function park(session: Session, marker?: string) {
    disarm();
    held = session;
    const [marked, saved] = await Promise.allSettled([unmark(marker), save(session)]);
    // Losing the deletion handle is better than leaving a live grant, but
    // only if neither store could be told to stop.
    if (marked.status === "rejected" && saved.status === "rejected")
      await deps.storage.remove(JOURNEY_STORAGE).catch(() => {});
  }

  // Stop sending but keep the report until it expires or someone deletes it.
  const stop = (session: Session) => park({ ...session, stopped: true });

  async function revoke(session: Session) {
    // Disable locally first. If offline, keep only a deletion request and
    // retry on the next visit to the choice. Never retry activity.
    suspended = true;
    await park({ ...session, stopped: true, pendingRevoke: true }, WITHDRAWN);
    const status = await post({ action: "revoke", key: session.key }, null, (res) => res.status);
    // Nothing else confirms that the rows are gone.
    if (status !== 204) throw Error();
    await clear();
    return false;
  }

  async function read() {
    const saved =
      held ?? ((await deps.storage.get(JOURNEY_STORAGE))[JOURNEY_STORAGE] as Session | undefined);
    if (!saved) {
      known = undefined;
      return;
    }
    if (
      !Number.isSafeInteger(saved.until) ||
      typeof saved.key !== "string" ||
      !uuid.test(saved.key) ||
      saved.until <= Date.now() ||
      typeof saved.linked !== "boolean" ||
      (saved.account !== undefined && typeof saved.account !== "string") ||
      (saved.stopped !== undefined && typeof saved.stopped !== "boolean") ||
      (saved.pendingRevoke !== undefined && typeof saved.pendingRevoke !== "boolean") ||
      !Number.isInteger(saved.count) ||
      saved.count < 0 ||
      saved.count > 100
    ) {
      await clear();
      return;
    }
    known = saved;
    return saved;
  }

  // Whether the clock still moves forward, give or take a correction.
  async function steady(now: number) {
    if (!checked) {
      const last = (await deps.session?.get(CHECKED).catch(() => undefined))?.[CHECKED];
      if (typeof last === "number") checked = last;
    }
    if (now < checked - correction) return false;
    if (now > checked) {
      checked = now;
      await deps.session?.set({ [CHECKED]: now }).catch(() => {});
    }
    return true;
  }

  // Everything that can end a choice is decided here, before any request.
  // Nothing in this function can turn a stopped choice back on.
  async function settle(session: Session): Promise<State> {
    if (suspended || session.pendingRevoke) return "deleting";
    if (armed !== session.key) {
      const marker = (await deps.session?.get(JOURNEY_STORAGE).catch(() => undefined))?.[JOURNEY_STORAGE];
      // Someone may have asked to delete a report that had already stopped.
      if (suspended || marker === WITHDRAWN) return "deleting";
      if (marker === session.key && !session.stopped) armed = session.key;
    }
    // Another account's report goes, even if it had already stopped.
    const current = session.linked && deps.auth() ? deps.owner() : undefined;
    if (current && current !== owner) {
      if ((await fingerprint(session.key, current)) !== session.account) {
        await revoke(session).catch(() => {});
        return held ? "deleting" : "off";
      }
      if (suspended) return "deleting";
    }
    if (session.stopped) return "stopped";
    const now = Date.now();
    if (
      armed !== session.key ||
      now >= deadline(session) ||
      // The clock went back past the moment of consent.
      session.until - now > lifetime ||
      !(await steady(now)) ||
      // Signing in needs its own choice. Guest steps never follow.
      (!session.linked && deps.auth())
    ) {
      await stop(session);
      return "stopped";
    }
    if (suspended) return "deleting";
    if (current) owner = current;
    return "active";
  }

  async function send(session: Session, event: JourneyStep, app?: JourneyApp, attempt?: number) {
    // Recheck after every await since settle(). No await may come between
    // these checks and the request.
    const bearer = deps.auth();
    if (suspended || armed !== session.key || Date.now() >= deadline(session)) return false;
    // Cold workers and token renewal can briefly have no Bearer. Never
    // downgrade a linked journey. Explicit sign-out handles withdrawal.
    if (session.linked ? !bearer || !owner || deps.owner() !== owner : bearer) return false;
    const version = /^\d{1,3}(\.\d{1,3}){2}$/.test(deps.version) ? deps.version : undefined;
    const status = await post(
      { action: "step", key: session.key, eventId: crypto.randomUUID(), event, app, version, attempt },
      bearer,
      (result) => result.status,
    );
    if ([401, 403, 409, 410].includes(status)) return revoke(session);
    return status >= 200 && status < 300;
  }

  async function start() {
    const signedIn = () => (deps.auth() ? deps.owner() : undefined);
    const bearer = deps.auth();
    const account = signedIn();
    // Never offer a guest report to someone whose account we can't tell.
    if (bearer && !account) throw Error();
    const now = Date.now();
    const until = now + lifetime;
    const { key } = await post({ action: "start", source: "extension", consent: 1 }, bearer, (response) => {
      if (!response.ok) throw Error();
      return response.json();
    });
    if (typeof key !== "string" || !uuid.test(key)) throw Error();
    const fresh: Session = {
      key,
      until,
      count: 0,
      linked: !!account,
      ...(account ? { account: await fingerprint(key, account) } : {}),
    };
    // The choice covered whoever was there when it was made.
    if (running !== generation || signedIn() !== account || Date.now() >= deadline(fresh)) {
      await revoke(fresh);
      throw Error();
    }
    suspended = false;
    held = undefined;
    known = fresh;
    owner = account;
    armed = key;
    checked = now;
    try {
      await save(fresh);
    } catch {
      await revoke(fresh);
      throw Error();
    }
    await deps.session?.set({ [JOURNEY_STORAGE]: key, [CHECKED]: now }).catch(() => {});
    // Positive proof of installation and connection now. Never replay when
    // either happened.
    await send(fresh, "install_confirmed").catch(() => {});
    if (account) await send(fresh, "connected").catch(() => {});
    return !suspended && armed === key && running === generation;
  }

  function withdraw() {
    suspended = true;
    generation++;
    active?.abort();
    hurry?.();
    return enqueue(async () => {
      let session: Session | undefined;
      try {
        session = await read();
      } catch (error) {
        // Storage can't be read. The marker still stops a later worker. If
        // that can't be written either, give up the deletion handle.
        if (!known) {
          await unmark(WITHDRAWN)
            .catch(() => deps.storage.remove(JOURNEY_STORAGE))
            .catch(() => {});
          throw error;
        }
        session = known;
      }
      return session ? revoke(session) : false;
    }, true);
  }

  async function report(): Promise<JourneyStatus> {
    try {
      // Give a waking worker a moment to notice another account, but never
      // keep someone from seeing their choice because sign-in is slow.
      await initialized(500);
      const session = await read();
      if (!session) return false;
      const state = await settle(session);
      if (state === "deleting") return await revoke(session);
      return state === "active" || (state === "stopped" && state);
    } catch (error) {
      if (suspended) return "deleting";
      throw error;
    }
  }

  function receive(message: unknown, sender: Sender) {
    const from = source(sender, deps);
    if (!from || !validMessage(message, from)) return;
    if (message.action === "revoke") return withdraw();
    if (!deps.enabled) return;
    if (message.action === "status") return enqueue(report, true);
    const tab = sender.tab!.id!;
    return enqueue(async () => {
      if (!(await initialized())) throw Error();
      const session = await read();
      const state = session ? await settle(session) : "off";
      if (message.action === "start") {
        if (state === "active") return true;
        // A new choice replaces the old report. Never leave one behind
        // without its deletion handle.
        if (session && state !== "off") await revoke(session);
        return start();
      }
      if (!session || state !== "active") return false;
      const event = message.event!;
      if (from === "guide" || from === "settings") {
        if (event === "guide_mic_test") testing.add(tab);
        else if (event.startsWith("guide_mic_") && !testing.delete(tab)) return false;
        return send(session, event, message.app);
      }
      if (event === "signin_started") return send(session, event, from);
      if (event === "call_started" || event === "dictation_started" || event === "draft_blocked") {
        attempts.delete(tab);
        if (session.count >= 100) return false;
        session.count++;
        await save(session);
        attempts.set(tab, { app: from, ordinal: session.count, seen: new Set() });
      }
      const attempt = attempts.get(tab);
      if (!attempt || attempt.app !== from || attempt.seen.has(event)) return false;
      attempt.seen.add(event);
      if (["mic_denied", "mic_unavailable", "draft_blocked", "stopped"].includes(event)) attempts.delete(tab);
      return send(session, event, from, attempt.ordinal);
    });
  }

  return {
    receive,
    withdraw,
    // Signing in or switching account ends a choice that didn't cover it.
    connected: () =>
      deps.enabled &&
      enqueue(async () => {
        const session = await read();
        return !!session && (await settle(session)) === "active";
      }),
    closed: (id: number) => {
      attempts.delete(id);
      testing.delete(id);
    },
  };
}
