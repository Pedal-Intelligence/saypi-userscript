import type { JSX } from "preact";
import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { CallProblem } from "../feedback/CallProblem";
import getMessage from "../i18n";
import logo from "../icons/bubble-48px.png?inline";
import styles from "../styles/call-problem.scss?inline";

interface Props {
  initial: CallProblem;
  onSend: (value: CallProblem) => void;
  onCancel: () => void;
  sending: boolean;
  openingTap?: { x: number; y: number; time: number };
}

// Keep the panel above the composer where space allows. A native modal
// lives in the top layer and does not inherit the notice's scroll clipping.
function positionPanel(dialog: HTMLDialogElement) {
  const root = dialog.getRootNode() as ShadowRoot;
  const slot = (root.host ?? dialog).closest(".saypi-call-recovery-slot");
  const viewport = window.visualViewport;
  function align() {
    const height = viewport?.height ?? window.innerHeight;
    const top = viewport?.offsetTop ?? 0;
    dialog.style.maxHeight = Math.max(0, height - 20) + "px";
    const room = height - dialog.offsetHeight;
    const center = top + room / 2;
    const anchor = slot?.getBoundingClientRect();
    const inFocus = document.documentElement.classList.contains("immersive-view");
    let y = center;
    if (slot && anchor && !inFocus) {
      const above = window.getComputedStyle(slot).getPropertyValue("--recovery-top").trim() === "auto";
      const preferred = above ? anchor.bottom - dialog.offsetHeight : anchor.top;
      if (preferred >= top + 8 && preferred <= top + room - 8) y = preferred;
      const x = anchor.left + (anchor.width - dialog.offsetWidth) / 2;
      dialog.style.left = Math.max(9, Math.min(x, window.innerWidth - dialog.offsetWidth - 9)) + "px";
    } else dialog.style.left = "";
    dialog.style.top = y + "px";
  }
  const resize = typeof ResizeObserver === "function" ? new ResizeObserver(align) : undefined;
  if (slot) resize?.observe(slot);
  resize?.observe(dialog);
  window.addEventListener("resize", align);
  viewport?.addEventListener("resize", align);
  viewport?.addEventListener("scroll", align);
  align();
  return () => {
    resize?.disconnect();
    window.removeEventListener("resize", align);
    viewport?.removeEventListener("resize", align);
    viewport?.removeEventListener("scroll", align);
  };
}

type NoteState = "loading" | "ready" | "reading" | "unavailable";

// Only the frame can see typed text. Bind a new channel per opening, never
// accept a note from a host message, and request a snapshot only on Send.
function connectNote(
  frame: HTMLIFrameElement, dark: boolean, update: (state: NoteState) => void,
  count: (length: number) => void, cancel: () => void
) {
  let port: MessagePort | undefined;
  let ready = false, disposed = false;
  let pending: ((text: string) => void) | undefined;
  let timeout = window.setTimeout(unavailable, 3000);

  function dispose() {
    disposed = true;
    pending = undefined;
    window.clearTimeout(timeout);
    frame.onload = frame.onerror = null;
    port?.close();
  }
  function unavailable() {
    if (disposed) return;
    dispose();
    update("unavailable");
  }

  try {
    const origin = chrome.runtime.getURL("").replace(/\/$/, "");
    const nonce = crypto.randomUUID();
    frame.onerror = unavailable;
    frame.onload = () => {
      if (disposed) return;
      if (port || !frame.contentWindow) return unavailable();
      const { port1, port2 } = new MessageChannel();
      port = port1;
      port1.onmessageerror = unavailable;
      port1.onmessage = ({ data }) => {
        if (disposed) return;
        if (!ready && data?.type === "ready") {
          window.clearTimeout(timeout);
          ready = true;
          update("ready");
        } else if (ready && !pending && data?.type === "escape") {
          cancel();
        } else if (ready && data?.type === "length" && Number.isInteger(data.length) &&
                   data.length >= 0 && data.length <= 500) {
          count(data.length);
        } else if (pending && data?.type === "note") {
          if (typeof data.text !== "string" || data.text.length > 500) return unavailable();
          const deliver = pending;
          dispose();
          deliver(data.text.trim());
        }
      };
      try {
        frame.contentWindow.postMessage({ type: "open-call-note", nonce, dark }, origin, [port2]);
      } catch {
        port2.close();
        unavailable();
      }
    };
    frame.src = chrome.runtime.getURL("call-note.html") + "#" + nonce;
  } catch {
    unavailable();
  }

  function read(deliver: (text: string) => void) {
    if (disposed || !ready || !port || pending) return;
    pending = deliver;
    update("reading");
    // Delivery uncertainty must never become implicit permission to omit
    // the note. Show a clear message and require a new Send if it fails.
    timeout = window.setTimeout(unavailable, 3000);
    port.postMessage("read");
  }
  return { read, dispose };
}

function isolateKeys(event: KeyboardEvent) {
  event.stopPropagation();
  if (event.repeat && (event.key === "Enter" || event.key === " ") && event.target instanceof HTMLButtonElement) {
    event.preventDefault();
  }
}

