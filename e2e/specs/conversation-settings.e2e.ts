import { test, expect } from "../fixtures/extension";

test("Conversation lets you preview voices and practice timing without sending", async ({
  context,
  extensionId,
  serviceWorker,
}) => {
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`chrome-extension://${extensionId}/settings.html`);
  await expect(
    page.getByRole("heading", { name: "Conversation", exact: true }),
  ).toBeVisible({ timeout: 4000 });
  await expect(page.locator("#allow-interruptions")).toBeAttached();
  const stored = () =>
    serviceWorker.evaluate(() =>
      chrome.storage.local.get(["voicePreferences", "conversationPause"]),
    );
  // The settings controls can render before first-run migration writes the
  // empty voice map. Wait for the write to finish before measuring preview.
  await expect
    .poll(() => serviceWorker.evaluate(() => chrome.storage.local.get("prefs_migration_completed")))
    .toEqual({ prefs_migration_completed: true });
  const before = await stored();
  expect(before).toEqual({ voicePreferences: {} });
  await page.locator(".voice-tile").first().click();
  await expect(page.locator(".apply-voice")).toBeVisible();
  expect(await stored()).toEqual(before);
  await page.getByRole("radio", { name: "Long" }).click();
  await expect(page.getByText("Send here")).toBeVisible();
  await expect
    .poll(async () => (await stored()).conversationPause)
    .toBe("long");
  await page.reload();
  await expect(page.getByRole("radio", { name: "Long" })).toBeChecked();
  await expect(page.locator(".voice-tile").first()).toBeVisible();
  const interrupts = page.locator("#allow-interruptions");
  const hint = page.locator("#practice-hint");
  await interrupts.uncheck();
  await expect(hint).not.toContainText("speak over", { timeout: 1500 });
  await interrupts.check();
  await expect(hint).toContainText("speak over");
  await page.locator(".practice-button").click();
  await expect(page.locator(".practice-status")).toBeVisible();
  await page.getByRole("button", { name: "Dictation", exact: true }).click();
  await expect(page.locator("#tab-dictation")).toBeVisible();
  await expect(page.locator(".practice-status")).toHaveCount(0);
  expect(errors).toEqual([]);
  await page.close();
});

test("the header stays readable in dark mode and a saved voice survives another audition", async ({
  context,
  extensionId,
  serviceWorker,
}) => {
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto(`chrome-extension://${extensionId}/settings.html`);
  const heading = page.locator(".conversation-header h1");
  await expect(heading).toBeVisible();
  expect(await heading.evaluate((h) => getComputedStyle(h).color)).toBe(
    await page.locator("body").evaluate((b) => getComputedStyle(b).color),
  );
  const tiles = page.locator(".voice-tile");
  await expect(tiles).toHaveCount(5);
  const names = await tiles.allTextContents();
  expect(new Set(names).size).toBe(5);
  await tiles.filter({ hasText: "Paola" }).click();
  const allowance = page.locator("#conversation-hd-note");
  await expect(allowance).toBeVisible({ timeout: 1500 });
  await expect(page.locator(".apply-voice")).toHaveAccessibleDescription(
    /HD voices use more/,
  );
  await tiles.filter({ hasText: "Rowan" }).click();
  await expect(allowance).toHaveCount(0);
  await tiles.first().click();
  await page.locator(".apply-voice").click();
  const choice = page.locator(".voice-choice strong");
  await expect(choice).toHaveText(names[0]);
  const voices = () =>
    serviceWorker.evaluate(
      async () =>
        (await chrome.storage.local.get("voicePreferences")).voicePreferences,
    );
  const saved = await voices();
  expect(saved.pi).toBeTruthy();
  await page.locator(".voice-tile").filter({ hasText: names[1] }).click();
  await expect(page.locator(".apply-voice")).toBeVisible();
  await page.locator(".assistant-picker select").selectOption("claude");
  await expect(page.locator(".apply-voice")).toHaveCount(0);
  expect(await voices()).toEqual(saved);
  await page.locator(".voice-choice button").click();
  await expect(page.locator(".voice-library")).toBeVisible();
  await expect(page.locator(".assistant-picker select")).toHaveValue("claude");
  await expect(page.locator(".pin-voice").first()).toBeVisible();
  await page.locator(".library-actions button").last().click();
  await expect(page.locator('.voice-host-tab[data-host="claude"]')).toHaveAttribute("aria-pressed","true");
  await page.locator('nav [data-tab="general"]').click();
  await page.locator("#privacy-link").click();
  await expect(page.locator("#share-data")).toBeFocused();
  await expect(page.locator(".assistant-picker select")).toHaveValue("claude");
  await page.close();
});

test("manual send disables practice and the pause demo until automatic sending resumes", async ({
  context,
  extensionId,
  serviceWorker,
}) => {
  await serviceWorker.evaluate(() =>
    chrome.storage.local.set({ autoSubmit: false }),
  );
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/settings.html`);
  const short = page.getByRole("radio", { name: "Short" });
  await expect(short).toBeDisabled();
  await expect(page.locator(".practice-button")).toBeDisabled();
  await page.locator("#auto-submit").check();
  await short.click();
  const marker = page.locator(".send-line");
  await expect(marker).toBeVisible();
  const shortX = (await marker.boundingBox())!.x;
  await page.getByRole("radio", { name: "Long" }).click();
  await expect
    .poll(async () => (await marker.boundingBox())!.x)
    .toBeGreaterThan(shortX + 30);
  await page.locator("#auto-submit").uncheck();
  await expect(marker).toHaveCount(0);
  await page.close();
});
