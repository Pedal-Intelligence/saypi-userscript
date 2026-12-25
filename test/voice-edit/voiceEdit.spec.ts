import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import { options } from "preact";
import EventBus from "../../src/events/EventBus.js";
import { EDIT_FIELD_SENSITIVE, EDIT_SELECTION, VoiceEditError } from "../../src/voice-edit/contract";

const mocks = vi.hoisted(() => ({
  signedIn: true, stored: false,
  requestEdit: vi.fn(async (_: any) => "NEW"),
  transcribe: vi.fn(async (..._: any[]) => ""),
  prompt: vi.fn(async () => true),
}));
vi.mock("../../src/JwtManager", () => ({
  getJwtManager: async () => ({
    isAuthenticated: () => mocks.signedIn,
    loadFromStorage: async () => { mocks.signedIn = mocks.stored; },
  }),
}));
vi.mock("../../src/voice-edit/editApi", () => ({ requestEdit: mocks.requestEdit }));
vi.mock("../../src/TranscriptionModule", () => ({ transcribePrivately: mocks.transcribe }));
vi.mock("../../src/auth/AuthPromptController", () => ({
  getAuthPromptController: () => ({ forceShowPrompt: mocks.prompt }),
}));
vi.mock("../../src/i18n", () => ({ default: (key: string) => key }));
vi.mock("../../src/text-insertion/dictationField", async load => ({
  ...await load<object>(), isVisiblyRendered: () => true,
}));

import { voiceEditActivity } from "../../src/voice-edit/activity";
import { bindVoiceEdit, type VoiceEditHost } from "../../src/voice-edit/voiceEdit";

const WORKER = { id: "ext" };
const audio: string[] = [];
const hear = ["setupRecording", "startRecording", "stopRecording", "tearDownRecording"];
const heard = hear.map(name => [`audio:${name}`, () => { audio.push(name); }] as const);
let deliver: (message: unknown, sender?: object) => void;
let sent: any[];
let unbind: (() => void) | undefined;
let previousChrome: any;
let previousEvent: typeof options.event;
let field: HTMLTextAreaElement;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(mocks, { signedIn: true, stored: false });
  mocks.requestEdit.mockReset().mockResolvedValue("NEW");
  mocks.transcribe.mockReset();
  mocks.prompt.mockClear();
  audio.length = 0;
  heard.forEach(([name, listener]) => EventBus.on(name, listener));
  sent = [];
  previousChrome = globalThis.chrome;
  globalThis.chrome = {
    ...previousChrome,
    i18n: { getMessage: () => "ltr" },
    runtime: {
      ...previousChrome?.runtime, id: "ext",
      sendMessage: async (message: unknown) => { sent.push(message); },
      onMessage: {
        addListener: (listener: any) => { deliver = (message, sender = WORKER) => listener(message, sender, () => {}); },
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
  document.body.innerHTML = "<textarea>one two three</textarea><button>elsewhere</button>";
  field = document.querySelector("textarea")!;
  field.focus();
  field.setSelectionRange(4, 7);
});
afterEach(() => {
  unbind?.();
  unbind = undefined;
  heard.forEach(([name, listener]) => EventBus.off(name, listener));
  options.event = previousEvent;
  vi.restoreAllMocks();
  globalThis.chrome = previousChrome;
  document.body.replaceChildren();
  vi.useRealTimers();
});

const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const panel = () => document.querySelector(".saypi-voice-edit");
const text = () => panel()?.querySelector(".saypi-voice-edit-status")?.textContent;
const button = (name: string) => Array.from(panel()!.querySelectorAll("button")).find(b => b.textContent === name)!;
async function start(host: VoiceEditHost = {}, message: object = {}) {
  unbind ??= bindVoiceEdit(host);
  deliver({ type: EDIT_SELECTION, ...message });
  await flush();
}
async function speak(words = "make it formal") {
  mocks.transcribe.mockResolvedValue(words);
  await act(() => {
    EventBus.emit("saypi:callReady");
    EventBus.emit("saypi:userSpeaking");
    // Raw samples come first, then the recording.
    EventBus.emit("saypi:userStoppedSpeaking", { duration: 900, audioData: new Float32Array(1) });
    EventBus.emit("saypi:userStoppedSpeaking", { duration: 900, blob: new Blob(["x"]) });
  });
}
const settle = () => flush(200);

const hide = (hidden: boolean) => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
  document.dispatchEvent(new window.Event("visibilitychange"));
};

