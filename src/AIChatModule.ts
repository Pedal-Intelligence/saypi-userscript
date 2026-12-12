import AudioModule from "./audio/AudioModule.js";
import EventBus from "./events/EventBus.js";
import { buttonModule } from "./ButtonModule.js";
import EventModule from "./events/EventModule.js";
import { ImmersionService } from "./ImmersionService.js";
import { submitErrorHandler } from "./SubmitErrorHandler";
import getMessage from "./i18n";
import { DOMObserver } from "./chatbots/bootstrap";
import { addChild } from "./dom/DOMModule";
import { ChatbotService } from "./chatbots/ChatbotService";
import { logger } from "./LoggingModule";
import StateMachineService from "./StateMachineService";
import { bindPiFocus } from "./focus/FocusView";
import { ThemeManager } from "./themes/ThemeManagerModule";

export class AIChatModule {
  private static instance: AIChatModule;
  private audioModule: AudioModule;
  private isLoaded = false;
  private releaseFocus?: () => void;

  private constructor() {
    this.audioModule = AudioModule.getInstance();
  }

  public static getInstance(): AIChatModule {
    if (!AIChatModule.instance) {
      AIChatModule.instance = new AIChatModule();
    }
    return AIChatModule.instance;
  }

  public async initialize(): Promise<void> {
    logger.debug("Initializing chat mode");
    
    const chatbot = await ChatbotService.getChatbot();

    // Setup content loaded event handler
    EventBus.on("saypi:ui:content-loaded", () => {
      if (this.isLoaded) {
        return;
      }
      // arguably these two functions are part of the content loading phase,
      // but they need to be called after other content has been loaded
      const pi = chatbot.getID() === "pi";
      this.addVisualisations(pi);
      const controlPanel = document.querySelector("#saypi-control-panel-main");
      const lockPosition = 4; // position of the lock buttons - just before the div.grow separator
      this.addLockButtons(pi ? null : controlPanel, lockPosition);

      submitErrorHandler.initAudioOutputListener();
      submitErrorHandler.checkForRestorePoint();

      new ImmersionService(chatbot).initMode();
      this.audioModule.start();
      this.isLoaded = true;
    });

    // Initialize chat-specific modules
    EventModule.init();
    new DOMObserver(chatbot).observeDOM();
  }

  private addVisualisations(pi: boolean): void {
    const panel = document.createElement("div");
    panel.id = "saypi-panel";
    document.body.appendChild(panel);

    // talk "button" is no longer a button, but a div
    const button = document.createElement("div");
    button.id = "saypi-talkButton";
    panel.appendChild(button);

    if (pi) {
      this.releaseFocus = bindPiFocus(button, {
        actor: StateMachineService.conversationActor,
        exit: () => ImmersionService.exitImmersiveMode(),
        createThemeButton: slot => ThemeManager.getInstance().createThemeToggleButton(slot),
      });
      return;
    }

    const classNames =
      "relative flex mt-1 mb-1 rounded-full px-2 py-3 text-center bg-cream-550 hover:bg-cream-650 hover:text-brand-green-700 text-muted";
    button.classList.add(...classNames.split(" "));

    buttonModule.addTalkIcon(button);
  }

  private addLockButtons(container: Element | null, position = 0): void {
    // Create a containing div
    var lockPanel = document.createElement("div");
    lockPanel.id = "saypi-lock-panel";
    lockPanel.classList.add("unlocked");
    document.body.classList.add("unlocked");

    if (container) {
      addChild(container, lockPanel, position);
    } else {
      document.body.appendChild(lockPanel);
    }

    const buttonContainer = lockPanel;
    buttonModule.createLockButton(buttonContainer);
    buttonModule.createUnlockButton(buttonContainer);
    var touchAbsorber = document.createElement("div");
    touchAbsorber.id = "saypi-touch-absorber";
    lockPanel.appendChild(touchAbsorber);

    var lockedText = document.createElement("p");
    lockedText.id = "saypi-locked-text";
    lockedText.innerText = getMessage("lockedScreen");
    lockPanel.appendChild(lockedText);
    var unlockInstruction = document.createElement("span");
    unlockInstruction.id = "saypi-unlock-instruction";
    unlockInstruction.classList.add("subtext");
    unlockInstruction.innerText = getMessage("unlockInstruction");
    lockedText.appendChild(unlockInstruction);
  }

  public destroy(): void {
    this.releaseFocus?.();
  }
}
