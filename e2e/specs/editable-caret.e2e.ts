import { test, expect } from "../fixtures/extension";
import { DEFAULT_TRANSCRIPT } from "../support/transcribe-response";

test("dictation replaces a selection in a plain editable field and leaves the caret there", async ({ context }) => {
  const page = await context.newPage();
  await page.goto("https://hey.pi.ai/");
  await page.evaluate(() => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.id = "note";
    field.textContent = "keep this and that";
    document.body.append(field);
    field.focus();
    window.getSelection()!.setBaseAndExtent(field.firstChild!, 9, field.firstChild!, 5);
  });
  const button = page.locator(".saypi-dictation-button:visible");
  await expect(button).toHaveCount(1);
  await button.click();
  const field = page.locator("#note");
  await expect(field).toHaveText("keep " + DEFAULT_TRANSCRIPT + " and that", { timeout: 15000 });
  expect(await field.evaluate((el) => {
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(el);
    range.setStart(selection.anchorNode!, selection.anchorOffset);
    return [selection.isCollapsed, range.toString()];
  })).toEqual([true, " and that"]);
});