it("goes from the shortcut to the edited text and back again", async () => {
  await start();
  expect(audio).toEqual(["setupRecording"]);
  expect(voiceEditActivity.isRecording()).toBe(true);
  expect(text()).toBe("voiceEditStarting");
  await act(() => { EventBus.emit("saypi:callReady"); });
  expect(audio).toEqual(["setupRecording", "startRecording"]);
  expect(text()).toBe("voiceEditListening");
  await speak();
  expect(audio.slice(-2)).toEqual(["stopRecording", "tearDownRecording"]);
  expect(voiceEditActivity.isRecording()).toBe(false);
  await settle();
  expect(mocks.requestEdit).toHaveBeenCalledWith({ text: "two", instruction: "make it formal", spoken: true });
  expect(field.value).toBe("one NEW three");
  expect(text()).toBe("voiceEditDone");
  // The page can read its own document, so none of the text may be there.
  expect(panel()!.textContent).not.toMatch(/two|NEW|formal/);
  button("voiceEditUndo").click();
  await settle();
  expect(field.value).toBe("one two three");
  await flush(3_000);
  expect(panel()).toBeNull();
});

it("says when it is writing, so that nothing takes its words for the user's", async () => {
  const seen: unknown[] = [];
  const listener = (event: { field: HTMLElement; writing: boolean }) => {
    expect(event.field).toBe(field);
    seen.push(event.writing, field.value);
  };
  EventBus.on("voice-edit:writing", listener);
  await start();
  await speak();
  await settle();
  button("voiceEditUndo").click();
  await settle();
  EventBus.off("voice-edit:writing", listener);
  const [before, after] = ["one two three", "one NEW three"];
  expect(seen).toEqual([true, before, false, after, true, after, false, before]);
});

it("only listens to the worker", async () => {
  unbind = bindVoiceEdit();
  deliver({ type: EDIT_SELECTION }, { id: "ext", tab: { id: 1 } });
  deliver({ type: EDIT_SELECTION }, { id: "another" });
  deliver({ type: "other" });
  await flush();
  expect(panel()).toBeNull();
  expect(audio).toEqual([]);
});

it("only believes real clicks", async () => {
  options.event = previousEvent;
  await start();
  button("voiceEditShorter").click();
  await settle();
  expect(mocks.requestEdit).not.toHaveBeenCalled();
});

it("Escape cancels while working, and a late answer changes nothing", async () => {
  let answer!: (text: string) => void;
  mocks.requestEdit.mockReturnValue(new Promise<string>(resolve => { answer = resolve; }));
  await start();
  button("voiceEditFriendlier").click();
  await flush();
  expect(text()).toBe("voiceEditWorking");
  const page = vi.fn();
  document.addEventListener("keydown", page);
  const escape = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  field.dispatchEvent(escape);
  document.removeEventListener("keydown", page);
  expect(page).not.toHaveBeenCalled();
  expect(escape.defaultPrevented).toBe(true);
  expect(panel()).toBeNull();
  answer("late");
  await settle();
  expect(field.value).toBe("one two three");
});

it.each<[string, () => void]>([
  ["clicking elsewhere", () => document.querySelector("button")!.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true }))],
  ["moving to another field", () => document.querySelector("button")!.focus()],
  ["moving into an embedded frame", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    vi.spyOn(document, "activeElement", "get").mockReturnValue(frame);
    window.dispatchEvent(new window.Event("blur"));
  }],
  ["hiding the page", () => hide(true)],
  ["leaving the page", () => window.dispatchEvent(new window.Event("pagehide"))],
  ["the page removing the panel", () => panel()!.remove()],
])("%s releases the microphone", async (_, leave) => {
  await start();
  await act(() => { EventBus.emit("saypi:callReady"); });
  leave();
  await flush();
  expect(audio.slice(-2)).toEqual(["stopRecording", "tearDownRecording"]);
  expect(voiceEditActivity.isRecording()).toBe(false);
  expect(panel()).toBeNull();
});

it("lets you click back into the text while it works, but not while it listens", async () => {
  mocks.requestEdit.mockReturnValue(new Promise(() => {}));
  await start();
  field.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true }));
  expect(panel()).toBeNull();
  await start();
  button("voiceEditGrammar").click();
  await flush();
  field.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true }));
  await flush();
  expect(text()).toBe("voiceEditWorking");
});

