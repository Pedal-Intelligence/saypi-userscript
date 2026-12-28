import type { BrowserContext, Page, Worker } from "@playwright/test";
import { test, expect } from "../fixtures/extension";
import { openDecoratedPiPage, seedAutoSubmitFalse } from "../support/dictation";
import type { MockSpeech } from "../support/mock-servers";
import { evictServiceWorker, hasOffscreenDocument, reacquireServiceWorker, triggerOffscreenShutdown } from "../support/lifecycle";
import { MOCK_VOICE_IDS } from "../support/voice-catalog";

const SITE = "https://hey.pi.ai/";
const PARAGRAPH = "The tide came in slowly that evening, and nobody on the pier paid it much attention. ".repeat(6).trim();

// Headless Chrome has neither shortcut handling nor a context menu, so raise
// the browser's own events in the worker. Everything after them is real.
const pressShortcut = (worker: Worker, command = "listen") => worker.evaluate(async command => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  (chrome.commands.onCommand as any).dispatch(command, tab);
}, command);
const chooseMenuItem = (worker: Worker) => worker.evaluate(async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  (chrome.contextMenus.onClicked as any).dispatch({ menuItemId: "listen", selectionText: "unused", frameId: 0 }, tab);
});
const speeches = (worker: Worker): Promise<MockSpeech[]> =>
  worker.evaluate(async () => (await fetch("https://api.saypi.ai/__speeches")).json());
const player = (page: Page) => page.locator(".saypi-listen");
const button = (page: Page, name: string) => player(page).getByRole("button", { name, exact: true });
const elapsed = async (page: Page) => Number(await player(page).getByRole("progressbar").getAttribute("value"));

async function signIn(worker: Worker) {
  await worker.evaluate(async () => {
    const expiresAt = Date.now() + 3_600_000;
    const claims = btoa(JSON.stringify({ sub: "listen-test", exp: expiresAt / 1000 }));
    await chrome.storage.local.set({
      jwtToken: `e30.${claims}.hermetic`, tokenExpiresAt: expiresAt,
      prefs_migration_completed: true, shareData: false,
    });
  });
}

