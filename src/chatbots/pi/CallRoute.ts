import { watchCallRoute } from "../CallRoute";
import { getDecoratedPrompt } from "../PromptElement";

export const piSendSelector = "#saypi-prompt-controls-container button.rounded-full.transition-colors.duration-300";

let call: ReturnType<typeof watchCallRoute> | undefined;

export function startPiCall() {
  call?.abort();
  call = watchCallRoute(
    window.location.pathname,
    path => path.match(/^\/talk\/([^/]+)\/?$/)?.[1] ?? null,
    (editor, clicked, sent) => {
      // Pi can mount Send after decorating the rest of the controls.
      if (!clicked || (clicked.matches(":enabled:not(#saypi-callButton)") &&
          editor.closest("#saypi-prompt-controls-container")?.contains(clicked) &&
          clicked.matches(`#saypi-submitButton, ${piSendSelector}`))) sent();
    },
  );
}

export function clearPiCall() {
  call?.abort();
  call = undefined;
}

// Pi accepts either a click on its Send button or an Enter key on the textarea.
// Only a real submission can claim a new thread URL for a call started at /talk.
export function trackPiSubmit() {
  const prompt = getDecoratedPrompt();
  if (prompt instanceof HTMLTextAreaElement && prompt.value.trim()) return call?.trackSubmit(prompt);
}

export function callLeftPiThread(): boolean {
  return call?.hasLeft() ?? false;
}
