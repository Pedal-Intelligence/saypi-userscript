import { resolve } from "node:path";
import { test, expect } from "../fixtures/extension";

test("Pi Focus fills the window, follows the system until toggled and restores chat", async ({context}) => {
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.addInitScript(() => {
    localStorage.setItem("userViewPreference", "immersive");
    document.addEventListener("DOMContentLoaded", () => {
      // The desktop nav no longer carries the old lg:flex utility (#685).
      document.body.insertAdjacentHTML("afterbegin", `
        <nav data-testid="side-navbar" style="position:fixed; z-index:999">
          <div class="pt-4 pb-4"><div class="flex flex-col items-start"></div></div>
          Chat history
        </nav><div class="flex items-center grow"></div>
        <a href="#history">An underlying chat link</a>`);
    });
  });
  await page.goto("https://pi.ai/talk");
  const call = page.locator("#saypi-callButton");
  await expect(page.locator("html")).toHaveClass(/immersive-view/, {timeout: 20000});
  const nav = page.locator("nav");
  await expect(nav).toBeHidden();
  const scene = page.locator("#saypi-talkButton canvas");
  await expect(scene).toBeVisible();
  await expect(scene).toHaveCount(1);
  await expect(page.locator("html")).toHaveAttribute("data-saypi-theme", "dark");
  await expect(call.locator("path.background")).toHaveCSS("fill", "rgb(153, 229, 189)");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-saypi-theme", "light");
  await page.locator("#saypi-themeToggleButton").click();
  await expect(page.locator("html")).toHaveAttribute("data-saypi-theme", "dark");
  await page.setViewportSize({width:390,height:844});
  await expect(call).toBeInViewport();
  await call.click({ trial: true });
  await page.locator("#saypi-exit-button").click();
  await expect(scene).toHaveCount(0);
  await expect(nav).toBeVisible();
  await expect(page.locator("#saypi-prompt-controls-container #saypi-callButton")).toBeVisible();
  const launcher = nav.locator(".immersive-mode-button");
  await launcher.press("Enter");
  await expect(scene).toHaveCount(1);
  const close = page.locator("#saypi-exit-button");
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#saypi-themeToggleButton")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(call).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(call).toBeFocused();

  // An auth dialog above Focus owns keyboard navigation until it closes.
  await page.evaluate(() => {
    const dialog = document.createElement("dialog");
    dialog.innerHTML = '<button>Sign in</button><button>Later</button>';
    document.body.append(dialog);
    dialog.showModal();
  });
  await page.keyboard.press("Tab");
  await expect(page.locator("dialog button").last()).toBeFocused();
  await page.locator("dialog").evaluate((dialog: HTMLDialogElement) => dialog.close());
  await page.evaluate(() => {
    document.body.classList.add("focus"); // Idle while a confirmation is open.
    const auth = document.createElement("div");
    auth.className = "saypi-auth-prompt";
    auth.setAttribute("role", "dialog");
    auth.setAttribute("aria-modal", "true");
    auth.innerHTML = '<button>Sign in</button><button>Dismiss</button>';
    document.body.append(auth);
    auth.querySelector("button")!.focus();
  });
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", {name: "Dismiss"})).toBeFocused();
  await expect(page.getByRole("button", {name: "Dismiss"})).toHaveCSS("opacity", "1");
  await page.locator('[aria-modal="true"]').evaluate(dialog => dialog.remove());

  // A non-modal reminder joins the controls instead of releasing Tab into chat.
  await page.evaluate(() => {
    const toast = document.createElement("div");
    toast.className = "saypi-auth-prompt saypi-auth-toast visible";
    toast.innerHTML = "<button>Later</button>";
    document.body.append(toast);
    document.body.insertAdjacentHTML("beforeend", '<button id="behind-focus">Chat</button>');
  });
  const later = page.locator(".saypi-auth-toast button");
  await later.focus();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(later).toBeFocused();
  await page.locator(".saypi-auth-toast").evaluate(toast => toast.remove());
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(scene).toHaveCount(0);
  await expect(nav).toBeVisible();
  await expect(launcher).toBeFocused();

  // Mobile also has a screen lock between the theme and call controls.
  await page.evaluate(() => {
    document.documentElement.classList.add("mobile-device");
    document.body.classList.add("dark");
  });
  await page.keyboard.press("Space");
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const lock = page.locator("#saypi-lockButton");
  await expect(lock).toBeFocused();
  await expect(lock).toHaveAccessibleName(/.+/);
  await expect(page.locator("#saypi-talkButton")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(lock.locator("svg path").first()).toHaveCSS("fill", "rgb(243, 245, 232)");
  await page.keyboard.press("Tab");
  await expect(call).toBeFocused();
  await lock.press("Enter");
  const unlock = page.locator("#saypi-unlockButton");
  await expect(unlock).toBeVisible();
  await expect(unlock).toHaveCSS("animation-name", "none");
  await expect(page.locator("#saypi-touch-absorber")).toHaveCSS("background-color", "rgb(12, 23, 23)");
  await expect(page.locator("#saypi-locked-text")).toHaveCSS("color", "rgb(243, 245, 232)");
  // A collapsed address bar must not expose the call button beneath the lock.
  const callBox = (await call.boundingBox())!;
  expect(await page.evaluate(({x, y, width, height}) =>
    document.elementFromPoint(x + width / 2, y + height / 2)?.id, callBox)).toBe("saypi-touch-absorber");
  await unlock.click(); // A short pointer tap must leave the screen locked.
  await expect(unlock).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(unlock).toBeFocused();
  await page.keyboard.press("Space");
  await expect(lock).toBeVisible();
  await close.press("Enter");
  await expect(launcher).toBeFocused();
  await launcher.click();
  await expect(close).toBeFocused();
  await close.click();
  await expect(launcher).toBeFocused();
});

test("Focus reacts to Pi playback and the existing fake microphone, and releases both on exit", async ({
  context, serviceWorker,
}) => {
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
  await page.addInitScript(() => localStorage.setItem("userViewPreference","immersive"));
  await page.route("https://pi.ai/api/chat/voice*", route => route.fulfill({
    path: resolve(import.meta.dirname, "../fixtures/voices/onyx.mp3"), contentType: "audio/mpeg",
  }));
  await page.goto("https://pi.ai/talk");
  const scene = page.locator(".saypi-focus");
  await expect(scene).toHaveAttribute("data-phase", "idle", { timeout: 20000 });
  await expect(page.locator("#saypi-exit-button")).toBeFocused();
  const call = page.locator("#saypi-callButton");
  await call.hover();
  const tip = page.locator(".saypi-tooltip.visible");
  await expect(tip).toBeVisible();
  const status = await page.locator(".saypi-focus-status").boundingBox();
  expect((await tip.boundingBox())!.y).toBeGreaterThanOrEqual(status!.y + status!.height);

  const audio = page.locator("audio#saypi-audio-main");
  await audio.evaluate(async (a: HTMLAudioElement) => {
    a.src = "https://pi.ai/api/chat/voice?voice=voice4&messageSid=focus";
    a.muted = false;
    a.loop = true;
    await new Promise<void>(resolve => a.addEventListener("loadedmetadata", () => resolve(), { once: true }));
    a.dispatchEvent(new Event("play"));
  });
  await expect(scene).toHaveAttribute("data-phase", "idle");
  await audio.evaluate((a: HTMLAudioElement) => a.play());
  await expect(scene).toHaveAttribute("data-phase", "pi");
  await audio.evaluate(a => a.dispatchEvent(new Event("waiting")));
  await expect(scene).toHaveAttribute("data-phase", "thinking");
  await audio.evaluate(a => {
    a.dispatchEvent(new Event("playing"));
  });
  await expect(scene).toHaveAttribute("data-phase", "pi");
  const colors = await call.evaluate(el =>
    ["path.background","path.phone-receiver"].map(s => getComputedStyle(el.querySelector(s)!).fill));
  expect(colors).toEqual(["rgb(18, 118, 83)", "rgb(255, 250, 240)"]);
  expect(await audio.evaluate((a: HTMLAudioElement) => !a.paused && !a.muted)).toBe(true);
  await audio.evaluate((a: HTMLAudioElement) => a.pause());
  await expect(scene).toHaveAttribute("data-phase", "idle");
  // Count level-only events at the existing offscreen bridge. No samples
  // are sent to the page and the fake mic exercises the real VAD pipeline.
  await serviceWorker.evaluate(() => {
    const scope = globalThis as typeof globalThis & { heardLevel?: boolean };
    chrome.runtime.onMessage.addListener(function heard(msg) {
      if (msg.type === "VAD_FRAME_PROCESSED" && msg.focusLevel > 0) {
        scope.heardLevel = true;
        chrome.runtime.onMessage.removeListener(heard);
      }
    });
  });
  await call.click();
  await expect(scene).toHaveAttribute("data-phase", "user", { timeout: 15000 });
  await expect.poll(() => serviceWorker.evaluate(() =>
    (globalThis as typeof globalThis & { heardLevel?: boolean }).heardLevel)).toBe(true);
  await page.locator("#saypi-exit-button").click();
  await expect(scene).toHaveCount(0);
  await expect(page.locator("#saypi-prompt-controls-container #saypi-callButton")).toBeVisible();
});

for (const view of ["Focus", "the composer"]) {
  test(`Hanging up from ${view} stops Pi mid-reply (#841)`, async ({ context }) => {
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem("userViewPreference", "immersive"));
    await page.route("https://pi.ai/api/chat/voice*", route => route.fulfill({
      path: resolve(import.meta.dirname, "../fixtures/voices/onyx.mp3"), contentType: "audio/mpeg",
    }));
    await page.goto("https://pi.ai/talk");
    const scene = page.locator(".saypi-focus");
    const call = page.locator("#saypi-callButton");
    const audio = page.locator("audio#saypi-audio-main");
    await expect(scene).toHaveAttribute("data-phase", "idle", { timeout: 15000 });
    // Give the VAD one voice turn, then silence so it cannot interrupt Pi.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech", { detail: { loop: false } })));
    await page.locator("#saypi-prompt").evaluate((editor: HTMLTextAreaElement) => {
      editor.addEventListener("keydown", event => {
        if (event.key === "Enter" && editor.value.trim()) {
          editor.value = "";
          editor.dataset.sent = "true";
        }
      });
    });
    await call.click();
    await expect(page.locator("#saypi-prompt")).toHaveAttribute("data-sent", "true", { timeout: 30000 });
    await audio.evaluate(async (a: HTMLAudioElement) => {
      a.src = "https://pi.ai/api/chat/voice?voice=voice4&messageSid=reply";
      a.muted = false;
      a.loop = true;
      await a.play();
    });
    await expect(scene).toHaveAttribute("data-phase", "pi");
    if (view === "the composer") {
      await page.locator("#saypi-exit-button").click();
      await expect(scene).toHaveCount(0);
    }
    await expect(audio).toHaveJSProperty("paused", false);
    await call.click();
    await expect(call).toHaveAttribute("data-call-state", "inactive");
    await expect(audio).toHaveJSProperty("paused", true, { timeout: 1500 });
    await page.close();
  });
}
