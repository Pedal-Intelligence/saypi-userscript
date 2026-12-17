import { readProseMirrorDraft } from "../ProseMirrorDraft";
import { isEditableGuestPrompt } from "./ComposerSelectors";

// Temporary chats can share the same pathname as a regular new chat.
export function chatGPTRoute(): string {
  return window.location.pathname + window.location.search;
}

export function readChatGPTDraft(editor: HTMLElement): string | null {
  if (editor instanceof HTMLTextAreaElement) return isEditableGuestPrompt(editor) ? editor.value : null;
  return editor.matches('[contenteditable="true"]') ? readProseMirrorDraft(editor) : null;
}
