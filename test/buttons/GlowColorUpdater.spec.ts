import { hasFocusLevelListeners, reportFocusLevel } from "../../src/vad/focusLevel";

import { expect, it, vi } from "vitest";
import { GlowColorUpdater } from "../../src/buttons/GlowColorUpdater";

it("updates the Pi ribbon only when the speech level changes, including after a remount", () => {
  document.body.classList.add("pi");
  const button = document.createElement("button");
  button.id = "saypi-callButton";
  document.body.append(button);
  const updater = new GlowColorUpdater();
  const writes = vi.spyOn(button.style, "setProperty");
  updater.updateGlowColor(1);
  updater.updateGlowColor(0.999);
  expect(button.style.getPropertyValue("--saypi-speech")).toBe("1");
  expect(writes).toHaveBeenCalledTimes(1);
  const replacement = document.createElement("button");
  replacement.id = button.id;
  button.replaceWith(replacement);
  updater.updateGlowColor(0.5);
  expect(replacement.style.getPropertyValue("--saypi-speech")).toBe("0.5");
  replacement.remove();
  document.body.classList.remove("pi");
});

it("requests levels only during visible, motion-enabled Pi speech", async () => {
  const media = Object.assign(document.createDocumentFragment(), { matches: false });
  vi.stubGlobal("matchMedia", () => media);
  document.body.classList.add("pi");
  const button = document.createElement("button");
  button.id = "saypi-callButton";
  document.body.append(button);
  const updater = new GlowColorUpdater();
  try {
    updater.setSpeaking(true);
    updater.setSpeaking(true);
    reportFocusLevel(0.75);
    expect(button.style.getPropertyValue("--saypi-speech")).toBe("0.75");
    media.matches = true;
    media.dispatchEvent(new Event("change"));
    expect(hasFocusLevelListeners()).toBe(false);
    media.matches = false;
    media.dispatchEvent(new Event("change"));
    expect(hasFocusLevelListeners()).toBe(true);
    document.documentElement.classList.add("immersive-view");
    await Promise.resolve();
    expect(hasFocusLevelListeners()).toBe(false);
    document.documentElement.classList.remove("immersive-view");
    await Promise.resolve();
    expect(hasFocusLevelListeners()).toBe(true);
    updater.setSpeaking(false);
    expect(hasFocusLevelListeners()).toBe(false);
    expect(button.style.getPropertyValue("--saypi-speech")).toBe("0");
  } finally {
    button.remove();
    document.body.classList.remove("pi");
    vi.unstubAllGlobals();
  }
});