it("leaves changed text alone and copies the new version", async () => {
  const writeText = vi.fn(async (_: string) => {});
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    await start();
    field.value = "one two three four";
    button("voiceEditShorter").click();
    await settle();
    expect(text()).toBe("voiceEditNotReplaced");
    expect(panel()!.querySelector("[role=alert]")).not.toBeNull();
    expect(field.value).toBe("one two three four");
    button("voiceEditCopy").click();
    await flush();
    expect(writeText).toHaveBeenCalledWith("NEW");
    expect(text()).toBe("copiedButtonTitle");
  } finally {
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else delete (navigator as any).clipboard;
  }
});

it("asks a signed-out user to sign in before opening the microphone", async () => {
  mocks.signedIn = false;
  await start();
  expect(mocks.prompt).toHaveBeenCalledWith("soft-modal");
  expect(audio).toEqual([]);
  expect(panel()).toBeNull();
});

it("notices a sign-in from another tab", async () => {
  Object.assign(mocks, { signedIn: false, stored: true });
  await start();
  expect(mocks.prompt).not.toHaveBeenCalled();
  expect(panel()).not.toBeNull();
});

it("asks to sign in when the server turns the session away", async () => {
  mocks.requestEdit.mockRejectedValue(new VoiceEditError("signedOut"));
  await start();
  button("voiceEditShorter").click();
  await settle();
  expect(mocks.prompt).toHaveBeenCalledOnce();
  expect(panel()).toBeNull();
  expect(field.value).toBe("one two three");
});

it("stays out of a call, and gives way to one that starts", async () => {
  await start({ isBusy: () => true });
  expect(text()).toBe("voiceEditChatBusy");
  expect(audio).toEqual([]);
  unbind!();
  unbind = undefined;
  let call!: () => void;
  const stop = vi.fn();
  await start({ onBusy: listener => { call = listener; return stop; } });
  expect(panel()).not.toBeNull();
  await act(() => { call(); });
  expect(audio.slice(-2)).toEqual(["stopRecording", "tearDownRecording"]);
  expect(voiceEditActivity.isRecording()).toBe(false);
  // Say why, instead of just disappearing.
  expect(text()).toBe("voiceEditChatBusy");
  expect(stop).toHaveBeenCalledOnce();
});

it("doesn't try again over a call that has started since", async () => {
  let busy = false;
  await start({ isBusy: () => busy });
  await act(() => { EventBus.emit("saypi:callFailed"); });
  expect(text()).toBe("voiceEditNoMicrophone");
  busy = true;
  audio.length = 0;
  await act(() => { button("voiceEditRetry").click(); });
  expect(text()).toBe("voiceEditChatBusy");
  expect(audio).toEqual([]);
});

it("ends dictation first, because it would hear the instruction too", async () => {
  const stopDictation = vi.fn(() => { expect(audio).toEqual([]); });
  await start({ stopDictation });
  expect(stopDictation).toHaveBeenCalledOnce();
  expect(audio).toEqual(["setupRecording"]);
});

it("explains what it can't edit without touching dictation, and the newest hint wins", async () => {
  const stopDictation = vi.fn();
  field.setSelectionRange(0, 0);
  await start({ stopDictation });
  expect(text()).toBe("voiceEditNoSelection");
  await start({}, { inFrame: true });
  expect(text()).toBe("voiceEditUnreachable");
  expect(document.querySelectorAll(".saypi-voice-edit")).toHaveLength(1);
  expect(stopDictation).not.toHaveBeenCalled();
  expect(audio).toEqual([]);
  await flush(8_000);
  expect(panel()).toBeNull();
});

it("a second press reaches the panel from the keyboard, or edits something new once finished", async () => {
  await start();
  await start();
  expect(document.activeElement).toBe(button("voiceEditShorter"));
  expect(audio).toEqual(["setupRecording"]);
  button("voiceEditShorter").click();
  await settle();
  expect(text()).toBe("voiceEditDone");
  // The focused button went away, so focus moved to the next useful one.
  expect(document.activeElement).toBe(button("voiceEditUndo"));
  field.focus();
  field.setSelectionRange(0, 3);
  await start();
  expect(text()).toBe("voiceEditStarting");
  button("voiceEditGrammar").click();
  await settle();
  expect(mocks.requestEdit).toHaveBeenLastCalledWith(expect.objectContaining({ text: "one", spoken: false }));
  expect(field.value).toBe("NEW NEW three");
});

