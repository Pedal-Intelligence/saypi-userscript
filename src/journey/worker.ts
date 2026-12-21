import { CHAT_APP_HOSTNAMES, ChatbotIdentifier } from "../chatbots/ChatbotIdentifier";
import {
  EXTENSION_STEPS,
  JOURNEY_APPS,
  JOURNEY_DAYS,
  JOURNEY_MESSAGE,
  JOURNEY_STORAGE,
  type JourneyApp,
  type JourneyStep,
} from "./contract";

const endpoint = "https://www.saypi.ai/api/journey";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const lifetime = JOURNEY_DAYS * 86400000;
type Sender = { id?: string; url?: string; tab?: { id?: number; incognito?: boolean }; frameId?: number };
interface Dependencies {
  enabled: boolean;
  id: string;
  root: string;
  version: string;
  auth(): string | null;
  owner(): string | undefined;
  request(url: string, init: RequestInit): Promise<Response>;
  storage: {
    get(key: string): Promise<Record<string, unknown>>;
    set(values: Record<string, unknown>): Promise<void>;
    remove(key: string): Promise<void>;
  };
}

type Session = {
  key: string;
  until: number;
  count: number;
  linked: boolean;
  pendingRevoke?: boolean;
};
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

export function createJourneyWorker(deps: Dependencies) {
  // Transient only. A worker restart loses an unfinished attempt rather than
  // attributing a late result to a new page. No page identifiers on disk.
  const attempts = new Map<number, Attempt>();
  const testing = new Set<number>();
  // Ephemeral comparison only. Never save or transmit an account identifier.
  // After suspension the server also rejects a changed subject.
  let owner: string | undefined;
  let suspended = false;
  let deletion: Session | undefined;
  let generation = 0;
  let running = 0;
  let queue = Promise.resolve();
  let active: AbortController | undefined;

  function enqueue(task: () => Promise<boolean>) {
    const turn = generation;
    const run = queue
      .then(() => {
        if (turn !== generation) return false;
        running = turn;
        return task();
      })
      .catch(() => null);
    queue = run.then(() => {});
    return run;
  }

  async function post(body: object, bearer: string | null) {
    if (running !== generation) throw Error();
    const abort = new AbortController();
    active = abort;
    const timeout = setTimeout(() => abort.abort(), 4000);
    try {
      return await deps.request(endpoint, {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: bearer } : {}) },
        body: JSON.stringify(body),
        signal: abort.signal,
      });
    } finally {
      clearTimeout(timeout);
      active = undefined;
    }
  }

  function clear() {
    deletion = undefined;
    owner = undefined;
    attempts.clear();
    testing.clear();
    return deps.storage.remove(JOURNEY_STORAGE);
  }

  const save = (session: Session) => deps.storage.set({ [JOURNEY_STORAGE]: session });

  async function revoke(session: Session) {
    // Disable locally first. If offline, keep only a deletion request and
    // retry on the next visit to the choice. Never retry activity.
    owner = undefined;
    attempts.clear();
    testing.clear();
    suspended = true;
    deletion = { ...session, pendingRevoke: true };
    try {
      await save(deletion);
    } catch {
      // Quota/full disk must not leave the original grant active.
      await deps.storage.remove(JOURNEY_STORAGE).catch(() => {});
    }
    const res = await post({ action: "revoke", key: session.key }, null);
    if (!res.ok && res.status !== 410) throw Error();
    await clear();
    return false;
  }

  async function read() {
    const saved =
      deletion ?? ((await deps.storage.get(JOURNEY_STORAGE))[JOURNEY_STORAGE] as Session | undefined);
    if (!saved) return;
    const remaining = saved.until - Date.now();
    if (
      !Number.isSafeInteger(saved.until) ||
      typeof saved.key !== "string" ||
      !uuid.test(saved.key) ||
      !(remaining > 0 && remaining <= lifetime) ||
      typeof saved.linked !== "boolean" ||
      (saved.pendingRevoke !== undefined && typeof saved.pendingRevoke !== "boolean") ||
      !Number.isInteger(saved.count) ||
      saved.count < 0 ||
      saved.count > 100
    ) {
      await clear();
      return;
    }
    return saved;
  }

  async function send(session: Session, event: JourneyStep, app?: JourneyApp, attempt?: number) {
    const bearer = deps.auth();
    // Cold workers and token renewal can briefly have no Bearer. Never
    // downgrade a linked journey. Explicit sign-out handles withdrawal.
    if (session.linked && !bearer) return false;
    if (event === "connected" && !bearer) return false;
    if (bearer) {
      const current = deps.owner();
      if (!current) return false;
      if (owner && owner !== current) return revoke(session);
      owner = current;
    }
    const linking = !!bearer && !session.linked;
    if (linking) {
      // The service only binds a guest key on success. A suspended worker
      // must never offer an unconfirmed key to a different signed-in user.
      try {
        await save({ ...session, pendingRevoke: true });
      } catch {
        return revoke(session);
      }
    }
    const version = /^\d{1,3}(\.\d{1,3}){2}$/.test(deps.version) ? deps.version : undefined;
    const result = await post(
      { action: "step", key: session.key, eventId: crypto.randomUUID(), event, app, version, attempt },
      bearer,
    );
    if ((linking && !result.ok) || [401, 403, 409, 410].includes(result.status)) return revoke(session);
    if (linking && running === generation) await save({ ...session, linked: true });
    return result.ok;
  }

  function withdraw() {
    suspended = true;
    generation++;
    active?.abort();
    return enqueue(async () => {
      const session = await read();
      return session ? revoke(session) : false;
    });
  }

  function receive(message: unknown, sender: Sender) {
    const from = source(sender, deps);
    if (!from || !validMessage(message, from)) return;
    if (message.action === "revoke") return withdraw();
    if (!deps.enabled) return;
    const tab = sender.tab!.id!;
    return enqueue(async () => {
      const session = await read();
      if (session && (suspended || session.pendingRevoke))
        return message.action === "status" ? revoke(session) : false;
      if (message.action === "status") return !!session;
      if (message.action === "start") {
        if (session) return true;
        const bearer = deps.auth();
        owner = bearer ? deps.owner() : undefined;
        const until = Date.now() + lifetime;
        const response = await post({ action: "start", source: "extension", consent: 1 }, bearer);
        if (!response.ok) throw Error();
        const { key } = await response.json();
        if (typeof key !== "string" || !uuid.test(key)) throw Error();
        const fresh = { key, until, count: 0, linked: !!bearer };
        suspended = false;
        try {
          await save(fresh);
        } catch {
          await revoke(fresh);
          throw Error();
        }
        // Positive proof of installation now, never replay the install date.
        await send(fresh, "install_confirmed").catch(() => {});
        return !suspended && running === generation;
      }
      if (!session) return false;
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
    connected: () =>
      deps.enabled &&
      enqueue(async () => {
        if (suspended) return false;
        const session = await read();
        if (!session || session.pendingRevoke) return false;
        if (session.linked) {
          const current = deps.owner();
          if (owner && current && current !== owner) return revoke(session);
          return false;
        }
        return send(session, "connected");
      }),
    closed: (id: number) => {
      attempts.delete(id);
      testing.delete(id);
    },
  };
}
