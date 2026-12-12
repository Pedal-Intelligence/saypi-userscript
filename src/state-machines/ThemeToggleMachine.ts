import { assign, fromCallback, fromPromise, setup } from "xstate";
import EventBus from "../events/EventBus";
import { ThemeManager, type Theme } from "../themes/ThemeManagerModule";
import { UserPreferenceModule } from "../prefs/PreferenceModule";
import { AudibleNotificationsModule } from "../NotificationsModule";

type ThemeContext = { choice: Theme | null };
type ThemeEvent =
  | { type: "toggle" }
  | { type: "schemeChanged" }
  | { type: "preferenceChanged"; theme: unknown };

function savedTheme(value: unknown): Theme | null {
  return value === "dark" || value === "light" ? value : null;
}

export function createThemeToggleMachine(themeManager: ThemeManager) {
  const audible = AudibleNotificationsModule.getInstance();
  const userPreferences = UserPreferenceModule.getInstance();
  const scheme = themeManager.isPi ? window.matchMedia?.("(prefers-color-scheme: dark)") : undefined;
  const effectiveTheme = ({ choice }: ThemeContext): Theme => choice ?? (scheme?.matches ? "dark" : "light");

  return setup({
    types: {
      context: {} as ThemeContext,
      events: {} as ThemeEvent,
    },
    actors: {
      readTheme: fromPromise(() => userPreferences.getTheme(themeManager.isPi ? "system" : "light")),
      watchTheme: fromCallback(({ sendBack }) => {
        if (!themeManager.isPi) return;

        const onScheme = () => sendBack({ type: "schemeChanged" });
        const onPreference = (update: { theme?: unknown }) => {
          if ("theme" in update) sendBack({ type: "preferenceChanged", theme: update.theme });
        };
        scheme?.addEventListener("change", onScheme);
        EventBus.on("userPreferenceChanged", onPreference);
        return () => {
          scheme?.removeEventListener("change", onScheme);
          EventBus.off("userPreferenceChanged", onPreference);
        };
      }),
    },
    actions: {
      render: ({ context }) => themeManager.setMode(effectiveTheme(context)),
      saveChoice: ({ context }) => {
        const theme = effectiveTheme(context);
        void userPreferences.setTheme(theme).catch((error) => console.warn("Could not save theme", error));
        if (theme === "dark") audible.themeOn();
        else audible.themeOff();
      },
    },
  }).createMachine({
    id: "themeToggle",
    context: { choice: null },
    initial: "loading",
    invoke: { src: "watchTheme" },
    // An explicit choice supersedes any pending initial read. Theme changes
    // echoed by storage never replay the sound or write back to storage.
    on: {
      toggle: {
        target: ".ready",
        actions: [
          assign({ choice: ({ context }) => effectiveTheme(context) === "dark" ? "light" : "dark" }),
          "saveChoice",
        ],
      },
      preferenceChanged: {
        target: ".ready",
        guard: ({ context, event }) => context.choice !== savedTheme(event.theme),
        actions: assign({ choice: ({ event }) => savedTheme(event.theme) }),
      },
    },
    states: {
      loading: {
        invoke: {
          src: "readTheme",
          onDone: {
            target: "ready",
            actions: assign({ choice: ({ event }) => savedTheme(event.output) }),
          },
          onError: "ready",
        },
      },
      ready: {
        entry: "render",
        on: {
          schemeChanged: { guard: ({ context }) => context.choice === null, actions: "render" },
        },
      },
    },
  });
}
