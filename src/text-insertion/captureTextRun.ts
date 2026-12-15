import { readQuillText } from "./dictationField";

// A failed range check must not fall through to replacing the entire editor.
export const unsafeSelection = { start: 0, end: 0, replaceRun: () => false };
export const lockedWidgetSelector = '[contenteditable="false" i], [aria-readonly="true" i], [aria-disabled="true" i]';
const protectedElements = lockedWidgetSelector + ", input, textarea, select, button, iframe, svg, img, video, audio, object, canvas";
const inline = "a, abbr, b, bdi, bdo, code, del, em, font, i, ins, kbd, mark, s, small, span, strong, sub, sup, u";

// Only plain formatting participates in a drag into the next editor.
// A link or interactive widget must still trigger the outside-click guard.
export function formattingParent(target: HTMLElement): HTMLElement {
  let parent = target;
  while (parent.parentElement && parent.matches(`p, ${inline}`) &&
      !parent.matches(`a, [role], [tabindex], [contenteditable], ${lockedWidgetSelector}`)) {
    parent = parent.parentElement;
  }
  return parent;
}

function blankParagraphBreak(paragraph: Node | null): Element | null {
  if (paragraph?.nodeName !== "P" || paragraph.childNodes.length !== 1) return null;
  const child = paragraph.firstChild;
  return child instanceof Element && child.tagName === "BR" ? child : null;
}

// A DOM range counts text only. Quill also has a newline for each block
// before this one. Never replace a selection that spans two blocks.
function quillBlockIndex(target: HTMLElement, range: Range): number {
  const block = Array.from(target.childNodes).findIndex(node => node.contains(range.startContainer));
  return block >= 0 && target.childNodes[block].contains(range.endContainer) ? block : -1;
}

/** Replace inline text without serializing the surrounding editor or moving
 * focus away from a newer selection. Keep the first run's style across phrases. */
