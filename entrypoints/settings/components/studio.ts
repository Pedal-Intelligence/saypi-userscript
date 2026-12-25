import { mountJourneyChoice } from "../../../src/journey/choice";
import t from "../../../src/i18n";

export function setupTheme() {
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const button = document.getElementById("theme-toggle")!;
  const key = "saypi.settings.theme";
  function apply(theme: string | null) {
    const dark = theme ? theme === "dark" : scheme.matches;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    button.setAttribute("aria-pressed", String(dark));
    document.dispatchEvent(new Event("studio-theme"));
  }
  const sync = () => apply(localStorage.getItem(key));
  sync();
  scheme.addEventListener("change", sync);
  button.onclick = () => {
    const next =
      document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    localStorage.setItem(key, next);
    apply(next);
  };
}

// Move the already-bound controls just once. The auth and usage listeners
// continue to update the same nodes even when their dialog is closed.
export function setupSheets(loadHelp: () => Promise<void>) {
  const byId = (id: string) => document.getElementById(id)!;
  const account = byId("account-dialog");
  for (const id of [
    "premium-status",
    "premium-status-loading",
    "premium-status-error",
    "upgrade",
    "devtools",
  ]) {
    account.append(byId(id));
  }
  byId("more-dialog").append(
    byId("nickname-preference"),
    byId("quiet-mode-preference"),
    byId("sounds-effects-preference"),
    byId("call-shortcut-preference"),
    byId("listen-voice-preference"),
  );
  mountJourneyChoice(byId("privacy-dialog"));
  byId("privacy-dialog").append(byId("analytics-consent-preference-item"));
  byId("build-version").textContent =
    "Say, Pi · " + chrome.runtime.getManifest().version;
  const about = byId("tab-about");
  byId("help-dialog").addEventListener("close", () =>
    about.classList.add("hidden"),
  );

  for (const dialog of document.querySelectorAll<HTMLDialogElement>("body > dialog")) {
    const close = document.createElement("button");
    close.className = "close-sheet";
    close.textContent = "×";
    close.setAttribute("aria-label", t("studioClose"));
    close.onclick = () => dialog.close();
    dialog.prepend(close);
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (
        event.clientX < r.left ||
        event.clientX > r.right ||
        event.clientY < r.top ||
        event.clientY > r.bottom
      )
        dialog.close();
    });
  }

  async function show(name: string) {
    const dialog = byId(name + "-dialog") as HTMLDialogElement;
    document.dispatchEvent(new Event("studio-stop"));
    dialog.showModal();
    if (name === "account") byId("auth-button").focus();
    if (name === "privacy") (document.querySelector<HTMLInputElement>("#journey-share:enabled") ?? byId("share-data")).focus();
    if (name === "more") byId("assistant-nickname").focus();
    if (name === "help") {
      await loadHelp();
      if (dialog.open) about.classList.remove("hidden");
    }
  }
  document.addEventListener("click", (event) => {
    const sheet = (event.target as Element).closest<HTMLElement>("[data-sheet]")
      ?.dataset.sheet;
    if (sheet) void show(sheet);
  });
  return show;
}
