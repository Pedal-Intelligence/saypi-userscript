import { browser } from "wxt/browser";
import type { CommandName } from "../../../../src/commands/contract";
import getMessage from "../../../../src/i18n";
import { isFirefox } from "../../../../src/UserAgentModule";

interface ShortcutsApi {
  getAll?(): Promise<Array<{ name?: string; shortcut?: string }>>;
  /** Firefox 137 and later. */
  openShortcutSettings?(): Promise<void>;
}

const CALL: CommandName = "toggle-call";
/** The rows below it, by command. */
const OTHERS: Partial<Record<CommandName, string>> = { "edit-selection": "#edit-shortcut", "listen": "#listen-shortcut" };

/**
 * Shows the shortcuts the browser really assigned, which may not be the one we
 * suggested: another extension can hold it, or the person can have changed it.
 * Only the browser's own page can change them, so link there.
 */
export async function setupCallShortcut(container: HTMLElement): Promise<void> {
  const row = container.querySelector<HTMLElement>("#call-shortcut-preference");
  const keys = row?.querySelector<HTMLElement>("#call-shortcut-keys");
  const change = row?.querySelector<HTMLButtonElement>("#call-shortcut-change");
  const help = row?.querySelector<HTMLElement>("#call-shortcut-firefox");
  const api = (browser as unknown as { commands?: ShortcutsApi }).commands;
  // Safari and phones have no extension shortcuts.
  if (!row || !keys || !change || !help || !api?.getAll) return;

  const refresh = async () => {
    const commands = await api.getAll!();
    const command = commands.find(({ name }) => name === CALL);
    if (!command) return;
    keys.textContent = command.shortcut || getMessage("shortcutNotSet");
    row.hidden = false;
    for (const { name, shortcut } of commands) {
      const selector = OTHERS[name as CommandName];
      const other = selector && row.querySelector<HTMLElement>(selector);
      if (!other) continue;
      other.querySelector("kbd")!.textContent = shortcut || getMessage("shortcutNotSet");
      other.hidden = false;
    }
  };

  const page = /\bEdg\//.test(navigator.userAgent) ? "edge://extensions/shortcuts" : "chrome://extensions/shortcuts";
  const open = !isFirefox() ? () => browser.tabs.create({ url: page })
    : api.openShortcutSettings ? () => api.openShortcutSettings!() : undefined;
  change.hidden = !open;
  help.hidden = !!open;
  if (open) change.addEventListener("click", () => void open());

  // Coming back from the browser's page should show the new keys.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void refresh().catch(() => {});
  });
  await refresh().catch(() => {});
}
