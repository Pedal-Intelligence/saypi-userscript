import { guestPromptSelector } from "./chatgpt/ComposerSelectors";

// ChatGPT uses its own textarea ID for input and form bindings. Keep the
// exact element without renaming it or following a replacement before
// bootstrap decorates the new field.
let guestPrompt: WeakRef<HTMLElement> | undefined;

export function markPrompt(element: HTMLElement): void {
  if (element.matches(guestPromptSelector)) {
    guestPrompt = new WeakRef(element);
  } else {
    guestPrompt = undefined;
    element.id = "saypi-prompt";
  }
}

export function getDecoratedPrompt(): HTMLElement | null {
  const guest = guestPrompt?.deref();
  return guest?.isConnected ? guest : document.getElementById("saypi-prompt");
}
