import { lockedWidgetSelector } from "../text-insertion/captureTextRun";
import { isDictationOverlay } from "./dictationOverlay";

const interactive = "a, button, input, textarea, select, [role=button], [tabindex]";
const obstacle = `${interactive}, ${lockedWidgetSelector}, img, video, canvas, svg, iframe`;

// A hit test on an editor returns the paragraph even over its letters. Measure
// text runs separately so a full-width paragraph doesn't consume its whitespace.
// Only the focused editor is measured, on a content or layout change.
function clearRows(editor: HTMLElement, rect: DOMRectReadOnly, left: number, size: number) {
  const radius = size / 2;
  const middle = rect.top + rect.height / 2;
  const inset = Math.min(4, rect.height / 2 - radius);
  const rows = new Set([middle, rect.bottom - radius - inset, rect.top + radius + inset]);
  for (let offset = size; offset + radius < rect.height / 2; offset += size) {
    rows.add(middle + offset);
    rows.add(middle - offset);
  }

  const range = document.createRange();
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!(node instanceof Element)) return NodeFilter.FILTER_ACCEPT;
      if (node.matches(".saypi-dictation-button") || isDictationOverlay(node)) return NodeFilter.FILTER_REJECT;
      if (node.matches(obstacle)) return NodeFilter.FILTER_ACCEPT;
      const box = node.getBoundingClientRect();
      if (box.height && (box.bottom < rect.top || box.top > rect.bottom)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  for (let node = walker.nextNode(); node && rows.size; node = walker.nextNode()) {
    if (node instanceof Element) range.selectNode(node);
    else range.selectNodeContents(node);
    for (const box of range.getClientRects()) {
      if (box.right <= left - 2 || box.left >= left + size + 2) continue;
      for (const y of rows) {
        if (box.top < y + radius + 2 && box.bottom > y - radius - 2) rows.delete(y);
      }
    }
  }
  return rows;
}

export function editorMicPosition(
  editor: HTMLElement, rect: DOMRectReadOnly, left: number, size: number,
  hitAt: (x: number, y: number) => Element | undefined,
): { left: number; y: number; marginClear?: () => boolean } | undefined {
  for (const y of clearRows(editor, rect, left, size)) {
    const hit = hitAt(left + size / 2, y);
    if (hit && editor.contains(hit) && !hit.closest("button, a, [role=button]")) return { left, y };
  }

  // Dense prose can fill every row. Use a vacant margin beside the editor
  // only if the entire button fits there, away from neighbouring controls.
  const y = rect.top + rect.height / 2;
  const bounds = editor.getBoundingClientRect();
  const margins = [
    { left: bounds.right + 4, y },
    { left: bounds.left - size - 4, y },
    { left, y: bounds.bottom + size / 2 + 4 },
    { left, y: bounds.top - size / 2 - 4 },
  ];
  const offsets = [1, size / 2, size - 1];
  for (const slot of margins) {
    const top = slot.y - size / 2;
    if (slot.left < 0 || slot.left + size > document.documentElement.clientWidth ||
        top < 0 || top + size > window.innerHeight) continue;
    const marginClear = () => {
      // A label written directly into the wrapper hits the wrapper itself.
      // Check those text runs once per wrapper, even during activation.
      const checked = new Set<Element>();
      for (const dx of offsets) for (const dy of offsets) {
        const hit = hitAt(slot.left + dx, top + dy);
        if (!hit?.contains(editor) || hit.closest(interactive)) return false;
        if (checked.has(hit)) continue;
        checked.add(hit);
        for (const child of hit.childNodes) {
          if (!(child instanceof Text) || !child.data.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(child);
          for (const box of range.getClientRects()) {
            if (box.left < slot.left + size && box.right > slot.left &&
                box.top < top + size && box.bottom > top) return false;
          }
        }
      }
      return true;
    };
    if (marginClear()) return { ...slot, marginClear };
  }
  return undefined;
}
