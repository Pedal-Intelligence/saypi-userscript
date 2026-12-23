import { enterFullscreen, exitFullscreen } from "./FullscreenModule.ts";
import { UserPreferenceModule } from "./prefs/PreferenceModule.ts";
import { addChild, createSVGElement } from "./dom/DOMModule.ts";
import { ThemeManager } from "./themes/ThemeManagerModule.ts";
import { ImmersionStateChecker } from "./ImmersionServiceLite.ts";
import getMessage from "./i18n.ts";
import exitIconSVG from "./icons/exit.svg?raw";

// Keep the actual handset, including its call state, handlers and countdown.
// A guest form has no controls ID, and a signed-in composer can change rows.
let home = null;

function attachCallButton() {
  const button = document.getElementById("saypi-callButton");
  if (home?.isConnected && button) {
    home.replaceWith(button);
  } else if (button?.parentElement === document.body) {
    const container = document.getElementById("saypi-prompt-controls-container");
    if (container && document.body.classList.contains("pi")) addChild(container, button, -1);
    // If the host replaced the composer, let the existing observer mount
    // the handset in the new composer from the live actor.
    else button.remove();
  }
  home?.remove();
  home = null;
}

function detachCallButton() {
  const button = document.getElementById("saypi-callButton");
  if (button && button.parentElement !== document.body) {
    home = document.createComment("Say, Pi handset");
    button.replaceWith(home);
    document.body.append(button);
  }
}

const ESCAPE_RESET_DELAY_MS = 1000;
let emergencyExitListener = null;
let lastEscapeTimestamp = 0;
let emergencyExitButton = null;
let emergencyExitButtonOwned = false;

function getHostname() {
  const override = globalThis?.__SAYPI_HOST_OVERRIDE__;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  return window.location.hostname ?? "";
}

function isChatGPTHost() {
  const hostname = getHostname();
  return (
    hostname.includes("chatgpt.com") ||
    hostname.includes("chat.openai.com") ||
    hostname.includes("chat.com")
  );
}

function ensureEmergencyExitButton() {
  if (!isChatGPTHost() || document.getElementById("saypi-panel")) {
    return null;
  }
  if (emergencyExitButton && emergencyExitButton.isConnected) {
    return emergencyExitButton;
  }
  const existingButton = document.getElementById("saypi-exit-button");
  if (existingButton) {
    emergencyExitButton = existingButton;
    emergencyExitButtonOwned = false;
    return emergencyExitButton;
  }
  if (!document.body) {
    return null;
  }

  const button = document.createElement("button");
  button.id = "saypi-exit-button";
  button.type = "button";
  button.className =
    "saypi-control-button rounded-full bg-cream-550 enabled:hover:bg-cream-650 tooltip mini saypi-exit-button";
  const label = getMessage("exitImmersiveModeLong");
  button.setAttribute("aria-label", label);
  button.title = label;
  button.style.display = "none";

  try {
    const icon = createSVGElement(exitIconSVG);
    button.appendChild(icon);
  } catch (error) {
    console.warn("Failed to render emergency exit icon", error);
  }

  button.addEventListener("click", () => ImmersionService.exitImmersiveMode());
  document.body.appendChild(button);
  emergencyExitButton = button;
  emergencyExitButtonOwned = true;
  return emergencyExitButton;
}

function removeEmergencyExitButton() {
  if (emergencyExitButtonOwned && emergencyExitButton && emergencyExitButton.isConnected) {
    emergencyExitButton.remove();
  }
  emergencyExitButton = null;
  emergencyExitButtonOwned = false;
}

// Hosts leave dialog portals mounted underneath Focus. Only the dialog
// receiving keys above the scene should suspend its keyboard guards.
export function keyboardDialog() {
  const hidden = '[inert], [hidden], [aria-hidden="true"]';
  const focused = document.activeElement;
  const dialog = focused?.closest('dialog[open], [role="dialog"], [role="alertdialog"]');
  if (dialog && !focused.closest(hidden)) {
    // Native modals are in the top layer. The full auth prompt takes focus
    // before its entrance transition, when the overlay can still hit-test.
    if (dialog.matches('.saypi-auth-prompt[aria-modal="true"]') ||
        (dialog.tagName === "DIALOG" && dialog.matches(":modal"))) return dialog;

    const box = focused.getBoundingClientRect();
    if (dialog.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))) return dialog;
  }

  // Re-entering the page from browser chrome can leave focus on body.
  // The modal still owns Tab and Escape while the chat is inert.
  const report = document.querySelector("dialog.saypi-call-report[open]");
  if (report?.matches(":modal")) return report;

  // The soft prompt opens without moving focus. The full prompt can also
  // lose it when the host reclaims the editor or someone clicks modal text.
  const prompt = document.querySelector('.saypi-auth-modal.visible[aria-modal="true"]');
  return prompt && !prompt.closest(hidden) && prompt.getClientRects().length &&
    getComputedStyle(prompt).visibility === "visible" ? prompt : null;
}