export function captureTextRun(target: HTMLElement, initialText: string) {
  const doc = target.ownerDocument;
  const selection = doc.getSelection();
  // Focusing the microphone can clear the browser selection. Only a
  // structurally blank editor has an unambiguous insertion point then.
  const quill = target.classList.contains("ql-editor");
  const onlyBreak = quill && target.childNodes.length === 1 ? blankParagraphBreak(target.firstChild) : null;
  let range: Range;
  if (onlyBreak) {
    range = doc.createRange();
    range.setStartBefore(onlyBreak);
    range.collapse(true);
  } else {
    if (!selection?.rangeCount) return;
    range = selection.getRangeAt(0).cloneRange();
  }
  // selectNodeContents(<strong>) and keyboard selection of its text
  // describe the same run with different DOM endpoints.
  const original = {
    start: range.startContainer, end: range.endContainer,
    from: range.startOffset, to: range.endOffset,
  };
  if (!range.collapsed && original.start === original.end && original.start instanceof Element &&
      original.start.matches(inline) && original.start.childNodes.length === 1 &&
      original.start.firstChild?.nodeType === Node.TEXT_NODE) {
    range.selectNodeContents(original.start.firstChild);
  }
  const first = range.startContainer;
  const last = range.endContainer;
  if (!target.contains(first) || !target.contains(last)) return;

  const blockIndex = quill ? quillBlockIndex(target, range) : 0;
  if (blockIndex < 0) return unsafeSelection;
  const placeholder = quill && range.collapsed ? blankParagraphBreak(first) : null;
  if (placeholder?.closest(protectedElements)) return unsafeSelection;
  const readText = () => quill ? readQuillText(target) : target.textContent;

  // A caret beside a chip can point at the editor itself. Do not insert
  // even an empty text node until a result actually arrives.
  const boundary = range.collapsed && first instanceof HTMLElement &&
    (!!placeholder || !!first.querySelector(lockedWidgetSelector));
  if (!boundary && (first.nodeType !== Node.TEXT_NODE || last.nodeType !== Node.TEXT_NODE)) return;
  if (readText() !== initialText) return range.collapsed ? undefined : unsafeSelection;

  const startOffset = range.startOffset;
  const endOffset = range.endOffset;
  const sibling = first.childNodes[startOffset] ?? null;
  const prefix = doc.createRange();
  prefix.selectNodeContents(target);
  prefix.setEnd(first, startOffset);
  const prefixText = prefix.toString();
  const start = prefixText.length + blockIndex;
  const end = start + range.toString().length;
  const before = initialText.slice(0, start);
  const after = initialText.slice(end);
  let textNode = boundary ? doc.createTextNode("") : first as Text;
  let offset = boundary ? 0 : startOffset;
  // ProseMirror may anchor the selection at the end of the preceding
  // unstyled text. Insert into the first character's run so the editor
  // does not move our text to a different node before the next phrase.
  if (first !== last && startOffset === textNode.length && start < end) {
    const walker = doc.createTreeWalker(target, window.NodeFilter.SHOW_TEXT);
    walker.currentNode = first;
    let selected = walker.nextNode();
    while (selected && !selected.textContent) selected = walker.nextNode();
    if (!selected || !range.intersectsNode(selected)) return unsafeSelection;
    textNode = selected as Text;
    offset = 0;
  }
  const connected = target.isConnected;
  let previous = initialText;
  let previousRun = textNode.data;
  let count = end - start;
  let pending = true;

  function canReplace(selection: Range) {
    const parent = first instanceof Element ? first : first.parentElement;
    if (parent?.closest(protectedElements) || last.parentElement?.closest(protectedElements)) return false;
    if (first === last) return true;
    // The common ancestor itself survives deleteContents. Everything we
    // cross below it must be inline formatting, never a block or widget.
    const container = selection.commonAncestorContainer as Element;
    for (const child of container.querySelectorAll(`:not(${inline}), ${lockedWidgetSelector}, [role], [contenteditable]`)) {
      if (selection.intersectsNode(child)) return false;
    }
    return true;
  }

  return {
    start, end,
    replaceRun(text: string): boolean {
      if ((connected && !target.isConnected) || readText() !== previous ||
          textNode.data !== previousRun || !text.startsWith(before) || !text.endsWith(after)) return false;
      const active = doc.getSelection();
      const current = active?.rangeCount ? active.getRangeAt(0) : undefined;
      const restore = target.contains(doc.activeElement) &&
        current?.startContainer === (pending ? original.start : textNode) &&
        current.endContainer === (pending ? original.end : textNode) &&
        current.startOffset === (pending ? original.from : offset + count) &&
        current.endOffset === (pending ? original.to : offset + count);

      if (pending) {
        if (!target.contains(first) || !target.contains(last) ||
            range.startContainer !== first || range.endContainer !== last ||
            range.startOffset !== startOffset || range.endOffset !== endOffset ||
            prefix.toString() !== prefixText || range.toString() !== initialText.slice(start, end) ||
            (quill && quillBlockIndex(target, range) !== blockIndex) ||
            !canReplace(range)) return false;
        if (boundary) {
          if ((first.childNodes[startOffset] ?? null) !== sibling) return false;
          if (placeholder) {
            if (blankParagraphBreak(first) !== placeholder || placeholder.closest(protectedElements)) return false;
            first.replaceChild(textNode, placeholder);
          } else {
            first.insertBefore(textNode, sibling);
          }
        } else if (first !== last) {
          if (textNode !== first) {
            if (!target.contains(textNode) || !range.intersectsNode(textNode)) return false;
            range.setStart(textNode, 0);
          }
          range.deleteContents();
          count = 0;
        }
        pending = false;
      } else if (!target.contains(textNode) || textNode.parentElement?.closest(protectedElements)) {
        return false;
      }

      const replacement = text.slice(start, text.length - after.length);
      textNode.replaceData(offset, count, replacement);
      count = replacement.length;
      previous = text;
      previousRun = textNode.data;
      if (restore) active?.collapse(textNode, offset + count);
      target.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
  };
}
