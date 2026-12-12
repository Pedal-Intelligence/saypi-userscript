import { addChild, createSVGElement } from "../dom/DOMModule";
import EventBus from "../events/EventBus";
import getMessage from "../i18n";
import { IconModule } from "../icons/IconModule";

export type Theme = "dark" | "light";

// Show the action named by the button. Plain strokes inherit the Focus
// controls' color without injecting SVG styles or clip IDs into Pi's page.
function focusThemeIcon(dark: boolean): SVGElement {
  const glyph = dark
    ? '<circle cx="12" cy="12" r="4.25"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5"/>'
    : '<path d="M20.75 14A9 9 0 0 1 10 3.25 9 9 0 1 0 20.75 14Z"/>';
  return createSVGElement(`<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${glyph}</svg>`);
}

export class ThemeManager {
  private icons = new IconModule();
  private theme: Theme = "light";
  readonly isPi: boolean;

  // singleton
  private static instance: ThemeManager;
  static getInstance(): ThemeManager {
    if (!ThemeManager.instance) {
      ThemeManager.instance = new ThemeManager();
    }
    return ThemeManager.instance;
  }

  constructor(hostname = globalThis.location?.hostname) {
    this.isPi = hostname === "pi.ai";
  }

  private renderButton(button: HTMLElement) {
    const dark = this.theme === "dark";
    const icon = this.isPi
      ? focusThemeIcon(dark)
      : (dark ? IconModule.darkMode : IconModule.lightMode).cloneNode(true) as SVGElement;
    icon.setAttribute("aria-hidden", "true");
    button.replaceChildren(icon);
    button.setAttribute("aria-label", getMessage(dark ? "toggleThemeToLightMode" : "toggleThemeToDarkMode"));
  }

  setMode(theme: Theme) {
    if (!this.isPi) document.body.classList.toggle("dark", theme === "dark");
    this.applyTheme(theme);
  }

  applyTheme(theme: Theme) {
    this.theme = theme;
    this.refreshTheme();
  }

  refreshTheme() {
    const button = document.getElementById("saypi-themeToggleButton");
    if (button) this.renderButton(button);
    if (this.isPi) {
      // Focus owns its own visual. Leave Pi's color classes and the live
      // microphone display alone, including when the OS changes theme.
      document.documentElement.dataset.saypiTheme = this.theme;
    } else {
      document.querySelector(".saypi-icon")?.replaceChildren(this.icons.rectangles(this.theme));
    }
  }

  createThemeToggleButton(
    container: HTMLElement,
    position = 0
  ): HTMLButtonElement {
    const button = document.createElement("button");
    button.id = "saypi-themeToggleButton";
    button.type = "button";
    button.className =
      "theme-toggle-button saypi-control-button rounded-full bg-cream-550 enabled:hover:bg-cream-650 tooltip";
    this.renderButton(button);
    if (container) {
      addChild(container, button, position);
      button.onclick = () => EventBus.emit("saypi:theme:toggle");
    }
    return button;
  }
}
