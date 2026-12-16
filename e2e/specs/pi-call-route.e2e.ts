import { test, expect } from "../fixtures/extension";
import { hasOffscreenDocument } from "../support/lifecycle";

for (const [start, destination] of [
  ["/talk/one", "/talk/two"],
  ["/talk", "/talk/history"],
  ["/talk/one", "/profile/settings"],
]) {
  test(`Pi Focus stops listening on ${start} → ${destination} (#833)`, async ({ context, serviceWorker }) => {
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem("userViewPreference", "immersive"));
    await page.goto("https://pi.ai" + start);
    const call = page.locator("#saypi-callButton");
    await expect(page.locator(".saypi-focus")).toHaveAttribute("data-phase", "idle", { timeout: 15000 });
    await call.click();
    await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15000 });
    await page.evaluate(path => {
      history.pushState(null, "", path);
      if (path === "/profile/settings") document.getElementById("mock-mount")!.replaceChildren();
    }, destination);
    await expect(page.locator(".saypi-focus")).toHaveCount(0);
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
    if (destination === "/profile/settings") {
      // The toolbar is absent on Settings. Recreate it as Pi does on Back.
      await page.evaluate(() => {
        history.back();
        document.getElementById("mock-mount")!.innerHTML =
          '<div><div><textarea enterkeyhint="enter" placeholder="What next?"></textarea></div></div>';
      });
    }
    await expect(call).toHaveAttribute("data-call-state", "inactive");
    await expect(page.locator("#saypi-prompt")).toHaveValue("");
    await page.close();
  });
}

test("Pi Focus keeps listening when its own first voice turn gets a thread URL (#833)", async ({ context, serviceWorker }) => {
  const page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem("userViewPreference", "immersive"));
  await page.goto("https://pi.ai/talk");
  const call = page.locator("#saypi-callButton");
  const scene = page.locator(".saypi-focus");
  await expect(scene).toHaveAttribute("data-phase", "idle", { timeout: 15000 });
  await page.locator("#saypi-prompt").evaluate((editor: HTMLTextAreaElement) => {
    editor.addEventListener("keydown", event => {
      if (event.key !== "Enter" || !editor.value.trim()) return;
      editor.value = "";
      history.replaceState(null, "", "/talk/first");
    });
  });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech", { detail: { loop: false } })));
  await call.click();
  await expect(page).toHaveURL(/\/talk\/first$/, { timeout: 30000 });
  // Exercise the new thread in Focus and return to the original handset.
  await expect(scene).toHaveAttribute("data-phase", /thinking|waiting|listening/);
  await page.locator("#saypi-exit-button").click();
  await expect(page.locator("#saypi-prompt-controls-container #saypi-callButton")).toBeVisible();
  await expect(call).toHaveAttribute("data-call-state", "active");
  await page.evaluate(() => history.pushState(null, "", "/talk/another"));
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
  await page.close();
});
