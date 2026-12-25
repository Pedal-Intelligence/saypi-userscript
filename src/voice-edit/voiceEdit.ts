import { createElement } from "preact";
import { createActor, fromPromise, type SnapshotFrom } from "xstate";
import EventBus from "../events/EventBus.js";
import getMessage from "../i18n";
import { getJwtManager } from "../JwtManager";
import { logger } from "../LoggingModule.js";
import { voiceEditMachine, type Clip } from "../state-machines/VoiceEditMachine";
import { transcribePrivately } from "../TranscriptionModule";
import { mountInto, unmountFrom } from "../ui/preact/mount";
import { ApiError } from "../ApiError";
import {
  EDIT_FIELD_SENSITIVE, EDIT_SELECTION, QUICK_EDITS, VoiceEditError,
  type EditFieldMessage, type EditProblem, type EditSelectionMessage,
} from "./contract";
import { voiceEditActivity } from "./activity";
import { requestEdit, type EditRequest } from "./editApi";
import { createPanelHost } from "./panelHost";
import { captureSelectedText, focusedElement, isFrame, sameText, type SelectedText } from "./selection";
import { isSensitiveField } from "./sensitiveField";
import { VoiceEditPanel, type PanelActions, type PanelView } from "./VoiceEditPanel";

export interface VoiceEditHost {
  /** A call or a reply is using this page's microphone or conversation. */
  isBusy?(): boolean;
  /** Tells us when that begins, so we can get out of the way. */
  onBusy?(listener: () => void): () => void;
  /** End dictation, which shares the microphone. */
  stopDictation?(): void;
  /** Dictation has the microphone again, so new words are on their way. */
  isDictating?(): boolean;
}

/** How long a message with nothing to do about it stays up. */
const HINT_MS = 8_000;
/** How long an open microphone waits for the page to be in front again. */
const RETURN_MS = 5_000;

type Snapshot = SnapshotFrom<typeof voiceEditMachine>;
interface Session {
  isRecording(): boolean;
  /** The edit is over, and the panel only offers what to do next. */
  isSettled(): boolean;
  /** Only says why nothing could be edited. */
  isHint?: boolean;
  focus(): void;
  close(): void;
}

let session: Session | undefined;
voiceEditActivity.isRecording = () => !!session?.isRecording();

async function transcribe(clip: Clip, signal: AbortSignal): Promise<string> {
  try {
    return await transcribePrivately(clip.blob, clip.duration, signal);
  } catch (error) {
    throw new VoiceEditError(error instanceof ApiError && error.status === 429 ? "limit" : "failed");
  }
}

/** This tab's copy of the session can be behind, for example after sleep. */
async function isSignedIn(refresh = false): Promise<boolean> {
  const session = await getJwtManager();
  if (!refresh && session.isAuthenticated()) return true;
  await session.loadFromStorage("observe");
  return session.isAuthenticated();
}

async function edit(request: EditRequest): Promise<string> {
  try {
    return await requestEdit(request);
  } catch (error) {
    // Signing in is no help to someone who still is.
    if (error instanceof VoiceEditError && error.problem === "signedOut" && await isSignedIn(true)) {
      throw new VoiceEditError("failed");
    }
    throw error;
  }
}

async function askToSignIn(): Promise<void> {
  try {
    const { getAuthPromptController } = await import("../auth/AuthPromptController");
    await getAuthPromptController().forceShowPrompt("soft-modal");
  } catch (error) {
    logger.warn("[VoiceEdit] Could not show the sign-in prompt", error);
  }
}

