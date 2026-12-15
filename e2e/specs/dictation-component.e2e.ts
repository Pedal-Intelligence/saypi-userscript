import { test, expect } from "../fixtures/extension";

test.beforeEach(async ({ page }) => {
  await page.route("https://hey.pi.ai/", route => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><input aria-label="Outside"><div id="host"></div>',
  }));
  await page.goto("https://hey.pi.ai/");
  await expect(page.locator(".saypi-dictation-button")).toHaveCount(1);
  await page.locator("#host").evaluate(host => {
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>input,textarea {display:block;width:360px;height:40px}</style>
      <textarea aria-label="Note">Leave Friday at six.</textarea>
      <input aria-label="Reply">
      <input type="password">
      <input readonly>
      <button>Other</button>
    `;
  });
});

test("dictates into an open component and preserves the surrounding draft", async ({ page }) => {
  const field = page.getByLabel("Note");
  await field.focus();
  await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(6, 12));
  const mic = page.locator(".saypi-dictation-button:visible");
  await expect(mic).toHaveCount(1, { timeout: 1800 });
  await mic.click();
  await expect(field).toHaveValue(/^Leave (?!Friday).+ at six\.$/, { timeout: 20000 });
  await expect(page.getByLabel("Outside")).toHaveValue("");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
});

test("keyboard and active dictation follow the focused component field only", async ({ page }) => {
  const note = page.getByLabel("Note");
  const reply = page.getByLabel("Reply");
  const outside = page.getByLabel("Outside");
  const mic = page.locator(".saypi-dictation-button:visible");
  await outside.focus();
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await note.focus();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 1800 });
  await page.keyboard.press("Tab");
  await expect(reply).toBeFocused();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/);
  await page.keyboard.press("F2");
  await expect(mic).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Space");
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
  await page.keyboard.press("Shift+Tab");
  await expect(reply).toBeFocused();
  await expect(mic).toHaveCount(1);
  await outside.focus();
  await expect(mic).toHaveCount(1);
  await page.keyboard.press("F2");
  await expect(mic).toBeFocused();
});

test("a component lock, password or removal cannot leave a hot mic", async ({ page }) => {
  const field = page.getByLabel("Reply");
  const mic = page.locator(".saypi-dictation-button:visible");
  const running = page.locator('.saypi-dictation-button:not([aria-label="Start dictation"])');
  await field.focus();
  await expect(mic).toHaveCount(1, { timeout: 1800 });
  await mic.click();
  await field.evaluate((el: HTMLInputElement) => { el.readOnly = true; });
  await expect(mic).toHaveCount(0);
  await expect(running).toHaveCount(0);
  await field.evaluate((el: HTMLInputElement) => { el.readOnly = false; });
  await expect(mic).toHaveCount(1);
  await mic.click();
  await page.locator("input[type=password]").focus();
  await expect(mic).toHaveCount(0);
  await expect(running).toHaveCount(0);
  await page.locator("input[readonly]").focus();
  await expect(mic).toHaveCount(0);
  await field.focus();
  await mic.click();
  await page.locator("#host").evaluate(el => el.remove());
  await expect(page.locator(".saypi-dictation-button")).toHaveCount(1);
  await expect(running).toHaveCount(0);
  await expect(mic).toHaveCount(0);
});

test("leaves closed components alone", async ({ page }) => {
  await page.evaluate(() => {
    const host = document.createElement("div");
    document.body.append(host);
    const field = document.createElement("textarea");
    host.attachShadow({ mode: "closed" }).append(field);
    field.focus();
  });
  await expect(page.locator(".saypi-dictation-button:visible")).toHaveCount(0);
});

test("entering an unsupported component editor stops dictation and does not offer a context-menu start", async ({ page, serviceWorker }) => {
  await page.getByLabel("Reply").focus();
  const mic = page.locator(".saypi-dictation-button:visible");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await page.locator("#host").evaluate(host => {
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    editor.textContent = "Different document";
    host.shadowRoot!.append(editor);
    editor.focus();
  });
  await expect(mic).toHaveCount(0, { timeout: 1400 });
  const result = await serviceWorker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: "https://hey.pi.ai/*" });
    return chrome.tabs.sendMessage(tab.id!, { type: "start-dictation-from-context-menu" });
  });
  expect(result.success).toBe(true);
  await expect(mic).toHaveCount(0);
  await expect(page.locator('.saypi-dictation-button:not([aria-label="Start dictation"])')).toHaveCount(0);
});

for (const component of [false, true]) {
  test(`revisiting another form stops recording (component ${component})`, async ({ page }) => {
    await page.evaluate(component => {
      const host = document.createElement("section");
      document.body.append(host);
      const root = component ? host.attachShadow({ mode: "open" }) : host;
      root.innerHTML = '<form><input id="one" style="width:300px;height:40px"></form>' +
        '<form><input id="two" style="width:300px;height:40px"></form>';
    }, component);
    const first = page.locator("#one");
    const second = page.locator("#two");
    await second.focus();
    await first.focus();
    const mic = page.locator(".saypi-dictation-button:visible");
    await mic.click();
    await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
    await page.keyboard.press("Tab");
    await expect(second).toBeFocused();
    await expect(mic).toHaveAttribute("aria-label", "Start dictation", { timeout: 1400 });
    await expect(page.locator('.saypi-dictation-button:not([aria-label="Start dictation"])')).toHaveCount(0);
  });
}

test("uses form ownership even for fields positioned outside their forms", async ({ page }) => {
  await page.evaluate(() => {
    document.body.innerHTML = '<form id="a"></form><form id="b"></form>' +
      '<input form="a" id="one" style="width:300px;height:40px">' +
      '<input form="b" id="two" style="width:300px;height:40px">';
  });
  await page.locator("#one").focus();
  const mic = page.locator(".saypi-dictation-button:visible");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await page.keyboard.press("Tab");
  await expect(page.locator("#two")).toBeFocused();
  await expect(mic).toHaveAttribute("aria-label", "Start dictation", { timeout: 1400 });
});
