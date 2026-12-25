import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJourneyWorker } from "../../src/journey/worker";
import { JOURNEY_ENABLED, JOURNEY_MESSAGE, JOURNEY_STORAGE } from "../../src/journey/contract";
import { mountJourneyChoice } from "../../src/journey/choice";
import { journeyStep } from "../../src/journey/client";

const key = crypto.randomUUID();
const root = "chrome-extension://synthetic/";
const guide = {
  id: "synthetic",
  url: root + "onboarding.html",
  tab: { id: 1, incognito: false },
  frameId: 0,
};
const settings = { ...guide, url: root + "settings.html#general" };
const chat = { ...guide, tab: { id: 2, incognito: false }, url: "https://chatgpt.com/c/PRIVATE_THREAD" };
const field = {
  ...guide,
  tab: { id: 3, incognito: false },
  url: "https://PRIVATE_COMPOSER.invalid/PRIVATE_URL",
};
const consent = { type: JOURNEY_MESSAGE, action: "start" };
const revoke = { type: JOURNEY_MESSAGE, action: "revoke" };
const status = { type: JOURNEY_MESSAGE, action: "status" };
const step = (event: string) => ({ type: JOURNEY_MESSAGE, action: "step", event });

const area = (values: Record<string, any>) => ({
  get: vi.fn(async () => structuredClone(values)),
  set: vi.fn(async (items: Record<string, unknown>) => {
    Object.assign(values, structuredClone(items));
  }),
  remove: vi.fn(async (name: string) => {
    delete values[name];
  }),
});

// Pass the previous disk to simulate a browser restart, and the previous
// session area as well for a worker that was only suspended.
function fixture(enabled = true, values: Record<string, any> = { shareData: true }, memory: Record<string, any> = {}) {
  const storage = area(values);
  const session = area(memory);
  const request = vi.fn(async (_url: string, options: RequestInit) =>
    JSON.parse(String(options.body)).action === "start"
      ? Response.json({ key })
      : new Response(null, { status: 204 }),
  );
  const auth = vi.fn((): string | null => null);
  const owner = vi.fn(() => "ACCOUNT_A");
  const ready = vi.fn(async () => {});
  const worker = createJourneyWorker({
    enabled,
    ready,
    storage,
    session,
    request,
    auth,
    owner,
    id: "synthetic",
    root,
    version: "1.18.6",
  });
  const bodies = () => request.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
  const steps = () => bodies().filter((b) => b.action === "step");
  const restart = ({ browser = false } = {}) => fixture(enabled, values, browser ? {} : memory);
  return { worker, storage, session, request, auth, bodies, steps, values, memory, owner, ready, restart };
}

