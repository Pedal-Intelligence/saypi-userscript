import AudioControlsModule from "./audio/AudioControlsModule";
import { UserPrompt } from "./chatbots/Chatbot";
import { PiAIChatbot } from "./chatbots/Pi";

interface RestorePoint {
  prompt: string;
  audioOutputEnabled: boolean;
  creationTime: string;
}

export default class SubmitErrorHandler {
  private restorePointKey: string;
  private audioOutputStatus: boolean = false;
  private audioControls: AudioControlsModule = new AudioControlsModule();

  constructor() {
    // Initialise properties if needed
    this.restorePointKey = "restorePoint";
  }

  initAudioOutputListener(): void {
    const audioOutputButton = document.getElementById(
      "saypi-audio-output-button"
    );
    if (audioOutputButton) {
      audioOutputButton.addEventListener(
        "click",
        this.handleAudioOutputClick.bind(this)
      );
    }
  }

  // Event handler
  private handleAudioOutputClick(): void {
    this.audioOutputStatus = !this.audioOutputStatus; // Toggle the state
  }

  // 1. Detect when a submit error occurs
  detectSubmitError(): boolean {
    const submitButton = document.getElementById(
      "saypi-submitButton"
    ) as HTMLButtonElement | null;
    const textarea = document.getElementById(
      "saypi-prompt"
    ) as HTMLTextAreaElement | null;
    if (submitButton && textarea) {
      if (submitButton.disabled && textarea.value?.length > 0) {
        console.warn("Submit error detected, but ignored.");
        //return true; // submit error handler disabled in v1.6.0 for evaluation purposes
      }
    }
    return false;
  }

  // 2. Create a "restore point" capturing application state
  createRestorePoint({ prompt, audioOutputEnabled }: Omit<RestorePoint, "creationTime">): void {
    const restorePoint: RestorePoint = {
      prompt,
      audioOutputEnabled,
      creationTime: new Date().toISOString(),
    };
    localStorage.setItem(this.restorePointKey, JSON.stringify(restorePoint));
  }

  // 3. Programmatically reload the page
  reloadPage(): void {
    window.location.reload();
  }

  handleSubmitError(): void {
    const textarea = document.getElementById(
      "saypi-prompt"
    ) as HTMLTextAreaElement | null;
    const prompt = textarea ? textarea.value : "";

    console.log("Creating restore point");
    this.createRestorePoint({
      prompt,
      audioOutputEnabled: this.audioOutputStatus,
    });
    console.log("Reloading page");
    this.reloadPage();
  }

  getPiPrompt(): UserPrompt {
    const promptElement = document.getElementById(
      "saypi-prompt"
    ) as HTMLTextAreaElement;
    // this error handler is specific to the Pi chatbot
    return new PiAIChatbot().getPrompt(promptElement);
  }

  // 4. On load, check for a restore point
  checkForRestorePoint(): void {
    const storedData = localStorage.getItem(this.restorePointKey);
    if (storedData) {
      const restorePoint: RestorePoint = JSON.parse(storedData);
      const currentTime = new Date();
      const restoreTime = new Date(restorePoint.creationTime);

      const timeDifference =
        (currentTime.getTime() - restoreTime.getTime()) / (1000 * 60); // in minutes

      if (timeDifference <= 5) {
        // A saved draft (including legacy audioInputEnabled) cannot authorize
        // a microphone restart. The user can pick up again with the handset.
        this.getPiPrompt().setFinal(restorePoint.prompt);
        this.audioControls.activateAudioOutput(restorePoint.audioOutputEnabled);
        // Delete the executed restore point
        localStorage.removeItem(this.restorePointKey);
      }
    }
  }
}

// Singleton
export const submitErrorHandler = new SubmitErrorHandler();
