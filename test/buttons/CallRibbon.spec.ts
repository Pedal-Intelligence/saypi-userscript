import { afterEach, expect, it, vi } from "vitest";
import { CallRibbon } from "../../src/buttons/CallRibbon";
import { hasFocusLevelListeners, reportFocusLevel } from "../../src/vad/focusLevel";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.getElementById("saypi-callButton")?.remove();
  document.body.classList.remove("pi", "chatgpt", "claude");
  document.documentElement.classList.remove("immersive-view");
});

it.each(["pi", "chatgpt", "claude"])("updates the %s ribbon only for new levels and remounts", host => {
  document.body.classList.add(host);
  const button = document.createElement("button");
  button.id = "saypi-callButton";
  document.body.append(button);
  const ribbon = new CallRibbon();
  const writes = vi.spyOn(button.style, "setProperty");
  ribbon.setLevel(1);
  ribbon.setLevel(0.999);
  expect(button.style.getPropertyValue("--saypi-speech")).toBe("1");
  expect(writes).toHaveBeenCalledTimes(1);
  const replacement = document.createElement("button");
  replacement.id = button.id;
  button.replaceWith(replacement);
  ribbon.setLevel(0.5);
  expect(replacement.style.getPropertyValue("--saypi-speech")).toBe("0.5");
});

it.each(["pi", "chatgpt", "claude"])("requests levels only during visible, motion-enabled %s speech", async host => {
  const media = Object.assign(document.createDocumentFragment(), { matches: false });
  vi.stubGlobal("matchMedia", () => media);
  document.body.classList.add(host);
  const button = document.createElement("button");
  button.id = "saypi-callButton";
  document.body.append(button);
  const ribbon = new CallRibbon();
  try {
    ribbon.setSpeaking(true);
    ribbon.setSpeaking(true);
    reportFocusLevel(0.75);
    expect(button.style.getPropertyValue("--saypi-speech")).toBe("0.75");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(hasFocusLevelListeners()).toBe(false);
    expect(button.style.getPropertyValue("--saypi-speech")).toBe("0");
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(hasFocusLevelListeners()).toBe(true);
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
    ribbon.setSpeaking(false);
    expect(hasFocusLevelListeners()).toBe(false);
    expect(button.style.getPropertyValue("--saypi-speech")).toBe("0");
  } finally {
    ribbon.setSpeaking(false);
  }
});