function activateEmergencyEscape() {
  ensureEmergencyExitButton();
  if (emergencyExitListener) {
    return;
  }
  emergencyExitListener = (event) => {
    if (event.key !== "Escape") {
      return;
    }

    if (event.defaultPrevented || keyboardDialog()) {
      lastEscapeTimestamp = 0;
      return;
    }
    if (event.repeat) return;

    if (document.fullscreenElement) {
      exitFullscreen();
    }

    const now = Date.now();
    if (!lastEscapeTimestamp || now - lastEscapeTimestamp > ESCAPE_RESET_DELAY_MS) {
      lastEscapeTimestamp = now;
      return;
    }

    lastEscapeTimestamp = 0;
    ImmersionService.exitImmersiveMode();
  };
  document.addEventListener("keydown", emergencyExitListener, true);
}

function deactivateEmergencyEscape() {
  if (emergencyExitListener) {
    document.removeEventListener("keydown", emergencyExitListener, true);
    emergencyExitListener = null;
  }
  lastEscapeTimestamp = 0;
  removeEmergencyExitButton();
}

export class ImmersionService {
  /**
   * A service that manages the immersive view mode
   * Uses dependency injection to access the chatbot
   * @param {Chatbot} chatbot
   */
  constructor(chatbot) {
    this.chatbot = chatbot;
    this.userPreferences = UserPreferenceModule.getInstance();
    this.themeManager = ThemeManager.getInstance();
  }

  /**
   * Perform initial setup of the UI based on the view preferences
   */
  initMode() {
    return this.userPreferences.getPrefersImmersiveView().then((immersive) => {
      if (immersive && this.chatbot.getID() === "pi") {
        this.enterImmersiveMode();
        return;
      }
      // A legacy full-screen preference must never open over another host.
      if (immersive) this.userPreferences.setPrefersImmersiveView(false);
      ImmersionService.exitImmersiveMode();
    });
  }

  // this function determines whether the immersive view is currently active
  //@deprecated use ImmersionStateChecker.isViewImmersive() instead
  static isViewImmersive() {
    return ImmersionStateChecker.isViewImmersive();
  }

  // A new conversation can acquire its first URL during a call. The call
  // tracker handles that case. When idle, any navigation leaves Focus.
  static onRouteChange(leftThread) {
    if (!ImmersionStateChecker.isViewImmersive()) return;
    if (leftThread || document.getElementById("saypi-callButton")?.dataset.callState === "inactive") {
      ImmersionService.exitImmersiveMode();
    }
  }

  static exitImmersiveMode() {
    try {
      localStorage.setItem("userViewPreference", "standard");
    } catch (error) {
      console.warn("Unable to persist immersive preference", error);
    }

    const element = document.documentElement;
    element.classList.remove("immersive-view");
    element.classList.add("desktop-view");

    if (document.body) {
      document.body.classList.remove("focus");
    }

    deactivateEmergencyEscape();

    attachCallButton();
    if (document.body?.classList.contains("pi")) exitFullscreen();
  }

  enterImmersiveMode() {
    // Pi offers a persistent full-screen mode. Other hosts open Focus
    // only on explicit request, without redirecting the current thread.
    const pi = this.chatbot.getID() === "pi";
    if (pi) localStorage.setItem("userViewPreference", "immersive");

    // if not already on the talk page, navigate to it
    // this is to ensure the user is not stuck in the immersive view on a non-chat page
    const currentPath = window.location.pathname;
    if (pi && !this.chatbot.isChatablePath(currentPath)) {
      const path = this.chatbot.getChatPath();
      if (window.location.pathname !== path) {
        // Get the current redirect count
        let redirectCount = localStorage.getItem("redirectCount");
        if (!redirectCount) {
          redirectCount = 0;
        }

        // If the redirect count is less than the limit, attempt a redirect
        if (redirectCount < 3) {
          localStorage.setItem("redirectCount", ++redirectCount);
          window.location = path;
        } else {
          // Reset the redirect count
          localStorage.removeItem("redirectCount");
          console.warn(
            "Redirect limit reached. Unable to redirect to chat page."
          );
        }
      }
    }

    const element = document.documentElement;
    element.classList.remove("desktop-view");
    element.classList.add("immersive-view");

    detachCallButton();
    activateEmergencyEscape();
    if (pi) enterFullscreen();
    this.themeManager.refreshTheme?.();
  }
}
