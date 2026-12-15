/**
 * Assistant message content selectors observed across ChatGPT variants.
 * We keep this centralized and testable.
 */

// The signed-out feed also appears at desktop widths. Only its direct
// assistant rows carry a reply id. Sources and promotions sit outside the markdown.
const guestTranscript = '[data-web-mobile-conversation] [data-conversation-transcript]';
export const guestAnswer = `${guestTranscript} > li[data-message-role="assistant"][id]`;
const guestBody = '[data-assistant-markdown-root][data-assistant-markdown]';

// In Temporary Chat a single virtualised row contains both speakers and tool output.
const sharedBody = '[data-turn-response="answer"] [data-chatgpt-assistant-response] [data-response-body]';

export const conversationSelector = `[data-thread-find-target="conversation"], ${guestTranscript}`;
export const turnSelector = `:is([data-talvt-turn-state], ${guestAnswer})`;
// ChatGPT reuses its pending list item, but swaps both its ID and markdown.
// Opening the stream against the placeholder would lose the actual reply.
// Short answers sometimes skip the streaming marker entirely.
const guestReady = ':is([data-assistant-content-started], [data-message-complete=""])';
export const answerSelector =
  `[data-talvt-turn-state]:has(${sharedBody}), ${guestAnswer}${guestReady}:not([id^="pending-"]):has(${guestBody})`;

// Both layouts put controls and other non-answer text inside the row.
export function answerBody(row: Element): string {
  return row.matches(guestAnswer) ? guestBody : sharedBody;
}

export function getAssistantContentSelector(): string {
  // Union of common content containers
  return [
    sharedBody,
    `${guestAnswer} ${guestBody}`,
    '.markdown',
    '.prose',
    '[data-message-id]'
  ].join(', ');
}

export function getAssistantResponseSelectorScopedToThread(): string {
  // Prefer scoping to #thread to avoid accidental matches, but also expose global forms
  const base = getAssistantContentSelector();
  return ['#thread ' + base, base].join(', ');
}

export function findAssistantContent(root: ParentNode | Document = document): NodeListOf<HTMLElement> {
  const selector = getAssistantContentSelector();
  return root.querySelectorAll(selector) as NodeListOf<HTMLElement>;
}

