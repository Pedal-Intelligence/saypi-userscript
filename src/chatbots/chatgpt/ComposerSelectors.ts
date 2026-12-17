/**
 * Lightweight, testable helpers for locating ChatGPT's unified composer parts.
 * These avoid importing heavy chatbot classes to keep tests simple and prevent cycles.
 */

const unified = 'form[data-type="unified-composer"]';
const current = 'form:is([data-chatgpt-composer], [data-thread-find-composer="true"])';
// ChatGPT uses its mobile composer on signed-out desktop too. Only this
// layout has a real textarea. Unified forms have a hydration fallback.
export const guestForm = 'form[data-mobile-composer][data-logged-out]';
export const guestPromptSelector = `${guestForm} textarea[data-mobile-composer-prompt][name="prompt"]`;
const guestSubmit = 'button[type="submit"][data-composer-submit]';
const composer = `${unified}, ${current}, ${guestForm}`;
export const trailingControlsSelector = '[data-composer-trailing-controls="true"]';

export function findComposerForm(searchRoot: Element | Document): HTMLFormElement | null {
  return (searchRoot instanceof Element && searchRoot.closest<HTMLFormElement>(composer))
    || searchRoot.querySelector<HTMLFormElement>(composer);
}

export function isEditableGuestPrompt(field: HTMLElement): field is HTMLTextAreaElement {
  return field instanceof HTMLTextAreaElement && field.matches(guestPromptSelector)
    && field.form === field.closest(guestForm) && field.form?.elements.namedItem("prompt") === field
    && !field.matches(":disabled, [readonly]") && available(field);
}

export function findPromptInputInComposer(searchRoot: Element | Document): HTMLElement | null {
  const composerForm = findComposerForm(searchRoot);
  const scopedRoot: Element | Document = (composerForm as Element) || searchRoot || document;

  if (composerForm?.matches(guestForm)) {
    const scope = searchRoot.contains(composerForm) ? searchRoot : composerForm;
    // Wait for the controls as well as the prompt. During hydration the
    // textarea can arrive first and its parent is not an action row.
    return Array.from(scope.querySelectorAll<HTMLElement>(guestPromptSelector))
      .find(field => isEditableGuestPrompt(field) && findControlsContainerInComposer(field)) ?? null;
  }

  let prompt = scopedRoot.querySelector?.(
    '#prompt-textarea.ProseMirror[contenteditable="true"]'
  ) as HTMLElement | null;
  if (!prompt) {
    prompt = scopedRoot.querySelector?.('.ProseMirror[contenteditable="true"]') as HTMLElement | null;
  }
  if (!prompt) {
    prompt = document.querySelector(
      '#prompt-textarea.ProseMirror[contenteditable="true"], form[data-type="unified-composer"] .ProseMirror[contenteditable="true"]'
    ) as HTMLElement | null;
  }
  return prompt;
}

export function findControlsContainerInComposer(searchRoot: Element | Document): HTMLElement | null {
  const composerForm = findComposerForm(searchRoot);
  const scopedRoot: Element | Document = (composerForm as Element) || searchRoot || document;
  if (composerForm?.matches(guestForm)) {
    // Dictation and Send have separate wrappers on this layout. Position the
    // call button in their common row, outside either hideable wrapper.
    const dictate = composerForm.querySelector("button[data-start-dictation]");
    const submit = composerForm.querySelector(guestSubmit);
    if (!dictate || !submit) return null;
    for (let row = dictate.parentElement; row && row !== composerForm; row = row.parentElement) {
      if (row.contains(submit)) return row;
    }
    return null;
  }
  const controls =
    scopedRoot.querySelector<HTMLElement>(trailingControlsSelector) ||
    (scopedRoot.querySelector?.('[grid-area="trailing"] .ms-auto') as HTMLElement | null) ||
    (scopedRoot.querySelector?.('[grid-area="trailing"]') as HTMLElement | null) ||
    (scopedRoot.querySelector?.('.ms-auto') as HTMLElement | null);

  if (controls) return controls;

  const anyButton = scopedRoot.querySelector?.('button') as HTMLElement | null;
  return anyButton?.parentElement || null;
}

