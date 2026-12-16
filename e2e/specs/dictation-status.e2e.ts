import { test, expect } from "../fixtures/extension";
import { hasOffscreenDocument } from "../support/lifecycle";
import { DEFAULT_TRANSCRIPT } from "../support/transcribe-response";

test.beforeEach(async ({ page, serviceWorker }) => {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ vadStatusIndicatorEnabled: true }));
  await page.setViewportSize({ width: 320, height: 460 });
  await page.route("https://hey.pi.ai/", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><style>
      textarea { position:fixed; left:25px; width:240px; height:44px }
    </style><form>
      <textarea aria-label="First" style="top:20px"></textarea>
      <textarea aria-label="Second" style="bottom:15px"></textarea>
    </form>`,
  }));
  await page.goto("https://hey.pi.ai/");
});

test("voice status leaves Stop reachable across narrow form fields", async ({ page, serviceWorker }) => {
  const first = page.getByLabel("First");
  const second = page.getByLabel("Second");
  const mic = page.locator(".saypi-dictation-button:visible");
  const status = page.locator(".saypi-vad-status-indicator");
  await first.focus();
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await expect(status).toBeVisible();
  for (const field of [second, first, second]) {
    await field.click({ position: { x: 12, y: 14 } });
    await expect(field).toBeFocused();
    await expect.poll(() => field.evaluate(el => {
      const fieldBox = el.getBoundingClientRect();
      const button = [...document.querySelectorAll(".saypi-dictation-button")].find(node => {
        const rect = node.getBoundingClientRect();
        return rect.top >= fieldBox.top && rect.bottom <= fieldBox.bottom;
      });
      if (!button?.getAttribute("aria-label")?.includes("Stop dictation")) return false;
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }), { timeout: 2500 }).toBe(true);
    await expect(status).toBeVisible();
    expect(await hasOffscreenDocument(serviceWorker)).toBe(true);
  }
  await mic.click();
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
});

test("Stop remains the accessible action while text is being processed", async ({ page, serviceWorker }) => {
  const first = page.getByLabel("First");
  await first.focus();
  const mic = page.locator(".saypi-dictation-button:visible");
  await mic.click();
  await expect(first).toHaveValue(new RegExp(DEFAULT_TRANSCRIPT), { timeout: 30000 });
  expect(await hasOffscreenDocument(serviceWorker)).toBe(true);
  await expect(mic).toHaveAccessibleName(/Stop dictation/, { timeout: 1200 });
  await mic.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
});

test("closing voice status returns the keyboard to the recording field", async ({ page, serviceWorker }) => {
  const field = page.getByLabel("First");
  await field.focus();
  const mic = page.locator(".saypi-dictation-button:visible");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  const close = page.getByRole("button", { name: "Close VAD Status" });
  await close.focus();
  await page.keyboard.press("Space");
  await expect(close).toBeHidden();
  await expect(field).toBeFocused({ timeout: 1500 });
  expect(await hasOffscreenDocument(serviceWorker)).toBe(true);
  await page.keyboard.press("F2");
  await expect(mic).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Space");
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
});
