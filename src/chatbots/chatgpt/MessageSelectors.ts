/**
 * Assistant message content selectors observed across ChatGPT variants.
 * We keep this centralized and testable.
 */

// In Temporary Chat the prompt, tool output and final answer share one
// virtualised row. The assistant action bar is a sibling of the transcript.
export const conversationSelector = '[data-thread-find-target="conversation"]';
export const turnSelector = '[data-talvt-turn-state]';
export const answerBodySelector =
  '[data-turn-response="answer"] [data-chatgpt-assistant-response] [data-response-body]';

export function getAssistantContentSelector(): string {
  // Union of common content containers
  return [
    answerBodySelector,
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

