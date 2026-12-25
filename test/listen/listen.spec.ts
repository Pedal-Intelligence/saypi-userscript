import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import { options } from "preact";
import { LISTEN, LISTEN_PORT, LISTEN_SPEED_KEY, LISTEN_VOICE_KEY } from "../../src/listen/contract";

const mocks = vi.hoisted(() => ({
  signedIn: true, stored: false, quota: false, broken: false, voices: [] as any[],
  prompt: vi.fn(async () => true),
  created: [] as { id: string; text: string; voice: string; lang: string }[],
  closed: [] as string[],
  plays: [] as any[],
}));
vi.mock("../../src/JwtManager", () => ({
  getJwtManager: async () => ({
    isAuthenticated: () => mocks.signedIn,
    loadFromStorage: async () => { mocks.signedIn = mocks.stored; },
  }),
}));
vi.mock("../../src/auth/AuthPromptController", () => ({
  getAuthPromptController: () => ({ forceShowPrompt: mocks.prompt }),
}));
vi.mock("../../src/i18n", () => ({ default: (key: string, value?: string) => value ? `${key}:${value}` : key }));
vi.mock("../../src/prefs/PreferenceModule", () => ({
  UserPreferenceModule: { getInstance: () => ({ getCachedTtsPlaybackRate: () => 1.2 }) },
}));
vi.mock("../../src/tts/TextToSpeechService", () => ({
  TextToSpeechService: class {
    getVoices = async () => mocks.voices;
    async createSpeech(id: string, text: string, voice: any, lang: string) {
      if (mocks.broken) throw new Error("500");
      if (mocks.quota) return { kind: "failed", id, uri: "" };
      mocks.created.push({ id, text, voice: voice.id, lang });
      return { id, uri: `https://api.saypi.ai/speak/${id}/stream` };
    }
    async addTextToSpeechStream(id: string, text: string, { isFinalChunk }: any) {
      if (text === "" && isFinalChunk) mocks.closed.push(id);
    }
  },
}));
vi.mock("../../src/audio/playSpeechUrl", () => ({
  playSpeechUrl: vi.fn(async (url: string, playOptions: any) => {
    let finish!: (outcome: string) => void;
    const finished = new Promise(resolve => { finish = resolve; });
    const play = {
      url, speed: playOptions.speed, finish, finished, state: playOptions.onStateChange, progress: playOptions.onProgress,
      pause: vi.fn(async () => {}), resume: vi.fn(async () => {}), setSpeed: vi.fn(async () => {}),
      stop: vi.fn(async () => finish("stopped")),
    };
    mocks.plays.push(play);
    return play;
  }),
}));

import { bindListen, type ListenHost } from "../../src/listen/listen";

const HD = { id: "paola", name: "Paola", section: "hd", recommended: true };
const EVERYDAY = { id: "nova", name: "Nova", section: "everyday", featured: true };
const SENTENCE = "This sentence is long enough to count as part of a story, and it goes on for a while. ";
const STORY = SENTENCE.repeat(6).trim();

let deliver: (message: unknown, sender?: object) => void;
let ports: { tell(micOpen: boolean): void; open: boolean; drop(): void }[];
let micOpen: boolean;
let storage: Record<string, unknown>;
let unbind: (() => void) | undefined;
let previousChrome: any;
let previousEvent: typeof options.event;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(mocks, { signedIn: true, stored: false, quota: false, broken: false, voices: [HD, EVERYDAY], created: [], closed: [], plays: [] });
  mocks.prompt.mockClear();
  ports = [];
  micOpen = false;
  storage = {};
  previousChrome = globalThis.chrome;
  globalThis.chrome = {
    ...previousChrome,
    i18n: { getMessage: () => "ltr" },
    storage: { ...previousChrome?.storage, local: {
      get: async (key: string) => ({ [key]: storage[key] }),
      set: async (values: object) => { Object.assign(storage, values); },
    } },
    runtime: {
      ...previousChrome?.runtime, id: "ext",
      connect: ({ name }: { name: string }) => {
        expect(name).toBe(LISTEN_PORT);
        let hear = (_: object) => {}, gone = () => {};
        const port = { open: true, tell: (open: boolean) => hear({ micOpen: open }), drop: () => gone() };
        ports.push(port);
        queueMicrotask(() => port.tell(micOpen));
        return {
          onMessage: { addListener: (listener: typeof hear) => { hear = listener; } },
          onDisconnect: { addListener: (listener: typeof gone) => { gone = listener; } },
          disconnect: () => { port.open = false; },
        };
      },
      onMessage: {
        addListener: (listener: any) => { deliver = (message, sender = { id: "ext" }) => listener(message, sender, () => {}); },
        removeListener: () => { deliver = () => {}; },
      },
    },
  } as any;
  // Tests can't make trusted clicks. Browsers can.
  previousEvent = options.event;
  options.event = event => new Proxy(event, {
    get: (target, key) => key === "isTrusted" ? true : typeof (target as any)[key] === "function"
      ? (target as any)[key].bind(target) : (target as any)[key],
  });
  document.documentElement.lang = "en";
  document.body.innerHTML = `<a href="#x">link</a><article><p>${STORY}</p><p>${STORY}</p></article>`;
});
afterEach(() => {
  unbind?.();
  unbind = undefined;
  options.event = previousEvent;
  globalThis.chrome = previousChrome;
  window.getSelection()!.removeAllRanges();
  document.body.replaceChildren();
  vi.useRealTimers();
});

