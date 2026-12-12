import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EventBus from "../../src/events/EventBus";
import { createThemeToggleMachine } from "../../src/state-machines/ThemeToggleMachine";
import { ThemeManager } from "../../src/themes/ThemeManagerModule";
import { createTestActor, type TestActor } from "./support/testActor";

const prefs = vi.hoisted(() => ({ getTheme: vi.fn(), setTheme: vi.fn() }));
const sounds = vi.hoisted(() => ({ themeOn: vi.fn(), themeOff: vi.fn() }));
vi.mock("../../src/prefs/PreferenceModule", () => ({
  UserPreferenceModule: { getInstance: () => prefs },
}));
vi.mock("../../src/NotificationsModule", () => ({
  AudibleNotificationsModule: { getInstance: () => sounds },
}));
vi.mock("../../src/i18n", () => ({ default: (key: string) => key }));

describe("Focus theme (#685)", () => {
  let actor: TestActor;
  let scheme: EventTarget & { matches: boolean };
  let originalMatchMedia: typeof window.matchMedia;
  const root = document.documentElement;
  const current = () => root.dataset.saypiTheme;
  const toggle = () => actor.send("toggle");

  beforeEach(() => {
    originalMatchMedia = window.matchMedia;
    scheme = Object.assign(new window.EventTarget(), { matches: true });
    window.matchMedia = vi.fn(() => scheme as MediaQueryList);
    prefs.getTheme.mockImplementation(async (fallback = "light") => fallback);
    prefs.setTheme.mockResolvedValue(undefined);
    document.body.innerHTML = '<div id="saypi-talkButton"><div class="saypi-icon"><span id="focus-visual"></span></div></div>';
    EventBus.on("saypi:theme:toggle", toggle);
  });

  afterEach(() => {
    actor?.stop();
    EventBus.off("saypi:theme:toggle", toggle);
    document.body.replaceChildren();
    document.body.className = "";
    delete root.dataset.saypiTheme;
    window.matchMedia = originalMatchMedia;
    vi.resetAllMocks();
  });

  const setDark = (matches: boolean) => {
    scheme.matches = matches;
    scheme.dispatchEvent(new window.Event("change"));
  };

  async function start(host = "pi.ai") {
    const manager = new ThemeManager(host);
    actor = createTestActor(createThemeToggleMachine(manager)).start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return manager;
  }

  it("follows the system silently without touching Pi's classes or visual", async () => {
    document.body.className = "pi dark";
    const visual = document.getElementById("focus-visual");
    const manager = await start();
    expect(current()).toBe("dark");
    const button = manager.createThemeToggleButton(document.body);
    expect(button.getAttribute("aria-label")).toBe("toggleThemeToLightMode");
    const sun = button.querySelector('svg[aria-hidden="true"][stroke="currentColor"]');
    expect(sun?.querySelector("circle")).toBeTruthy();
    expect(button.querySelector("style, [id]")).toBeNull();
    setDark(false);
    expect(current()).toBe("light");
    expect(button.getAttribute("aria-label")).toBe("toggleThemeToDarkMode");
    expect(button.querySelector("circle")).toBeNull();
    expect(button.querySelector("svg path")).toBeTruthy();
    expect(button.querySelector("style, [id]")).toBeNull();
    manager.refreshTheme();
    expect(document.body.className).toBe("pi dark");
    expect(document.getElementById("focus-visual")).toBe(visual);
    expect(prefs.setTheme).not.toHaveBeenCalled();
    expect(sounds.themeOff).not.toHaveBeenCalled();
    actor.stop();
    setDark(true);
    expect(current()).toBe("light");
  });

  it("persists the opposite of the effective theme and ignores subsequent OS changes", async () => {
    const manager = await start();
    const button = manager.createThemeToggleButton(document.body);
    button.click();
    expect(current()).toBe("light");
    expect(prefs.setTheme).toHaveBeenCalledWith("light");
    expect(sounds.themeOff).toHaveBeenCalledOnce();
    setDark(false);
    setDark(true);
    expect(current()).toBe("light");
    button.click();
    expect(current()).toBe("dark");
    expect(prefs.setTheme).toHaveBeenLastCalledWith("dark");
    expect(document.body.classList.contains("dark")).toBe(false);
  });

  it("respects saved light on dark OS, another tab's changes and removing the preference", async () => {
    prefs.getTheme.mockResolvedValue("light");
    await start();
    expect(current()).toBe("light");
    EventBus.emit("userPreferenceChanged", { theme: "dark" });
    setDark(false);
    expect(current()).toBe("dark");
    EventBus.emit("userPreferenceChanged", { theme: undefined });
    expect(current()).toBe("light");
    setDark(true);
    expect(current()).toBe("dark");
    expect(prefs.setTheme).not.toHaveBeenCalled();
  });

  it("keeps the previous light default and body class on other chat hosts", async () => {
    const manager = await start("claude.ai");
    expect(current()).toBeUndefined();
    expect(document.body.classList.contains("dark")).toBe(false);
    manager.createThemeToggleButton(document.body).click();
    expect(document.body.classList.contains("dark")).toBe(true);
    // The legacy immersion service refreshes the icons when re-entering.
    // Only the theme actor owns changes to the body class.
    document.body.classList.remove("dark");
    manager.applyTheme("dark");
    expect(document.body.classList.contains("dark")).toBe(false);
    expect(current()).toBeUndefined();
    expect(window.matchMedia).not.toHaveBeenCalled();
  });
});
