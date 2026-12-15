/**
 * Lightweight, testable helpers for locating ChatGPT's unified composer parts.
 * These avoid importing heavy chatbot classes to keep tests simple and prevent cycles.
 */

const composer = 'form:is([data-type="unified-composer"], [data-chatgpt-composer], [data-thread-find-composer="true"])';
const trailing = '[data-composer-trailing-controls="true"]';

export function findComposerForm(searchRoot: Element | Document): HTMLFormElement | null {
  return (searchRoot instanceof Element && searchRoot.closest<HTMLFormElement>(composer))
    || searchRoot.querySelector<HTMLFormElement>(composer);
}

export function findPromptInputInComposer(searchRoot: Element | Document): HTMLElement | null {
  const composerForm = findComposerForm(searchRoot);
  const scopedRoot: Element | Document = (composerForm as Element) || searchRoot || document;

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
  const controls =
    scopedRoot.querySelector<HTMLElement>(trailing) ||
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
// Bootstrap uses this frequently to position the call button. Keep it
// small and never decorate the old speech container or Send feedback.
const sendSelector = [
  `${composer} button[data-testid="send-button"]`,
  ...sendLabels.flatMap(label => [
    `${composer} button:not([data-testid])[aria-label="${label}" i]`,
    `${composer} button:not([data-testid]):not([aria-label])[title="${label}" i]`,
  ]),
].join(", ");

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

export function findSendButton(prompt: HTMLElement | null): HTMLButtonElement | null {
  const form = prompt?.closest<HTMLFormElement>(composer);
  if (!form || !prompt?.matches('.ProseMirror[contenteditable="true"]') || !available(prompt)) return null;

  const localized = `${trailing} button[type="submit"]:not([data-testid])`;
  const candidates = Array.from(form.querySelectorAll<HTMLButtonElement>(`${sendSelector}, ${localized}`))
    .filter(button => {
      if (button.form !== form || button.type === "reset" || button.matches(":disabled")) return false;
      if (!available(button) || getComputedStyle(button).pointerEvents === "none") return false;
      const label = button.getAttribute("aria-label") || button.title || button.textContent || "";
      if (button.dataset.testid === "send-button") {
        return !/^(?:stop|start voice|dictate|send feedback)\b/i.test(label.trim());
      }
      return [...sendLabels, ...localizedSend].some(name => name.toLowerCase() === label.trim().toLowerCase());
    });
  return candidates.length === 1 ? candidates[0] : null;
}