const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const player = () => document.querySelector(".saypi-listen");
const text = () => player()?.querySelector(".saypi-listen-status")?.textContent;
const time = () => player()?.querySelector("progress")?.getAttribute("aria-valuetext");
const button = (name: string) => [...player()!.querySelectorAll("button")].find(b => b.textContent === name);
const press = async (name: string) => { button(name)!.click(); await flush(); };
const play = () => mocks.plays.at(-1);
const say = async (state: string) => { play().state(state); await flush(); };
const finish = async (outcome: string) => { play().finish(outcome); await flush(); };

function select(selector = "p", all = false) {
  const range = document.createRange();
  range.selectNodeContents(document.querySelector(all ? "article" : selector)!);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}
async function start(message: object = {}, host: ListenHost = {}) {
  unbind ??= bindListen(host);
  deliver({ type: LISTEN, ...message });
  await flush();
}

it("reads the selection in the everyday voice, at the speed from Settings", async () => {
  select();
  await start({ fromMenu: true });
  expect(mocks.created).toEqual([{ id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/), text: STORY, voice: "nova", lang: "en" }]);
  expect(mocks.closed).toEqual([mocks.created[0].id]);
  expect(play()).toMatchObject({ url: expect.stringContaining(mocks.created[0].id), speed: 1.2 });
  expect(text()).toBe("listenLoading");

  await say("playing");
  expect(text()).toBe("");
  play().progress({ seconds: 5, duration: 20 });
  await flush();
  expect(time()).toBe("0:05 / 0:20");
  // The page can read its own document, so none of the text may be there.
  expect(player()!.textContent).not.toContain("sentence");
  await finish("ended");
  expect(text()).toBe("listenFinished");
  expect(time()).toBe("0:20 / 0:20");
  expect(ports.every(({ open }) => !open)).toBe(true);
});

it("uses an HD voice only when it was chosen in Settings", async () => {
  storage[LISTEN_VOICE_KEY] = "paola";
  select();
  await start();
  expect(mocks.created[0].voice).toBe("paola");
  unbind!();
  unbind = undefined;
  storage = {};
  mocks.voices = [HD];
  mocks.stored = true;
  await start();
  expect(mocks.created).toHaveLength(1);
  expect(text(), "trying again wouldn't help").toBe("listenNoVoice");
  storage[LISTEN_VOICE_KEY] = "paola";
  await press("voiceEditRetry");
  expect(mocks.created).toHaveLength(2);
});

it("asks for the next part only near the end of this one, and none after Pause", async () => {
  select("article", true);
  await start();
  await say("playing");
  play().progress({ seconds: 3 });
  await flush();
  expect(mocks.created).toHaveLength(1);
  play().progress({ seconds: 25 });
  await flush();
  expect(mocks.created).toHaveLength(2);
  expect(mocks.plays).toHaveLength(1);

  await press("listenPause");
  expect(play().pause).toHaveBeenCalledOnce();
  await finish("ended");
  expect(mocks.plays, "the next part waits for Play").toHaveLength(1);
  await press("listenPlay");
  expect(mocks.plays).toHaveLength(2);
  expect(mocks.created, "it was already prepared").toHaveLength(2);
  expect(play().url).toContain(mocks.created[1].id);
});