export function CallProblemDialog({ initial, onSend, onCancel, sending, openingTap }: Props) {
  const id = useId();
  const panel = useRef<HTMLDialogElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const channel = useRef<ReturnType<typeof connectNote>>();
  const [noteState, setNoteState] = useState<NoteState>("loading");
  const busy = sending || noteState === "reading";
  const [length, setLength] = useState(0);
  const [problem, setProblem] = useState(initial.problem);
  const [assistant, setAssistant] = useState(initial.assistant);
  const [stage, setStage] = useState(initial.stage);

  useLayoutEffect(() => {
    const dialog = panel.current!;
    dialog.classList.toggle("dark", document.documentElement.matches(
      'html.immersive-view[data-saypi-theme="dark"], html:not(.immersive-view):is(.dark, [data-mode="dark"])'
    ));
    dialog.showModal();
    const stop = positionPanel(dialog);
    channel.current = connectNote(frame.current!, dialog.classList.contains("dark"), setNoteState, setLength, onCancel);
    return () => {
      channel.current?.dispose();
      stop();
      dialog.close();
    };
  }, []);

  function activate(action: () => void) {
    return (event: JSX.TargetedMouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      if (busy || !event.isTrusted || event.button !== 0 || !event.currentTarget.isConnected || !panel.current?.open) return;
      // The second tap on the trigger can hit Send in the newly opened panel.
      if (openingTap && event.detail > 0 && event.timeStamp - openingTap.time < 550 &&
          Math.hypot(event.clientX - openingTap.x, event.clientY - openingTap.y) < 16) return;
      action();
    };
  }

  function send() {
    const report: CallProblem = { problem };
    if (assistant) report.assistant = assistant;
    if (stage) report.stage = stage;
    if (noteState === "unavailable") onSend(report);
    else channel.current?.read(text => onSend(text ? { ...report, note: text } : report));
  }

  function choice<T extends string>(
    label: string, value: T | undefined, options: Record<T, string>,
    change: (key: T) => void, omit?: () => void
  ) {
    return <label class="choice">
      {label}
      <select value={value ?? ""} disabled={busy} onChange={event => {
        const key = event.currentTarget.value;
        if (Object.hasOwn(options, key)) change(key as T);
        else if (key === "") omit?.();
      }}>
        {Object.entries<string>(options).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
        {omit && <option value="">{getMessage("callProblemLeaveOut")}</option>}
      </select>
      <svg aria-hidden="true" viewBox="0 0 16 16"><path d="m4 6 4 4 4-4"/></svg>
    </label>;
  }

  return <>
    <style>{styles}</style>
    <dialog ref={panel} class="saypi-call-problem" aria-labelledby={id} aria-describedby={id + "-description"}
      onClick={event => event.stopPropagation()} onKeyDown={isolateKeys} onKeyUp={isolateKeys}
      onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}>
      <form autoComplete="off" onSubmit={event => { event.preventDefault(); event.stopPropagation(); }}>
        <h2 id={id} tabIndex={-1} autoFocus><img alt="" src={logo} />{getMessage("callProblemTitle")}</h2>
        <button type="button" class="close" disabled={busy} aria-label={getMessage("studioClose")} onClick={activate(onCancel)}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m5 5 14 14M19 5 5 19"/></svg>
        </button>
        <p id={id + "-description"}>{getMessage("callProblemDescription")}</p>
        <div class="choices">
          {choice<CallProblem["problem"]>(getMessage("callProblemProblem"), problem, {
            ended: getMessage("callProblemEnded"), start: getMessage("callProblemStart"),
            silent: getMessage("callProblemSilent"), missing: getMessage("callProblemMissing"),
            other: getMessage("callProblemOther"),
          }, setProblem)}
          {choice<NonNullable<CallProblem["assistant"]>>(getMessage("callProblemAssistant"), assistant, {
            chatgpt: "ChatGPT", claude: "Claude", pi: "Pi",
          }, setAssistant, () => setAssistant(undefined))}
          {choice<NonNullable<CallProblem["stage"]>>(getMessage("callProblemWhen"), stage, {
            reply: getMessage("callProblemReply"), listening: getMessage("callProblemListening"),
            transcribing: getMessage("callProblemTranscribing"), waiting: getMessage("callProblemWaiting"),
            before: getMessage("callProblemBefore"), one: getMessage("callProblemOne"),
            several: getMessage("callProblemSeveral"),
          }, setStage, () => setStage(undefined))}
        </div>
        {noteState === "unavailable" ? <p role="alert">{getMessage("callProblemUnavailable")}</p> : <>
          <div class="note">{getMessage("callProblemNote")}
            <span>{getMessage("callProblemOptional")}</span>
            <span aria-hidden="true">{length} / 500</span>
          </div>
          <iframe ref={frame} title={getMessage("callProblemNote") + " " + getMessage("callProblemOptional")}
            referrerPolicy="no-referrer" tabIndex={noteState === "ready" ? 0 : -1} />
          <p class="hint">{getMessage("callProblemHint")}</p>
        </>}
        <p class="privacy">
          <svg aria-hidden="true" viewBox="0 0 24 24">
            <path d="M12 2c-2 2-5 3-8 3v7c0 5 3 8 8 10 5-2 8-5 8-10V5c-3 0-6-1-8-3Z M9 12l2 2 4-4"/>
          </svg>
          {getMessage("callProblemPrivacy")}
        </p>
        <div class="actions">
          <button type="button" disabled={busy} onClick={activate(onCancel)}>{getMessage("callProblemCancel")}</button>
          <button type="button" disabled={busy || noteState === "loading"} onClick={activate(send)}>
            {busy ? getMessage("callProblemSending") : getMessage("callProblemSend")}
          </button>
        </div>
      </form>
    </dialog>
  </>;
}