async function openArticle(context: BrowserContext) {
  const page = await context.newPage();
  await page.route(SITE, route => route.fulfill({
    contentType: "text/html",
    // Pages often forbid everything they don't use themselves, media included.
    headers: { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" },
    body: `<!doctype html><html lang="en-GB"><nav><p>${PARAGRAPH} MENU</p></nav><h1>High water</h1>
      <article><p id="short">Read https://www.example.com/a?b=c first.</p><pre>rm -rf code</pre>
      <p>${PARAGRAPH}</p><p>${PARAGRAPH}</p><p>${PARAGRAPH}</p></article>
      <textarea id="note">Some words to change</textarea></html>`,
  }));
  await page.goto(SITE);
  await expect(page.locator(".saypi-dictation-button").first()).toBeAttached({ timeout: 20_000 });
  await page.bringToFront();
  return page;
}
const select = (page: Page, selector: string) => page.locator(selector).evaluate(element => getSelection()!.selectAllChildren(element));

test("reads the selection aloud on a page that forbids media", async ({ context, serviceWorker }) => {
  await signIn(serviceWorker);
  const assigned = await serviceWorker.evaluate(() => chrome.commands.getAll());
  expect(assigned.find(command => command.name === "listen")).toMatchObject({
    shortcut: expect.stringMatching(/L/), description: "Listen to the selected text, or to the page",
  });
  const page = await openArticle(context);
  await select(page, "#short");
  await chooseMenuItem(serviceWorker);
  await expect(button(page, "Pause")).toBeVisible();
  await expect.poll(() => elapsed(page), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(player(page)).toContainText("That’s the end.", { timeout: 15_000 });
  expect(await speeches(serviceWorker)).toEqual([
    // The catalog recommends an HD voice. We don't use it unasked.
    expect.objectContaining({ text: "Read example.com first.", voice: MOCK_VOICE_IDS.onyx, closed: true, fetches: 1 }),
  ]);
  await button(page, "Dismiss").click();
  await expect(player(page)).toHaveCount(0);
});

test("offers the article with its length, reads it part by part, and Stop leaves the rest unspent", async ({ context, serviceWorker }) => {
  await signIn(serviceWorker);
  const page = await openArticle(context);
  await pressShortcut(serviceWorker);
  await expect(player(page)).toContainText("Listen to this page? It takes about 2 min.");
  expect(await speeches(serviceWorker)).toEqual([]);
  await expect(button(page, "Play")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await speeches(serviceWorker)).filter(({ fetches }) => fetches).length, { timeout: 20_000 }).toBe(2);
  await button(page, "Stop").click();
  await expect(button(page, "Play")).toBeVisible();
  await page.waitForTimeout(1500);
  const asked = await speeches(serviceWorker);
  expect(asked.filter(({ fetches }) => fetches)).toHaveLength(2);
  expect(asked[0].text).toMatch(/^High water\nRead example\.com first\./);
  expect(asked.map(({ text }) => text).join()).not.toMatch(/MENU|rm -rf/);
});

test("pauses for a recording, and carries on when asked", async ({ context, serviceWorker }) => {
  await signIn(serviceWorker);
  const page = await openArticle(context);
  await pressShortcut(serviceWorker);
  await button(page, "Play").click();
  await expect(button(page, "Pause")).toBeVisible();
  await page.locator("#note").selectText();
  await pressShortcut(serviceWorker, "edit-selection");
  await expect(player(page)).toContainText("won’t talk over your call or dictation");
  // A click outside the edit cancels it, so Play works once the microphone is closed.
  await expect(async () => {
    await button(page, "Play").click({ timeout: 500 });
    await expect(button(page, "Pause")).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10_000 });
});

test("one listen at a time across tabs", async ({ context, serviceWorker }) => {
  await signIn(serviceWorker);
  const first = await openArticle(context);
  await pressShortcut(serviceWorker);
  await button(first, "Play").click();
  await expect(button(first, "Pause")).toBeVisible();
  const second = await openArticle(context);
  await pressShortcut(serviceWorker);
  await button(second, "Play").click();
  await expect(button(second, "Pause")).toBeVisible();
  await expect(button(first, "Play")).toBeVisible();
});

test("says so when there is no allowance left, and asks a signed-out user to sign in", async ({ context, serviceWorker }) => {
  const page = await openArticle(context);
  await page.locator("#short").evaluate(element => { element.textContent = "OUT OF CREDIT"; });
  await select(page, "#short");
  await pressShortcut(serviceWorker);
  await expect(page.getByRole("button", { name: /sign in/i }).first()).toBeVisible();
  await expect(player(page)).toHaveCount(0);

  await signIn(serviceWorker);
  await page.reload();
  await expect(page.locator(".saypi-dictation-button").first()).toBeAttached({ timeout: 20_000 });
  await page.locator("#short").evaluate(element => { element.textContent = "OUT OF CREDIT"; });
  await select(page, "#short");
  await pressShortcut(serviceWorker);
  await expect(player(page).getByRole("alert")).toHaveText("Voice paused - Add credits");
  await expect(player(page).getByRole("link", { name: "Add credits" })).toHaveAttribute("href", /\/app\/dashboard$/);
  expect(await speeches(serviceWorker)).toEqual([]);
});

test("the voice chosen in Settings is used", async ({ context, extensionId, serviceWorker }) => {
  await signIn(serviceWorker);
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extensionId}/settings.html`);
  await settings.locator('[data-sheet="more"]').first().click();
  const row = settings.getByRole("dialog").locator("#listen-voice-preference");
  const choice = row.getByRole("combobox", { name: "Voice for reading pages aloud" });
  await expect(choice).toBeEnabled();
  await expect(choice).toHaveValue("");
  await expect(row).not.toContainText("HD voices use more", { useInnerText: true });
  await choice.selectOption({ label: "Addison" });
  await expect(row).toContainText("HD voices use more of your monthly allowance.", { useInnerText: true });
  await expect(settings.locator("#listen-shortcut kbd")).toHaveText(/L/);

  const page = await openArticle(context);
  await select(page, "#short");
  await pressShortcut(serviceWorker);
  await expect.poll(async () => (await speeches(serviceWorker))[0]?.voice).toBe(MOCK_VOICE_IDS.addison);
});

test("on a chat page it doesn't disturb the conversation, and stays out of a live call", async ({ context, serviceWorker }) => {
  test.setTimeout(90_000);
  await seedAutoSubmitFalse(serviceWorker);
  await signIn(serviceWorker);
  const page = await openDecoratedPiPage(context);
  const call = page.locator("#saypi-callButton");
  await page.evaluate(() => {
    const words = Object.assign(document.createElement("p"), { id: "words", textContent: "A few words to read." });
    document.body.append(words);
    getSelection()!.selectAllChildren(words);
  });
  await page.bringToFront();
  await pressShortcut(serviceWorker);
  await expect(player(page)).toContainText("That’s the end.", { timeout: 20_000 });
  await expect(call).toHaveAttribute("data-call-state", "inactive");

  await button(page, "Dismiss").click();
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 20_000 });
  await select(page, "#words");
  await pressShortcut(serviceWorker);
  await expect(player(page)).toContainText("won’t talk over your call or dictation");
  expect(await speeches(serviceWorker)).toHaveLength(1);
  await expect(call).toHaveAttribute("data-call-state", "active");
});

/** Lasts about as long as a real part: 40 seconds. */
const LONG = `This goes on AT LENGTH. ${PARAGRAPH}`;
const setText = (page: Page, text: string) => page.locator("#short").evaluate((element, text) => { element.textContent = text; }, text);

test("follows its speech after the browser stopped the worker, and after other tabs close", async ({ context, extensionId, serviceWorker }) => {
  test.setTimeout(90_000);
  await signIn(serviceWorker);
  const page = await openArticle(context);
  await setText(page, LONG);
  // Chrome does this once a worker has had nothing to do for half a minute.
  await evictServiceWorker(context, page, extensionId);
  // The new worker only hears from pages that load from now on.
  const other = await openArticle(context);
  const worker = await reacquireServiceWorker(context);

  await page.bringToFront();
  await select(page, "#short");
  await pressShortcut(worker);
  await expect(button(page, "Pause")).toBeVisible();
  await expect.poll(() => elapsed(page), { timeout: 15_000 }).toBeGreaterThan(2);

  // The only tab that this worker knows of.
  await other.close();
  await page.waitForTimeout(1000);
  expect(await hasOffscreenDocument(worker)).toBe(true);
  const then = await elapsed(page);
  await expect.poll(() => elapsed(page), { timeout: 10_000 }).toBeGreaterThan(then + 2);
  expect(await speeches(worker)).toEqual([expect.objectContaining({ fetches: 1 })]);
});

test("pausing before the voice arrives doesn't cut it short later", async ({ context, serviceWorker }) => {
  test.setTimeout(90_000);
  await signIn(serviceWorker);
  const page = await openArticle(context);
  await setText(page, `${LONG} It is SLOW TO START.`);
  await select(page, "#short");
  await pressShortcut(serviceWorker);
  await expect.poll(async () => (await speeches(serviceWorker))[0]?.fetches, { timeout: 10_000 }).toBe(1);
  await button(page, "Pause").click();
  await expect(button(page, "Play")).toBeVisible();
  await button(page, "Play").click();
  // The player used to close half a minute after the pause.
  await expect.poll(() => elapsed(page), { timeout: 45_000 }).toBeGreaterThan(32);
  expect(await speeches(serviceWorker)).toEqual([expect.objectContaining({ fetches: 1 })]);
});

test("carries on if the player is gone by the time Play is pressed", async ({ context, serviceWorker }) => {
  await signIn(serviceWorker);
  const page = await openArticle(context);
  await setText(page, LONG);
  await select(page, "#short");
  await pressShortcut(serviceWorker);
  await expect.poll(() => elapsed(page), { timeout: 10_000 }).toBeGreaterThan(1);
  await button(page, "Pause").click();
  await expect(button(page, "Play")).toBeVisible();
  await triggerOffscreenShutdown(serviceWorker);
  await button(page, "Play").click();
  await expect.poll(async () => (await speeches(serviceWorker)).length, { timeout: 5_000 }).toBe(2);
  const then = await elapsed(page);
  await expect.poll(() => elapsed(page), { timeout: 10_000 }).toBeGreaterThan(then + 1);
});

test.describe("the player stays within reach", () => {
  /** Nothing covers it, and the page hasn't made it unusable. */
  const reachable = (page: Page) => page.evaluate(() => {
    const root = document.querySelector("custom-dialog")?.shadowRoot ?? document;
    const player = root.querySelector(".saypi-listen") ?? document.querySelector(".saypi-listen")!;
    const { left, top, width, height } = player.getBoundingClientRect();
    return player.contains((player.getRootNode() as Document | ShadowRoot).elementFromPoint(left + width / 2, top + height / 2));
  });

  test("in and out of a page's modal dialog", async ({ context, serviceWorker }) => {
    await signIn(serviceWorker);
    const page = await openArticle(context);
    await page.evaluate(text => {
      // Centred by a transform, and with little room, as many dialogs are.
      document.body.insertAdjacentHTML("beforeend", `<dialog style="position:fixed;top:50%;left:50%;margin:0;overflow:hidden;
        width:300px;height:120px;transform:translate(-50%,-50%)"><p id="notice"></p><button>OK</button></dialog>`);
      document.querySelector("#notice")!.textContent = text;
      document.querySelector("dialog")!.showModal();
    }, LONG);
    await select(page, "#notice");
    await pressShortcut(serviceWorker);
    await expect(button(page, "Pause")).toBeVisible();
    await expect.poll(() => reachable(page)).toBe(true);
    await button(page, "Pause").click({ timeout: 2000 });
    await button(page, "Play").click({ timeout: 2000 });
    await pressShortcut(serviceWorker);
    await expect(player(page).getByRole("button").first()).toBeFocused();

    // The dialog closes, and later opens again, over a listen that carries on.
    await page.evaluate(() => document.querySelector("dialog")!.close());
    await expect(player(page)).toBeVisible();
    await expect.poll(() => reachable(page)).toBe(true);
    await page.evaluate(() => document.querySelector("dialog")!.showModal());
    await expect.poll(() => reachable(page)).toBe(true);
    // A page may also throw its dialog away.
    await page.evaluate(() => document.querySelector("dialog")!.remove());
    await expect.poll(() => reachable(page)).toBe(true);
    await button(page, "Stop").click({ timeout: 2000 });
    expect(await speeches(serviceWorker)).toEqual([expect.objectContaining({ fetches: 1 })]);
  });

  test("when a web component opens a modal dialog", async ({ context, serviceWorker }) => {
    await signIn(serviceWorker);
    const page = await openArticle(context);
    await setText(page, LONG);
    await select(page, "#short");
    await pressShortcut(serviceWorker);
    await expect(button(page, "Pause")).toBeVisible();
    await page.evaluate(() => {
      const host = document.body.appendChild(document.createElement("custom-dialog"));
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = "<dialog><button>OK</button></dialog>";
      root.querySelector("dialog")!.showModal();
    });
    await expect.poll(() => reachable(page)).toBe(true);
    await button(page, "Pause").click({ timeout: 2000 });
    await page.evaluate(() => document.querySelector("custom-dialog")!.shadowRoot!.querySelector("dialog")!.close());
    await expect.poll(() => reachable(page)).toBe(true);
    await expect(page.locator("body > .saypi-listen")).toBeVisible();
  });

  test("over a page's full screen", async ({ context, serviceWorker }) => {
    await signIn(serviceWorker);
    const page = await openArticle(context);
    await setText(page, LONG);
    await select(page, "#short");
    await pressShortcut(serviceWorker);
    await expect(button(page, "Pause")).toBeVisible();
    await page.locator("article").evaluate(article => {
      article.addEventListener("click", () => void article.requestFullscreen(), { once: true });
    });
    await page.locator("article").click({ position: { x: 5, y: 5 } });
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.tagName)).toBe("ARTICLE");
    await expect.poll(() => reachable(page)).toBe(true);
    await page.evaluate(() => document.exitFullscreen());
    await expect(page.locator("body > .saypi-listen")).toBeVisible();
    await expect.poll(() => reachable(page)).toBe(true);
    await button(page, "Stop").click({ timeout: 2000 });
  });
});
