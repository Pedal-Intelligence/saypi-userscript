import { test, expect } from "../fixtures/extension";

test.beforeEach(async ({ page }) => {
  await page.route("https://hey.pi.ai/", route => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><input aria-label="Note" style="width: 350px; height: 42px">',
  }));
  await page.goto("https://hey.pi.ai/");
  await page.getByRole("textbox").focus();
  await expect(page.getByRole("button", { name: "Start dictation" })).toBeVisible();
});

test("secondary presses, cancelled clicks and page scripts leave the mic idle", async ({ page }) => {
  const button = page.locator(".saypi-dictation-button");
  const idle = async () => expect(await button.getAttribute("aria-label")).toBe("Start dictation");
  await button.click({ button: "right" });
  await idle();
  await button.click({ button: "middle" });
  await idle();
  await button.hover();
  await page.mouse.down();
  await page.mouse.move(600, 300);
  await page.mouse.up();
  await idle();
  await button.evaluate(el => {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    (el as HTMLButtonElement).click();
  });
  await idle();
});

test("Tab reaches the mic, Enter starts and Space stops it", async ({ page }) => {
  const button = page.locator(".saypi-dictation-button");
  await page.keyboard.press("Tab");
  await expect(button).toBeFocused();
  // Stay focused past the field's old blur timeout.
  await page.waitForTimeout(300);
  await expect(button).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await expect(button).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await page.keyboard.press("Space");
  await expect(button).toHaveAttribute("aria-label", "Start dictation");
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("textbox")).toBeFocused();
});

test("rapid Tab reaches only the last field's microphone", async ({ page }) => {
  await page.evaluate(() => { document.querySelector("input")!.after(document.createElement("input")); });
  const fields = page.getByRole("textbox");
  const buttons = page.locator(".saypi-dictation-button");
  await expect(buttons).toHaveCount(2);
  await page.keyboard.press("Tab");
  await expect(fields.last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(buttons.last()).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Shift+Tab");
  await expect(fields.last()).toBeFocused();
});

test("reach the first microphone without tabbing through the rest of the form", async ({ page }) => {
  await page.evaluate(() => { document.querySelector("input")!.after(document.createElement("input"), document.createElement("button")); });
  const fields = page.getByRole("textbox");
  const mic = page.locator(".saypi-dictation-button").first();
  await page.keyboard.press("F2");
  await expect(mic).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await page.keyboard.press("Space");
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
  await page.keyboard.press("Shift+Tab");
  await expect(fields.first()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(fields.last()).toBeFocused();
  await expect(fields.last()).toHaveValue("");
});
