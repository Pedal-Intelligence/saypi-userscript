/**
 * Find the element AFTER which a below-composer SayPi notice should be inserted.
 *
 * Shared by AgentModeNoticeModule and CompatibilityNotificationUI, which both
 * previously carried a byte-identical copy of this logic. Prefers the universal
 * `#saypi-chat-ancestor`, then falls back to per-host composer selectors.
 * Returns null when nothing matches (callers handle their own fallback).
 */
export function findNoticeInjectionPoint(chatbotId: string): HTMLElement | null {
  // Primary approach: the universal chat ancestor if available.
  const chatAncestor = document.querySelector(
    "#saypi-chat-ancestor",
  ) as HTMLElement | null;
  if (chatAncestor) {
    return chatAncestor;
  }

  // Fall back to chatbot-specific selectors.
  switch (chatbotId) {
    case "chatgpt":
      return document.querySelector(
        'form[data-type="unified-composer"]',
      ) as HTMLElement | null;

    case "claude": {
      // Firefox may report unavailable playback before Say, Pi decorates
      // the editor. Claude's current fieldset no longer carries w-full.
      // Skip the hidden composer Claude pre-renders alongside the live one.
      const fieldset = 'fieldset:not(.opacity-0, [hidden], [aria-hidden="true"])';
      return (
        document.querySelector(`${fieldset} [data-testid="chat-input"]`)?.closest("fieldset") ??
        document.querySelector<HTMLElement>(`${fieldset}.w-full`)
      );
    }

    case "pi":
      return (
        (document.querySelector("#saypi-prompt-controls-container")
          ?.parentElement as HTMLElement | null) ||
        (document.querySelector(".saypi-prompt-container") as HTMLElement | null)
      );

    default:
      // Generic fallback - look for any prompt container.
      return (
        (document.querySelector("#saypi-prompt-controls-container")
          ?.parentElement as HTMLElement | null) ||
        (document.querySelector(".saypi-prompt-container") as HTMLElement | null) ||
        (document.querySelector(
          'form[data-type="unified-composer"]',
        ) as HTMLElement | null)
      );
  }
}
