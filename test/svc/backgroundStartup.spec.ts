import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMockStorage, mockUserAgent, restoreUserAgent } from "../settings/setup";

vi.mock("../../src/ConfigModule", () => ({ config: { apiServerUrl: "https://api.saypi.ai", authServerUrl: "https://auth.example.test" } }));
vi.mock("../../src/LoggingModule", () => ({ logger: { debug() {}, info() {}, log() {}, warn() {}, error() {} } }));
vi.mock("../../src/i18n", () => ({ default: (key: string) => key }));
vi.mock("../../src/offscreen/offscreen_manager", () => ({ offscreenManager: {}, OFFSCREEN_DOCUMENT_PATH: "offscreen.html" }));

const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
const MENU = ["start-dictation", "edit-selection", "listen"];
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
  const browser = {
    runtime: { id: "ext", getURL: (path: string) => `chrome-extension://ext/${path}`, onInstalled: event(), onMessage: event(), onConnect: event() },
    alarms: { onAlarm: event() },
    contextMenus: { create, onClicked: event() },
    tabs: { onRemoved: event(), create: vi.fn(), query: vi.fn(async () => []), sendMessage: vi.fn(async () => {}) },
    storage: { local: createMockStorage(), onChanged: event() },
  };
  const jwt = { refresh: vi.fn(async () => true), clear: vi.fn(), isAuthenticated: () => true, initialize: vi.fn(async () => {}) };
  vi.doMock("../../src/JwtManager", () => ({ getJwtManagerSync: () => jwt }));
  vi.doMock("wxt/browser", () => ({ browser }));
  await import("../../src/svc/background");
  await vi.advanceTimersByTimeAsync(0);
  return {
    items: () => create.mock.calls.map(([{ id }]) => id),
    storage: browser.storage.local,
    receive: (message: object, sender: object, reply: (value: unknown) => void) =>
      browser.runtime.onMessage.addListener.mock.calls[0][0](message, sender, reply),
    install: () => browser.runtime.onInstalled.addListener.mock.calls.forEach(([listener]) => listener({ reason: "install" })),
  };
}

it("adds the menu items once per install in Chrome, which remembers them", async () => {
  const { items, install } = await boot();
  expect(items()).toEqual([]);
  install();
  expect(items()).toEqual(MENU);
});

it("adds them every time Firefox starts, because it forgets them", async () => {
  mockUserAgent(FIREFOX);
  const { items, install } = await boot();
  expect(items()).toEqual(MENU);
  install();
  expect(items(), "a second item with the same id is an error").toEqual(MENU);
});

it("makes a page's change to the dictionary, and answers", async () => {
  const { receive, storage } = await boot();
  vi.stubGlobal("chrome", { storage: { local: storage } });
  const reply = vi.fn();
  const change = { type: "saypi:dictionary-change", op: "add", terms: ["Siobhan"] };
  expect(receive(change, { id: "another" }, reply)).toBe(false);
  expect(receive(change, { id: "ext", tab: { id: 5 } }, reply)).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(reply.mock.calls).toEqual([[{ result: expect.objectContaining({ terms: ["Siobhan"], added: ["Siobhan"] }) }]]);
});
