// Match candidates even while locked so a fieldset toggle can reconcile them.
export const dictationFieldSelector = [
  'input:not([type])', 'input[type="text"]', 'input[type="email"]',
  'input[type="search"]', 'input[type="url"]', 'input[type="tel"]',
  'textarea', '[contenteditable="true"]',
].join(", ");

/** The host can lock a field between focus, recording and the last STT reply. */
export function canDictateInto(element: HTMLElement): boolean {
  if (element.matches(':disabled, [readonly], [aria-readonly="true" i], [aria-disabled="true" i]')) {
    return false;
  }
  if (element instanceof HTMLInputElement) {
    return ["text", "email", "search", "url", "tel"].includes(element.type);
  }
  return element instanceof HTMLTextAreaElement || element.contentEditable === "true" ||
    element.matches('[contenteditable="true"]');
}
