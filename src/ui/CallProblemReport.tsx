import type { JSX } from "preact";
import getMessage from "../i18n";
import logo from "../icons/bubble-48px.png?inline";
import { mountInto, unmountFrom } from "./preact/mount";
import type { Phase } from "../focus/motion";
import type { FocusHost } from "../focus/palette";

export type CallProblemReport = {
  problem: "unexpected_end";
  when: "listening" | "waiting" | "spoken_reply" | "during_call";
  assistant?: FocusHost;
};

interface ReportOptions {
  host: FocusHost;
  phase: Phase;
  send: (report: CallProblemReport) => Promise<boolean>;
  onSent: () => void;
}

const assistants = { pi: "Pi", claude: "Claude", chatgpt: "ChatGPT" };
const stages = {
  listening: "callReportListening",
  waiting: "callReportWaiting",
  spoken_reply: "callReportSpokenReply",
  during_call: "callReportDuringCall",
} as const;

function stage(phase: Phase): CallProblemReport["when"] {
  switch (phase) {
    case "user":
    case "listening": return "listening";
    case "thinking":
    case "writing": return "waiting";
    case "pi": return "spoken_reply";
    default: return "during_call";
  }
}

let closePreview: (() => void) | undefined;

// The dialog owns no transport, event history or persistent permission.
// Only show it when the caller can handle one explicitly approved submission.
export function openCallProblemReport({ host, phase, send, onSent }: ReportOptions): () => void {
  closePreview?.();
  const dialog = document.createElement("dialog");
  if (typeof dialog.showModal !== "function" || typeof host !== "string" || !Object.hasOwn(assistants, host)) return () => {};

  const when = stage(phase);
  const title = getMessage("callRecoveryReport");
  const assistant = assistants[host];
  let include = false;
  let state: "preview" | "sending" | "failed" = "preview";
  let closeButton: HTMLButtonElement | null = null;
  let checkbox: HTMLInputElement | null = null;
  dialog.className = "saypi-call-report";
  dialog.setAttribute("aria-label", title);
  dialog.style.cssText = `
    box-sizing:border-box; position:fixed; inset:0; margin:auto; padding:20px;
    width:min(425px,calc(100vw - 28px)); max-height:calc(100dvh - 28px); overflow:auto;
    border:1px solid #d5e4dc; border-radius:24px; background:white; color:#123e32;
    box-shadow:0 12px 64px #0f332523; text-align:start; overflow-wrap:anywhere;
    font:400 14px/1.45 system-ui,sans-serif; color-scheme:light; pointer-events:auto;
  `;

  // Reject a changed consent surface, even if a click arrives before the
  // observer callback. Only drain our own synchronous Preact updates.
  const edits = new MutationObserver(dispose);
  const removal = new MutationObserver(records => {
    if (removed(records)) dispose();
  });
  const body = document.body;
  function removed(records: MutationRecord[]) {
    return records.some(record => [...record.removedNodes].some(node => node === dialog || node === body));
  }

  function dispose() {
    if (closePreview !== dispose) return;
    closePreview = undefined;
    edits.disconnect();
    removal.disconnect();
    window.removeEventListener("pagehide", dispose);
    dialog.removeEventListener("close", dispose);
    dialog.removeEventListener("cancel", dispose);
    if (dialog.open) dialog.close();
    unmountFrom(dialog);
    dialog.remove();
  }

  function current() {
    if (closePreview !== dispose) return false;
    if (!dialog.open || !dialog.isConnected || dialog.parentNode !== document.body ||
        edits.takeRecords().length || removed(removal.takeRecords())) {
      dispose();
      return false;
    }
    return true;
  }

  function activate(action: () => void) {
    return (event: JSX.TargetedMouseEvent<HTMLElement>) => {
      event.stopPropagation();
      if (!event.isTrusted || event.button !== 0 || !current() || !dialog.contains(event.currentTarget)) {
        event.preventDefault();
        return;
      }
      action();
    };
  }

  async function submit() {
    if (state !== "preview") return;
    if (checkbox?.checked !== include) return dispose();
    state = "sending";
    const report: CallProblemReport = { problem: "unexpected_end", when };
    if (include) report.assistant = host;
    draw();
    // Disabling Send can otherwise leave keyboard focus behind the modal.
    closeButton?.focus({ preventScroll: true });
    if (!current()) return;
    let ok = false;
    try {
      ok = await send(report);
    } catch {
      // Delivery is uncertain. Never retry or expose transport errors.
    }
    if (!current()) return;
    if (ok) {
      dispose();
      onSent();
    } else {
      state = "failed";
      draw();
    }
  }

  function toggle() {
    if (state !== "preview") return;
    // A native click toggles checked before dispatch. If the previous
    // value wasn't ours, the user wasn't looking at our choice.
    if (!checkbox || checkbox.checked === include) return dispose();
    include = checkbox.checked;
    draw();
  }

  const button = {
    all: "revert", boxSizing: "border-box", padding: "8px 16px", minHeight: 42, borderRadius: 24,
    font: "inherit", fontWeight: 600, cursor: "pointer", background: "#fff", color: "#123e32",
    border: "1px solid #cbded2", whiteSpace: "normal", overflowWrap: "anywhere", maxWidth: "100%",
  } as const;

  function draw() {
    const locked = state !== "preview";
    mountInto(dialog, (
      <div onKeyDown={event => {
        event.stopPropagation();
        if (event.repeat && ["Enter", " "].includes(event.key)) event.preventDefault();
      }} onKeyUp={event => event.stopPropagation()}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, font: "bold 21px Georgia, serif" }}>
          <img alt="" src={logo} width="25" height="25" />
          Say, Pi
          <button type="button" aria-label={getMessage("callReportClose")} onClick={activate(dispose)}
            style={{ ...button, border: "none", marginInlineStart: "auto", padding: 0, width: 42, fontSize: 22 }}>
            ×
          </button>
        </div>
        <h2 style={{ margin: "4px 0", color: "inherit", font: "bold 26px/1.2 Georgia, serif" }}>{title}</h2>
        <div>{getMessage("callReportIntro")}</div>
        <dl aria-live="polite" style={{
          display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 2fr)", gap: "14px 8px",
          margin: "16px 0 8px", padding: 14, background: "#f4f8f5", borderRadius: 14,
        }}>
          <dt>{getMessage("callReportProblem")}</dt>
          <dd style={{ margin: 0, textAlign: "end", fontWeight: 600 }}>{getMessage("callReportEnded")}</dd>
          <dt>{getMessage("callReportWhen")}</dt>
          <dd style={{ margin: 0, textAlign: "end", fontWeight: 600 }}>{getMessage(stages[when])}</dd>
          {include && <dt>{getMessage("callReportAssistant")}</dt>}
          {include && <dd style={{ margin: 0, textAlign: "end", fontWeight: 600 }}>{assistant}</dd>}
        </dl>
        <label style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 44 }}
          onClick={event => { if (!event.isTrusted) event.preventDefault(); }}>
          <input type="checkbox" ref={input => { checkbox = input; }} checked={include}
            disabled={locked} onClick={activate(toggle)}
            style={{ appearance: "auto", width: 17, height: 17, margin: 0, flex: "none", accentColor: "#106650" }} />
          {getMessage("callReportInclude", [assistant])}
        </label>
        <div style={{ margin: "8px 0 16px", fontSize: 13 }}>{getMessage("callReportPrivacy")}</div>
        {state === "failed" && <div role="alert">{getMessage("callReportFailed")}</div>}
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "end", gap: 10 }}>
          <button type="button" ref={button => { closeButton = button; }} style={button} onClick={activate(dispose)}>
            {getMessage(locked ? "callReportClose" : "callReportCancel")}
          </button>
          {state !== "failed" && (
            <button type="button" onClick={activate(submit)} disabled={locked}
              style={{ ...button, background: "#106650", borderColor: "#106650", color: "#fff" }}>
              {getMessage(locked ? "callReportSending" : "callReportSend")}
            </button>
          )}
        </div>
      </div>
    ));
    edits.takeRecords();
  }

  closePreview = dispose;
  dialog.addEventListener("cancel", dispose);
  dialog.addEventListener("close", dispose);
  window.addEventListener("pagehide", dispose);
  draw();
  edits.observe(dialog, { subtree: true, childList: true, attributes: true, characterData: true });
  removal.observe(body, { childList: true });
  removal.observe(document.documentElement, { childList: true });
  body.append(dialog);
  try {
    dialog.showModal();
  } catch {
    dispose();
    return dispose;
  }
  // showModal synchronously focuses a control. A host focus handler
  // can run then, so permit only the native change to the open attribute.
  const changes = edits.takeRecords();
  if (changes.length !== 1 || changes[0].target !== dialog || changes[0].attributeName !== "open") dispose();
  return dispose;
}
