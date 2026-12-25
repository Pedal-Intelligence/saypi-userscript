import type { BrowserContext, Page, Worker } from "@playwright/test";
import { test, expect } from "../fixtures/extension";
import { DEFAULT_TRANSCRIPT } from "../support/transcribe-response";
import { openSurface } from "../support/settings";

const uploads = (worker: Worker) => worker.evaluate(async () =>
  (await (await fetch("https://api.saypi.ai/__transcribe-hits")).json()).vocabularies as (string | null)[]);
const stored = (worker: Worker) => worker.evaluate(async () =>
  (await chrome.storage.local.get("dictionaryTerms")).dictionaryTerms ?? []);

async function openSettings(context: BrowserContext, extensionId: string) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/settings.html`);
  await openSurface(page, "dictation");
  const section = page.locator("#dictionary");
  await expect(section.getByRole("textbox")).toBeEnabled();
  return { page, section };
}

async function openForm(page: Page) {
  await page.route("https://hey.pi.ai/", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html lang="en"><textarea aria-label="Note" style="width:360px;height:80px"></textarea>
      <input aria-label="Other"></html>`,
  }));
  await page.goto("https://hey.pi.ai/");
  const note = page.getByLabel("Note");
  await note.focus();
  const mic = page.locator(".saypi-dictation-button:visible");
  await expect(mic).toHaveCount(1);
  await mic.click();
  await expect(note).toHaveValue(new RegExp(DEFAULT_TRANSCRIPT, "i"), { timeout: 20_000 });
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
  return note;
}

test("words added in Settings go with every upload", async ({ context, extensionId, serviceWorker }) => {
  const { page: settings, section } = await openSettings(context, extensionId);
  const input = section.getByRole("textbox");
  await input.fill("Cadogan");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();
  // A real paste event, with the line breaks a single-line box would drop.
  await input.evaluate(el => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "Siobhán\nkubectl, cadogan");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(section.locator("#dictionary-terms bdi")).toHaveText(["Cadogan", "Siobhán", "kubectl"]);
  await expect(section.locator("#dictionary-count")).toHaveText("3 of 50");
  await section.getByRole("button", { name: "Remove kubectl" }).click();
  await section.getByRole("button", { name: "Undo" }).click();
  await expect(section.locator("#dictionary-terms bdi")).toHaveText(["Cadogan", "Siobhán", "kubectl"]);
  await section.getByRole("button", { name: "Remove kubectl" }).click();
  await expect(section.locator("#dictionary-count")).toHaveText("2 of 50");

  for (const width of [900, 390]) {
    await settings.setViewportSize({ width, height: 800 });
    expect(await settings.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  }

  await openForm(await context.newPage());
  const sent = await uploads(serviceWorker);
  expect(sent.length).toBeGreaterThan(0);
  expect(new Set(sent)).toEqual(new Set(['["Cadogan","Siobhán"]']));
});

test("a corrected name can be remembered where it was fixed", async ({ context, page, extensionId, serviceWorker }) => {
  const note = await openForm(page);
  // An empty dictionary adds nothing to the request.
  expect(new Set(await uploads(serviceWorker))).toEqual(new Set([null]));

  await note.evaluate((el: HTMLTextAreaElement) => {
    const at = el.value.toLowerCase().indexOf("test");
    el.focus();
    el.setSelectionRange(at, at + 4);
  });
  await page.keyboard.type("Tess");
  const offer = page.locator(".saypi-remember-word");
  await expect(offer).toContainText("Remember “Tess”?", { timeout: 8_000 });
  await expect(note).toBeFocused();
  const box = (await offer.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);

  // The page cannot accept on the user's behalf.
  await offer.getByRole("button", { name: "Remember" }).evaluate((el: HTMLElement) => el.click());
  expect(await stored(serviceWorker)).toEqual([]);

  await offer.getByRole("button", { name: "Remember" }).click();
  await expect(offer).toContainText("Added “Tess”");
  expect(await stored(serviceWorker)).toEqual(["Tess"]);
  const { section } = await openSettings(context, extensionId);
  await expect(section.locator("#dictionary-terms bdi")).toHaveText(["Tess"]);
});
