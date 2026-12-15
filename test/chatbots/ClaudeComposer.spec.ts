import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ClaudeChatbot } from "../../src/chatbots/Claude";

// Avoid initializing speech synthesis when testing only DOM lookup.
vi.mock("../../src/dom/MessageElements", () => ({
  AssistantResponse: class {}, MessageControls: class {}, UserMessage: class {},
}));
vi.mock("../../src/chatbots/ClaudeVoiceMenu", () => ({ ClaudeVoiceMenu: class {} }));

const current = readFileSync(new URL("../fixtures/claude-composer.html", import.meta.url), "utf8");

describe("Claude composer controls (#752)", () => {
  it.each(["chat-input-send", "chat-input-stop"])("uses the current fieldset during %s", action => {
    document.body.innerHTML = `
      <fieldset class="w-full opacity-0"><div enterkeyhint="enter"></div></fieldset>
      ${current.replace("chat-input-send", action)}`;
    const claude = new ClaudeChatbot();
    const editor = claude.getPromptInput(document.body);
    expect(editor).toBe(document.querySelector('[data-testid="chat-input"]'));
    const fieldset = claude.getPromptContainer(editor);
    expect(fieldset).toBe(editor.closest("fieldset"));
    const controls = claude.getPromptControlsContainer(fieldset);
    expect(controls).toBeTruthy();
    expect(fieldset.contains(controls)).toBe(true);
    expect(editor.contains(controls)).toBe(false);
    expect(claude.getPromptControlsContainer(fieldset)).toBe(controls);
    controls.id = "saypi-prompt-controls-container";
    expect(claude.getAudioControls(document.body)).toBe(controls);
    expect(fieldset.querySelector(claude.getPromptSubmitButtonSelector())).toBeNull();
  });

  it("keeps the previous Claude layout and ignores its hidden duplicate", () => {
    document.body.innerHTML = `
      <fieldset class="w-full opacity-0"><div enterkeyhint="enter"></div></fieldset>
      <fieldset class="w-full"><div enterkeyhint="enter"></div>
      <div class="flex gap-2 w-full items-center"></div></fieldset>`;
    const claude = new ClaudeChatbot();
    const editor = claude.getPromptInput(document.body);
    const fieldset = claude.getPromptContainer(editor);
    expect(fieldset).toBe(document.querySelector("fieldset:last-child"));
    expect(editor.closest("fieldset")).toBe(fieldset);
    expect(claude.getPromptControlsContainer(fieldset)).toBe(fieldset.lastElementChild);
  });
});