it("offers quick edits when the page has no audio or loses the microphone", async () => {
  heard.forEach(([name, listener]) => EventBus.off(name, listener));
  await start();
  expect(text()).toBe("voiceEditNoMicrophone");
  heard.forEach(([name, listener]) => EventBus.on(name, listener));
  button("voiceEditRetry").click();
  await act(() => { EventBus.emit("saypi:callReady"); });
  expect(text()).toBe("voiceEditListening");
  expect(EventBus.emit("voice-edit:inputLost")).toBe(true);
  await flush();
  expect(text()).toBe("voiceEditNoMicrophone");
  // Not ours any more, so dictation and calls get to report their own losses.
  expect(EventBus.emit("voice-edit:inputLost")).toBe(false);
});

it("tells the worker about sensitive fields, once per change", async () => {
  unbind = bindVoiceEdit();
  const secret = document.createElement("input");
  secret.type = "password";
  document.body.append(secret);
  secret.focus();
  secret.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true }));
  field.focus();
  expect(sent).toEqual([
    { type: EDIT_FIELD_SENSITIVE, sensitive: true }, { type: EDIT_FIELD_SENSITIVE, sensitive: false },
  ]);
});

it("says so again at every right click and on return, because all pages share one menu", async () => {
  unbind = bindVoiceEdit();
  const secret = document.createElement("input");
  secret.type = "password";
  document.body.append(secret);
  secret.focus();
  sent = [];
  const rightClick = (on: Element) =>
    on.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 2 }));
  rightClick(secret);
  rightClick(field);
  rightClick(field);
  window.dispatchEvent(new window.Event("focus"));
  expect(sent.map(message => message.sensitive)).toEqual([true, false, false, true]);
});

it("waits while the browser asks about the microphone in another tab, then listens", async () => {
  await start();
  hide(true);
  await flush(10_000);
  expect(text()).toBe("voiceEditStarting");
  // Allowed. The tab closes itself a moment later.
  await act(() => { EventBus.emit("saypi:callReady"); });
  await flush(1_500);
  expect(audio).toEqual(["setupRecording"]);
  await act(() => { hide(false); });
  expect(audio).toEqual(["setupRecording", "startRecording"]);
  expect(text()).toBe("voiceEditListening");
  await flush(6_000);
  expect(text()).toBe("voiceEditListening");
});

it("closes a microphone that opened for a page nobody came back to", async () => {
  await start();
  hide(true);
  await act(() => { EventBus.emit("saypi:callReady"); });
  await flush(5_000);
  expect(audio).toEqual(["setupRecording", "stopRecording", "tearDownRecording"]);
  expect(text()).toBe("voiceEditNoMicrophone");
  await act(() => { hide(false); });
  expect(audio).toHaveLength(3);
});

it("goes straight to the quick edits when the microphone is blocked", async () => {
  await start({}, { microphoneBlocked: true });
  expect(audio).toEqual([]);
  expect(text()).toBe("voiceEditNoMicrophone");
  button("voiceEditShorter").click();
  await settle();
  expect(field.value).toBe("one NEW three");
  expect(audio).toEqual([]);
  // They may have unblocked it, so a deliberate retry does ask.
  field.setSelectionRange(0, 3);
  await start({}, { microphoneBlocked: true });
  await act(() => { button("voiceEditRetry").click(); });
  expect(audio).toEqual(["setupRecording"]);
});

it("doesn't ask someone who is signed in to sign in", async () => {
  mocks.stored = true;
  mocks.requestEdit.mockRejectedValue(new VoiceEditError("signedOut"));
  await start();
  button("voiceEditShorter").click();
  await settle();
  expect(mocks.prompt).not.toHaveBeenCalled();
  expect(text()).toBe("voiceEditFailed");
});

it("offers a copy when dictation has started since", async () => {
  let dictating = false;
  await start({ isDictating: () => dictating });
  dictating = true;
  button("voiceEditShorter").click();
  await settle();
  expect(text()).toBe("voiceEditNotReplaced");
  expect(field.value).toBe("one two three");
});

it("says so when nothing needed changing", async () => {
  mocks.requestEdit.mockResolvedValue("two");
  await start();
  button("voiceEditGrammar").click();
  await settle();
  expect(text()).toBe("voiceEditUnchanged");
  expect(field.value).toBe("one two three");
  await flush(3_000);
  expect(panel()).toBeNull();
});
