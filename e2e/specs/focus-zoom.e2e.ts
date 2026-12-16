import { readFileSync } from "node:fs";
import { test, expect } from "../fixtures/extension";

for (const [host, url, fixture] of [
  ["Pi", "https://pi.ai/talk", ""],
  ["Claude", "https://claude.ai/new", "claude-composer"],
  ["ChatGPT", "https://chatgpt.com/", "chatgpt-guest-composer"],
]) {
  test(`${host} Focus keeps the ribbon, status and controls separate at high zoom (#840)`, async ({ context }) => {
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 320, height: 640 });
    if (fixture) {
      const body = readFileSync(new URL(`../../test/fixtures/${fixture}.html`, import.meta.url), "utf8");
      await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" + body }));
    } else {
      await page.addInitScript(() => localStorage.setItem("userViewPreference", "immersive"));
    }
    await page.goto(url);
    if (fixture) await page.locator(".saypi-focus-entry").press("Enter");
    await expect(page.locator("#saypi-lockButton")).toBeVisible();

    // 1280 × 720 at 400% zoom, a taller window, and a landscape phone.
    for (const [width, height] of [[320, 180], [320, 240], [568, 320]]) {
      await page.setViewportSize({ width, height });
      const { ribbon, status, lock, call } = await page.evaluate(() => {
        const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().toJSON();
        return {
          ribbon: rect(".saypi-focus canvas"),
          status: rect(".saypi-focus-status"),
          lock: rect("#saypi-lockButton"),
          call: rect("#saypi-callButton"),
        };
      });
      expect(ribbon.top).toBeGreaterThanOrEqual(0);
      expect(ribbon.height).toBeGreaterThan(0);
      expect(ribbon.width).toBeCloseTo(ribbon.height);
      expect(ribbon.bottom).toBeLessThanOrEqual(status.top);
      expect(ribbon.right <= lock.left || ribbon.top >= lock.bottom).toBe(true);
      expect(status.top).toBeGreaterThanOrEqual(lock.bottom);
      expect(status.height).toBeGreaterThan(0);
      expect(status.bottom).toBeLessThanOrEqual(call.top - 6); // Leave room for keyboard focus.
      expect(call.bottom).toBeLessThanOrEqual(height);
      await page.locator("#saypi-callButton").click({ trial: true });
    }

    // A real call also shows the dismissible speech status by default.
    await page.setViewportSize({ width: 320, height: 180 });
    const call = page.locator("#saypi-callButton");
    const badge = page.locator(".saypi-vad-status-indicator");
    await call.press("Enter");
    await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });
    await expect(badge).toBeVisible();
    const handset = (await call.boundingBox())!;
    const panel = (await badge.boundingBox())!;
    const label = (await page.locator(".saypi-focus-status").boundingBox())!;
    expect.soft(panel.x).toBeGreaterThanOrEqual(handset.x + handset.width + 6);
    expect.soft(panel.y).toBeGreaterThanOrEqual(label.y + label.height);

    // The host may keep the browser's default paragraph margins. When
    // locked, the hint must cover the whole status without reaching Call.
    await page.locator("#saypi-lockButton").press("Enter");
    const hint = page.locator("#saypi-locked-text");
    await expect(hint).toBeVisible();
    await expect.soft(badge).toBeHidden({ timeout: 1000 });
    for (const height of [180, 210]) {
      await page.setViewportSize({ width: 320, height });
      const box = (await hint.boundingBox())!;
      const status = (await page.locator(".saypi-focus-status").boundingBox())!;
      const handset = (await page.locator("#saypi-callButton").boundingBox())!;
      expect(box.y).toBeLessThanOrEqual(status.y);
      expect(box.y + box.height).toBeGreaterThanOrEqual(status.y + status.height);
      expect(box.y + box.height).toBeLessThanOrEqual(handset.y);
    }
    await page.locator("#saypi-unlockButton").press("Enter");
    await expect(hint).toBeHidden();
    await badge.getByRole("button").click();
    await expect(badge).toBeHidden();
    await call.press("Space");
    await expect(call).toHaveAttribute("data-call-state", "inactive");
  });
}
