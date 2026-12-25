import type { TargetedMouseEvent } from "preact";
import getMessage from "../i18n";
import { MAX_EDIT_TEXT, QUICK_EDITS, type EditProblem, type QuickEdit } from "./contract";

export type PanelView =
  | { kind: "starting" | "listening" | "hearing" | "working" | "done" | "undone" | "unchanged" | "copying" | "copied" }
  | { kind: "leftAlone"; offer: "result" | "original"; copyFailed: boolean }
  /** `canRetry` is false when there is nothing to edit yet. */
  | { kind: "problem"; problem: EditProblem; canRetry: boolean };

export interface PanelActions {
  quickEdit(edit: QuickEdit): void;
  retry(): void;
  undo(): void;
  copy(): void;
  close(): void;
}

const quickEdits = Object.keys(QUICK_EDITS) as QuickEdit[];
const quickEditLabel = (edit: QuickEdit) =>
  edit === "shorter" ? getMessage("voiceEditShorter")
  : edit === "friendlier" ? getMessage("voiceEditFriendlier")
  : getMessage("voiceEditGrammar");

function problemMessage(problem: EditProblem): string {
  switch (problem) {
    case "noSelection": return getMessage("voiceEditNoSelection");
    case "tooMuchText": return getMessage("voiceEditTooMuchText", MAX_EDIT_TEXT.toLocaleString());
    case "sensitive": return getMessage("voiceEditSensitive");
    case "unreachable": return getMessage("voiceEditUnreachable");
    case "chatBusy": return getMessage("voiceEditChatBusy");
    case "noMicrophone": return getMessage("voiceEditNoMicrophone");
    case "noSpeech": return getMessage("voiceEditNoSpeech");
    case "longInstruction": return getMessage("voiceEditLongInstruction");
    case "limit": return getMessage("voiceEditLimit");
    default: return getMessage("voiceEditFailed");
  }
}

function status(view: PanelView): string {
  switch (view.kind) {
    case "starting": return getMessage("voiceEditStarting");
    case "listening":
    case "hearing": return getMessage("voiceEditListening");
    case "working": return getMessage("voiceEditWorking");
    case "done": return getMessage("voiceEditDone");
    case "undone": return getMessage("voiceEditUndone");
    case "unchanged": return getMessage("voiceEditUnchanged");
    case "copied": return getMessage("copiedButtonTitle");
    case "copying": return getMessage("voiceEditCopy");
    case "leftAlone":
      return view.copyFailed ? getMessage("dictationCopyFailed")
        : getMessage(view.offer === "result" ? "voiceEditNotReplaced" : "voiceEditNotUndone");
    case "problem": return problemMessage(view.problem);
  }
}

function PanelButton({ label, primary, press }: { label: string; primary?: boolean; press: () => void }) {
  return (
    <button
      type="button"
      class={primary ? "saypi-voice-edit-primary" : undefined}
      // Keep the page's focus and selection where they are.
      onMouseDown={event => event.preventDefault()}
      onClick={(event: TargetedMouseEvent<HTMLButtonElement>) => {
        // The page can find these buttons, but only the user may press them.
        if (event.isTrusted && event.button === 0) press();
      }}
    >
      {label}
    </button>
  );
}

/**
 * The user's text, instruction and result are never rendered: this is the
 * page's own DOM, and its scripts can read it.
 */
export function VoiceEditPanel({ view, actions }: { view: PanelView; actions: PanelActions }) {
  const { kind } = view;
  const open = kind === "starting" || kind === "listening" || kind === "hearing";
  const retry = kind === "problem" && view.canRetry;
  const urgent = kind === "problem" || kind === "leftAlone";
  return (
    <>
      <div class="saypi-voice-edit-title">
        <span class={`saypi-voice-edit-dot saypi-voice-edit-dot-${open ? kind : kind === "working" ? "working" : "off"}`} aria-hidden="true" />
        {getMessage("voiceEditTitle")}
      </div>
      <div key={urgent ? "alert" : "status"} class="saypi-voice-edit-status" role={urgent ? "alert" : "status"} aria-atomic="true">
        {status(view)}
      </div>
      {(open || retry) && (
        <div class="saypi-voice-edit-actions" role="group" aria-label={getMessage("voiceEditQuick")}>
          {quickEdits.map(edit =>
            <PanelButton key={edit} label={quickEditLabel(edit)} press={() => actions.quickEdit(edit)} />)}
        </div>
      )}
      {kind !== "undone" && kind !== "unchanged" && kind !== "copied" && (
        <div class="saypi-voice-edit-actions">
          {retry && <PanelButton key="retry" primary label={getMessage("voiceEditRetry")} press={actions.retry} />}
          {kind === "done" && <PanelButton key="undo" primary label={getMessage("voiceEditUndo")} press={actions.undo} />}
          {kind === "leftAlone" && <PanelButton key="copy" primary label={getMessage("voiceEditCopy")} press={actions.copy} />}
          <PanelButton key="close"
            label={getMessage(open || kind === "working" ? "voiceEditCancel" : "dismissNotice")} press={actions.close} />
        </div>
      )}
    </>
  );
}
