import { sendProblem } from "./feedback/client";
import { canReport } from "./feedback/availability";
import AudioModule from "./audio/AudioModule.js";
import EventBus from "./events/EventBus.js";
import { buttonModule } from "./ButtonModule.js";
import EventModule from "./events/EventModule.js";
import { ImmersionService } from "./ImmersionService.js";
import { submitErrorHandler } from "./SubmitErrorHandler";
import getMessage from "./i18n";
import { DOMObserver } from "./chatbots/bootstrap";
import { ChatbotService } from "./chatbots/ChatbotService";
import { logger } from "./LoggingModule";
import StateMachineService from "./StateMachineService";
import type { FocusHost } from "./focus/palette";
import { bindCallRecovery } from "./ui/CallRecovery";
import { bindCallCommands } from "./commands/callCommands";
import { bindForgottenCallGuard } from "./commands/forgottenCall";
import { isSafari } from "./UserAgentModule";
import { bindFocus } from "./focus/FocusView";
import { ThemeManager } from "./themes/ThemeManagerModule";

export class AIChatModule {
  private static instance: AIChatModule;
  private audioModule: AudioModule;
  private isLoaded = false;
  private releaseRecovery?: () => void;
  private releaseFocus?: () => void;
  private releaseGuard?: () => void;
  private releaseCommands?: () => void;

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
      const host = chatbot.getID();
      if (host === "pi" || host === "chatgpt" || host === "claude") {
        this.addVisualisations(host, chatbot.getName());
        this.addLockButtons();
        if (!isSafari()) {
          const enabled = (import.meta.env.CHROME || import.meta.env.EDGE) &&
            canReport(chrome.runtime.getURL(""), chrome.extension?.inIncognitoContext);
          this.releaseRecovery = bindCallRecovery(StateMachineService.conversationActor,
            enabled ? { host, send: sendProblem } : undefined);
          this.releaseGuard = bindForgottenCallGuard(StateMachineService.conversationActor);
        }
      }

      submitErrorHandler.initAudioOutputListener();
      submitErrorHandler.checkForRestorePoint();

      new ImmersionService(chatbot).initMode();
      this.audioModule.start();
      this.isLoaded = true;
    });

    // Initialize chat-specific modules
    EventModule.init();
    // Answer the worker from the start, so a page that is still settling in
    // isn't mistaken for one with nowhere to talk.
    if (!isSafari()) this.releaseCommands = bindCallCommands(StateMachineService.conversationActor);
    new DOMObserver(chatbot).observeDOM();
  }

  private addVisualisations(host: FocusHost, name: string): void {
    const panel = document.createElement("div");
    panel.id = "saypi-panel";
    document.body.appendChild(panel);

    // talk "button" is no longer a button, but a div
    const button = document.createElement("div");
    button.id = "saypi-talkButton";
    panel.appendChild(button);

    this.releaseFocus = bindFocus(button, {
      host, name,
      actor: StateMachineService.conversationActor,
      exit: () => ImmersionService.exitImmersiveMode(),
      unlock: () => StateMachineService.screenLockActor.send({ type: "unlock" }),
      createThemeButton: slot => ThemeManager.getInstance().createThemeToggleButton(slot),
    });
  }

  private addLockButtons(): void {
    var lockPanel = document.createElement("div");
    lockPanel.id = "saypi-lock-panel";
    lockPanel.classList.add("unlocked");
    document.body.classList.add("unlocked");

    document.body.appendChild(lockPanel);
    buttonModule.createLockButton(lockPanel);
    buttonModule.createUnlockButton(lockPanel);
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
    this.releaseRecovery?.();
    this.releaseFocus?.();
    this.releaseGuard?.();
    this.releaseCommands?.();
  }
}
