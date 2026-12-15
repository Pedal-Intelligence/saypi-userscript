import { readFileSync } from "node:fs";
import { test, expect } from "../fixtures/extension";
import { hasOffscreenDocument } from "../support/lifecycle";
import { DEFAULT_TRANSCRIPT } from "../support/transcribe-response";

const composer = readFileSync(new URL("../../test/fixtures/chatgpt-guest-composer.html", import.meta.url), "utf8");

test("the signed-out ChatGPT composer preserves native controls and sends the voice turn once (#791)", async ({
  context, serviceWorker,
}) => {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: true }));
  const page = await context.newPage();
  await page.route("https://chatgpt.com/", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html>
      <style>
        main { margin-top: 40vh }
        .actions { display: flex; justify-content: end; align-items: center }
        .native { width: 44px; height: 44px }
      </style>
      <main>
        ${composer}
        <output></output>
      </main>
      <script>
        const form = document.querySelector("form");
        const submit = document.querySelector("[data-composer-submit]");
        form.oninput = event => {
          if (!(event instanceof InputEvent) || !event.target.matches("#mobile-composer-prompt")) return;
          submit.hidden = false;
          submit.removeAttribute("aria-disabled");
        };
        form.onsubmit = event => {
          event.preventDefault();
          document.querySelector("output").append(new FormData(form).get("prompt"));
        };
      </script>`,
  }));
  await page.goto("https://chatgpt.com/");
  const call = page.locator(".actions #saypi-callButton");
  await expect(call).toBeVisible();
  await expect(page.locator("textarea")).toHaveId("mobile-composer-prompt");
  expect(await call.evaluate(button => (button as HTMLButtonElement).form === null)).toBe(true);
  await expect(page.locator(".actions > :nth-child(2) [data-composer-submit]")).toHaveCount(1);
  await expect(page.locator(".actions")).not.toHaveAttribute("id");
  for (const width of [1140, 360]) {
    await page.setViewportSize({ width, height: 740 });
    await page.locator("[data-start-dictation]").click({ trial: true });
    await call.click({ trial: true });
    expect(await call.boundingBox()).toMatchObject({ width: 44, height: 44 });
    expect(await call.locator("svg").boundingBox()).toMatchObject({ width: 32, height: 32 });
    await expect(call).toHaveCSS("border-width", "0px");
    await test.info().attach(`Guest controls at ${width}px`, {
      body: await page.locator(".actions").screenshot(),
      contentType: "image/png",
    });
  }
  await page.locator("[data-start-dictation]").focus();
  await page.keyboard.press("Tab");
  await expect(call).toBeFocused();
  await expect(call).toHaveCSS("outline-style", "solid");
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech")));
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  await page.keyboard.press("Enter");
  await expect(call).toHaveAttribute("data-call-state", "active");
  await expect(page.locator("output")).toHaveText(DEFAULT_TRANSCRIPT, { timeout: 30_000 });
  await expect(call).toBeFocused();
  await call.click({ trial: true, timeout: 3_000 });
  await page.keyboard.press("Space");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await expect(page.locator("output")).toHaveText(DEFAULT_TRANSCRIPT);
});
