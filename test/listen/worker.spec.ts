import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMockStorage, mockUserAgent, restoreUserAgent } from "../settings/setup";

vi.mock("../../src/ConfigModule", () => ({ config: { apiServerUrl: "https://api.saypi.ai", authServerUrl: "https://auth.example.test" } }));
vi.mock("../../src/LoggingModule", () => ({ logger: { debug() {}, info() {}, log() {}, warn() {}, error() {} } }));
vi.mock("../../src/i18n", () => ({ default: (key: string) => key }));
const { forward } = vi.hoisted(() => ({ forward: vi.fn(async () => {}) }));
vi.mock("../../src/offscreen/offscreen_manager", () => ({
  offscreenManager: { sendMessageToOffscreenDocument: forward, resolveAudioDispatch: () => undefined }, OFFSCREEN_DOCUMENT_PATH: "offscreen.html",
}));

const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("self", {}); vi.stubEnv("DEV", false); });
afterEach(() => {
  restoreUserAgent();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.doUnmock("wxt/browser");
  vi.doUnmock("../../src/JwtManager");
  vi.resetModules();
});

/** A worker, or Firefox's background page, that has only just started. */
async function boot() {
  const event = () => ({ addListener: vi.fn() });
  const create = vi.fn();
  const send = vi.fn(async (..._: unknown[]) => {});
  const browser = {
    runtime: { id: "ext", getURL: (path: string) => `chrome-extension://ext/${path}`, onInstalled: event(), onMessage: event(), onConnect: event() },
    alarms: { onAlarm: event() },
    contextMenus: { create, onClicked: event() },
    tabs: { onRemoved: event(), create: vi.fn(), query: vi.fn(async () => []), sendMessage: send },
    storage: { local: createMockStorage(), onChanged: event() },
  };
  const jwt = { refresh: vi.fn(async () => true), clear: vi.fn(), isAuthenticated: () => true, initialize: vi.fn(async () => {}) };
  vi.doMock("../../src/JwtManager", () => ({ getJwtManagerSync: () => jwt }));
  vi.doMock("wxt/browser", () => ({ browser }));
  await import("../../src/svc/background");
  await vi.advanceTimersByTimeAsync(0);
  return {
    items: () => create.mock.calls.map(([{ id }]) => id), send,
    install: () => browser.runtime.onInstalled.addListener.mock.calls.forEach(([listener]) => listener({ reason: "install" })),
    receive: (message: object, sender: object) => browser.runtime.onMessage.addListener.mock.calls[0][0](message, sender, () => {}),
  };
}

it("adds the menu items once per install in Chrome, which remembers them", async () => {
  const { items, install } = await boot();
  expect(items()).toEqual([]);
  install();
  expect(items()).toEqual(expect.arrayContaining(["start-dictation", "listen"]));
});

it("adds them every time Firefox starts, because it forgets them", async () => {
  mockUserAgent(FIREFOX);
  const { items, install } = await boot();
  const added = items();
  expect(added).toEqual(expect.arrayContaining(["start-dictation", "listen"]));
  install();
  expect(items(), "a second item with the same id is an error").toEqual(added);
});

it("reports to a page that was open before this worker started", async () => {
  const { send, receive } = await boot();
  receive({ type: "AUDIO_LOAD_REQUEST", source: "content-script", url: "https://api.saypi.ai/speak/a/stream" }, { tab: { id: 5 }, frameId: 0 });
  expect(forward).toHaveBeenCalledOnce();
  const playing = { type: "AUDIO_PLAYING", targetTabId: 5, origin: "offscreen-document" };
  receive(playing, { url: "chrome-extension://ext/offscreen.html" });
  expect(send).toHaveBeenCalledWith(5, playing, { frameId: 0 });
});
