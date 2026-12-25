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

// These answer to keys rather than to a `historyUndo` event.
const KEY_HISTORY = ".public-DraftEditor-content, .ck-editor__editable";
// These act on events and redraw from their own copy of the text. The browser's
// typing command never reaches it, or makes Draft.js lose paragraphs or crash.
const EVENT_DRIVEN = `[data-lexical-editor], [data-slate-editor], ${KEY_HISTORY}`;
// The browser's undo history doesn't match what these have drawn since, so
// using it would scramble the text. They may have a history of their own.
const OWN_HISTORY = `${EVENT_DRIVEN}, .ProseMirror`;

/** The element with the keyboard, looking inside web components. */
export function focusedElement(): Element | null {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return focused;
}

/** Pages inside the page. Nothing we do reaches into them, and their events don't reach us. */
export const isFrame = (element: Element | null) => !!element?.matches("iframe, frame, object, embed");

export function captureSelectedText(focused: Element | null = focusedElement()): SelectedText | EditProblem {
  if (isFrame(focused)) return "unreachable";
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

/** Nothing to change, such as "Fix grammar" on correct text. Writing it anyway could lose links and bold. */
export function sameText(one: string, other: string): boolean {
  const plain = (text: string) => text.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").trim();
  return plain(one) === plain(other);
}

function inControl(field: HTMLInputElement | HTMLTextAreaElement): SelectedText | undefined {
  // Email fields have a selection but don't say where it is.
  const { value: original, selectionStart: start, selectionEnd: end } = field;
  if (start === null || end === null || start === end) return;
  const selected = original.slice(start, end);
  let written: { value: string; end: number } | undefined;
  let unchanged = false;

  /** Put `text` in place of the characters from `start` to `to`. */
  async function write(expected: string, to: number, text: string, value: string): Promise<boolean> {
    if (!isEditable(field) || field.value !== expected || exceedsCharacterLimit(field, value)) return false;
    let typed = false;
    if (focusedElement() === field) {
      // Typing keeps the browser's own undo, which outlives our panel.
      field.setSelectionRange(start, to);
      typed = type(text);
    }
    if (!typed) TextInsertionManager.getInstance().insertText(field, value, true, start! + text.length);
    await settled();
    return true;
  }

  return {
    field, text: selected, anchor: field.getBoundingClientRect(),
    async replace(text) {
      // A single line field would delete the breaks and run the words together.
      text = field instanceof HTMLInputElement ? text.replace(/\s*[\r\n]+\s*/g, " ") : text.replace(/\r\n?/g, "\n");
      if (field.value !== original) return false;
      if (sameText(text, selected)) return unchanged = true;
      const value = original.slice(0, start) + text + original.slice(end);
      if (!await write(original, end, text, value)) return false;
      // The page may tidy what it is given. It may also refuse it.
      written = { value: field.value, end: start + text.length };
      return field.value !== original;
    },
    async undo() {
      if (unchanged) return true;
      if (!written) return false;
      // If the page tidied our text, we can't say where it ends.
      const exact = written.value === original.slice(0, start) + written.value.slice(start, written.end) + original.slice(end);
      const done = exact ? await write(written.value, written.end, selected, original)
        : field.value === written.value && isEditable(field) && await restoreAll();
      if (!done || field.value !== original) return false;
      if (focusedElement() === field) field.setSelectionRange(start, end);
      return true;
    },
  };

  async function restoreAll(): Promise<boolean> {
    TextInsertionManager.getInstance().insertText(field, original, true, end!);
    await settled();
    return true;
  }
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
  let written: { state: string; html: string; end: number } | undefined;
  let unchanged = false;

  /**
   * Put `text` in place of the characters in `target`, through the editor.
   * Call with the keyboard held.
   */
  async function write(target: Range, text: string): Promise<boolean> {
    const giveBack = takeKeyboard(field);
    if (!giveBack) return false;
    const already = isSelected(target);
    if (!already) select(target);
    // Where paragraphs have a gap between them, an empty line would double it.
    // CKEditor makes a paragraph only of an empty line.
    if (hasParagraphGaps(field) && !field.matches(".ck-editor__editable")) text = text.replace(/\n\n/g, "\n");
    let done: boolean;
    if (field.matches(EVENT_DRIVEN)) {
      const state = read();
      document.dispatchEvent(new Event("selectionchange"));
      // Some learn of a new selection a little later.
      if (!already) await settled();
      if (focusedElement() !== field || !isSelected(target) || read() !== state) {
        giveBack();
        return false;
      }
      done = text ? paste(field, text) || ask(field, "insertFromPaste", text) || ask(field, "insertText", text)
        : ask(field, "deleteContentBackward");
    } else {
      done = type(text);
      if (!done) {
        const draft = readDictationField(field);
        const run = captureTextRun(field, draft);
        done = !!run?.replaceRun(draft.slice(0, run.start) + text + draft.slice(run.end));
      }
    }
    giveBack(done);
    await settled();
    return done;
  }

  async function replace(text: string): Promise<boolean> {
    if (!isEditable(field) || read() !== original) return false;
    if (sameText(text, shown)) return unchanged = true;
    // Never take the keyboard from someone who is using it somewhere else.
    if (!isKeyboardFree(field)) return false;
    // An editor can redraw the same text in new elements at any time.
    const target = range.toString() === selected && field.contains(range.commonAncestorContainer)
      ? range : textRange(field, start, end);
    if (!target || holdsMoreThanText(field, target)) return false;
    text = text.replace(/\r\n?/g, "\n");
    const html = field.innerHTML;
    if (!await write(target.cloneRange(), text)) return false;
    const now = field.textContent ?? "";
    const landed = read() !== original;
    // Even if the words are the same, their formatting may be gone.
    if (landed || field.innerHTML !== html) written = { state: read(), html: field.innerHTML, end: now.length - after.length };
    if (landed && words(now) === words(before + text + after)) return true;
    // It isn't what we asked for, so take it back.
    await undo();
    return false;
  }

  async function undo(): Promise<boolean> {
    if (unchanged) return true;
    if (!written || !isEditable(field) || read() !== written.state) return false;
    const { state, html } = written;
    const restored = () => field.innerHTML !== html && words(field.textContent ?? "") === words(before + selected + after);
    // A history also brings back bold text and links. Typing can't.
    if (await undoInHistory(field, restored)) return true;
    if (!field.matches(OWN_HISTORY) && await undoTyping(field, restored)) return true;
    if (read() !== state) return false;
    const target = textRange(field, start, written.end);
    return !!target && await write(target, shown) && restored();
  }

  return {
    field, text: shown, anchor: range.getBoundingClientRect?.() ?? field.getBoundingClientRect(),
    replace: text => withKeyboardHeld(() => replace(text)),
    undo: () => withKeyboardHeld(undo),
  };
}

const isPanel = (element: Element | null) => !!element?.closest(".saypi-voice-edit");

/** Whether key presses go to this field, to our panel or to nothing in particular. */
function isKeyboardFree(field: HTMLElement): boolean {
  const focused = focusedElement();
  return !focused || focused === document.body || focused === document.documentElement ||
    field.contains(focused) || isPanel(focused);
}

function select(range: Range): void {
  const live = document.getSelection()!;
  live.removeAllRanges();
  live.addRange(range);
}

function isSelected({ startContainer, startOffset, endContainer, endOffset }: Range): boolean {
  const live = document.getSelection();
  if (!live?.rangeCount) return false;
  const range = live.getRangeAt(0);
  return range.startContainer === startContainer && range.startOffset === startOffset &&
    range.endContainer === endContainer && range.endOffset === endOffset;
}

/**
 * Focus the field. Returns how to put focus and selection back where they were,
 * or nothing if the field can't be focused. After a successful edit someone
 * who was in the field, or nowhere, carries on after the new text.
 */
function takeKeyboard(field: HTMLElement): ((edited?: boolean) => void) | undefined {
  const previous = focusedElement();
  const live = document.getSelection();
  const selection = live?.rangeCount ? live.getRangeAt(0).cloneRange() : undefined;
  const nowhere = !(previous instanceof HTMLElement) || previous === document.body;
  let returned = false;
  const giveBack = (edited = false) => {
    if (returned) return;
    returned = true;
    if (edited && (nowhere || previous === field)) return;
    if (nowhere) {
      // Selecting something in an editor also gives it the keyboard.
      live?.removeAllRanges();
      return field.blur();
    }
    // Before focusing, which puts the caret at the start of an editor that has none.
    if (selection && (!edited || previous.contains(selection.startContainer))) select(selection);
    if (previous !== field && previous.isConnected) previous.focus({ preventScroll: true });
  };
  if (previous !== field) field.focus({ preventScroll: true });
  if (focusedElement() === field) return giveBack;
  giveBack();
}

/**
 * Do something in the editor that takes a moment. A key pressed meanwhile is
 * dropped, because it could replace the text we have selected, or be undone
 * together with it.
 */
async function withKeyboardHeld<T>(act: () => Promise<T>): Promise<T> {
  const drop = (event: Event) => {
    // Our own events are not trusted, and must get through.
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const events = ["keydown", "paste", "cut", "drop"];
  for (const type of events) window.addEventListener(type, drop, true);
  try {
    return await act();
  } finally {
    for (const type of events) window.removeEventListener(type, drop, true);
  }
}

/** Paste as the keyboard would. It makes paragraphs out of line breaks, which typing doesn't. */
function paste(field: HTMLElement, text: string): boolean {
  if (typeof ClipboardEvent === "undefined") return false;
  const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, composed: true, clipboardData: clipboard(text) });
  // Some browsers don't let us fill it in.
  return event.clipboardData?.getData("text/plain") === text && !field.dispatchEvent(event);
}

