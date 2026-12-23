import EventBus from "./EventBus.js";
import StateMachineService from "../StateMachineService.js";
import { TextualNotificationsModule } from "../NotificationsModule.ts";

const PROMPT_READY = "saypi:promptReady";
const CALL_READY = "saypi:callReady";
const CALL_FAILED = "saypi:callFailed";
const USER_SPEAKING = "saypi:userSpeaking";
const USER_STOPPED_SPEAKING = "saypi:userStoppedSpeaking";
const USER_FINISHED_SPEAKING = "saypi:userFinishedSpeaking";
const PI_THINKING = "saypi:piThinking";
const PI_WRITING = "saypi:piWriting";
const PI_STOPPED_WRITING = "saypi:piStoppedWriting";
const PI_SPEAKING = "saypi:piSpeaking";
const PI_STOPPED_SPEAKING = "saypi:piStoppedSpeaking";
const PI_FINISHED_SPEAKING = "saypi:piFinishedSpeaking";
const VISIBLE = "saypi:visible";
const AUDIO_DEVICE_CONNECTED = "saypi:audio:connected";
const AUDIO_DEVICE_RECONNECT = "saypi:audio:reconnect";
const END_CALL = "saypi:hangup";
const SESSION_ASSIGNED = "saypi:session:assigned";
const UI_SHOW_NOTIFICATION = "saypi:ui:show-notification";
const USER_PREFERENCE_CHANGED = "saypi:userPreferenceChanged";

/**
 * The EventModule translates events sent on the EventBus to StateMachine events,
 * coordinating interactions between loosely-coupled modules.
 */
export default class EventModule {
  static init() {
    // All the event listeners can be added here
    this.registerConversationEvents(StateMachineService.conversationActor);
    this.registerSessionEvents(StateMachineService.analyticsMachineActor);
    this.registerNotifications();
    // Any other initializations...
  }

  static cleanup() {
    // Remove event listeners if needed, or any other cleanup operations
    window.removeEventListener(
      "saypi:transcribed",
      this.handleTranscriptionResponse
    );
  }

  static registerConversationEvents(actor) {
    EventBus.on("saypi:ui:content-loaded", () => {
      actor.send({ type: PROMPT_READY });
    });
    EventBus.on(USER_SPEAKING, () => {
      actor.send({ type: USER_SPEAKING });
    });

    [
      USER_STOPPED_SPEAKING,
      USER_FINISHED_SPEAKING,
      AUDIO_DEVICE_CONNECTED,
      AUDIO_DEVICE_RECONNECT,
      SESSION_ASSIGNED,
    ].forEach((eventName) => {
      EventBus.on(eventName, (detail) => {
        if (detail) {
          actor.send({ type: eventName, ...detail });
        } else {
          console.warn(`Received ${eventName} without details.`);
        }
      });
    });

    [
      CALL_READY,
      CALL_FAILED,
      "saypi:inputLost",
      PI_THINKING,
      PI_WRITING,
      "saypi:tts:tool-use:start",
      "saypi:tts:tool-use:end",
      PI_STOPPED_WRITING,
      PI_SPEAKING,
      "saypi:playbackWaiting",
      "saypi:playbackResumed",
      PI_STOPPED_SPEAKING,
      PI_FINISHED_SPEAKING,
      END_CALL,
    ].forEach((eventName) => {
      EventBus.on(eventName, () => {
        actor.send({ type: eventName });
      });
    });

    // notify the actor when the tab is visible
    document.addEventListener("visibilitychange", async () => {
      if (document.visibilityState === "visible") {
        actor.send({ type: VISIBLE });
      }
    });

    EventBus.on(USER_PREFERENCE_CHANGED, (detail) => {
      actor.send({ type: USER_PREFERENCE_CHANGED, ...detail });
    });
  }

  static registerSessionEvents(actor) {
    EventBus.on("session:started", () => {
      actor.send({ type: "start_session" });
    });
    EventBus.on("session:ended", () => {
      actor.send({ type: "end_session" });
    });
    EventBus.on("session:message-sent", (detail) => {
      actor.send({ type: "send_message", ...detail });
    });
    EventBus.on("session:transcribing", (detail) => {
      actor.send({ type: "transcribing", ...detail });
    });
    // #420 — count client-side VAD admission-gate drops per session so a regression
    // that clips real (quiet) speech is visible in analytics rather than silent.
    EventBus.on("session:vad-gate-drop", () => {
      actor.send({ type: "vad_gate_drop" });
    });
  }

  static registerNotifications() {
    const textualNotifications = new TextualNotificationsModule();
    EventBus.on(UI_SHOW_NOTIFICATION, (detail) => {
      // detail is a Notification object with a type property
      if (detail.type === "text" && detail.message) {
        // textual notifications have a message property, and an optional icon property
        textualNotifications.showNotification(
          detail.message,
          detail.icon,
          detail.seconds
        );
      }
    });
  }
}
