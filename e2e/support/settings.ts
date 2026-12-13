import { expect, type Page } from "@playwright/test";

// These settings still need the same layout, keyboard and bootstrap coverage
// now that several live in dialogs or behind the voice library.
export async function openSurface(page: Page, tab: string) {
  const dialog = page.locator("dialog[open]");
  if (await dialog.count()) await page.keyboard.press("Escape");
  if (tab === "general" || tab === "dictation") {
    await page.locator(`nav [data-tab="${tab}"]`).click();
  } else if (tab === "voices" || tab === "library" || tab === "chat") {
    await page.locator('nav [data-tab="general"]').click();
    if (tab === "chat") {
      await page.locator(".assistant-picker select").selectOption("chatgpt");
      await expect(page.locator("#chatgpt-auto-read-aloud")).toBeVisible();
      await page.locator("#more-link").click();
      return page.locator("#more-dialog");
    }
    await page.locator(".assistant-picker select").selectOption("pi");
    await page.locator(".browse-voices").click();
    if (tab === "library") return page.locator(".voice-library");
    await page.locator(".library-actions button").last().click();
  } else {
    const sheet = tab === "about" ? "help" : tab;
    await page.locator("#" + sheet + "-link").click();
    if (tab !== "about") return page.locator("#" + sheet + "-dialog");
  }
  return page.locator("#tab-" + tab);
}
