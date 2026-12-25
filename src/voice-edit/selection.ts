import { captureTextRun, lockedWidgetSelector } from "../text-insertion/captureTextRun";
import {
  canDictateInto, exceedsCharacterLimit, isVisiblyRendered, readDictationField,
} from "../text-insertion/dictationField";
import { TextInsertionManager } from "../text-insertion/TextInsertionManager";
import { MAX_EDIT_TEXT, type EditProblem } from "./contract";
import { isSensitiveField } from "./sensitiveField";

/**
 * Text the user selected, and the only way to change it.
 *
 * `replace` and `undo` write nothing unless the whole field still reads exactly
 * as it did before. They resolve false when they left it alone, or when the
 * editor didn't take the text, so the caller can offer a copy instead.
 */
export interface SelectedText {
  readonly field: HTMLElement;
  readonly text: string;
  /** Where to put the panel, in viewport coordinates. */
  readonly anchor: DOMRect;
  replace(text: string): Promise<boolean>;
  undo(): Promise<boolean>;
}

// Replacing these with words would lose them, and only some editors could undo it.
const notText = lockedWidgetSelector +
  ", img, picture, video, audio, canvas, object, embed, iframe, svg, math, table, td, th, hr, input, textarea, select, button";

// These act on events and redraw from their own copy of the text.
const EVENT_DRIVEN = "[data-lexical-editor], [data-slate-editor]";
// The browser's undo history doesn't match what these have drawn since, so
// using it would scramble the text. They may have a history of their own.
const OWN_HISTORY = `${EVENT_DRIVEN}, .ProseMirror, .public-DraftEditor-content, .ck-editor__editable`;

/** The element with the keyboard, looking inside web components. */
export function focusedElement(): Element | null {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return focused;
}

export function captureSelectedText(focused: Element | null = focusedElement()): SelectedText | EditProblem {
  if (focused?.localName === "iframe") return "unreachable";
  const field = focused instanceof HTMLElement ? editingField(focused) : undefined;
  if (isSensitiveField(field ?? focused)) return "sensitive";
  if (!field || !isEditable(field)) return "noSelection";

  const selected = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
    ? inControl(field) : inEditor(field);
  if (!selected?.text.trim()) return "noSelection";
  return selected.text.length > MAX_EDIT_TEXT ? "tooMuchText" : selected;
}

/** Focus can sit on something inside an editor, such as a link. */
function editingField(focused: HTMLElement): HTMLElement {
  if (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) return focused;
  let field = focused;
  while (field.isContentEditable && field.parentElement?.isContentEditable) field = field.parentElement;
  return field;
}

function isEditable(field: HTMLElement): boolean {
  return field.isConnected && canDictateInto(field) && isVisiblyRendered(field) && !isSensitiveField(field);
}

/** Frameworks may put their own value back after handling our input event. */
const settled = () => new Promise<void>(resolve => { setTimeout(resolve, 50); });

function inControl(field: HTMLInputElement | HTMLTextAreaElement): SelectedText | undefined {
  // Email fields have a selection but don't say where it is.
  const { value: original, selectionStart: start, selectionEnd: end } = field;
  if (start === null || end === null || start === end) return;
  let written: string | undefined;

  async function write(expected: string, value: string, caret: number): Promise<boolean> {
    if (!isEditable(field) || field.value !== expected || exceedsCharacterLimit(field, value)) return false;
    TextInsertionManager.getInstance().insertText(field, value, true, caret);
    await settled();
    return true;
  }

  return {
    field, text: original.slice(start, end), anchor: field.getBoundingClientRect(),
    async replace(text) {
      // A single line field would delete the breaks and run the words together.
      text = field instanceof HTMLInputElement ? text.replace(/\s*[\r\n]+\s*/g, " ") : text.replace(/\r\n?/g, "\n");
      const value = original.slice(0, start) + text + original.slice(end);
      if (!await write(original, value, start + text.length)) return false;
      // The page may tidy what it is given. It may also refuse it.
      written = field.value;
      return written !== original || value === original;
    },
    async undo() {
      if (written === undefined || !await write(written, original, end) || field.value !== original) return false;
      if (focusedElement() === field) field.setSelectionRange(start, end);
      return true;
    },
  };
}

/** Editors add and remove invisible characters, and lay out spaces and breaks as they like. */
const words = (text: string) => text.replace(/[\s\u200b\u2060\ufeff]+/g, "");

