export function canEditProseMirror(editor: HTMLElement): boolean {
  return editor.matches('[contenteditable="true"], [contenteditable=""]') &&
    !editor.closest('[readonly], fieldset:disabled, [aria-readonly="true"], [hidden], [inert], [aria-disabled="true"], [aria-hidden="true"]');
}

export function readProseMirrorDraft(editor: HTMLElement): string | null {
  return canEditProseMirror(editor) ? readPlainDraft(editor) : null;
}

// ProseMirror represents an empty paragraph with a layout break and may
// preserve a trailing space with NBSP. Never treat a mention, attachment or
// formatted text as our plain transcript, even if textContent matches (#770).
export function readPlainDraft(editor: HTMLElement): string | null {
  if (editor.querySelector(':not(p, br), [contenteditable="false"]')) return null;
  const lines = editor.querySelector("p") ? Array.from(editor.childNodes) : [editor];
  if (lines.some(node => node !== editor && node.nodeName !== "P")) return null;
  const text = lines.map(line => {
    if (line.childNodes.length === 1 && line.firstChild?.nodeName === "BR") return "";
    return Array.from(line.childNodes, child => child.nodeName === "BR" ? "\n" : child.textContent).join("");
  }).join("\n");
  return text.replace(/\u00a0/g, " ");
}
