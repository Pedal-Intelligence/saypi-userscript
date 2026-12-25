// A field's own declaration beats any guess from its name.
const SENSITIVE_AUTOCOMPLETE = /(^|\s)(cc-[a-z-]+|one-time-code|(current|new)-password)(\s|$)/i;

// Run together with other words in names such as "newpassword" and
// "creditcardnumber", and never part of an ordinary one.
const SECRET = "pass ?word|pass ?wd|passcode|pass ?phrase|cvv|cvc|(credit|debit) ?card|card ?(number|num\\b|no\\b)";

// Names and ids stay in English whatever the page's language. "pin" is only
// trusted here: "Pin a note" is a perfectly good placeholder.
const SENSITIVE_NAME = new RegExp(`${SECRET}|\\b(pwd|pass ?code|pin|otp|totp|mfa|2 ?fa|csc|iban|(card|cc) ?(number|num|no|code|expiry|exp)|exp(iry|iration)? ?(date|month|year)|(security|verification|auth|authentication|one ?time|sms|login) ?code|sort ?code|(account|routing) ?(number|num|no)|secret|api ?key|private ?key|seed ?phrase)\\d*\\b`);
const SENSITIVE_LABEL = new RegExp(`${SECRET}|\\b(pass ?code|otp|iban|pin (code|number)|(your|enter|card) pin|(account|routing) number|(security|verification|authentication|one ?time) code|sort code)\\b|^pin$`);

// "Show password" turns it into an ordinary text field, with the password in it.
const shielded = new WeakSet<Element>();

// Code editors draw only the lines on screen, so neither their text nor their
// selection can be trusted. The same goes for a masked field.
const CODE_EDITORS = ".monaco-editor, .cm-editor, .CodeMirror, .ace_editor";

/** "cardNumber", "card-number" and "card[number]" all read as "card number". */
function readable(name: string | null): string {
  return (name ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();
}

/** The words the page shows for this field. */
function labels(field: HTMLInputElement | HTMLTextAreaElement): Array<string | null> {
  // A detached field's root is only an element.
  const root = field.getRootNode() as Partial<Document>;
  const named = (field.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean).map(id => root.getElementById?.(id));
  return [...Array.from(field.labels ?? []), ...named].map(label => {
    if (!label) return null;
    // A label can hold the field itself, with text in it.
    const words = label.cloneNode(true) as Element;
    words.querySelectorAll("textarea, select, script, style").forEach(element => element.remove());
    return words.textContent;
  }).concat(field.getAttribute("aria-label"), field.placeholder, field.title);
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
  if (masked && masked !== "none" || field instanceof HTMLInputElement && field.type === "password") shielded.add(field);
  if (shielded.has(field)) return true;
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return false;

  // One box per digit.
  if (field.maxLength === 1) return true;
  return [field.name, field.id].some(name => SENSITIVE_NAME.test(readable(name))) ||
    labels(field).some(label => SENSITIVE_LABEL.test(readable(label)));
}
