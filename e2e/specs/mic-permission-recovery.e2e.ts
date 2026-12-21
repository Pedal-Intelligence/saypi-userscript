import type { BrowserContext } from "@playwright/test";
import { readFileSync } from "node:fs";
import { test, expect } from "../fixtures/extension";
import { getTranscribeHits } from "../support/dictation";

const composer = readFileSync(new URL("../../test/fixtures/chatgpt-guest-composer.html", import.meta.url), "utf8");

async function openChat(context: BrowserContext, extensionId: string) {
  const page = await context.newPage();
  await page.route("https://chatgpt.com/", route => route.fulfill({
    contentType: "text/html", body: `<!doctype html><main>${composer}</main>`,
  }));
  await page.goto("https://chatgpt.com/");
  const call = page.locator("#saypi-callButton");
  const session = await context.newCDPSession(page);
  const setMic = (setting: "granted" | "denied" | "prompt") => session.send("Browser.setPermission", {
    permission: { name: "microphone" }, setting, origin: `chrome-extension://${extensionId}`,
  });
  return { page, call, setMic };
}

test("a first grant still starts the requested call and closes the permission tab", async ({
  context, extensionId,
}) => {
  const { call, setMic } = await openChat(context, extensionId);
  // Start at prompt. Chrome's fake permission UI grants the device request.
  await setMic("prompt");
  const opening = context.waitForEvent("page", { timeout: 8_000 });
  await call.click();
  const prompt = await opening;
  await expect(prompt.getByRole("status")).toContainText("Permission granted");
  await expect(call).toHaveAttribute("data-call-state", "active");
  await expect.poll(() => prompt.isClosed()).toBe(true);
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});

test.describe("microphone blocked", () => {
  test.use({ autoGrantMicrophone: false });

  test("retry offers a fresh pickup without a stale denial (#914)", async ({
    context, extensionId, serviceWorker,
  }) => {
    const { page, call, setMic } = await openChat(context, extensionId);
    await setMic("denied");
    const opening = context.waitForEvent("page", { timeout: 8_000 });
    await call.click();
    const prompt = await opening;
    await expect(prompt.locator("#recovery")).toBeVisible();
    await expect(call).toHaveAttribute("data-call-state", "inactive");
    await expect(prompt.locator("#prompt-footer")).toBeHidden();
    await expect(prompt.getByRole("status")).not.toContainText(/closing this tab/i);
    const retry = prompt.getByRole("button", { name: "Try again" });
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAccessibleDescription(/Microphone access is blocked/);

    await test.info().attach("Blocked microphone", {
      body: await prompt.locator(".container").screenshot(), contentType: "image/png",
    });
    await setMic("granted");
    await retry.click();
    await expect(page.getByText(/microphone permission was not granted/i)).not.toBeVisible({ timeout: 500 });
    await expect(prompt.getByRole("status")).toContainText("press the call or dictation button again");
    const done = prompt.getByRole("button", { name: "Got it" });
    await expect(done).toBeFocused();
    await test.info().attach("Microphone ready", {
      body: await prompt.locator(".container").screenshot(), contentType: "image/png",
    });
    // Enter closes the permissions tab on keydown, before keyup can reach it.
    await prompt.keyboard.down("Enter");
    await expect.poll(() => prompt.isClosed()).toBe(true);
    await page.keyboard.up("Enter");
    await expect(call).toHaveAttribute("data-call-state", "inactive");
    expect(await getTranscribeHits(serviceWorker)).toBe(0);
    await call.click();
    await expect(call).toHaveAttribute("data-call-state", "active");
    await call.click();
    await expect(call).toHaveAttribute("data-call-state", "inactive");
  });
});
