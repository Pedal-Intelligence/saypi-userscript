import { watchCallRoute } from "../CallRoute";

// The submit handler and conversation machine use different chatbot
// instances. They must agree on which call owns this document.
let call: ReturnType<typeof watchCallRoute> | undefined;

export function startClaudeCall(pathname = window.location.pathname) {
  call?.abort();
  call = watchCallRoute(
    pathname,
    path => path.match(/^\/chat\/([^/]+)\/?$/)?.[1] ?? null,
    (editor, clicked, sent) => {
      if (!clicked || (clicked.matches('button[data-testid="chat-input-send"]:enabled') &&
        editor.closest("form")?.contains(clicked))) sent();
    },
  );
}

export function clearClaudeCall() {
  call?.abort();
  call = undefined;
}

export function trackClaudeSubmit(editor: HTMLElement) {
  return call?.trackSubmit(editor);
}

export function callLeftClaudeThread(): boolean {
  return call?.hasLeft() ?? false;
}