function inEditor(field: HTMLElement): SelectedText | undefined {
  // The document's selection cannot describe a range inside a web component.
  if (field.getRootNode() !== document) return;
  const selection = document.getSelection();
  if (!selection?.rangeCount) return;
  const range = selection.getRangeAt(0).cloneRange();
  if (range.collapsed || !range.intersectsNode(field)) return;

  const whole = document.createRange();
  whole.selectNodeContents(field);
  const shown = selection.toString();
  // A triple click can end at the very start of whatever follows the editor.
  if (!field.contains(range.startContainer)) range.setStart(whole.startContainer, whole.startOffset);
  if (!field.contains(range.endContainer)) range.setEnd(whole.endContainer, whole.endOffset);
  if (range.collapsed || words(range.toString()) !== words(shown)) return;

  const read = () => `${field.textContent}\n${readDictationField(field)}`;
  const original = read();
  const start = textLengthBefore(field, range);
  const end = start + range.toString().length;
  const before = field.textContent!.slice(0, start);
  const after = field.textContent!.slice(end);
  const selected = range.toString();
  let written: { state: string; end: number } | undefined;

  /** Put `text` in place of the characters between two offsets, through the editor. */
  async function write(target: Range, text: string): Promise<boolean> {
    const previous = focusedElement();
    if (previous !== field) field.focus({ preventScroll: true });
    if (focusedElement() !== field) return false;
    const live = document.getSelection()!;
    live.removeAllRanges();
    live.addRange(target);
    // Where paragraphs have a gap between them, an empty line would double it.
    if (hasParagraphGaps(field)) text = text.replace(/\n\n/g, "\n");
    if (field.matches(EVENT_DRIVEN)) {
      // They learn of a new selection from an event that arrives later.
      const state = read();
      await settled();
      if (read() !== state) return false;
      // Pasting makes paragraphs out of line breaks. Typing doesn't.
      ask(field, text ? "insertFromPaste" : "deleteContentBackward", text);
      await settled();
      if (text && read() === state && words(text) !== words(range.toString())) {
        TextInsertionManager.getInstance().getStrategyForTarget(field)?.insertText(field, text, false);
      }
    } else if (!type(text)) {
      const draft = readDictationField(field);
      const run = captureTextRun(field, draft);
      if (!run?.replaceRun(draft.slice(0, run.start) + text + draft.slice(run.end))) return false;
    }
    // The user may have moved on to another field while we worked.
    if (previous instanceof HTMLElement && previous !== field && previous !== document.body && previous.isConnected) {
      previous.focus({ preventScroll: true });
    }
    await settled();
    return true;
  }

  return {
    field, text: shown, anchor: range.getBoundingClientRect?.() ?? field.getBoundingClientRect(),
    async replace(text) {
      if (!isEditable(field) || read() !== original) return false;
      // An editor can redraw the same text in new elements at any time.
      const target = range.toString() === selected && field.contains(range.commonAncestorContainer)
        ? range : textRange(field, start, end);
      if (!target || holdsMoreThanText(field, target)) return false;
      text = text.replace(/\r\n?/g, "\n");
      if (!await write(target.cloneRange(), text)) return false;
      const now = field.textContent ?? "";
      const applied = words(now) === words(before + text + after);
      // Something landed, so Undo must know about it even if it isn't what we asked for.
      if (read() !== original) written = { state: read(), end: now.length - after.length };
      if (applied) return true;
      if (written) await this.undo();
      return false;
    },
    async undo() {
      if (!written || !isEditable(field) || read() !== written.state) return false;
      const restored = () => words(field.textContent ?? "") === words(before + selected + after);
      // A history also brings back bold text and links. Typing can't.
      if (ask(field, "historyUndo")) {
        await settled();
        if (restored()) return true;
        // That took back something else as well.
        if (read() !== written.state) ask(field, "historyRedo");
        await settled();
      } else if (!field.matches(OWN_HISTORY) && undoTyping(field, restored)) return true;
      if (read() !== written.state) return false;
      const target = textRange(field, start, written.end);
      return !!target && await write(target, shown) && restored();
    },
  };
}

/** Ask an editor to do something, as the browser would. True if it did it itself. */
function ask(field: HTMLElement, inputType: string, text?: string): boolean {
  let dataTransfer: DataTransfer | undefined;
  if (inputType === "insertFromPaste") {
    dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", text!);
  }
  return !field.dispatchEvent(new InputEvent("beforeinput", {
    bubbles: true, cancelable: true, composed: true, inputType, ...(dataTransfer ? { dataTransfer } : { data: text }),
  }));
}

function hasParagraphGaps(field: HTMLElement): boolean {
  const paragraph = field.querySelector("p");
  if (!paragraph) return false;
  const { marginTop, marginBottom } = window.getComputedStyle(paragraph);
  return parseFloat(marginTop) > 0 || parseFloat(marginBottom) > 0;
}

/** Type over the selection as the keyboard would. False if this page doesn't support it. */
function type(text: string): boolean {
  try {
    return !!document.execCommand?.(text ? "insertText" : "delete", false, text);
  } catch {
    return false;
  }
}

function undoTyping(field: HTMLElement, restored: () => boolean): boolean {
  if (focusedElement() !== field) return false;
  let steps = 0;
  try {
    // One edit can be recorded as a few steps, for example around a line break.
    while (steps < 3) {
      const previous = field.innerHTML;
      if (!document.execCommand("undo") || field.innerHTML === previous) break;
      steps++;
      if (restored()) return true;
    }
    // That undid something else, so put it back.
    while (steps-- > 0) document.execCommand("redo");
  } catch {
    // Not supported here.
  }
  return false;
}

function holdsMoreThanText(field: HTMLElement, range: Range): boolean {
  const container = range.commonAncestorContainer;
  const parent = container instanceof Element ? container : container.parentElement;
  const widget = parent?.closest(lockedWidgetSelector);
  if (widget && field.contains(widget)) return true;
  return Array.from(parent?.querySelectorAll(notText) ?? []).some(node => range.intersectsNode(node));
}

function textLengthBefore(field: HTMLElement, range: Range): number {
  const before = document.createRange();
  before.selectNodeContents(field);
  before.setEnd(range.startContainer, range.startOffset);
  return before.toString().length;
}

/** The characters from `start` to `end` of the field's `textContent`. */
function textRange(field: HTMLElement, start: number, end: number): Range | undefined {
  const range = document.createRange();
  const walker = document.createTreeWalker(field, window.NodeFilter.SHOW_TEXT);
  let position = 0;
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent!.length;
    if (!started && start < position + length) {
      range.setStart(node, start - position);
      started = true;
    }
    if (started && end <= position + length) {
      range.setEnd(node, end - position);
      return range;
    }
    position += length;
  }
  return undefined;
}

