import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PLAYBACK_OWNER_REQUEST } from "../../src/audio/remotePlayback";

vi.mock("../../src/LoggingModule.js", () => ({
  logger: { log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), reportError: vi.fn() },
}));

const URL_ = "https://api.saypi.ai/speak/a/stream";
/** The document closes itself this long after the last use. */
const IDLE_MS = 30_000;
const TAB = 4;

let audio: HTMLAudioElement;
let sendMessage: ReturnType<typeof vi.fn>;
let interrupt: (name: string) => void;
let ask: (type: string, tabId?: number, detail?: object) => unknown;
const sent = (type: string) => sendMessage.mock.calls.map(([message]) => message).filter(message => message.type === type);

// The real coordinator with the real handler, in a document of their own.
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  for (const key of Object.keys(window).filter(key => /^(__)?saypi/.test(key))) delete (window as any)[key];
  audio = Object.assign(document.createElement("audio"), { id: "saypi-audio-offscreen" });
  document.body.replaceChildren(audio);
  // As browsers do, play() stays pending until there is sound, and a pause rejects it.
  Object.assign(audio, {
    play: vi.fn(() => new Promise((_, reject) => { interrupt = name => reject(Object.assign(new Error(name), { name })); })),
    pause: vi.fn(() => interrupt("AbortError")),
    load: vi.fn(),
  });
  sendMessage = vi.fn();
  let listener: any;
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage: { addListener: (added: any) => { listener = added; } } } });
  await import("../../src/offscreen/audio_handler");
  (await import("../../src/offscreen/media_coordinator")).setupMessageListener();
  ask = (type, tabId = TAB, detail = {}) => {
    let answer: unknown;
    listener({ type, origin: "background", sourceTabId: tabId, ...detail }, {}, (value: unknown) => { answer = value; });
    return answer;
  };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const load = (tabId = TAB, detail = {}) => ask("AUDIO_LOAD_REQUEST", tabId, { url: URL_, reportProgress: true, ...detail });
const owner = () => ask(PLAYBACK_OWNER_REQUEST);

it("stays for speech that was paused before it began, however long that lasts", async () => {
  load();
  ask("AUDIO_PAUSE_REQUEST");
  await vi.advanceTimersByTimeAsync(2 * IDLE_MS);
  expect(sent("OFFSCREEN_AUTO_SHUTDOWN")).toEqual([]);

  ask("AUDIO_RESUME_REQUEST");
  await vi.advanceTimersByTimeAsync(2 * IDLE_MS);
  expect(sent("OFFSCREEN_AUTO_SHUTDOWN")).toEqual([]);
  expect(sent("AUDIO_LOST")).toEqual([]);

  audio.dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  expect(sent("OFFSCREEN_AUTO_SHUTDOWN")).toHaveLength(1);
});

it.each<[string, () => void]>([
  ["is stopped", () => ask("AUDIO_STOP_REQUEST")],
  ["can't be played", () => interrupt("NotSupportedError")],
  ["breaks", () => audio.onerror?.({ type: "error", target: audio } as any)],
])("closes half a minute after the speech %s, even if several were loaded", async (_, finish) => {
  load();
  load();
  load(5);
  load();
  finish();
  await vi.advanceTimersByTimeAsync(IDLE_MS);
  expect(sent("OFFSCREEN_AUTO_SHUTDOWN")).toHaveLength(1);
});

it("tells a page at once that there is nothing of its to resume", () => {
  ask("AUDIO_RESUME_REQUEST");
  expect(sent("AUDIO_LOST")).toEqual([expect.objectContaining({ targetTabId: TAB, origin: "offscreen-document" })]);
  load(5);
  ask("AUDIO_RESUME_REQUEST");
  expect(sent("AUDIO_LOST")).toHaveLength(2);
  expect(audio.play).toHaveBeenCalledOnce();
});

it("says who is listening", () => {
  expect(owner()).toBeNull();
  load();
  expect(owner()).toEqual({ tabId: TAB, standalone: true });
  ask("AUDIO_PAUSE_REQUEST");
  expect(owner()).toEqual({ tabId: TAB, standalone: true });
  load(5, { reportProgress: undefined });
  expect(owner()).toEqual({ tabId: 5, standalone: false });
  ask("AUDIO_STOP_REQUEST", 5);
  expect(owner()).toBeNull();
});
