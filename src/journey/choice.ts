import { browser } from "wxt/browser";
import getMessage from "../i18n";
import { JOURNEY_ENABLED, JOURNEY_MESSAGE } from "./contract";
import { journeyStep } from "./client";

// The control only lives on extension pages. Read the worker's yes/no
// answer, never the consent key, and never reuse the old GA preference.
export function mountJourneyChoice(parent: HTMLElement, guide = false) {
  if (!JOURNEY_ENABLED || browser.extension?.inIncognitoContext) return;

  const box = document.createElement("section");
  box.className = "journey-choice";
  const label = document.createElement("label");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.id = "journey-share";
  checkbox.disabled = true;
  const details = document.createElement("p");
  details.id = "journey-purpose";
  details.textContent = getMessage("journeyPurpose");
  checkbox.setAttribute("aria-describedby", details.id);
  label.append(checkbox, getMessage("journeyChoice"));
  const alert = document.createElement("p");
  alert.setAttribute("role", "alert");
  alert.hidden = true;
  box.append(label, details, alert);
  const footer = guide ? parent.querySelector("footer") : null;
  parent.insertBefore(box, footer);

  let saved = false;
  let seen = false;
  const visible = () => {
    if (guide && saved && !seen && !document.hidden) {
      seen = true;
      journeyStep("guide_opened");
    }
  };

  async function update(action: "status" | "start" | "revoke") {
    if (checkbox.hasAttribute("aria-busy")) return;
    checkbox.setAttribute("aria-busy", "true");
    alert.hidden = true;
    try {
      const result = await browser.runtime.sendMessage({ type: JOURNEY_MESSAGE, action });
      if (typeof result !== "boolean" || (action !== "status" && result !== (action === "start")))
        throw Error();
      saved = result;
      checkbox.disabled = false;
      checkbox.indeterminate = false;
      if (!saved) seen = false;
      visible();
    } catch {
      if (action === "status") {
        checkbox.indeterminate = true;
        checkbox.disabled = true;
      }
      alert.textContent = getMessage(action === "status" ? "analyticsLoadError" : "analyticsSaveError");
      alert.hidden = false;
    } finally {
      checkbox.checked = saved;
      checkbox.removeAttribute("aria-busy");
    }
  }

  checkbox.addEventListener("click", (event) => {
    if (checkbox.hasAttribute("aria-busy")) event.preventDefault();
  });
  checkbox.addEventListener("change", () => void update(checkbox.checked ? "start" : "revoke"));
  const refresh = () => {
    if (!document.hidden) void update("status");
  };
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("focus", refresh);
  void update("status");
  return () => {
    document.removeEventListener("visibilitychange", refresh);
    window.removeEventListener("focus", refresh);
    box.remove();
  };
}
