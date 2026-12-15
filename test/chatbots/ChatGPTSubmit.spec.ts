// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import ChatGPTChatbot from "../../src/chatbots/ChatGPT";
import { findControlsContainerInComposer, getScopedSubmitSelector } from "../../src/chatbots/chatgpt/ComposerSelectors";

vi.mock("../../src/dom/MessageElements", () => ({
  AssistantResponse: class {}, MessageControls: class {}, UserMessage: class {},
}));
vi.mock("../../src/tts/VoiceMenu", () => ({ VoiceSelector: class {} }));
vi.mock("../../src/ImmersionService.js", () => ({ ImmersionService: class {} }));
vi.mock("../../src/StateMachineService.js", () => ({ default: {} }));
vi.mock("../../src/SubmitErrorHandler", () => ({ submitErrorHandler: { detectSubmitError: () => false } }));
vi.mock("../../src/buttons/CallButton", () => ({ initializeCallButton: vi.fn() }));
vi.mock("../../src/chatbots/ChatbotService", () => ({
  ChatbotService: { getChatbotSync: () => new ChatGPTChatbot() },
}));

let buttons: typeof import("../../src/ButtonModule").buttonModule;
beforeAll(async () => { buttons = (await import("../../src/ButtonModule")).buttonModule; });

const modern = 'data-chatgpt-composer data-thread-find-composer="true"';
const unified = 'data-type="unified-composer"';
const send = '<button type="submit" aria-label="Send"></button>';

// A fresh chat has Start Voice. After the first turn it has a disabled
// Send instead. Both can change into Stop while keeping the same node.
function setup(controls: string, attrs = modern, other = "") {
  document.body.innerHTML = `${other}
    <form ${attrs}><div data-composer-body>
      <button type="button" aria-label="Add files and more"></button>
      <div id="saypi-prompt" class="ProseMirror" contenteditable="true"><p>Try again</p></div>
      <div data-composer-trailing-controls="true">
        <button type="button" aria-label="Dictate"></button>${controls}
      </div>
    </div></form>`;
  const actions: string[] = [];
  document.body.onclick = e => {
    e.preventDefault();
    actions.push((e.target as HTMLElement).getAttribute("aria-label") || "unknown");
  };
  document.body.onkeydown = e => { actions.push(e.key); };
  return actions;
}

afterEach(() => {
  document.body.replaceChildren();
  document.body.onclick = document.body.onkeydown = null;
});

describe("ChatGPT voice submission (#771)", () => {
  it.each([
    [modern, send, "Send"],
    [modern + ' lang="es"', '<button type="submit" aria-label="Enviar"></button>', "Enviar"],
    [unified, '<button type="button" data-testid="send-button" aria-label="Senden"></button>', "Senden"],
    [unified, '<button type="button" title="Send message" aria-label="Send message"></button>', "Send message"],
    [unified, '<button type="button" aria-label="Send message"></button>', "Send message"],
  ])("clicks only the active composer’s send control in %s with %s", (attrs, control, label) => {
    const actions = setup(control, attrs, '<form data-type="unified-composer"><button type="submit" aria-label="Send feedback"></button></form>');
    buttons.simulateFormSubmit();
    expect(actions).toEqual([label]);
  });

  it.each([
    '<button type="submit" aria-label="Stop generating" data-testid="stop-button"></button>',
    '<button type="submit" aria-label="Stop" id="saypi-submitButton"></button>',
    '<button type="submit" aria-label="Send feedback"></button>',
    '<button type="button" aria-label="Start Voice" id="saypi-submitButton"></button>',
    '<button type="submit" aria-label="Send" disabled></button>',
    '<button type="submit" aria-label="Send" aria-disabled="true"></button>',
    '<button type="submit" aria-label="Send" form="other"></button>',
    `<fieldset disabled>${send}</fieldset>`,
    `<div aria-hidden="true">${send}</div>`,
    `<div hidden>${send}</div>`,
    `<div style="display:none">${send}</div>`,
    `<div inert>${send}</div>`,
    '<button type="submit" aria-label="Send report"></button>',
    '<button type="submit" aria-label="Save changes"></button>',
    '<button type="reset" aria-label="Send"></button>',
    '<button type="submit" data-testid="stop-button" aria-label="Send"></button>',
    '<button type="submit" aria-label="Send" style="pointer-events:none"></button>',
    send + send,
    "",
  ])("keeps the transcript without clicks or Enter for %s", control => {
    const actions = setup(control, modern, '<form id="other"><button aria-label="Send feedback"></button></form>');
    buttons.simulateFormSubmit();
    expect(actions).toEqual([]);
    expect(document.getElementById("saypi-prompt")?.textContent).toBe("Try again");
  });

  it.each(['type="button" aria-label="Send"', 'type="submit" title="Send"', 'type="submit" data-testid="send-button"'])(
    "ignores a second %s outside the modern trailing controls during generation", attrs => {
      const actions = setup('<button type="button" aria-label="Stop"></button>');
      document.querySelector("[data-composer-body]")!.insertAdjacentHTML("afterbegin", `<button ${attrs}></button>`);
      buttons.simulateFormSubmit();
      expect(actions).toEqual([]);
    },
  );

  it.each([modern, unified])("checks reused Send identifiers for a conflicting accessible name in %s", attrs => {
    for (const label of ["Open voice mode", "Arrêter"]) {
      const actions = setup(`<button type="submit" data-testid="send-button" aria-label="${label}"></button>`, attrs);
      buttons.simulateFormSubmit();
      expect(actions).toEqual([]);
    }
  });

  it("does not submit a hidden editor or act on missing editor markup", () => {
    const actions = setup(send);
    const prompt = document.getElementById("saypi-prompt")!;
    prompt.hidden = true;
    buttons.simulateFormSubmit();
    prompt.remove();
    buttons.simulateFormSubmit();
    expect(actions).toEqual([]);
  });

  it("does not reuse a decorated submit that has become Stop", () => {
    const actions = setup(send, unified);
    const button = document.querySelector<HTMLButtonElement>(getScopedSubmitSelector())!;
    button.id = "saypi-submitButton";
    button.type = "button";
    button.setAttribute("aria-label", "Stop");
    buttons.simulateFormSubmit();
    expect(actions).toEqual([]);
  });

  it("does not treat voice controls as Send or fall back to Enter", () => {
    const actions = setup('<div data-testid="composer-speech-button-container"><button type="button" aria-label="Start Voice"></button></div>', unified);
    expect(document.querySelector(getScopedSubmitSelector())).toBeNull();
    expect(new ChatGPTChatbot().simulateFormSubmit()).toBe(false);
    expect(actions).toEqual([]);
  });

  it("locates the modern voice controls beside Dictate rather than Add files", () => {
    setup(send);
    const controls = findControlsContainerInComposer(document.getElementById("saypi-prompt")!);
    expect(controls).toBe(document.querySelector("[data-composer-trailing-controls]"));
  });
});
