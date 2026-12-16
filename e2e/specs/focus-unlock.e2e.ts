import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/extension";

async function openFocus(page: Page) {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.route("https://chatgpt.com/", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><main><form data-chatgpt-composer data-thread-find-composer="true">
      <div id="prompt-textarea" contenteditable="true" class="ProseMirror"><p><br></p></div>
      <div data-composer-trailing-controls="true"><div class="flex">
        <button type="button" aria-label="Dictate">Mic</button>
        <button type="button" aria-label="Start Voice">Voice</button>
      </div></div>
    </form></main>`,
  }));
  await page.goto("https://chatgpt.com/");
  await page.bringToFront();
  const launch = page.locator(".saypi-focus-entry");
  const lock = page.locator("#saypi-lockButton");
  const unlock = page.locator("#saypi-unlockButton");
  const hint = page.locator("#saypi-unlock-instruction");
  await launch.press("Enter");
  await lock.press("Enter");
  await expect(unlock).toBeVisible();
  const original = await hint.innerText();
  const rect = (await unlock.boundingBox())!;
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  return { launch, lock, unlock, hint, original, x, y };
}

test("Focus moves keyboard focus between Lock and Unlock without toggling on held Enter (#832)", async ({ context }) => {
  const page = await context.newPage();
  const { lock, unlock } = await openFocus(page);
  await expect(unlock).toBeFocused();
  await page.keyboard.down("Enter");
  await expect(lock).toBeFocused();
  await page.keyboard.down("Enter"); // auto-repeat on the newly focused button
  await page.keyboard.up("Enter");
  await expect(lock).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(unlock).toBeFocused();
  await page.keyboard.press("Space");
  await expect(lock).toBeFocused();
});

for (const cancel of ["drag away", "lost capture", "touch cancel", "leave and reopen Focus"]) {
  test(`Focus stays locked after cancelling Unlock via ${cancel} (#832)`, async ({ context }) => {
    const page = await context.newPage();
    const session = cancel === "touch cancel" ? await context.newCDPSession(page) : null;
    await session?.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    const { launch, lock, unlock, hint, original, x, y } = await openFocus(page);
    if (session) {
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 0 }] });
      await expect(hint).not.toHaveText(original);
      await session.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
      await session.detach();
    } else {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await expect(hint).not.toHaveText(original);
      if (cancel === "drag away") {
        await page.mouse.move(150, 300);
        await page.mouse.up();
      } else if (cancel === "lost capture") {
        await page.mouse.move(x + 1, y); // flush pending capture
        await unlock.evaluate(button => button.releasePointerCapture(1));
        await page.mouse.move(x + 2, y);
      } else {
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await launch.press("Enter");
        await lock.press("Enter");
      }
    }
    // A cancelled hold must still be cancelled after the original 1.5 s deadline.
    await page.waitForTimeout(1700);
    await expect(unlock).toBeVisible();
    await expect(hint).toHaveText(original);
    await page.mouse.up();
  });
}

test("Focus accepts a full hold and resets the instruction for the next lock (#832)", async ({ context }) => {
  const page = await context.newPage();
  const { lock, unlock, hint, original, x, y } = await openFocus(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await expect(hint).not.toHaveText(original);
  await expect(lock).toBeVisible();
  await page.mouse.up();
  await lock.press("Enter");
  await expect(unlock).toBeVisible();
  await expect(hint).toHaveText(original);
});

test("Focus ignores a tap and stays unlocked after lifting a full touch hold (#832)", async ({ context }) => {
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  const { lock, unlock, hint, original, x, y } = await openFocus(page);
  const touch = () => session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 0 }] });
  const lift = () => session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch();
  await lift();
  await expect(unlock).toBeVisible();
  await expect(hint).toHaveText(original);
  await touch();
  await expect(hint).not.toHaveText(original);
  await expect(lock).toBeVisible();
  await lift();
  await expect(lock).toBeVisible();
  await session.detach();
});
