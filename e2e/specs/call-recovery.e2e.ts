import { readFileSync } from "node:fs";
import { watchOffscreenTrack } from "../support/offscreen-track";
import { test, expect } from "../fixtures/extension";
import { seedAutoSubmitFalse, openDecoratedPiPage, getTranscribeHits } from "../support/dictation";
import { evictServiceWorker, reacquireServiceWorker } from "../support/lifecycle";

test("losing the voice connection ends an established call and only a customer can restart it", async ({
  context, extensionId, serviceWorker,
}) => {
  test.setTimeout(100_000);
  await seedAutoSubmitFalse(serviceWorker);
  const page = await openDecoratedPiPage(context);
  const handset = page.locator("#saypi-callButton");
  const prompt = page.locator("#saypi-prompt");
  const notice = page.locator(".saypi-call-recovery");
  const retry = notice.locator(".saypi-call-recovery-retry");
  await handset.click();
  await expect(handset).toHaveAttribute("data-call-state", "active", { timeout: 20000 });
  await expect.poll(() => getTranscribeHits(serviceWorker), { timeout: 30000 }).toBeGreaterThan(0);
  await evictServiceWorker(context, page, extensionId);
  await expect(handset).toHaveAttribute("data-call-state", "inactive");
  await expect(notice).toBeVisible();
  await expect(notice.getByRole("alert")).toContainText("Your call ended unexpectedly");
  await expect(notice.getByRole("button")).toHaveCount(2);
  await expect(notice.getByRole("button", {name: "Dismiss call notice"})).toBeVisible();
  // A page-initiated activation must never start recording.
  await retry.evaluate((b: HTMLButtonElement) => b.click());
  await expect(notice).toBeVisible();
  await expect(handset).toHaveAttribute("data-call-state", "inactive");
  await prompt.fill("");
  await retry.press("Enter");
  await expect(notice).toHaveCount(0);
  await expect(handset).toHaveAttribute("data-call-state", "active", { timeout: 20000 });
  const worker = await reacquireServiceWorker(context);
  const hits = await getTranscribeHits(worker);
  await expect.poll(() => getTranscribeHits(worker), { timeout: 30000 }).toBeGreaterThan(hits);
  await handset.click();
  await expect(handset).toHaveAttribute("data-call-state", "inactive");
  await expect(notice).toHaveCount(0);
});

test("closing the recording tab releases its mic even when a second Pi tab remains open", async ({
  serviceWorker, context, extensionId,
}) => {
  await seedAutoSubmitFalse(serviceWorker);
  const recording = await openDecoratedPiPage(context);
  const idle = await openDecoratedPiPage(context);
  await recording.bringToFront();
  await recording.locator("#saypi-callButton").click();
  await expect.poll(() => getTranscribeHits(serviceWorker), { timeout: 30000 }).toBeGreaterThan(0);
  const track = await watchOffscreenTrack(idle, extensionId);
  try {
    expect(await track.state()).toBe("live");
    await recording.close();
    await expect.poll(track.state, { timeout: 3000 }).toMatch(/^(ended|closed)$/);
    await expect(idle.locator("#saypi-callButton")).toBeVisible();
    await expect(idle.locator(".saypi-call-recovery")).toHaveCount(0);
  } finally {
    await track.detach();
  }
});

for (const [site, url, fixture] of [
  ["ChatGPT", "https://chatgpt.com/", "chatgpt-guest-composer"],
  ["Claude", "https://claude.ai/new", "claude-composer"],
]) {
  test(`${site} Focus keeps recovery controls reachable at narrow widths`, async ({
    serviceWorker, context, extensionId,
  }) => {
    await seedAutoSubmitFalse(serviceWorker);
    const page = await context.newPage();
    await page.setViewportSize({ width: 320, height: 640 });
    const composer = readFileSync(new URL(`../../test/fixtures/${fixture}.html`, import.meta.url), "utf8");
    await page.route(url, route => route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><style>[contenteditable]{min-height:36px}</style><body>${composer}`,
    }));
    await page.goto(url);
    await page.locator(".saypi-focus-entry").press("Enter");
    await expect(page.locator(".saypi-focus")).toBeVisible();
    const call = page.locator("#saypi-callButton");
    await call.click();
    await expect.poll(() => getTranscribeHits(serviceWorker), { timeout: 30000 }).toBeGreaterThan(0);
    await evictServiceWorker(context, page, extensionId);
    const retry = page.locator(".saypi-call-recovery-retry");
    const dismiss = page.locator(".saypi-call-recovery-dismiss");
    await expect(retry).toBeInViewport();
    // A zoomed window may only have room for part of the notice.
    await page.setViewportSize({ width: 320, height: 180 });
    await call.focus();
    await expect(call).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(retry).toBeFocused();
    await expect(retry).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Tab");
    await expect(dismiss).toBeFocused();
    await expect(dismiss).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Space");
    await expect(retry).toHaveCount(0);
    await expect(call).toBeFocused();
    await expect(call).toHaveAttribute("data-call-state", "inactive");
  });
}
