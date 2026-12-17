// Only explicit editing hosts should get buttons. Inherited editable
// descendants share their host's button.
const editingHosts = '[contenteditable="true" i], [contenteditable=""], [contenteditable="plaintext-only" i]';

export function isPlainTextHost(element: HTMLElement): boolean {
  return element.contentEditable === "plaintext-only" || element.matches('[contenteditable="plaintext-only" i]');
}

export function isEditingHost(element: HTMLElement): boolean {
  return element.contentEditable === "true" || element.contentEditable === "plaintext-only" ||
    element.matches(editingHosts);
}

// Match candidates even while locked so a fieldset toggle can reconcile them.
export const dictationFieldSelector = [
  'input:not([type])', 'input[type="text"]', 'input[type="email"]',
  'input[type="search"]', 'input[type="url"]', 'input[type="tel"]',
  'textarea', editingHosts,
].join(", ");

// A modal or a form transition can make the entire section inert, including
// fields inside its web components. closest() stops at each shadow boundary.
function inInertSection(element: Element): boolean {
  if (element.closest("[inert]")) return true;
  const root = element.getRootNode();
  return root instanceof window.ShadowRoot && inInertSection(root.host);
}

// Only query layout for a current control or pending write, never when
// discovering all the editable fields on a page.
export function isVisiblyRendered(element: HTMLElement): boolean {
  return element.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false;
}

/** The host can lock a field between focus, recording and the last STT reply. */
export function canDictateInto(element: HTMLElement): boolean {
  if (inInertSection(element) || element.matches(':disabled, [readonly], [aria-readonly="true" i], [aria-disabled="true" i]')) {
    return false;
  }
  // A single digit belongs to the keyboard, including when a form
  // automatically advances from another field during dictation.
  if ((element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) &&
      element.maxLength === 1) return false;
  if (element instanceof HTMLInputElement) {
    return element.size !== 1 && ["text", "email", "search", "url", "tel"].includes(element.type);
  }
  return element instanceof HTMLTextAreaElement || isEditingHost(element);
}

// Native value setters bypass maxlength. Measure the complete replacement in
// UTF-16 code units, after the same newline normalization as the field.
export function exceedsCharacterLimit(field: HTMLElement, value: string): boolean {
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return false;
  const limit = field.maxLength;
  if (limit < 0 || value.length <= limit) return false;
  if (field instanceof HTMLTextAreaElement) return value.replace(/\r\n/g, "\n").length > limit;

  // Single-line inputs strip line breaks. Email and URL inputs also sanitize
  // whitespace. Let the browser apply these rules without touching the draft.
  const probe = field.ownerDocument.createElement("input");
  probe.type = field.type;
  probe.multiple = field.multiple;
  probe.value = value;
  return probe.value.length > limit;
}

function isParagraph(node: Node): boolean {
  return node.nodeName === "P" || node.nodeName === "DIV";
}

export function blankParagraphBreak(paragraph: Node | null): Element | null {
  if (!paragraph || !isParagraph(paragraph) || paragraph.childNodes.length !== 1) return null;
  const child = paragraph.firstChild;
  return child instanceof Element && child.tagName === "BR" ? child : null;
}

// A DOM Range counts only text nodes. The composer also needs line boundaries
// for spacing. Read the draft and the range's start in the same coordinates.
export function readFormattedDraft(target: HTMLElement, range?: Range) {
  const quill = target.classList.contains("ql-editor");
  let text = "";
  let start: number | undefined;
  function visit(parent: Node) {
    const atBoundary = parent === range?.startContainer;
    const next = atBoundary ? parent.childNodes[range.startOffset] : null;
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child === next) start = text.length;
      // Quill treats each top-level child as a line. Elsewhere a lone BR
      // in a blank paragraph is a placeholder for the first character.
      const prev = child.previousSibling;
      if (prev && (quill ? parent === target : isParagraph(prev) || isParagraph(child))) text += "\n";
      if (child.nodeType === Node.TEXT_NODE) {
        if (child === range?.startContainer) start = text.length + range.startOffset;
        text += child.textContent;
      } else if (child.nodeName === "BR") {
        if (!quill && !blankParagraphBreak(parent)) text += "\n";
      } else {
        visit(child);
      }
    }
    if (atBoundary && !next) start = text.length;
  }
  visit(target);
  return { text, start };
}

/** The edit listener and speech composer need the same view of the draft. */
export function readDictationField(element?: HTMLElement): string {
  if (!element) return "";
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    return element.value;
  }
  if (!isEditingHost(element)) return "";
  if (isPlainTextHost(element) && !element.childElementCount) return element.textContent ?? "";

  // Keep each break in the same coordinates as the browser selection,
  // even when a delayed reply arrives after focus moves to another field.
  const { text } = readFormattedDraft(element);
  return element.classList.contains("ql-editor") || element.querySelector(":not(br)")
    ? text
    : text.replace(/\u00a0/g, " ");
}

// With no selection, a flat editor's paired BRs represent Enter placeholders.
// Resolve those pairs once, before a write can turn them into text or vice versa.
export function draftForAppend(element: HTMLElement, draft: string): string {
  if (!draft.includes("\n\n") || !element.childElementCount || element.querySelector(":not(br)")) return draft;
  let text = "";
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (child.nodeName === "BR") {
      text += "\n";
      if (child.nextSibling?.nodeName === "BR") child = child.nextSibling;
    } else if (child.nodeType === Node.TEXT_NODE) {
      text += child.textContent;
    }
  }
  return text.replace(/\u00a0/g, " ");
}

/** Only rich markup can have indentation that is not part of the draft. */
export function readInitialDraft(element: HTMLElement): string {
  const text = readDictationField(element);
  // Slate keeps its empty-state hint inside the editor until the first input.
  if (element.matches('[data-slate-editor="true"]')) {
    const hint = element.querySelector("[data-slate-placeholder]");
    if (hint && text.replace(/\uFEFF/g, "").trim() === hint.textContent?.trim()) return "";
  }
  if (text.trim() || !isEditingHost(element) || isPlainTextHost(element) || element.classList.contains("ql-editor")) return text;
  return /<br|<div|&nbsp;/i.test(element.innerHTML) ? text : "";
}