it("carries on from one part to the next, though the browser says it paused in between", async () => {
  select("article", true);
  await start();
  await say("playing");
  await say("paused");
  await finish("ended");
  expect(mocks.plays).toHaveLength(2);
  await say("playing");
  await say("paused");
  await flush(600);
  expect(button("listenPlay"), "paused from outside, such as a media key").toBeTruthy();
});

it("stops at once, and starts again from the beginning without paying twice", async () => {
  select("article", true);
  await start();
  await say("playing");
  await finish("ended");
  await say("playing");
  await press("voicesStopPlayback");
  expect(play().stop).toHaveBeenCalled();
  expect(button("voicesStopPlayback")).toBeUndefined();
  await press("listenPlay");
  expect(play().url).toContain(mocks.created[0].id);
  expect(mocks.created).toHaveLength(2);
  await say("playing");
  await finish("ended");
  expect(mocks.created, "the part that was cut short is asked for again").toHaveLength(3);
});

it("changes speed at once and remembers it", async () => {
  select();
  await start();
  await say("playing");
  const speed = player()!.querySelector("select")!;
  expect(speed.value).toBe("1.2");
  speed.value = "1.5";
  speed.dispatchEvent(new window.Event("change", { bubbles: true }));
  await flush();
  expect(play().setSpeed).toHaveBeenCalledWith(1.5);
  expect(storage[LISTEN_SPEED_KEY]).toBe(1.5);
  unbind!();
  unbind = undefined;
  await start();
  expect(play().speed).toBe(1.5);
  unbind!();
  unbind = undefined;
  storage[LISTEN_SPEED_KEY] = 9;
  await start();
  expect(play().speed, "only speeds that we offer").toBe(2);
});

it("offers the article with its length when nothing is selected", async () => {
  document.querySelector("a")!.focus();
  await start();
  expect(text()).toBe("listenOffer:1");
  expect(mocks.created).toEqual([]);
  expect(document.activeElement).toBe(button("listenPlay"));
  await press("listenPlay");
  expect(mocks.created[0].text).toBe(STORY);
  await press("dismissNotice");
  expect(player()).toBeNull();
  expect(play().stop).toHaveBeenCalled();
  expect(document.activeElement).toBe(document.querySelector("a"));
});

it("says when a text is too long for one listen, before it starts", async () => {
  document.querySelector("article")!.innerHTML = `<p>${STORY}</p>`.repeat(40);
  await start();
  expect(player()!.querySelector(".saypi-listen-note")!.textContent).toMatch(/^listenCapped:1\d$/);
  expect(text()).toMatch(/^listenOffer:1\d$/);
});

it("says so where there is nothing to read", async () => {
  document.body.innerHTML = "<main>Sign in</main>";
  await start();
  expect(text()).toBe("listenNothing");
  expect(button("listenPlay")).toBeUndefined();
  await press("dismissNotice");
  expect(player()).toBeNull();
});

it("doesn't offer the page from the menu", async () => {
  await start({ fromMenu: true });
  expect(text()).toBe("listenNothing");
  await start({ fromMenu: true, selection: "Words in a frame" });
  expect(mocks.created[0].text).toBe("Words in a frame");
});

it("asks someone who is signed out to sign in, and sends nothing", async () => {
  mocks.signedIn = false;
  select();
  await start();
  expect(mocks.prompt).toHaveBeenCalledWith("soft-modal");
  expect(player()).toBeNull();
  expect(mocks.created).toEqual([]);
});

it("does the same when the session ends half-way", async () => {
  select("article", true);
  await start();
  await say("playing");
  mocks.broken = true;
  await finish("ended");
  expect(mocks.prompt).toHaveBeenCalledOnce();
  expect(player()).toBeNull();
});

it("shows the usual message when the allowance runs out", async () => {
  mocks.quota = true;
  select();
  await start();
  const alert = player()!.querySelector("[role=alert]")!;
  expect(alert.textContent).toBe("voicePaused addCredits");
  expect(alert.querySelector("a")!.getAttribute("href")).toMatch(/\/app\/dashboard$/);
  expect(mocks.plays).toEqual([]);
});

it("can try again after a failure, from the same place", async () => {
  mocks.stored = true;
  select("article", true);
  await start();
  await finish("ended");
  await finish("failed");
  expect(text()).toBe("listenFailed");
  await press("voiceEditRetry");
  expect(mocks.created.map(({ text }) => text)).toEqual([STORY, STORY, STORY]);
  expect(mocks.plays).toHaveLength(3);
});

