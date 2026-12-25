/**
 * Fields whose text we never compare, however it got there. When in doubt,
 * answer yes: the cost is only a missed suggestion.
 */
const PRIVATE_AUTOCOMPLETE = /(^|\s)(cc-[a-z-]+|one-time-code|current-password|new-password|username|bday(-\w+)?|transaction-amount|tel(-\w+)*|email|url)(\s|$)/i;

// Matched against names and labels after splitting camelCase and separators.
const PRIVATE_NAME = new RegExp(
  "\\b(" + [
    "pass ?(word|code|phrase|wd)", "passwd", "pwd", "pin( ?(code|number))?", "otp", "totp", "mfa", "2 ?fa",
    "one ?time", "verification", "security (code|answer|question)", "auth(entication)? code", "secret", "token", "api ?key",
    "seed phrase", "recovery (code|phrase|key)", "private key",
    "(credit|debit|payment|bank) card", "card ?(number|no|num|holder|code)", "name on card", "cc ?(num|number|name|exp|csc|cvc|cvv)",
    "cvv2?", "cvc2?", "csc", "expir(y|ation)", "iban", "bic", "swift code", "sort code", "routing number", "account ?(number|no|num)",
    "payment", "billing", "ssn", "social security", "national insurance", "tax id", "passport", "licen[cs]e number",
    // The commonest labels elsewhere: de, fr, es, it, pt, nl, pl, sv, da.
    "passwort", "kennwort", "mot de passe", "contrase\\S+a", "clave", "senha", "wachtwoord", "has[lł]o",
    "l[oö]senord", "adgangskode", "kreditkarte", "karten ?nummer", "carte bancaire", "num[eé]ro de carte",
    "tarjeta", "cart[aã]o", "carta di credito", "kortnummer",
  ].join("|") + ")(?![\\p{L}\\p{N}])", "iu");

const PRIVATE_IN_FORM =
  'input[type="password"], [autocomplete*="cc-"], [autocomplete*="one-time-code"], [autocomplete*="password"]';

function words(value: string): string {
  return value.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/[_\-[\].:]+/g, " ");
}

function labelText(field: HTMLElement): string[] {
  const root = field.getRootNode() as Document | ShadowRoot;
  const byId = (id: string) => (id && "getElementById" in root ? root.getElementById(id)?.textContent : "") ?? "";
  const labels = "labels" in field ? [...((field as HTMLInputElement).labels ?? [])] : [];
  return [
    ...labels.map(label => label.textContent ?? ""),
    ...(field.getAttribute("aria-labelledby") ?? "").split(/\s+/).map(byId),
  ].map(text => text.slice(0, 200));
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

  const names = ["name", "id", "aria-label", "placeholder", "title", "data-testid"]
    .map(attribute => field.getAttribute(attribute) ?? "");
  if ([...names, ...labelText(field)].some(text => PRIVATE_NAME.test(words(text)))) return true;

  // Stay out of sign-in and checkout forms altogether.
  const form = (field as HTMLInputElement).form ?? field.closest("form");
  return !!form?.querySelector(PRIVATE_IN_FORM);
}