// Temporary Chat has no test id. Only accept an exact Send label in its
// trailing submit slot. Unknown translations stay available for manual send.
const localizedSend = [
  "Enviar", "Envoyer", "Senden", "Invia", "Verzenden", "Wyślij", "Skicka",
  "Lähetä", "Gönder", "Odeslat", "Trimite", "Αποστολή", "Отправить", "Надіслати",
  "送信", "发送", "傳送", "보내기", "إرسال", "שליחה", "Gửi", "Kirim", "ส่ง", "भेजें",
];
const sendLabels = ["Send", "Send message", "Send prompt"];
const names = new Set([...localizedSend, ...sendLabels].map(name => name.toLowerCase()));

// Bootstrap uses this frequently to position the call button. Keep it
// small and never decorate the old speech container or Send feedback.
const sendSelector = [`${guestForm} ${guestSubmit}`, `${unified} button`, `${current} ${trailingControlsSelector} button[type="submit"]`].flatMap(button => [
  `${button}[data-testid="send-button"]`,
  ...sendLabels.flatMap(label => [
    `${button}:not([data-testid])[aria-label="${label}" i]`,
    `${button}:not([data-testid]):not([aria-label])[title="${label}" i]`,
  ]),
]).join(", ");

export function getScopedSubmitSelector(): string {
  return sendSelector;
}

function available(element: HTMLElement): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"]')) return false;
  if (element.checkVisibility) return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
  }
  return true;
}

function guestSendLabel(button: HTMLButtonElement): boolean {
  const label = (button.getAttribute("aria-label") || button.title || button.textContent || "").trim();
  return !!label && label === button.dataset.sendLabel && label !== button.dataset.stopLabel;
}

// In Focus the whole transcript arrives at once. The guest form may still
// be revealing Send when the input handler returns (#874). Wait only for
// that transition. Never retry a click, follow a replacement or wait out Stop.
export function guardGuestSend(
  field: HTMLTextAreaElement,
  pending: { signal: AbortSignal; cancel(): void; isCurrent(): boolean },
) {
  const form = field.form;
  const actions = form?.querySelectorAll<HTMLButtonElement>(guestSubmit);
  const button = actions?.length === 1 ? actions[0] : null;
  if (!form?.matches(guestForm) || !button || !guestSendLabel(button)) return () => {};

  // A native requestSubmit need not produce a click or an Enter key.
  form.addEventListener("submit", pending.cancel, { capture: true, signal: pending.signal });
  return async (send: () => void) => {
    const deadline = performance.now() + 300;
    do {
      if (!pending.isCurrent() || field.form !== form || button.form !== form ||
        form.querySelectorAll(guestSubmit).length !== 1 || !button.matches(guestSubmit) ||
        !guestSendLabel(button) || button.matches(":disabled")) return;
      // Click in this same task so a render cannot swap in another button.
      if (findSendButton(field) === button) return send();
      await new Promise(resolve => setTimeout(resolve, 16));
    } while (performance.now() < deadline);
  };
}

export function findSendButton(prompt: HTMLElement | null): HTMLButtonElement | null {
  const form = prompt?.closest<HTMLFormElement>(composer);
  if (!form || !prompt) return null;
  const isGuest = form.matches(guestForm);
  if (isGuest) {
    if (!isEditableGuestPrompt(prompt)) return null;
  } else if (!prompt.matches('.ProseMirror[contenteditable="true"]') || !available(prompt)) return null;

  // The newer form can have a separate Send action outside the trailing
  // controls. Older unified forms also used type=button for the real Send.
  const selector = isGuest ? guestSubmit : form.matches(current) ? `${trailingControlsSelector} button[type="submit"]` : "button";
  const candidates = Array.from(form.querySelectorAll<HTMLButtonElement>(selector))
    .filter(button => {
      if (button.form !== form || button.type === "reset" || button.matches(":disabled")) return false;
      if (button.hasAttribute("data-testid") && button.dataset.testid !== "send-button") return false;
      // The guest submit control doubles as Stop. Its data-visually-disabled
      // binding remains present when Send is live. Check the actual state.
      if (isGuest) {
        if (!guestSendLabel(button)) return false;
      } else {
        const label = (button.getAttribute("aria-label") || button.title || button.textContent || "").trim();
        if (label ? !names.has(label.toLowerCase()) : button.dataset.testid !== "send-button") return false;
      }
      return available(button) && getComputedStyle(button).pointerEvents !== "none";
    });
  return candidates.length === 1 ? candidates[0] : null;
}
