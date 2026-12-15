/** A selection inside a single text run can be edited without serializing
 * the surrounding editor, its markup or its event handlers. */
export function captureTextRun(target: HTMLElement, initialText: string) {
  const doc = target.ownerDocument;
  const selection = doc.getSelection();
  if (!selection?.rangeCount) return;
  const range = selection.getRangeAt(0);
  const node = range.startContainer;
  if (node !== range.endContainer || node.nodeType !== Node.TEXT_NODE || !target.contains(node)) return;
  if (node.parentElement?.closest('[contenteditable="false"]')) return;

  // Range offsets are only comparable to the dictation buffer when both
  // views agree. For example, a <br> can contribute a newline to only one.
  if (target.textContent !== initialText) return;
  const prefix = doc.createRange();
  prefix.selectNodeContents(target);
  prefix.setEnd(node, range.startOffset);
  const start = prefix.toString().length;
  const end = start + range.endOffset - range.startOffset;
  const before = initialText.slice(0, start);
  const after = initialText.slice(end);
  const textNode = node as Text;
  let previous = initialText;
  let previousRun = textNode.data;
  let count = end - start;
  const offset = range.startOffset;
  let expectedStart = offset;
  let expectedEnd = range.endOffset;
  const connected = target.isConnected;

  return {
    start, end,
    replaceRun(text: string): boolean {
      // The host may have moved on to another draft while STT was pending.
      // Never fall back to replacing the entire editor for a stale selection.
      if ((connected && !target.isConnected) || !target.contains(textNode) || textNode.data !== previousRun || target.textContent !== previous ||
          textNode.parentElement?.closest('[contenteditable="false"]') ||
          !text.startsWith(before) || !text.endsWith(after)) return false;
      const replacement = text.slice(start, text.length - after.length);
      // Respect any newer keyboard selection, even in this same editor.
      const active = doc.getSelection();
      const current = active?.rangeCount ? active.getRangeAt(0) : undefined;
      const restore = target.contains(doc.activeElement) &&
        current?.startContainer === textNode && current.endContainer === textNode &&
        current.startOffset === expectedStart && current.endOffset === expectedEnd;
      textNode.replaceData(offset, count, replacement);
      count = replacement.length;
      previous = text;
      previousRun = textNode.data;
      expectedStart = expectedEnd = offset + count;
      if (restore) active?.collapse(textNode, expectedEnd);
      target.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
  };
}
