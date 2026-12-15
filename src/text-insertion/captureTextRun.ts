import { quillPlaceholder } from "./dictationField";

// A failed range check must not fall through to replacing the entire editor.
export const unsafeSelection = { start: 0, end: 0, replaceRun: () => false };
export const lockedWidgetSelector = '[contenteditable="false" i], [aria-readonly="true" i], [aria-disabled="true" i]';
const protectedElements = lockedWidgetSelector + ", input, textarea, select, button, iframe, svg, img, video, audio, object, canvas";
const inline = "a, abbr, b, bdi, bdo, code, del, em, font, i, ins, kbd, mark, s, small, span, strong, sub, sup, u";

/** Replace inline text without serializing the surrounding editor or moving
 * focus away from a newer selection. Keep the first run's style across phrases. */
export function captureTextRun(target: HTMLElement, initialText: string) {
  const doc = target.ownerDocument;
  const selection = doc.getSelection();
  // Focusing the microphone can clear the browser selection. Only a
  // structurally blank editor has an unambiguous insertion point then.
  const placeholder = !initialText ? quillPlaceholder(target) : null;
  let range: Range;
  if (placeholder) {
    range = doc.createRange();
    range.setStartBefore(placeholder);
    range.collapse(true);
  } else {
    if (!selection?.rangeCount) return;
    range = selection.getRangeAt(0).cloneRange();
  }
  const first = range.startContainer;
  const last = range.endContainer;
  if (!target.contains(first) || !target.contains(last)) return;

  // A caret beside a chip can point at the editor itself. Do not insert
  // even an empty text node until a result actually arrives.
  const boundary = range.collapsed && first instanceof HTMLElement &&
    (!!placeholder || !!first.querySelector(lockedWidgetSelector));
  if (!boundary && (first.nodeType !== Node.TEXT_NODE || last.nodeType !== Node.TEXT_NODE)) return;
  if (target.textContent !== initialText) return range.collapsed ? undefined : unsafeSelection;

  const startOffset = range.startOffset;
  const endOffset = range.endOffset;
  const sibling = first.childNodes[startOffset] ?? null;
  const prefix = doc.createRange();
  prefix.selectNodeContents(target);
  prefix.setEnd(first, startOffset);
  const start = prefix.toString().length;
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
      if ((connected && !target.isConnected) || target.textContent !== previous ||
          textNode.data !== previousRun || !text.startsWith(before) || !text.endsWith(after)) return false;
      const active = doc.getSelection();
      const current = active?.rangeCount ? active.getRangeAt(0) : undefined;
      const restore = target.contains(doc.activeElement) &&
        current?.startContainer === (pending ? first : textNode) &&
        current.endContainer === (pending ? last : textNode) &&
        current.startOffset === (pending ? startOffset : offset + count) &&
        current.endOffset === (pending ? endOffset : offset + count);

      if (pending) {
        if (!target.contains(first) || !target.contains(last) ||
            range.startContainer !== first || range.endContainer !== last ||
            range.startOffset !== startOffset || range.endOffset !== endOffset ||
            prefix.toString() !== before || range.toString() !== initialText.slice(start, end) ||
            !canReplace(range)) return false;
        if (boundary) {
          if ((first.childNodes[startOffset] ?? null) !== sibling) return false;
          if (placeholder) {
            if (quillPlaceholder(target) !== placeholder) return false;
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