describe("first-use sharing", () => {
  beforeEach(() => vi.clearAllMocks());

  it("is statically dark, including the setup UI and extension messaging", async () => {
    expect(JOURNEY_ENABLED).toBe(false);
    mountJourneyChoice(document.body);
    expect(document.querySelector("#journey-share")).toBeNull();
    journeyStep("call_started");
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
    const f = fixture(false);
    for (const msg of [consent, status, step("guide_opened")]) await f.worker.receive(msg, guide);
    expect(f.storage.get).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.auth).not.toHaveBeenCalled();
  });

  it("never inherits legacy consent, accepts no page grants and never replays pre-consent usage", async () => {
    const f = fixture();
    for (const sender of [
      chat,
      { ...guide, frameId: 2 },
      { ...guide, id: "other" },
      { ...guide, tab: { id: 4, incognito: true } },
    ])
      await f.worker.receive(consent, sender);
    await f.worker.receive(step("call_started"), chat);
    expect(f.request).not.toHaveBeenCalled();
    expect(await f.worker.receive(consent, guide)).toBe(true);
    await f.worker.receive(step("reply_seen"), chat);
    expect(f.bodies()[0]).toEqual({ action: "start", source: "extension", consent: 1 });
    expect(f.steps().map((b) => b.event)).toEqual(["install_confirmed"]);
    await f.worker.receive(consent, settings);
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it("keeps sender data, raw payloads and private frames out of the endpoint", async () => {
    const f = fixture();
    await f.worker.receive(consent, settings);
    for (const msg of [
      { ...step("call_started"), label: "PRIVATE" },
      { ...step("call_started"), key },
      step("PRIVATE"),
      step("install_confirmed"),
      step("connected"),
      step("guide_mic_test"),
      step("dictation_started"),
    ])
      await f.worker.receive(msg, chat);
    await f.worker.receive(step("call_started"), { ...chat, tab: { id: 3, incognito: true } });
    await f.worker.receive(step("call_started"), { ...chat, frameId: 1 });
    await f.worker.receive(step("dictation_started"), field);
    expect(f.steps().map((b) => b.event)).toEqual(["install_confirmed", "dictation_started"]);
    expect(f.steps()[1]).toEqual({
      action: "step",
      key,
      event: "dictation_started",
      app: "dictation",
      attempt: 1,
      eventId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      version: "1.18.6",
    });
    expect(JSON.stringify(f.request.mock.calls)).not.toContain("PRIVATE");
    expect(JSON.stringify(f.values)).not.toContain("PRIVATE");
    for (const [url, init] of f.request.mock.calls) {
      expect(url).toBe("https://www.saypi.ai/api/journey");
      expect(init).toMatchObject({
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
      });
      expect(new Headers(init.headers).get("authorization")).toBeNull();
    }
  });

  it("separates attempts, tabs and successful work from mere starts", async () => {
    const f = fixture();
    await f.worker.receive(consent, guide);
    const emit = (event: string, sender = chat) => f.worker.receive(step(event), sender);
    await Promise.all([emit("call_started"), emit("mic_denied"), emit("mic_unavailable"), emit("mic_ready")]);
    await emit("call_started");
    await emit("dictation_started", field);
    for (const e of [
      "mic_ready",
      "speech_detected",
      "speech_detected",
      "transcribed",
      "submit_attempted",
      "reply_seen",
      "reply_audio_started",
      "stopped",
      "no_reply",
    ])
      await emit(e);
    for (const e of [
      "mic_ready",
      "speech_detected",
      "transcribed",
      "write_too_long",
      "stopped",
      "write_accepted",
    ])
      await emit(e, field);
    const rows = f.steps();
    expect(rows.filter((r) => r.attempt === 1).map((r) => r.event)).toEqual(["call_started", "mic_denied"]);
    expect(rows.filter((r) => r.attempt === 2).map((r) => r.event)).toEqual([
      "call_started",
      "mic_ready",
      "speech_detected",
      "transcribed",
      "submit_attempted",
      "reply_seen",
      "reply_audio_started",
      "stopped",
    ]);
    expect(rows.filter((r) => r.attempt === 3).map((r) => r.event)).toEqual([
      "dictation_started",
      "mic_ready",
      "speech_detected",
      "transcribed",
      "write_too_long",
      "stopped",
    ]);
    expect(new Set(rows.map((r) => r.eventId)).size).toBe(rows.length);
  });

  it("links only a choice made while signed in, then stops when the account disappears", async () => {
    const f = fixture();
    f.auth.mockReturnValue("Bearer SYNTHETIC");
    expect(await f.worker.receive(consent, guide)).toBe(true);
    expect(f.steps().map((b) => b.event)).toEqual(["install_confirmed", "connected"]);
    for (const [, init] of f.request.mock.calls)
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer SYNTHETIC");
    expect(JSON.stringify([f.values, f.bodies()])).not.toContain("SYNTHETIC");
    f.auth.mockReturnValue(null);
    await f.worker.withdraw();
    await f.worker.receive(step("call_started"), chat);
    expect(f.steps().at(-1).event).toBe("connected");
    expect(await f.worker.receive(status, settings)).toBe(false);
  });

  it("allows only trusted withdrawal and expires without extending the 30 day window", async () => {
    const f = fixture();
    await f.worker.receive(consent, guide);
    await f.worker.receive(revoke, chat);
    expect(await f.worker.receive(status, settings)).toBe(true);
    expect(await f.worker.receive(revoke, settings)).toBe(false);
    expect(f.bodies().at(-1)).toEqual({ action: "revoke", key });
    expect(f.values[JOURNEY_STORAGE]).toBeUndefined();
    await f.worker.receive(consent, guide);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 30 * 86400000);
      expect(await f.worker.receive(status, guide)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(f.values[JOURNEY_STORAGE]).toBeUndefined();
  });

  it("pauses on missing credentials until initialized, without erasing or sending anonymously", async () => {
    const f = fixture();
    f.auth.mockReturnValue("Bearer SYNTHETIC");
    await f.worker.receive(consent, settings);
    f.auth.mockReturnValue(null);
    await f.worker.receive(step("guide_opened"), guide);
    expect(f.values[JOURNEY_STORAGE].linked).toBe(true);
    expect(f.bodies().some((b) => b.action === "revoke")).toBe(false);
    expect(f.steps().map((b) => b.event)).not.toContain("guide_opened");
  });

  it("does not keep reporting if saving the pending deletion fails", async () => {
    const f = fixture();
    await f.worker.receive(consent, guide);
    f.storage.set.mockRejectedValueOnce(Error("quota"));
    await f.worker.receive(revoke, settings);
    await f.worker.receive(step("call_started"), chat);
    expect(f.bodies().at(-1)).toEqual({ action: "revoke", key });
    expect(f.steps().map((b) => b.event)).toEqual(["install_confirmed"]);
  });

  it("distinguishes a refresh from switching accounts without storing the account", async () => {
    const f = fixture();
    f.auth.mockReturnValue("Bearer SYNTHETIC");
    await f.worker.receive(consent, guide);
    await f.worker.connected();
    expect(await f.worker.receive(status, settings)).toBe(true);
    f.owner.mockReturnValue("ACCOUNT_B");
    await f.worker.connected();
    expect(f.bodies().at(-1)).toEqual({ action: "revoke", key });
    expect(JSON.stringify([f.values, f.bodies()])).not.toContain("ACCOUNT_");
  });

  it("observes assistant sign-in attempts without a voice pickup", async () => {
    const f = fixture();
    await f.worker.receive(consent, guide);
    await f.worker.receive(step("signin_started"), chat);
    expect(f.steps().at(-1)).toMatchObject({ event: "signin_started", app: "chatgpt" });
  });

  it("supports only deletion after a gate rollback", async () => {
    const f = fixture(false);
    f.values[JOURNEY_STORAGE] = { key, count: 5, until: Date.now() + 10000, linked: true };
    await f.worker.connected();
    await f.worker.receive(consent, guide);
    await f.worker.receive(step("call_started"), chat);
    await f.worker.receive(revoke, chat);
    expect(f.request).not.toHaveBeenCalled();
    await f.worker.receive(revoke, settings);
    expect(f.bodies()).toEqual([{ action: "revoke", key }]);
    expect(f.values[JOURNEY_STORAGE]).toBeUndefined();
  });

  it("stops sharing immediately, even if a failed withdrawal needs another try", async () => {
    const f = fixture();
    await f.worker.receive(consent, guide);
    f.request.mockRejectedValueOnce(Error("offline"));
    expect(await f.worker.receive(revoke, settings)).toBeNull();
    await f.worker.connected();
    await f.worker.receive(step("guide_opened"), guide);
    expect(f.values[JOURNEY_STORAGE]).toMatchObject({ key, pendingRevoke: true });
    await f.worker.receive(revoke, settings);
    expect(f.bodies().slice(2)).toEqual([
      { action: "revoke", key },
      { action: "revoke", key },
    ]);
    expect(f.values[JOURNEY_STORAGE]).toBeUndefined();
  });

  it("drops queued results and cancels an active transmission before revoking", async () => {
    const f = fixture();
    await f.worker.receive(consent, guide);
    let resolve!: () => void;
    const sending = new Promise<void>((done) => {
      resolve = done;
    });
    f.request.mockImplementationOnce(
      async (_url, init) =>
        new Promise((_, reject) => {
          init.signal!.addEventListener("abort", () => reject(Error("cancelled")));
          resolve();
        }),
    );
    const first = f.worker.receive(step("call_started"), chat);
    await sending;
    const next = f.worker.receive(step("mic_ready"), chat);
    await f.worker.receive(revoke, settings);
    await Promise.all([first, next]);
    expect(f.bodies().at(-1)).toEqual({ action: "revoke", key });
    expect(f.steps().map((b) => b.event)).toEqual(["install_confirmed", "call_started"]);
  });

  it.each([401, 403, 409, 410])(
    "forgets an invalid journey on %i and never starts another silently",
    async (code) => {
      const f = fixture();
      await f.worker.receive(consent, guide);
      f.request.mockResolvedValueOnce(new Response(null, { status: code }));
      await f.worker.receive(step("guide_opened"), guide);
      await f.worker.receive(step("guide_mic_test"), guide);
      expect(f.request).toHaveBeenCalledTimes(4);
      expect(f.bodies().at(-1)).toEqual({ action: "revoke", key });
      expect(f.values[JOURNEY_STORAGE]).toBeUndefined();
    },
  );
  it.each([429, 500, "offline"])(
    "an interrupted guest link cannot bind to a different account after a worker restart (%s)",
    async (failure) => {
      const f = fixture();
      await f.worker.receive(consent, guide);
      f.auth.mockReturnValue("Bearer SYNTHETIC");
      if (typeof failure === "string") f.request.mockRejectedValueOnce(Error("offline"));
      else f.request.mockResolvedValueOnce(new Response(null, { status: failure }));
      await f.worker.connected();
      const restarted = fixture();
      Object.assign(restarted.values, f.values);
      restarted.auth.mockReturnValue("Bearer OTHER");
      restarted.owner.mockReturnValue("ACCOUNT_B");
      await restarted.worker.connected();
      await restarted.worker.receive(step("call_started"), chat);
      expect(restarted.steps()).toEqual([]);
    },
  );

  it("keeps a memory-only deletion handle after quota and network failure", async () => {
    const f = fixture();
    await f.worker.receive(consent, settings);
    f.storage.set.mockRejectedValueOnce(Error("quota"));
    f.request.mockRejectedValueOnce(Error("offline"));
    await f.worker.receive(revoke, settings);
    await f.worker.receive(step("call_started"), chat);
    await f.worker.receive(revoke, settings);
    expect(f.bodies().slice(-2)).toEqual([
      { action: "revoke", key },
      { action: "revoke", key },
    ]);
  });

  it("does not show sharing as active after a gate rejection and unsuccessful revoke", async () => {
    const f = fixture();
    f.request
      .mockResolvedValueOnce(Response.json({ key }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockRejectedValueOnce(Error("offline"));
    expect(await f.worker.receive(consent, guide)).not.toBe(true);
    expect(f.values[JOURNEY_STORAGE].pendingRevoke).toBe(true);
  });

  // The four reproductions in saypi-saas #435, then their neighbours.
  describe("when the choice no longer covers what comes next (saypi-saas#435)", () => {
    const hours = (n: number) => n * 3600000;
    const signIn = (f: ReturnType<typeof fixture>, account: string) => {
      f.auth.mockReturnValue(`Bearer ${account}`);
      f.owner.mockReturnValue(account);
    };
    const signedInCalls = (f: ReturnType<typeof fixture>) =>
      f.request.mock.calls.filter(([, init]) => new Headers(init.headers).has("authorization"));
    const breakDisk = (f: ReturnType<typeof fixture>) => {
      f.storage.set.mockRejectedValue(Error("full"));
      f.storage.remove.mockRejectedValue(Error("full"));
    };
    afterEach(() => void vi.useRealTimers());

    it("never gives one visitor's guest steps to the account that signs in next", async () => {
      const f = fixture();
      await f.worker.receive(consent, guide);
      await f.worker.receive(step("guide_opened"), guide);
      signIn(f, "ACCOUNT_B");
      await f.worker.connected();
      await f.worker.receive(step("call_started"), chat);
      expect(signedInCalls(f)).toEqual([]);
      expect(await f.worker.receive(status, settings)).toBe("stopped");
      // Signing out again does not revive the guest choice either.
      f.auth.mockReturnValue(null);
      await f.worker.receive(step("call_started"), chat);
      const later = f.restart();
      await later.worker.receive(step("call_started"), chat);
      expect(f.steps().map((b) => b.event)).toEqual(["install_confirmed", "guide_opened"]);
      expect(later.steps()).toEqual([]);
    });

    it("asks again after sign-in and starts a separate report for that account", async () => {
      const f = fixture();
      const accountKey = crypto.randomUUID();
      await f.worker.receive(consent, guide);
      signIn(f, "ACCOUNT_A");
      await f.worker.connected();
      f.request
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(Response.json({ key: accountKey }));
      expect(await f.worker.receive(consent, settings)).toBe(true);
      expect(f.bodies().slice(2, 4)).toEqual([
        { action: "revoke", key },
        { action: "start", source: "extension", consent: 1 },
      ]);
      expect(f.steps().slice(1).map((b) => [b.event, b.key])).toEqual([
        ["install_confirmed", accountKey],
        ["connected", accountKey],
      ]);
    });

    it("does not send a restarted worker's report under a second account", async () => {
      const f = fixture();
      signIn(f, "ACCOUNT_A");
      await f.worker.receive(consent, guide);
      const same = f.restart();
      signIn(same, "ACCOUNT_A");
      same.auth.mockReturnValue("Bearer RENEWED");
      await same.worker.receive(step("call_started"), chat);
      expect(same.steps().map((b) => b.event)).toEqual(["call_started"]);
      const other = f.restart();
      signIn(other, "ACCOUNT_B");
      await other.worker.receive(step("call_started"), chat);
      expect(other.bodies()).toEqual([{ action: "revoke", key }]);
      expect(signedInCalls(other)).toEqual([]);
      expect(JSON.stringify([f.values, f.memory])).not.toContain("ACCOUNT_");
    });

    it("discards a choice when the account changes before the service answers", async () => {
      const f = fixture();
      signIn(f, "ACCOUNT_A");
      f.request.mockImplementationOnce(async () => {
        signIn(f, "ACCOUNT_B");
        return Response.json({ key });
      });
      expect(await f.worker.receive(consent, guide)).not.toBe(true);
      expect(f.bodies().at(-1)).toEqual({ action: "revoke", key });
      expect(f.steps()).toEqual([]);
      expect(f.values[JOURNEY_STORAGE]).toBeUndefined();
    });

    it("does not start another report while an earlier one can't be deleted", async () => {
      const f = fixture();
      await f.worker.receive(consent, guide);
      signIn(f, "ACCOUNT_A");
      f.request.mockRejectedValue(Error("offline"));
      expect(await f.worker.receive(consent, settings)).toBeNull();
      expect(f.bodies().at(-1)).toEqual({ action: "revoke", key });
      expect(await f.worker.receive(status, settings)).toBe("deleting");
      expect(f.values[JOURNEY_STORAGE]).toMatchObject({ key, pendingRevoke: true });
    });

    it.each([200, 410, 503])("does not take a %i for a confirmed deletion", async (code) => {
      const f = fixture();
      await f.worker.receive(consent, guide);
      f.request.mockResolvedValueOnce(new Response(null, { status: code }));
      expect(await f.worker.receive(revoke, settings)).toBeNull();
      expect(f.values[JOURNEY_STORAGE]).toMatchObject({ key, pendingRevoke: true });
      expect(await f.worker.receive(status, settings)).toBe(false);
    });

    it("shows a switched account that nothing is being shared for it", async () => {
      const f = fixture();
      signIn(f, "ACCOUNT_A");
      await f.worker.receive(consent, guide);
      signIn(f, "ACCOUNT_B");
      f.request.mockRejectedValueOnce(Error("offline")).mockRejectedValueOnce(Error("offline"));
      expect(await f.worker.receive(status, settings)).toBe("deleting");
      expect(await f.worker.receive(status, settings)).toBe(false);
      expect(f.values[JOURNEY_STORAGE]).toBeUndefined();
    });

    it("waits for a waking worker to know who is signed in", async () => {
      const f = fixture();
      f.ready.mockImplementation(async () => signIn(f, "ACCOUNT_A"));
      await f.worker.receive(consent, guide);
      expect(signedInCalls(f)).toHaveLength(3);
    });

    it("stays withdrawn when storage can't be read at that moment", async () => {
      for (const known of [true, false]) {
        const first = fixture();
        await first.worker.receive(consent, guide);
        const f = known ? first : first.restart();
        f.storage.get.mockRejectedValue(Error("unreadable"));
        f.request.mockRejectedValue(Error("offline"));
        await f.worker.receive(revoke, settings);
        const next = f.restart();
        await next.worker.receive(step("call_started"), chat);
        expect(next.steps()).toEqual([]);
        expect(await f.worker.receive(status, settings)).toBe("deleting");
        // The next look at the choice finishes the deletion.
        expect(await next.worker.receive(status, settings)).toBe(false);
        expect(next.bodies()).toEqual([{ action: "revoke", key }]);
        expect(next.values[JOURNEY_STORAGE]).toBeUndefined();
      }
    });

    it.each([false, true])(
      "stays withdrawn after a restart when nothing could be saved offline (whole browser: %s)",
      async (browser) => {
        const f = fixture();
        await f.worker.receive(consent, guide);
        breakDisk(f);
        f.request.mockRejectedValue(Error("offline"));
        expect(await f.worker.receive(revoke, settings)).toBeNull();
        const next = f.restart({ browser });
        await next.worker.connected();
        await next.worker.receive(step("call_started"), chat);
        expect(next.bodies()).toEqual([]);
        expect(await f.worker.receive(status, settings)).toBe("deleting");
        expect(await next.worker.receive(status, settings)).not.toBe(true);
        // The deletion handle survived, so the report can still be removed.
        expect(await next.worker.receive(revoke, settings)).toBe(false);
        expect(next.bodies().at(-1)).toEqual({ action: "revoke", key });
      },
    );

    it("carries a choice through a worker suspension but not a browser restart", async () => {
      const f = fixture();
      await f.worker.receive(consent, guide);
      const woken = f.restart();
      expect(await woken.worker.receive(status, settings)).toBe(true);
      await woken.worker.receive(step("call_started"), chat);
      expect(woken.steps().map((b) => b.event)).toEqual(["call_started"]);
      const reopened = f.restart({ browser: true });
      await reopened.worker.receive(step("call_started"), chat);
      expect(reopened.bodies()).toEqual([]);
      expect(await reopened.worker.receive(status, settings)).toBe("stopped");
    });

    it("stops a guest report at two hours without asking the service", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const f = fixture();
      await f.worker.receive(consent, guide);
      vi.setSystemTime(Date.now() + hours(2) - 1000);
      await f.worker.receive(step("guide_opened"), guide);
      expect(f.steps().at(-1).event).toBe("guide_opened");
      vi.setSystemTime(Date.now() + 1000);
      await f.worker.receive(step("call_started"), chat);
      expect(f.request).toHaveBeenCalledTimes(3);
      expect(await f.worker.receive(status, settings)).toBe("stopped");
      // A corrected clock must not revive it.
      vi.setSystemTime(Date.now() - hours(1));
      await f.worker.receive(step("call_started"), chat);
      expect(f.request).toHaveBeenCalledTimes(3);
    });

    it("distrusts deadlines after the clock goes back past the choice", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const f = fixture();
      await f.worker.receive(consent, guide);
      vi.setSystemTime(Date.now() - hours(1));
      await f.worker.receive(step("call_started"), chat);
      expect(f.steps()).toHaveLength(1);
      expect(await f.worker.receive(status, settings)).toBe("stopped");
    });

    it("ends with the worker where the browser has no session storage", async () => {
      const f = fixture();
      const deps = { enabled: true, storage: f.storage, request: f.request, auth: f.auth, owner: f.owner, id: "synthetic", root, version: "1.18.6" };
      const first = createJourneyWorker(deps);
      expect(await first.receive(consent, guide)).toBe(true);
      expect(await first.receive(step("guide_opened"), guide)).toBe(true);
      const second = createJourneyWorker(deps);
      expect(await second.receive(step("guide_opened"), guide)).toBe(false);
      expect(await second.receive(status, settings)).toBe("stopped");
    });

    it("checks a guest receipt aged by 12 hours before sending from a woken worker", async () => {
      const f = fixture();
      await f.worker.receive(consent, guide);
      f.values[JOURNEY_STORAGE].until -= hours(12);
      const woken = f.restart();
      await woken.worker.receive(step("call_started"), chat);
      expect(await woken.worker.receive(status, settings)).toBe("stopped");
      expect(woken.bodies()).toEqual([]);
      expect(woken.values[JOURNEY_STORAGE].key).toBe(key);
    });

    it("keeps an account report past two hours and stops it at 30 days", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const f = fixture();
      signIn(f, "ACCOUNT_A");
      await f.worker.receive(consent, guide);
      vi.setSystemTime(Date.now() + hours(12));
      await f.worker.receive(step("call_started"), chat);
      expect(f.steps().at(-1).event).toBe("call_started");
      const sent = f.request.mock.calls.length;
      vi.setSystemTime(Date.now() + 30 * hours(24));
      await f.worker.receive(step("guide_opened"), guide);
      expect(f.request).toHaveBeenCalledTimes(sent);
      expect(await f.worker.receive(status, settings)).toBe(false);
    });

    it("deletes a report that was created while the choice was being withdrawn", async () => {
      const f = fixture();
      let answer!: (response: Response) => void;
      let asked!: () => void;
      const asking = new Promise<void>((done) => (asked = done));
      f.request.mockImplementationOnce(async (_url, init) => {
        asked();
        return new Promise((done, fail) => {
          answer = done;
          init.signal!.addEventListener("abort", () => fail(Error("cancelled")));
        });
      });
      const starting = f.worker.receive(consent, guide);
      await asking;
      const stopping = f.worker.receive(revoke, settings);
      answer(Response.json({ key }));
      expect(await starting).not.toBe(true);
      expect(await stopping).toBe(false);
      expect(f.bodies().slice(1)).toEqual([{ action: "revoke", key }]);
      expect(f.values[JOURNEY_STORAGE]).toBeUndefined();
    });

    // A restart, an update or a deadline leaves a stopped report behind.
    it.each(["at once", "after the first account came back", "offline"])(
      "deletes a stopped account report when another account signs in (%s)",
      async (when) => {
        const f = fixture();
        signIn(f, "ACCOUNT_A");
        await f.worker.receive(consent, guide);
        const next = f.restart({ browser: true });
        signIn(next, "ACCOUNT_A");
        if (when !== "at once") {
          await next.worker.receive(step("call_started"), chat);
          expect(await next.worker.receive(status, settings)).toBe("stopped");
          expect(next.bodies()).toEqual([]);
        }
        signIn(next, "ACCOUNT_B");
        if (when === "offline") next.request.mockRejectedValueOnce(Error("offline"));
        await next.worker.connected();
        expect(next.bodies()).toEqual([{ action: "revoke", key }]);
        expect(await next.worker.receive(status, settings)).toBe(false);
        expect(signedInCalls(next)).toEqual([]);
        expect(next.values[JOURNEY_STORAGE]).toBeUndefined();
      },
    );

    it("deletes rather than stops when the account changes past the deadline", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const f = fixture();
      signIn(f, "ACCOUNT_A");
      await f.worker.receive(consent, guide);
      vi.setSystemTime(Date.now() - hours(1));
      signIn(f, "ACCOUNT_B");
      await f.worker.connected();
      expect(f.bodies().at(-1)).toEqual({ action: "revoke", key });
    });

    it.each([false, true])("distrusts a clock set back within the two hours (restarted: %s)", async (restarted) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const f = fixture();
      const began = Date.now();
      await f.worker.receive(consent, guide);
      vi.setSystemTime(began + hours(2) - 60000);
      await f.worker.receive(step("guide_opened"), guide);
      // An ordinary correction of a few seconds is fine.
      vi.setSystemTime(began + hours(2) - 65000);
      await f.worker.receive(step("guide_mic_test"), guide);
      expect(f.steps()).toHaveLength(3);
      const later = restarted ? f.restart() : f;
      vi.setSystemTime(began + 60000);
      const sent = later.request.mock.calls.length;
      await later.worker.receive(step("call_started"), chat);
      expect(later.request).toHaveBeenCalledTimes(sent);
      expect(await later.worker.receive(status, settings)).toBe("stopped");
    });

    it.each([false, true])(
      "stays withdrawn when the receipt can't be read or the withdrawal marked (disk recovers: %s)",
      async (removable) => {
        const f = fixture();
        await f.worker.receive(consent, guide);
        const woken = f.restart();
        woken.storage.get.mockRejectedValue(Error("unreadable"));
        woken.session.set.mockRejectedValue(Error("full"));
        if (!removable) woken.session.remove.mockRejectedValue(Error("full"));
        woken.request.mockRejectedValue(Error("offline"));
        expect(await woken.worker.receive(revoke, settings)).toBeNull();
        const next = f.restart();
        await next.worker.receive(step("call_started"), chat);
        expect(next.steps()).toEqual([]);
        // The deletion handle goes only if nothing else could stop it.
        expect(!!next.values[JOURNEY_STORAGE]).toBe(removable);
      },
    );

    it("keeps the deletion handle when only the withdrawal marker can be removed", async () => {
      const f = fixture();
      await f.worker.receive(consent, guide);
      f.session.set.mockRejectedValue(Error("full"));
      f.storage.set.mockRejectedValue(Error("full"));
      f.request.mockRejectedValue(Error("offline"));
      await f.worker.receive(revoke, settings);
      const next = f.restart();
      await next.worker.receive(step("call_started"), chat);
      expect(next.steps()).toEqual([]);
      expect(await next.worker.receive(revoke, settings)).toBe(false);
      expect(next.bodies()).toEqual([{ action: "revoke", key }]);
    });

    it("leaves nothing on the device after a confirmed deletion", async () => {
      const f = fixture(true, {});
      await f.worker.receive(consent, guide);
      await f.worker.receive(step("guide_opened"), guide);
      expect(await f.worker.receive(revoke, settings)).toBe(false);
      expect([f.values, f.memory]).toEqual([{}, {}]);
    });

    it("doesn't let an unfinished answer to a start hold up a withdrawal", async () => {
      vi.useFakeTimers();
      const f = fixture();
      f.request.mockImplementationOnce(
        async (_url, init) =>
          new Response(
            new ReadableStream({
              start: (body) => init.signal!.addEventListener("abort", () => body.error(Error("cancelled"))),
            }),
          ),
      );
      const starting = f.worker.receive(consent, guide);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.bodies()).toHaveLength(1);
      let stopped: unknown = "waiting";
      void f.worker.receive(revoke, settings)!.then((result) => (stopped = result));
      await vi.advanceTimersByTimeAsync(5000);
      expect(stopped).toBe(false);
      expect(await starting).not.toBe(true);
    });

    it("lets no other surface or private window withdraw, read or revive a choice", async () => {
      const f = fixture();
      await f.worker.receive(consent, guide);
      const privateWindow = { ...settings, tab: { id: 9, incognito: true } };
      expect(f.worker.receive(status, privateWindow)).toBeUndefined();
      expect(f.worker.receive(revoke, privateWindow)).toBeUndefined();
      await f.worker.receive(revoke, settings);
      // An open tab that had not heard about it yet.
      await f.worker.receive(step("guide_opened"), guide);
      await f.worker.connected();
      expect(f.bodies().at(-1)).toEqual({ action: "revoke", key });
      expect(f.steps()).toHaveLength(1);
    });
  });
});
