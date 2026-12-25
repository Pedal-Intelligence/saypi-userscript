import type { Browser } from "wxt/browser";
import type { CommandName } from "../../commands/contract";
import { logger } from "../../LoggingModule.js";

export type CommandHandler = (tab?: Browser.tabs.Tab) => void | Promise<void>;

/** The parts of `browser.commands` in use. Absent on Safari and phones. */
export interface CommandsApi {
  onCommand?: { addListener(listener: (name: string, tab?: Browser.tabs.Tab) => void): void };
  getAll?(): Promise<Array<{ name?: string; shortcut?: string }>>;
}

/**
 * The one place that turns a browser keyboard command into a feature.
 *
 * Only the browser can raise these events. Nothing here listens to runtime
 * messages, so neither a web page nor a compromised content script can press a
 * shortcut. Keep it that way when adding a command.
 *
 * Add a command: extend `CommandName`, declare it in wxt.config.ts with a
 * localised description, then `router.on(name, handler)` while the worker's
 * script is first evaluated. An MV3 worker is started by the key press itself.
 */
export function createCommandRouter(api: CommandsApi | undefined) {
  const handlers = new Map<string, CommandHandler>();
  const running = new Set<string>();

  async function run(name: string, tab?: Browser.tabs.Tab): Promise<void> {
    const handler = handlers.get(name);
    // Holding the keys down repeats the event. Finish the first press.
    if (!handler || running.has(name)) return;
    running.add(name);
    try {
      await handler(tab);
    } catch (error) {
      logger.warn(`[Commands] ${name} failed`, error);
    } finally {
      running.delete(name);
    }
  }

  api?.onCommand?.addListener((name, tab) => void run(name, tab));

  return {
    on(name: CommandName, handler: CommandHandler) {
      if (handlers.has(name)) throw new Error(`${name} already has a handler`);
      handlers.set(name, handler);
    },
    /** What the person would press now, "" if it was removed or never assigned. */
    async keys(name: CommandName): Promise<string> {
      try {
        return (await api?.getAll?.())?.find(command => command.name === name)?.shortcut ?? "";
      } catch {
        return "";
      }
    },
  };
}
