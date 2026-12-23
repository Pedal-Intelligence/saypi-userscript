import type { Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { watchOffscreenTrack } from "../support/offscreen-track";
import { test, expect } from "../fixtures/extension";
import { seedAutoSubmitFalse, openDecoratedPiPage, getTranscribeHits } from "../support/dictation";
import { evictServiceWorker, reacquireServiceWorker } from "../support/lifecycle";

// Read the local fixture directly so that checking for zero requests does
// not itself depend on waking the evicted worker.
async function reports() {
  const url = `https://127.0.0.1:${process.env.SAYPI_E2E_API_PORT}/__call-reports`;
  return (await fetch(url)).json();
}

async function noteField(page: Page, extensionId: string) {
  const editor = () => page.frames().find(frame => frame.url().startsWith(`chrome-extension://${extensionId}/call-note.html#`));
  await expect.poll(() => !!editor()).toBe(true);
  const field = editor()!.locator("textarea");
  await expect(field).toBeEnabled();
  return field;
}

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
  await expect(notice.getByRole("button")).toHaveCount(3);
  const report = notice.getByRole("button",{name:"Report a problem"});
  await report.evaluate((button: HTMLButtonElement) => button.click());
  expect(await reports()).toEqual([]);
  const draft = await prompt.inputValue();
  await report.press("Enter");
  await page.keyboard.press("Escape");
  await expect(report).toBeFocused();
  await expect(prompt).toHaveValue(draft);
  expect(await reports()).toEqual([]);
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
  expect(await reports()).toEqual([]);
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
    const trigger = page.getByRole("button",{name:"Report a problem"});
    await expect(trigger).toBeFocused();
    await expect(trigger).toBeInViewport({ratio:1});
    if (site === "ChatGPT") {
      // Cancel sits directly above the inactive handset in short Focus windows.
      await page.setViewportSize({ width: 400, height: 400 });
      await trigger.press("Enter");
      const editor = await noteField(page, extensionId);
      for (let i = 0; i < 5; i++) await page.keyboard.press("Tab");
      await expect(editor).toBeFocused();
      await page.keyboard.press("Tab");
      const box = (await call.boundingBox())!;
      await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2, { delay: 30 });
      await expect.poll(() => page.frames().some(frame => frame.url().includes("/call-note.html#"))).toBe(false);
      await expect(call).toHaveAttribute("data-call-state", "inactive");
      await expect(trigger).toBeVisible();
      expect(await reports()).toEqual([]);
    }
    await page.setViewportSize({width:390,height:844});
    await trigger.press("Enter");
    // Focus sees only a closed shadow host. Move through Close, the three
    // choices and the optional note using the actual browser keyboard.
    await expect.poll(() => page.evaluate(() => document.activeElement?.shadowRoot === null &&
      document.activeElement?.parentElement?.classList.contains("saypi-call-recovery-slot"))).toBe(true);
    expect(await reports()).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(page.locator(".saypi-focus")).toBeVisible();
    await trigger.press("Enter");
    const field = await noteField(page, extensionId);
    for (let i=0;i<5;i++) await page.keyboard.press("Tab");
    await expect(field).toBeFocused();
    const note = site === "Claude" ? "Simulate failure" : "Switched headphones";
    await page.keyboard.type(note);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Space");
    await expect(page.getByRole("status").filter({hasText:site === "Claude" ? "confirm delivery" : "Thanks for letting us know"})).toBeVisible();
    const recorded = await reports();
    expect(recorded).toHaveLength(1);
    expect(recorded[0].clean).toBe(true);
    expect(JSON.parse(recorded[0].body)).toEqual({problem:"ended", assistant:site.toLowerCase(), stage:"listening", note});
    await expect(trigger).toHaveCount(0);
    await expect(retry).toBeFocused();
    await page.setViewportSize({width:320,height:180});
    await page.keyboard.press("Tab");
    await expect(dismiss).toBeFocused();
    await expect(dismiss).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Space");
    await expect(retry).toHaveCount(0);
    await expect(call).toBeFocused();
    await expect(call).toHaveAttribute("data-call-state", "inactive");
  });
}

test("the chat page cannot read an optional report note, even if the person cancels", async ({
  serviceWorker, context, extensionId,
}) => {
  await seedAutoSubmitFalse(serviceWorker);
  const page = await context.newPage();
  const url = "https://chatgpt.com/";
  const markup = readFileSync(new URL("../../test/fixtures/chatgpt-guest-composer.html", import.meta.url), "utf8");
  await page.setViewportSize({width:390,height:844});
  await page.route(url, route=>route.fulfill({ contentType:"text/html", body:
    `<!doctype html><style>body{font:16px system-ui;margin:0;color:#242424}h3{margin:18px;font-size:18px;font-weight:550}
    form>div:last-child,.actions{display:flex;align-items:center;justify-content:space-between;gap:6px}
    form button:not([id]){font:14px system-ui;border:0;border-radius:20px;padding:8px;background:#eee}form{position:fixed;bottom:15px;left:12px;right:12px;padding:12px;border:1px solid #ccc;border-radius:20px}textarea{font:16px system-ui;border:none;width:90%;resize:none}</style>
    <body><h3>ChatGPT</h3>${markup}` }));
  await page.goto(url);
  const call = page.locator("#saypi-callButton");
  await call.click();
  await expect.poll(() => getTranscribeHits(serviceWorker), { timeout: 30000 }).toBeGreaterThan(0);
  await evictServiceWorker(context, page, extensionId);
  const report = page.getByRole("button",{name:"Report a problem"});
  await expect(report).toBeVisible();
  expect(await page.locator(".saypi-vad-status-indicator").isVisible()).toBe(false);
  const draft = page.locator("textarea[data-mobile-composer-prompt]");
  await draft.fill("Keep my draft here");
  await report.click();
  await page.evaluate(() => {
    document.body.dataset.sawNote = "no";
    for (const type of ["keydown","beforeinput","input","keyup","keypress","compositionupdate"]) {
      window.addEventListener(type, event=>{
        if ((event instanceof KeyboardEvent && event.key.length===1) ||
          (event instanceof InputEvent && event.data) || event instanceof CompositionEvent) {
          document.body.dataset.sawNote = "yes";
        }
      },true);
    }
  });
  const field = await noteField(page, extensionId);
  await page.screenshot({path:test.info().outputPath("in-chat-report.png")});
  for(let i=0;i<5;i++) await page.keyboard.press("Tab");
  await expect(field).toBeFocused();
  await page.keyboard.type("cancelled private note");
  await expect(field).toHaveValue("cancelled private note");
  await expect(page.locator("body")).toHaveAttribute("data-saw-note","no");
  await page.keyboard.press("Escape");
  await expect(report).toBeFocused();
  await expect(draft).toHaveValue("Keep my draft here");
  await report.press("Space");
  await expect(await noteField(page, extensionId)).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(report).toBeFocused();
  expect(await reports()).toEqual([]);
  await expect(call).toHaveAttribute("data-call-state","inactive");
});
