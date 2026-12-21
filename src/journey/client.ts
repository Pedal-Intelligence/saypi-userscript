import { browser } from "wxt/browser";
import { JOURNEY_ENABLED, JOURNEY_MESSAGE, type JourneyApp, type JourneyStep } from "./contract";

// No payload from the UI, page, actor or EventBus crosses this boundary.
// The worker validates the sender and derives the app for every voice attempt.
export function journeyStep(event: JourneyStep, app?: JourneyApp): void {
  if (!JOURNEY_ENABLED) return;
  try {
    if (browser.extension?.inIncognitoContext) return;
    void browser.runtime
      .sendMessage({
        type: JOURNEY_MESSAGE,
        action: "step",
        event,
        ...(app ? { app } : {}),
      })
      .catch(() => {});
  } catch {
    /* A reloaded extension must never interrupt speech. */
  }
}
