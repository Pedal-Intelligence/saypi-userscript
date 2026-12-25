import { browser } from "wxt/browser";
import getMessage from "../i18n";
import { JOURNEY_ENABLED, JOURNEY_MESSAGE, type JourneyStatus } from "./contract";
import { journeyStep } from "./client";

const recheck = 60000;

async function ask(action: "status" | "start" | "revoke"): Promise<JourneyStatus> {
  const result: unknown = await browser.runtime.sendMessage({ type: JOURNEY_MESSAGE, action });
  if (typeof result === "boolean" || result === "stopped" || result === "deleting") return result;
  throw Error();
}

// Says what is left of a report nobody is adding to, with a way to delete it.
function reportNotice(remove: () => void) {
  const status = document.createElement("p");
  status.id = "journey-status";
  status.setAttribute("role", "status");
  const button = document.createElement("button");
  button.type = "button";
  button.id = "journey-delete";
  button.hidden = true;
  button.textContent = getMessage("journeyDelete");
  button.addEventListener("click", remove);
  return {
    status,
    button,
    show(state?: JourneyStatus) {
      const text =
        state === "stopped" ? getMessage("journeyStopped") :
        state === "deleting" ? getMessage("journeyDeleting") : "";
      // Don't announce the same news again on every check.
      if (status.textContent !== text) status.textContent = text;
      button.hidden = !text;
    },
  };
}

// The control only lives on extension pages. Read the worker's answer,
// never the consent key, and never reuse the old GA preference.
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
  const notice = reportNotice(() => void update("revoke"));
  box.append(label, details, notice.status, notice.button, alert);
  const footer = guide ? parent.querySelector("footer") : null;
  parent.insertBefore(box, footer);

  // Undefined until the worker answers, and again if it stops answering.
  let state: JourneyStatus | undefined;
  let seen = false;

  function render(next?: JourneyStatus) {
    state = next;
    checkbox.disabled = checkbox.indeterminate = state === undefined;
    checkbox.checked = state === true;
    const focused = document.activeElement === notice.button;
    notice.show(state);
    if (focused && notice.button.hidden) checkbox.focus();
    if (state !== true) seen = false;
    else if (guide && !seen && !document.hidden) {
      seen = true;
      journeyStep("guide_opened");
    }
  }

  async function update(action: "status" | "start" | "revoke") {
    if (checkbox.hasAttribute("aria-busy")) return;
    checkbox.setAttribute("aria-busy", "true");
    alert.hidden = true;
    let failed = "";
    try {
      const result = await ask(action);
      if (action !== "status" && result !== (action === "start")) throw Error();
      render(result);
    } catch {
      failed = action === "status" ? "analyticsLoadError" : "analyticsSaveError";
      // Show where things really stand. After a failed withdrawal the
      // report is waiting to be deleted, not still being added to.
      const current = action === "status" ? undefined : await ask("status").catch(() => undefined);
      render(current);
      if (action === "revoke" && (current === false || current === "deleting")) failed = "";
    } finally {
      if (failed) {
        alert.textContent = getMessage(failed);
        alert.hidden = false;
      }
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
  // A deadline, a sign-in or another tab can end sharing while this is open.
  const timer = setInterval(() => {
    if (state !== false && state !== "stopped") refresh();
  }, recheck);
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("focus", refresh);
  void update("status");
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", refresh);
    window.removeEventListener("focus", refresh);
    box.remove();
  };
}

// For a build with collection closed that finds an earlier report. It only
// deletes, and only appears if that didn't work the first time.
export async function retireJourney(parent: HTMLElement) {
  const deleted = () => ask("revoke").then((result) => result === false, () => false);
  if (await deleted()) return;
  const box = document.createElement("section");
  box.className = "journey-choice";
  let busy = false;
  const notice = reportNotice(async () => {
    if (busy) return;
    busy = true;
    if (await deleted()) box.remove();
    busy = false;
  });
  box.append(notice.status, notice.button);
  parent.append(box);
  notice.show("deleting");
}
