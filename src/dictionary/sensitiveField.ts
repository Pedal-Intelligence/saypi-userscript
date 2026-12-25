import { isPrivateWording, words } from "./privateWording";

/**
 * Fields whose text we never compare, however it got there. When in doubt,
 * answer yes: the cost is only a missed suggestion.
 */
const PRIVATE_AUTOCOMPLETE = /(^|\s)(cc-[a-z-]+|one-time-code|current-password|new-password|username|bday(-\w+)?|transaction-amount|tel(-\w+)*|email|url)(\s|$)/i;

// Matched against the words of a one-line box's names and labels.
const FOR_WRITING = new RegExp("(^|[^\\p{L}\\p{N}])(" + [
  "search", "query", "q", "subject", "title", "headline", "heading", "topic", "message", "comment", "reply", "chat", "prompt",
  "ask", "question", "notes?", "description", "summary", "caption", "post", "tasks?", "to ?do",
].join("|") + ")(?![\\p{L}\\p{N}])", "iu");

const PRIVATE_IN_FORM =
  'input[type="password"], [autocomplete*="cc-"], [autocomplete*="one-time-code"], [autocomplete*="password"]';
// Hidden inputs are left out: every comment form has a `csrf_token`.
const VISIBLE_IN_FORM = 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select';
const MAX_NEIGHBOURS = 100;

function labelText(field: HTMLElement): string[] {
  const root = field.getRootNode() as Document | ShadowRoot;
  const byId = (id: string) => (id && "getElementById" in root ? root.getElementById(id)?.textContent : "") ?? "";
  const labels = "labels" in field ? [...((field as HTMLInputElement).labels ?? [])] : [];
  return [
    ...labels.map(label => label.textContent ?? ""),
    ...(field.getAttribute("aria-labelledby") ?? "").split(/\s+/).map(byId),
  ].map(text => text.slice(0, 200));
}

/** Everything the page calls this field. */
function namesOf(field: HTMLElement): string[] {
  return [
    ...["name", "id", "aria-label", "placeholder", "title", "data-testid"]
      .map(attribute => field.getAttribute(attribute) ?? ""),
    ...labelText(field),
  ];
}

export function isSensitiveField(field: HTMLElement): boolean {
  if (field instanceof window.HTMLInputElement) {
    // Email, phone and web addresses are not words either.
    if (!["text", "search"].includes(field.type)) return true;
    if (/numeric|decimal|tel|email|url/i.test(field.getAttribute("inputmode") ?? "")) return true;
    if (field.maxLength > 0 && field.maxLength <= 8) return true;
  }
  if (PRIVATE_AUTOCOMPLETE.test(field.getAttribute("autocomplete") ?? "")) return true;
  // Sites mask a plain text field to dodge password managers.
  const style = field.ownerDocument.defaultView?.getComputedStyle(field) as
    (CSSStyleDeclaration & { webkitTextSecurity?: string }) | undefined;
  if (style?.webkitTextSecurity && style.webkitTextSecurity !== "none") return true;

  const names = namesOf(field);
  if (names.some(isPrivateWording)) return true;
  // Most one-line boxes ask for personal details, and a page can say which in
  // text that nothing links to the box. Only use those clearly for writing.
  if (field instanceof window.HTMLInputElement && field.type !== "search" &&
    field.getAttribute("role") !== "searchbox" && !names.some(name => FOR_WRITING.test(words(name)))) return true;

  // Stay out of sign-in and checkout forms altogether.
  const form = (field as HTMLInputElement).form ?? field.closest("form") ??
    field.closest('fieldset, dialog, [role="dialog"], [role="form"]');
  if (!form) return false;
  return !!form.querySelector(PRIVATE_IN_FORM) ||
    [...form.querySelectorAll<HTMLElement>(VISIBLE_IN_FORM)].slice(0, MAX_NEIGHBOURS)
      .some(other => other !== field && namesOf(other).some(isPrivateWording));
}
