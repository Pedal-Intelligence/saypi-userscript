// A field's own declaration beats any guess from its name.
const SENSITIVE_AUTOCOMPLETE = /(^|\s)(cc-[a-z-]+|one-time-code|(current|new)-password)(\s|$)/i;

// Names and ids stay in English whatever the page's language. "pin" is only
// trusted here: "Pin a note" is a perfectly good placeholder.
const SENSITIVE_NAME = /\b(pass ?word|pass ?wd|pwd|pass ?code|pass ?phrase|pin|otp|totp|mfa|2 ?fa|cvc|cvv|csc|iban|(card|cc) ?(number|num|no|cvc|cvv|code|expiry|exp)|(security|verification|auth|authentication|one ?time|sms|login) ?code|sort ?code|(account|routing) ?(number|num|no)|secret|api ?key|private ?key|seed ?phrase)\b/;
const SENSITIVE_LABEL = /\b(pass ?word|pass ?code|otp|cvc|cvv|iban|card number|(security|verification|authentication|one ?time) code|sort code)\b/;

// Code editors draw only the lines on screen, so neither their text nor their
// selection can be trusted. The same goes for a masked field.
const CODE_EDITORS = ".monaco-editor, .cm-editor, .CodeMirror, .ace_editor";

/** "cardNumber", "card-number" and "card[number]" all read as "card number". */
function readable(name: string | null): string {
  return (name ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .toLowerCase();
}

/**
 * Passwords, payment details, sign-in codes and code editors. Voice edit is
 * never offered in these and never reads them. Prefer refusing by mistake to
 * sending a secret to the server.
 */
export function isSensitiveField(field: Element | null | undefined): boolean {
  if (!field) return false;
  if (field.closest(CODE_EDITORS)) return true;
  if (SENSITIVE_AUTOCOMPLETE.test(field.getAttribute("autocomplete") ?? "")) return true;
  const masked = window.getComputedStyle(field).getPropertyValue("-webkit-text-security");
  if (masked && masked !== "none") return true;
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return false;

  if (field.type === "password") return true;
  // One box per digit.
  if (field.maxLength === 1) return true;
  return SENSITIVE_NAME.test(readable(field.name)) || SENSITIVE_NAME.test(readable(field.id)) ||
    SENSITIVE_LABEL.test(readable(field.getAttribute("aria-label"))) ||
    SENSITIVE_LABEL.test(readable(field.placeholder));
}