function viewOf(snapshot: Snapshot): PanelView {
  const { problem = "failed", offer, copyFailed } = snapshot.context;
  if (snapshot.matches({ capturing: { listening: "hearing" } })) return { kind: "hearing" };
  if (snapshot.matches({ capturing: "listening" })) return { kind: "listening" };
  if (snapshot.matches("capturing")) return { kind: "starting" };
  if (snapshot.matches("failed")) return { kind: "problem", problem, canRetry: true };
  if (snapshot.matches("leftAlone")) return { kind: "leftAlone", offer, copyFailed };
  for (const kind of ["done", "undone", "unchanged", "copying", "copied"] as const) {
    if (snapshot.matches(kind)) return { kind };
  }
  return { kind: "working" };
}

/** Say why there is nothing to edit. The microphone is never opened. */
function showHint(problem: EditProblem, field: Element | null): Session {
  const close = () => {
    clearTimeout(timer);
    window.removeEventListener("keydown", onKey, true);
    unmountFrom(host.element);
    host.remove();
    if (session === hint) session = undefined;
  };
  const onKey = (event: KeyboardEvent) => { if (isEscape(event)) { swallow(event); close(); } };
  const host = createPanelHost(undefined, field, close);
  host.element.setAttribute("aria-label", getMessage("voiceEditTitle"));
  const none = () => {};
  mountInto(host.element, createElement(VoiceEditPanel, {
    view: { kind: "problem", problem, canRetry: false },
    actions: { quickEdit: none, retry: none, undo: none, copy: none, close },
  }));
  host.place();
  window.addEventListener("keydown", onKey, true);
  const timer = setTimeout(close, HINT_MS);
  const hint: Session = {
    isRecording: () => false, isSettled: () => true, isHint: true, close,
    focus: () => host.element.querySelector("button")?.focus(),
  };
  return hint;
}

