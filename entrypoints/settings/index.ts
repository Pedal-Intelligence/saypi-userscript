import { browser } from "wxt/browser";
import type { PublicPath } from "wxt/browser";
import { createIcons, icons } from "lucide";
import { initIcons, refreshIcons } from "./components/icons";
import { SettingsHeader } from "./components/header";
import { TabNavigator } from "./components/tabs";
import { GeneralTab } from "./tabs/general";
import { ChatTab } from "./tabs/chat";
import { DictationTab } from "./tabs/dictation";
import { VoicesTab } from "./tabs/voices";
import { AboutTab } from "./tabs/about";
import { replaceI18n } from "./shared/i18n";
import {
  installSettingsAuthSync,
  onSettingsAuthChange,
} from "./shared/auth-sync";
import type { TabController } from "./shared/types";
import {
  SETTINGS_DEEP_LINK_KEY,
  parseSettingsDeepLink,
} from "../../src/popup/popupopener";

// Styles
import "./styles/base.css"; // reset + utilities (replaces the 2.9 MB Tailwind v2 dump)
import "../../src/popup/toggle.css";
import "../../src/popup/status.css";
import "../../src/popup/preferences.css";
import "../../src/popup/usage.css";
import "../../src/popup/beta.css";
import "./styles/global.css";
import { setupSheets, setupTheme } from "./components/studio";
import "./styles/studio.css";
import { openConversation } from "./conversation/Conversation";

console.info("[Settings] Initializing");

// Expose lucide globally ONCE
(window as any).lucide = { createIcons, icons };

const setStaticIcons = () => {
  if (!browser.runtime?.getURL) return;

  document.querySelectorAll<HTMLImageElement>("[data-icon]").forEach((img) => {
    const asset = img.dataset.icon;
    if (!asset) return;
    img.src = browser.runtime.getURL(`icons/${asset}` as PublicPath);
  });
};

class SettingsApp {
  private header!: SettingsHeader;
  private tabs: Map<string, TabController> = new Map();
  private navigator!: TabNavigator;
  /** Which tab is on screen — the only thing `onHidden` needs to know. */
  private activeTabId: string | null = null;

  async init(): Promise<void> {
    console.info("[Settings] Bootstrap starting");

    // Before anything renders: a sign-in, sign-out or account switch that
    // happens while this page is open has to reach the tabs, and a broadcast
    // that lands mid-bootstrap must not fall on the floor (#227). The header
    // has always re-rendered on these signals; until this, nothing reconciled
    // the page's own JwtManager, so the Voices tab went on reading the
    // previous session until the user reloaded the tab.
    setupTheme();
    installSettingsAuthSync();
    onSettingsAuthChange(() => {
      // The quota panel is auth-scoped too, and it is the OTHER half of "don't
      // keep showing the previous account". Re-run the status subscription's
      // own entry point (it re-checks auth with the background and either
      // hides the bars or refetches them) rather than teaching this file how
      // quota works. Absent until status-subscription.js has loaded, which is
      // why it is resolved at call time.
      void (window as any).refreshQuotaStatus?.();
    });

    const headerRoot = document.querySelector<HTMLElement>('.settings-header');
    if (!headerRoot) {
      throw new Error("[Settings] Header root element not found");
    }

    this.header = new SettingsHeader(headerRoot);
    this.header.render();
    // Keep Sign In inside the closed dialog before the first async import.
    // Otherwise it briefly accepts focus in the header, where Escape does nothing.
    document.querySelector("#account-dialog .account-identity")!.append(
      headerRoot.querySelector(".profile-identity")!,
      headerRoot.querySelector("#auth-button")!,
    );

    setStaticIcons();

    // Load legacy modules that don't need DOM (config, auth-shared only)
    await Promise.all([
      import("../../src/popup/simple-user-agent.js"),
      import("../../src/popup/mode-selector.js"),
      import("../../src/popup/auth-shared.js"),
    ]);

    // Initialize tab controllers
    this.tabs.set('general', new GeneralTab(document.querySelector('#tab-general')!));
    this.tabs.set('chat', new ChatTab(document.querySelector('#tab-chat')!));
    this.tabs.set('dictation', new DictationTab(document.querySelector('#tab-dictation')!));
    this.tabs.set('voices', new VoicesTab(document.querySelector('#tab-voices')!));
    this.tabs.set('about', new AboutTab(document.querySelector('#tab-about')!));

    // Determine which tab to show initially: a one-shot deep link (set by
    // openSettings(tab) from a content script, e.g. the voice menus' "More
    // voices…" row) wins over the last-viewed tab. A "tab/detail" value also
    // scopes the tab — "voices/pi" opens the Voices studio on Pi.
    let initialTab = localStorage.getItem('saypi.settings.selectedTab') || 'general';
    try {
      const stored = await chrome.storage.local.get(SETTINGS_DEEP_LINK_KEY);
      const link = parseSettingsDeepLink(stored?.[SETTINGS_DEEP_LINK_KEY]);
      if (link && this.tabs.has(link.tab)) {
        initialTab = link.tab;
        // Menu links go to the gallery. A reload inside the pitch comparison
        // keeps the comparison open and restores its own selected voice.
        if (link.tab === "voices") this.library = { host: link.detail };
      }
      if (stored?.[SETTINGS_DEEP_LINK_KEY] !== undefined) {
        await chrome.storage.local.remove(SETTINGS_DEEP_LINK_KEY);
      }
    } catch (e) {
      // Deep link is best-effort; fall back to the last-viewed tab
    }

    if (!this.tabs.has(initialTab)) initialTab = "general";
    // Both halves of Conversation use the existing, wired preferences.
    await this.loadTab("general");
    await this.loadTab("chat");
    const sheet = initialTab === "about" ? "help" : initialTab === "chat" ? "more" : null;
    if (sheet || this.library) initialTab = "general";
    await this.loadTab(initialTab);

    // Initialize tab navigator (adds icons to tab buttons)
    this.navigator = new TabNavigator({
      onTabChange: (tabId) => this.switchToTab(tabId)
    });

    // Select initial tab
    this.navigator.selectTab(initialTab);

    const show = setupSheets(() => this.loadTab("about"));
    const openAccount = () => {
      if (location.hash !== "#account") return;
      history.replaceState(null, "", location.pathname + location.search);
      document.querySelectorAll<HTMLDialogElement>("dialog[open]").forEach(dialog => dialog.close());
      void show("account");
    };
    window.addEventListener("hashchange", openAccount);
    if (location.hash === "#account") openAccount();
    else if (sheet) void show(sheet);
    document.addEventListener("studio-compare", () => this.navigator.selectTab("voices"));

    // Apply i18n after initial tab is loaded
    replaceI18n();

    // Initialize icons ONCE after initial DOM is ready
    initIcons();

    // Initialize auth after its button is in Account.
    await import("../../src/popup/auth.js");

    // Load status subscription handler
    await import("../../src/popup/status-subscription.js");

    console.info("[Settings] Bootstrap complete");
  }

