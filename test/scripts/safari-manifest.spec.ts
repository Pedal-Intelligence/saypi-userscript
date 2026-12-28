// @vitest-environment node
import { describe, expect, it } from "vitest";
import configFactory from "../../wxt.config";

function build(browser: string) {
  const config = (configFactory as any)({ browser, mode: "production" });
  const wxt = { config: { browser, mode: "production" } };
  const entries = [
    { type: "background", name: "background", options: { type: "module" } },
    { type: "content-script", name: "saypi", options: { matches: ["https://pi.ai/*", "https://claude.ai/*", "https://chatgpt.com/*"] } },
    { type: "content-script", name: "saypi-universal", options: { matches: ["https://*/*"] } },
    { type: "unlisted-page", name: "settings", options: {} },
  ];
  config.hooks["entrypoints:resolved"]?.(wxt, entries);
  const manifest = structuredClone(config.manifest);
  config.hooks["build:manifestGenerated"](wxt, manifest);
  return { entries, manifest };
}

describe("Safari’s Pi-only package", () => {
  it("builds a classic worker and keeps only Pi’s content script and resource access", () => {
    const { entries, manifest } = build("safari");
    expect(entries.map(e => e.name)).toEqual(["background", "saypi", "settings"]);
    expect(entries[0].options.type).toBeUndefined();
    expect(entries[1].options.matches).toEqual(["https://pi.ai/*"]);
    expect(manifest.web_accessible_resources.map((r: any) => r.matches)).toEqual([["https://pi.ai/*"]]);
    expect(manifest.host_permissions.sort()).toEqual(["https://api.saypi.ai/*", "https://www.saypi.ai/*"]);
    expect(manifest.permissions.sort()).toEqual(["alarms", "cookies", "storage", "tabs"]);
    expect(manifest.options_ui).toEqual({ page: "settings.html" });
    expect(manifest.browser_specific_settings).toBeUndefined();
  });

  it.each(["chrome", "edge", "firefox"])("keeps the existing %s scope and settings", browser => {
    const { entries, manifest } = build(browser);
    expect(entries.map(e => e.name)).toEqual(["background", "saypi", "saypi-universal", "settings"]);
    expect(entries[0].options.type).toBe("module");
    expect(entries[1].options.matches).toHaveLength(3);
    expect(manifest.web_accessible_resources[0].matches).toEqual(["<all_urls>"]);
    expect(manifest.options_ui.open_in_tab).toBe(true);
    expect(manifest.permissions).toContain("contextMenus");
    expect(manifest.permissions.includes("offscreen")).toBe(browser !== "firefox");
  });
});

it.each(["chrome","edge","firefox","safari"])("exposes the note editor only for approved chat pages on Chromium (%s)", browser => {
  const {manifest} = build(browser);
  const scopes = manifest.web_accessible_resources.filter((r: any) => r.resources.includes("call-note.html"));
  expect(scopes).toEqual(["chrome","edge"].includes(browser) ? [{
    matches: ["https://pi.ai/*", "https://claude.ai/*", "https://chatgpt.com/*", "https://chat.com/*", "https://chat.openai.com/*"],
    resources: ["call-note.html"],
  }] : []);
});

it.each(["chrome", "edge", "firefox"])("offers the call shortcut on %s without asking for a new permission", browser => {
  const { manifest } = build(browser);
  expect(manifest.commands["toggle-call"]).toEqual({
    // On ChromeOS, Alt+Shift+M opens Files.
    suggested_key: { default: "Alt+Shift+M", mac: "MacCtrl+Shift+M", chromeos: "Alt+Shift+H" },
    description: "__MSG_commandToggleCall__",
  });
  expect(manifest.commands["edit-selection"]).toEqual({
    suggested_key: { default: "Alt+Shift+E", mac: "MacCtrl+Shift+E" },
    description: "__MSG_commandEditSelection__",
  });
  expect(manifest.commands["listen"]).toEqual({
    suggested_key: { default: "Alt+Shift+L", mac: "MacCtrl+Shift+L" },
    description: "__MSG_commandListen__",
  });
  expect(manifest.permissions).not.toContain("commands");
  // MV3 rejects a manifest that suggests more than four keys.
  expect(Object.values<any>(manifest.commands).filter(c => c.suggested_key).length).toBeLessThanOrEqual(4);
});

it("leaves the shortcut out of the Safari pilot, which cannot handle it", () => {
  expect(build("safari").manifest.commands).toBeUndefined();
});