it("won't start while a microphone is open in any tab, and spends nothing", async () => {
  micOpen = true;
  select();
  await start();
  expect(text()).toBe("listenWaiting");
  expect(mocks.created).toEqual([]);
  micOpen = false;
  await press("listenPlay");
  expect(mocks.plays).toHaveLength(1);
});

it("pauses when a call starts, and stays quiet until asked", async () => {
  select();
  await start();
  await say("playing");
  ports.at(-1)!.tell(true);
  await flush();
  expect(play().pause).toHaveBeenCalledOnce();
  expect(text()).toBe("listenWaiting");
  await press("listenPlay");
  expect(play().resume).toHaveBeenCalledOnce();
});

it("also waits for this page's own conversation", async () => {
  let busy = true, begin = () => {};
  const stop = vi.fn();
  select();
  await start({}, { isBusy: () => busy, onBusy: listener => { begin = listener; return stop; } });
  expect(text()).toBe("listenWaiting");
  expect(mocks.created).toEqual([]);
  busy = false;
  await press("listenPlay");
  await say("playing");
  begin();
  await flush();
  expect(text()).toBe("listenWaiting");
  expect(stop).toHaveBeenCalledTimes(2);
});

it("follows the worker when it restarts, and manages without an answer", async () => {
  select();
  await start();
  await say("playing");
  ports.at(-1)!.drop();
  micOpen = true;
  await flush(1100);
  expect(text()).toBe("listenWaiting");

  unbind!();
  unbind = undefined;
  chrome.runtime.connect = () => { throw new Error("Extension context invalidated."); };
  mocks.plays.length = 0;
  await start();
  await flush(2000);
  expect(mocks.plays).toHaveLength(1);
});

it("gives way when something else takes the player, and can carry on", async () => {
  select();
  await start();
  await say("playing");
  await finish("replaced");
  expect(button("listenPlay")).toBeTruthy();
  await press("listenPlay");
  expect(mocks.created).toHaveLength(2);
});

it("gets the part again if the browser closed the player during a pause", async () => {
  select();
  await start();
  await say("playing");
  await press("listenPause");
  await press("listenPlay");
  expect(play().resume).toHaveBeenCalledOnce();
  await finish("lost");
  expect(mocks.created).toHaveLength(2);
  expect(mocks.plays).toHaveLength(2);
  // Nobody asked for it this time, so don't spend any more.
  await say("playing");
  await finish("lost");
  expect(text()).toBe("listenFailed");
  expect(mocks.created).toHaveLength(2);
});

it("doesn't talk over the voice between parts, unless there is a wait", async () => {
  select("article", true);
  await start();
  await say("playing");
  await finish("ended");
  expect(text()).toBe("");
  await flush(2000);
  expect(text()).toBe("listenLoading");
  await say("playing");
  expect(text()).toBe("");
});

it("is reached with the shortcut and closed with Escape, but leaves the page's own Escape alone", async () => {
  select();
  await start();
  await say("playing");
  const escape = () => new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  document.body.dispatchEvent(escape());
  expect(player()).not.toBeNull();
  await start();
  expect(mocks.plays, "the same selection isn't started twice").toHaveLength(1);
  expect(document.activeElement).toBe(button("listenPause"));
  await press("listenPause");
  expect(document.activeElement, "focus stays on the player").toBe(button("listenPlay"));
  document.activeElement!.dispatchEvent(escape());
  await flush();
  expect(player()).toBeNull();
});

it("replaces one listen with another", async () => {
  select();
  await start();
  await say("playing");
  document.querySelector("p + p")!.textContent = "Something else.";
  select("p + p");
  await start();
  expect(mocks.plays[0].stop).toHaveBeenCalled();
  expect(mocks.created.at(-1)!.text).toBe("Something else.");
  expect(document.querySelectorAll(".saypi-listen")).toHaveLength(1);
});

it("ignores other senders and the page's own clicks", async () => {
  select();
  unbind = bindListen();
  deliver({ type: LISTEN }, { id: "ext", tab: { id: 1 } });
  deliver({ type: LISTEN }, { id: "other" });
  await flush();
  expect(player()).toBeNull();
  options.event = previousEvent;
  window.getSelection()!.removeAllRanges();
  await start();
  await press("listenPlay");
  expect(mocks.created).toEqual([]);
});
