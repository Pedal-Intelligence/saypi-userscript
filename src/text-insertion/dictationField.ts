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

/** The host can lock a field between focus, recording and the last STT reply. */
export function canDictateInto(element: HTMLElement): boolean {
  if (inInertSection(element) || element.matches(':disabled, [readonly], [aria-readonly="true" i], [aria-disabled="true" i]')) {
    return false;
  }
  if (element instanceof HTMLInputElement) {
    return ["text", "email", "search", "url", "tel"].includes(element.type);
  }
  return element instanceof HTMLTextAreaElement || isEditingHost(element);
}

// Each top-level Quill block is a line. Keep the text nodes verbatim so
// offsets from Range.toString() also work for nonbreaking spaces.
export function readQuillText(element: HTMLElement): string {
  return Array.from(element.childNodes, block => block.textContent).join("\n");
}

/** The edit listener and speech composer need the same view of the draft. */
export function readDictationField(element?: HTMLElement): string {
  if (!element) return "";
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    return element.value;
  }
  if (!isEditingHost(element)) return "";
  if (isPlainTextHost(element) && !element.childElementCount) return element.textContent ?? "";

  if (element.classList.contains("ql-editor")) return readQuillText(element);

  // A pair of breaks after Enter includes one temporary placeholder.
  // Decode ampersands last so literal encoded text survives a round trip.
  return element.innerHTML
    .replace(/<br\s*\/?>\s*<br\s*\/?>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<div>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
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