  private async loadTab(tabId: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) return;

    if (!tab.initialized) {
      try {
        await tab.init();
        tab.initialized = true;

        // Refresh i18n and icons for newly loaded tab
        replaceI18n();
        refreshIcons();

        // For General tab: update quota display based on auth state
        if (tabId === 'general' && (window as any).updateQuotaDisplayForAuthState) {
          await (window as any).updateQuotaDisplayForAuthState();
        }
      } catch (error) {
        console.error(`[Settings] Failed to load ${tabId} tab:`, error);
      }
    }
  }

  private library?: {host?:string};
  private closeConversation?: () => void;

  private async switchToTab(tabId: string): Promise<void> {
    // Tell the tab we are leaving before we show the next one. Tabs are never
    // destroyed here — they stay mounted for the life of the page — so this is
    // the only signal a tab that owns something ongoing (the Voices player)
    // ever gets that nobody is looking at it. Guarded, because one tab's
    // teardown must not be able to stop the next tab from opening.
    if (this.activeTabId !== tabId) document.dispatchEvent(new Event("studio-stop"));
    if (this.activeTabId !== null && this.activeTabId !== tabId) {
      try {
        this.tabs.get(this.activeTabId)?.onHidden?.();
      } catch (error) {
        console.warn(`[Settings] ${this.activeTabId} tab failed to hide:`, error);
      }
    }
    if (tabId !== "general") {
      this.closeConversation?.();
      this.closeConversation = undefined;
    } else {
      this.closeConversation ??= openConversation(this.library);
      this.library = undefined;
    }
    window.scrollTo(0, 0);
    this.activeTabId = tabId;
    // Load tab on-demand when user switches to it
    await this.loadTab(tabId);
    if (this.activeTabId !== tabId) return;
    // …and only now tell it that it is the tab on screen. After loadTab,
    // because a tab visited for the first time has no DOM until then; guarded
    // for the same reason as onHidden, because a tab that cannot greet the
    // user must still be the tab the user is looking at.
    try {
      this.tabs.get(tabId)?.onShown?.();
    } catch (error) {
      console.warn(`[Settings] ${tabId} tab failed to show:`, error);
    }
  }
}

// Bootstrap
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => new SettingsApp().init());
} else {
  new SettingsApp().init();
}
