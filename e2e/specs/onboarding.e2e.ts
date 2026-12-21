import { test, expect } from "../fixtures/extension";

test("switching tabs stops the guide's test even with visible background pages (#917)", async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/onboarding.html`);
  // An inactive guide can report visible, including under browser automation.
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { get: () => false });
  });
  const button = page.locator("#onboarding-mic-test-btn");
  await button.click();
  await expect(button).toHaveText("Stop test");
  const blank = await context.newPage();
  await blank.bringToFront();
  await expect(button).toHaveText("Test your microphone", { timeout: 2000 });
  await page.bringToFront();
  await expect(page.locator("#onboarding-mic-meter")).toBeHidden();
});

test("the keyboard can stop a microphone test after a slow permission grant (#917)", async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/onboarding.html`);
  await page.evaluate(() => {
    const devices = navigator.mediaDevices;
    const acquire = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async constraints => {
      // Paint the pending state before letting the fake mic open.
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      return acquire(constraints);
    };
  });
  const button = page.locator("#onboarding-mic-test-btn");
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(button).toHaveText("Stop test");
  await expect(button).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Space");
  await expect(button).toHaveText("Test your microphone", { timeout: 2000 });
  await expect(page.locator("#onboarding-mic-meter")).toBeHidden();
});

test("returning customers can reach Sign In by keyboard without leaving the guide", async ({
  context, extensionId, serviceWorker,
}) => {
  // Isolate account navigation from the first-run analytics decision.
  await serviceWorker.evaluate(() => chrome.storage.local.set({ shareData: false }));
  // #708 — catch even a single startup render where Escape could be pressed
  // on a visible Sign In button before the browser has a dialog to dismiss.
  await context.addInitScript(() => {
    if (location.pathname !== "/settings.html") return;
    const watch = new MutationObserver(() => {
      const button = document.querySelector("#auth-button");
      if (!button) return;
      if (button.getClientRects().length && !button.closest("#account-dialog[open]")) {
        document.documentElement.dataset.earlySignIn = "visible";
      }
      if (button.closest("#account-dialog[open]")) watch.disconnect();
    });
    watch.observe(document, { childList: true, subtree: true, attributeFilter: ["open"] });
  });
  const guide = await context.newPage();
  await guide.goto(`chrome-extension://${extensionId}/onboarding.html`);
  const shortcut = guide.getByRole("button", { name: "Sign In via Settings" });
  // Account navigation briefly adds #account before Settings consumes the hash.
  const settings = () => context.pages().filter(p =>
    p.url().split("#")[0] === `chrome-extension://${extensionId}/settings.html`,
  );
  await expect(shortcut).toBeVisible();
  expect(settings()).toHaveLength(0);
  await guide.keyboard.press("Tab");
  await expect(shortcut).toBeFocused();
  await guide.keyboard.press("Enter");
  await expect.poll(() => settings().length).toBe(1);
  const original = settings()[0];
  await expect(original.getByRole("button", { name: "Sign In", exact: true })).toBeVisible();
  expect(await original.evaluate(() => document.documentElement.dataset.earlySignIn)).toBeUndefined();
  await expect(original.locator("#account-dialog #auth-button")).toBeFocused();
  await original.keyboard.press("Escape");
  await expect(original.locator("#account-dialog")).toBeHidden();
  await guide.bringToFront();
  await shortcut.click();
  await expect.poll(() => original.evaluate(() => document.hasFocus())).toBe(true);
  await expect(original.locator("#account-dialog #auth-button")).toBeVisible();
  expect(settings()).toHaveLength(1);
  expect(settings()[0]).toBe(original);
  await expect(original).toHaveURL(`chrome-extension://${extensionId}/settings.html`);
  await expect(guide.getByRole("link", { name: "Open Pi", exact: true })).toBeVisible();
});

// Exercise the shipped HTML, fonts, localization and browser APIs together.
// The fixture uses only local mock hosts and a synthetic microphone.
test("welcome works offline with local artwork, quiet mode and the microphone test", async ({ context, extensionId, serviceWorker }, testInfo) => {
  const page = await context.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => requests.push(request.url()));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await context.setOffline(true);
  await page.goto(`chrome-extension://${extensionId}/onboarding.html`);
  await page.evaluate(() => document.fonts.ready);

  await expect(page.getByRole("heading", { name: "Welcome to Say, Pi", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open Pi", exact: true })).toHaveAttribute("href", "https://pi.ai/talk");
  expect(await page.locator("img").evaluateAll((images) => images.every((image) => image.complete && image.naturalWidth > 0))).toBe(true);
  expect(await page.evaluate(() => document.fonts.check('600 48px Poppins'))).toBe(true);
  // The footer takes the tab's name by substitution from `tabAbout`, and only
  // the real chrome.i18n can prove the substitution reaches the page — a
  // translate wrapper that names just the key silently drops it (#613).
  await expect(page.locator("#onboarding-footer")).toContainText("on the About tab");
  expect(requests.filter((url) => /^https?:/.test(url))).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("onboarding-desktop.png"), fullPage: true });

  await page.getByRole("radio", { name: "Around other people" }).check();
  await expect.poll(() => serviceWorker.evaluate(async () => (await chrome.storage.local.get("quietMode")).quietMode)).toBe(true);
  await expect(page.locator("#onboarding-env-status")).toContainText("Quiet mode is on");
  await page.getByRole("radio", { name: "Somewhere private" }).check();
  await expect.poll(() => serviceWorker.evaluate(async () => (await chrome.storage.local.get("quietMode")).quietMode)).toBe(false);

  const meter = page.locator("#onboarding-mic-meter");
  const meterFill = page.locator("#onboarding-mic-meter-fill");
  const micStatus = page.locator("#onboarding-mic-test-status");
  await expect(meter).toBeHidden();
  await page.getByRole("button", { name: "Test your microphone", exact: true }).click();
  await expect(meter).toBeVisible();
  await expect(micStatus).toContainText("Listening");
  // Wait until the fake microphone has been heard past AUDIBLE_RMS (0.01 ->
  // 2.5% of the meter) before stopping. That makes the outcome the measured
  // one rather than a race with the first frame, and it is the only layer that
  // can prove the threshold clears a real AnalyserNode reading real audio —
  // the unit tests inject their own levels (#615).
  await expect
    .poll(() => meterFill.evaluate((el) => parseFloat((el as HTMLElement).style.width) || 0))
    .toBeGreaterThanOrEqual(2.5);
  await page.getByRole("button", { name: "Stop test", exact: true }).click();
  await expect(meter).toBeHidden();
  await expect(micStatus).toContainText("we heard you");
  await expect(page.getByRole("button", { name: "Test your microphone", exact: true })).toBeEnabled();

  await page.setViewportSize({ width: 360, height: 800 });
  await page.screenshot({ path: testInfo.outputPath("onboarding-narrow.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.keyboard.press("Tab");
  await page.getByRole("link", { name: "Open Pi", exact: true }).focus();
  expect(await page.getByRole("link", { name: "Open Pi", exact: true }).evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
  expect(errors).toEqual([]);
});
