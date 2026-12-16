import { watchCallRoute } from "../CallRoute";
import { getDecoratedPrompt } from "../PromptElement";

let call: ReturnType<typeof watchCallRoute> | undefined;

export function startPiCall() {
  call?.abort();
  call = watchCallRoute(
    window.location.pathname,
    path => path.match(/^\/talk\/([^/]+)\/?$/)?.[1] ?? null,
    (_editor, clicked, sent) => {
      if (!clicked || clicked.matches("#saypi-submitButton:enabled")) sent();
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