function clipboard(text: string): DataTransfer {
  const data = new DataTransfer();
  data.setData("text/plain", text);
  return data;
}

/** One step back or forward in the editor's own history. False if it has none we can reach. */
function history(field: HTMLElement, back: boolean): boolean {
  if (ask(field, back ? "historyUndo" : "historyRedo")) return true;
  if (!field.matches(KEY_HISTORY)) return false;
  const mac = /mac/i.test(navigator.platform);
  return !field.dispatchEvent(new window.KeyboardEvent("keydown", {
    bubbles: true, cancelable: true, composed: true, key: "z", code: "KeyZ", keyCode: 90,
    ctrlKey: !mac, metaKey: mac, shiftKey: !back,
  }));
}

async function undoInHistory(field: HTMLElement, restored: () => boolean): Promise<boolean> {
  let steps = 0;
  // Turning **this** into bold as we typed it, for example, was a step of its own.
  while (steps < 3) {
    const previous = field.innerHTML;
    if (!history(field, true)) break;
    await settled();
    if (restored()) return true;
    if (field.innerHTML === previous) break;
    steps++;
  }
  // That took back something else, so put it back.
  while (steps-- > 0) {
    history(field, false);
    await settled();
  }
  return false;
}

/** Ask an editor to do something, as the browser would. True if it did it itself. */
function ask(field: HTMLElement, inputType: string, text?: string): boolean {
  return !field.dispatchEvent(new InputEvent("beforeinput", {
    bubbles: true, cancelable: true, composed: true, inputType,
    ...(inputType === "insertFromPaste" ? { dataTransfer: clipboard(text!) } : { data: text }),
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

async function undoTyping(field: HTMLElement, restored: () => boolean): Promise<boolean> {
  if (focusedElement() !== field) return false;
  let steps = 0;
  try {
    // One edit can be recorded as a few steps, for example around a line break.
    while (steps < 3) {
      const previous = field.innerHTML;
      if (!document.execCommand("undo") || field.innerHTML === previous) break;
      steps++;
      if (!restored()) continue;
      // An editor we don't know may put its own copy back.
      await settled();
      return restored();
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

