import { afterEach, beforeEach, expect, it, vi } from "vitest";

const prefs = vi.hoisted(() => ({ enabled: true, safari: true }));
vi.mock("../../src/prefs/PreferenceModule", () => ({
  UserPreferenceModule: { getInstance: () => ({ getCachedSoundEffects: () => prefs.enabled }) },
}));
vi.mock("../../src/UserAgentModule", () => ({ isSafari: () => prefs.safari }));
vi.mock("../../src/ResourceModule", () => ({ getResourceUrl: (path: string) => path }));
vi.mock("../../src/i18n", () => ({ default: vi.fn() }));

const attempts: { player: { pause: () => void }; src: string }[] = [];
const send = "audio/send-round-short.mp3";
beforeEach(() => {
  vi.resetModules();
  prefs.enabled = prefs.safari = true;
  attempts.length = 0;
  vi.spyOn(window.HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(window.HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLAudioElement) {
    const src = this.getAttribute("src") ?? "";
    attempts.push({ player: this, src });
    return src ? Promise.resolve() : Promise.reject(new DOMException("Paused", "AbortError"));
  });
});
afterEach(() => { vi.restoreAllMocks(); });

async function setup() {
  const { AudibleNotificationsModule } = await import("../../src/NotificationsModule");
  const { default: events } = await import("../../src/events/EventBus");
  return { sounds: AudibleNotificationsModule.getInstance(), pickup: () => events.emit("audio:preparePiReply") };
}

it("primes an empty player on pickup and reuses it for both delayed sends in Safari", async () => {
  const { sounds, pickup } = await setup();
  expect(attempts).toHaveLength(0);
  pickup();
  expect(attempts.map(a => a.src)).toEqual([""]);
  expect(attempts[0].player.pause).toHaveBeenCalledOnce();
  sounds.listeningStopped();
  sounds.listeningStopped();
  expect(attempts.map(a => a.src)).toEqual(["", send, send]);
  expect(attempts.every(a => a.player === attempts[0].player)).toBe(true);
  prefs.enabled = false;
  sounds.listeningStopped();
  expect(attempts).toHaveLength(3);
});

it("does not start a player when sound effects are disabled", async () => {
  prefs.enabled = false;
  const { sounds, pickup } = await setup();
  pickup();
  sounds.listeningStopped();
  expect(attempts).toHaveLength(0);
});

it("leaves other browsers' preloaded send sound alone", async () => {
  prefs.safari = false;
  const { sounds, pickup } = await setup();
  pickup();
  expect(attempts).toHaveLength(0);
  sounds.listeningStopped();
  expect(attempts.map(a => a.src)).toEqual([send]);
});

it("survives a synchronous refusal and primes the next call independently", async () => {
  const { sounds, pickup } = await setup();
  vi.mocked(window.HTMLMediaElement.prototype.play).mockImplementationOnce(() => {
    throw new DOMException("Blocked", "NotAllowedError");
  });
  expect(pickup).not.toThrow();
  pickup();
  sounds.listeningStopped();
  expect(attempts.map(a => a.src)).toEqual(["", send]);
  expect(attempts[1].player).toBe(attempts[0].player);
});
