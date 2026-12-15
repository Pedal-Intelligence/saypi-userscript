import EventBus from "../events/EventBus";
import { ImmersionStateChecker } from "../ImmersionServiceLite";
import type { UserPreferenceModule } from "../prefs/PreferenceModule";

// The prompt writer and the submit listener use different chatbot instances.
// A single pending turn per document keeps a second final transcript from
// reviving an earlier animation, preference lookup or deferred Enter (#751).
let cancelPendingSubmit: (() => void) | undefined;

export function cancelVoiceSubmit() {
  cancelPendingSubmit?.();
}

export function guardVoiceSubmit(
  composer: HTMLElement,
  preferences: UserPreferenceModule,
  isOwnInput?: (event: Event) => boolean,
) {
  cancelVoiceSubmit();
  const path = location.pathname;
  const field = composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement
    ? composer : undefined;
  const readDraft = () => field?.value ?? composer.textContent;
  let draft = readDraft();
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => {
    if (signal.aborted) return;
    controller.abort();
    EventBus.off("session:ended", cancel);
    EventBus.off("session:started", cancel);
    EventBus.off("userPreferenceChanged", onPreferenceChange);
    cancelPendingSubmit = undefined;
  };
  const onPreferenceChange = (change: { autoSubmit?: boolean }) => {
    if (change.autoSubmit === false) cancel();
  };
  cancelPendingSubmit = cancel;
  EventBus.on("session:ended", cancel);
  EventBus.on("session:started", cancel);
  EventBus.on("userPreferenceChanged", onPreferenceChange);
  window.addEventListener("pagehide", cancel, { signal });
  window.addEventListener("popstate", cancel, { signal });
  composer.addEventListener("input", (event) => {
    if (!isOwnInput?.(event)) cancel();
  }, { signal, capture: true });
  composer.addEventListener("keydown", (event) => {
    if (event.key === "Enter") cancel();
  }, { signal, capture: true });
  if (field) {
    document.addEventListener("click", (event) => {
      if (event.target instanceof Element && event.target.closest("#saypi-submitButton")) cancel();
    }, { signal, capture: true });
  }

  return {
    signal,
    cancel,
    recordDraft(value: string) {
      // Pi fires input synchronously for React. Compare against what we wrote,
      // never a value the page restored during dispatch (#761). Native fields
      // normalize line breaks. ProseMirror may rewrap the text in a paragraph.
      draft = field
        ? value.replace(/\r\n?|\n/g, field instanceof HTMLTextAreaElement ? "\n" : "")
        : composer.textContent;
      if (readDraft() !== draft) cancel();
    },
    isCurrent() {
      // A route change or programmatic edit need not emit an input event.
      if (
        location.pathname !== path ||
        document.getElementById("saypi-prompt") !== composer ||
        composer.closest("fieldset.opacity-0") ||
        readDraft() !== draft ||
        (!preferences.getCachedAutoSubmit() && !ImmersionStateChecker.isViewImmersive())
      ) cancel();
      return !signal.aborted;
    },
  };
}