const isEscape = (event: KeyboardEvent) => event.key === "Escape" && !event.isComposing;
/** Otherwise the same key press could also close the page's own dialog. */
function swallow(event: Event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function startSession(selected: SelectedText, host: VoiceEditHost, microphoneBlocked?: boolean): Session {
  const { field, text } = selected;
  const release: Array<() => void> = [];
  const listen = (target: EventTarget, type: string, listener: (event: any) => void) => {
    target.addEventListener(type, listener, true);
    release.push(() => target.removeEventListener(type, listener, true));
  };

  // The first time, the browser asks about the microphone in a tab of our own,
  // which hides this page. Start listening once the user can see that we do.
  let returning: ReturnType<typeof setTimeout> | undefined;
  const stopWaiting = () => {
    clearTimeout(returning);
    returning = undefined;
  };
  const micReady = () => {
    stopWaiting();
    if (!document.hidden) actor.send({ type: "micReady" });
    else returning = setTimeout(() => actor.send({ type: "micLost" }), RETURN_MS);
  };

  // Audio events also belong to dictation and calls. Listen only while the
  // microphone is ours.
  const micEvents: Record<string, (detail?: any) => void> = {
    "saypi:callReady": micReady,
    "saypi:callFailed": () => actor.send({ type: "micLost" }),
    // Another tab took the microphone.
    "saypi:hangup": () => actor.send({ type: "micLost" }),
    "voice-edit:inputLost": () => actor.send({ type: "micLost" }),
    "saypi:userSpeaking": () => actor.send({ type: "speechStarted" }),
    "saypi:userStoppedSpeaking": detail => {
      // Speech is announced twice, first as raw samples and then as a recording.
      if (detail?.blob) actor.send({ type: "speechEnded", clip: detail });
      else if (!detail?.duration) actor.send({ type: "speechEnded" });
    },
  };

  /** Tell the dictionary, which learns only from what people fix by hand. */
  async function writing(write: () => Promise<boolean>): Promise<boolean> {
    EventBus.emit("voice-edit:writing", { field: selected.field, writing: true });
    try {
      return await write();
    } finally {
      EventBus.emit("voice-edit:writing", { field: selected.field, writing: false });
    }
  }

  const actor = createActor(voiceEditMachine.provide({
    actors: {
      transcribe: fromPromise(({ input, signal }) => transcribe(input, signal)),
      edit: fromPromise(({ input }) => edit({ text, ...input })),
      apply: fromPromise(async ({ input }) => !host.isDictating?.() && writing(() => selected.replace(input))),
      undo: fromPromise(() => writing(() => selected.undo())),
      copy: fromPromise(({ input }) => navigator.clipboard.writeText(input.offer === "result" ? input.result : text)),
    },
    guards: { isUnchanged: (_, result) => sameText(result, text) },
    actions: {
      openMic: () => {
        for (const [name, listener] of Object.entries(micEvents)) EventBus.on(name, listener);
        // False if this page never set up its audio. Let the machine start first.
        if (!EventBus.emit("audio:setupRecording")) queueMicrotask(() => actor.send({ type: "micLost" }));
      },
      startListening: () => { EventBus.emit("audio:startRecording"); },
      closeMic: () => {
        stopWaiting();
        for (const [name, listener] of Object.entries(micEvents)) EventBus.off(name, listener);
        EventBus.emit("audio:stopRecording");
        EventBus.emit("audio:tearDownRecording");
      },
      askToSignIn: () => void askToSignIn(),
    },
  }), { input: { microphoneBlocked } });

  const cancel = () => actor.send({ type: "cancel" });
  const isRecording = () => actor.getSnapshot().matches("capturing");
  const interrupt = () => { if (isRecording()) cancel(); };
  const sayBusy = () => {
    cancel();
    session = showHint("chatBusy", field);
  };
  const actions: PanelActions = {
    quickEdit: edit => actor.send({ type: "instruct", instruction: QUICK_EDITS[edit] }),
    retry: () => {
      // A call or dictation may have started since.
      if (host.isBusy?.()) return sayBusy();
      host.stopDictation?.();
      actor.send({ type: "retry" });
    },
    undo: () => actor.send({ type: "undo" }),
    copy: () => actor.send({ type: "copy" }),
    close: cancel,
  };

  const panel = createPanelHost(selected.anchor, field, cancel);
  panel.element.setAttribute("aria-label", getMessage("voiceEditTitle"));
  release.push(() => {
    const focused = panel.element.contains(focusedElement());
    unmountFrom(panel.element);
    panel.remove();
    if (focused && field.isConnected) field.focus({ preventScroll: true });
  });

  listen(window, "keydown", (event: KeyboardEvent) => {
    if (!isEscape(event)) return;
    swallow(event);
    cancel();
  });
  listen(window, "pagehide", cancel);
  listen(document, "visibilitychange", () => {
    if (document.hidden) {
      if (actor.getSnapshot().matches({ capturing: "listening" })) cancel();
    } else if (returning !== undefined) micReady();
  });
  // Moving on to something else means the instruction isn't coming. Don't
  // leave the microphone listening to whatever is said next.
  const leave = (event: Event) => {
    const target = event.composedPath()[0];
    if (target instanceof Node && target !== document.documentElement && !panel.element.contains(target) &&
        !(event.type === "focusin" && field.contains(target))) interrupt();
  };
  listen(window, "pointerdown", leave);
  listen(window, "focusin", leave);
  // The only sign of moving into an embedded frame, where we can't hear Escape.
  listen(window, "blur", (event: FocusEvent) => {
    // Firefox names the frame a moment later.
    if (event.target === window) setTimeout(() => { if (isFrame(focusedElement())) interrupt(); });
  });
  const stopWatching = host.onBusy?.(() => { if (isRecording()) sayBusy(); });
  if (stopWatching) release.push(stopWatching);

  let shown = "";
  actor.subscribe(snapshot => {
    if (snapshot.status !== "active") {
      if (session === current) session = undefined;
      release.splice(0).forEach(done => done());
      return;
    }
    const view = viewOf(snapshot);
    const next = JSON.stringify(view);
    if (next === shown) return;
    shown = next;
    const focused = panel.element.contains(focusedElement());
    mountInto(panel.element, createElement(VoiceEditPanel, { view, actions }));
    panel.place();
    if (!focused) return;
    // Pressing a button from the keyboard can remove it, and Undo or Copy may
    // now be the one that matters.
    const primary = panel.element.querySelector<HTMLElement>(".saypi-voice-edit-primary");
    if (primary || !panel.element.contains(focusedElement())) (primary ?? panel.element.querySelector("button"))?.focus();
  });

  const current: Session = {
    isRecording, close: cancel,
    isSettled: () => ["done", "undone", "unchanged", "leftAlone", "copied", "failed"].some(state => actor.getSnapshot().matches(state as "done")),
    focus: () => panel.element.querySelector("button")?.focus(),
  };
  actor.start();
  return current;
}

/**
 * Carries out the worker's `edit-selection` on this page. The shortcut and the
 * context menu are browser features that only the user can operate, and the
 * page cannot send us extension messages, so it can neither open the
 * microphone nor have its text sent anywhere.
 */
export function bindVoiceEdit(host: VoiceEditHost = {}): () => void {
  let request = 0;

  async function begin({ inFrame, microphoneBlocked }: EditSelectionMessage) {
    const focused = focusedElement();
    const selected = inFrame ? "unreachable" : captureSelectedText(focused);
    if (session) {
      // The shortcut is also the way to reach the panel from the keyboard.
      if (!session.isHint && (!session.isSettled() || typeof selected === "string")) return session.focus();
      session.close();
    }
    if (typeof selected === "string") {
      session = showHint(selected, focused);
      return;
    }
    const turn = ++request;
    const signedIn = await isSignedIn();
    if (turn !== request || session) return;
    if (!signedIn) return askToSignIn();
    if (host.isBusy?.()) {
      session = showHint("chatBusy", focused);
      return;
    }
    host.stopDictation?.();
    session = startSession(selected, host, microphoneBlocked);
  }

  const listener = (message: any, sender: chrome.runtime.MessageSender, reply: (value: unknown) => void) => {
    // Only the worker: other extension pages in tabs identify themselves.
    if (message?.type !== EDIT_SELECTION || sender.id !== chrome.runtime.id || sender.tab) return false;
    reply(true);
    void begin(message).catch(error => logger.error("[VoiceEdit] Could not start", error));
    return false;
  };
  chrome.runtime.onMessage.addListener(listener);
  const stopReporting = reportSensitiveFields();

  return () => {
    request++;
    session?.close();
    stopReporting();
    chrome.runtime.onMessage.removeListener(listener);
  };
}

/**
 * Let the worker take our item out of the context menu in a password, payment
 * or code field. The browser may already be drawing the menu, so this is a
 * courtesy. `captureSelectedText` is what keeps such a field private.
 */
function reportSensitiveFields(): () => void {
  let reported = false;
  const report = (sensitive: boolean, again = false) => {
    if (sensitive === reported && !again) return;
    reported = sensitive;
    const message: EditFieldMessage = { type: EDIT_FIELD_SENSITIVE, sensitive };
    void Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => {});
  };
  const check = (event: Event) => {
    const target = event.composedPath()[0];
    // There is one menu for every tab and window, so another page may have
    // changed it since. This press is about to open it.
    const { button, ctrlKey } = event as PointerEvent;
    if (target instanceof Element) report(isSensitiveField(target), button === 2 || ctrlKey);
  };
  const reset = () => report(false);
  // The menu can also be opened from the keyboard.
  const returned = (event: Event) => { if (event.target === window) report(isSensitiveField(focusedElement()), true); };
  window.addEventListener("focusin", check, true);
  window.addEventListener("pointerdown", check, true);
  window.addEventListener("focus", returned);
  window.addEventListener("pagehide", reset);
  return () => {
    window.removeEventListener("focusin", check, true);
    window.removeEventListener("pointerdown", check, true);
    window.removeEventListener("focus", returned);
    window.removeEventListener("pagehide", reset);
  };
}
