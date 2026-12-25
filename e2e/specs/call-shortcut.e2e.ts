import { readFileSync } from "node:fs";
import type { Page, Worker } from "@playwright/test";
import { test, expect } from "../fixtures/extension";
import { getTranscribeHits, openDecoratedPiPage, seedAutoSubmitFalse } from "../support/dictation";
import { evictServiceWorker, reacquireServiceWorker } from "../support/lifecycle";

// Headless Chrome has no shortcut handling to press keys at, so raise the
// browser's own event in the worker. Everything after the key press is real.
const pressShortcut = (worker: Worker) =>
  worker.evaluate(() => { (chrome.commands.onCommand as any).dispatch("toggle-call"); });

const toolbar = (worker: Worker) => worker.evaluate(async () => ({
  badge: await chrome.action.getBadgeText({}),
  title: await chrome.action.getTitle({}),
}));
const IDLE = { badge: "", title: "Say, Pi" };
const LIVE = { badge: "●", title: "Say, Pi: your microphone is on for Pi" };

const callState = (page: Page) => page.locator("#saypi-callButton");

test("the shortcut starts and ends a call from another tab, and the toolbar shows the live mic", async ({
  context, serviceWorker,
}) => {
  test.setTimeout(90_000);
  await seedAutoSubmitFalse(serviceWorker);
  const assigned = await serviceWorker.evaluate(() => chrome.commands.getAll());
  expect(assigned.find(command => command.name === "toggle-call")).toMatchObject({
    shortcut: expect.stringMatching(/M/), description: "Start or end a call",
  });
  const chat = await openDecoratedPiPage(context);
  const other = await context.newPage();
  await other.goto("about:blank");
  await other.bringToFront();
  await expect.poll(() => toolbar(serviceWorker)).toEqual(IDLE);

  await pressShortcut(serviceWorker);
  await expect(callState(chat)).toHaveAttribute("data-call-state", "active", { timeout: 20_000 });
  await expect.poll(() => toolbar(serviceWorker)).toEqual(LIVE);
  await expect.poll(() => getTranscribeHits(serviceWorker), { timeout: 30_000 }).toBeGreaterThan(0);

  await other.bringToFront();
  await pressShortcut(serviceWorker);
  await expect(callState(chat)).toHaveAttribute("data-call-state", "inactive");
  await expect.poll(() => toolbar(serviceWorker)).toEqual(IDLE);
  await expect.poll(() => serviceWorker.evaluate(async () =>
    (await chrome.storage.local.get("lastCallAssistant")).lastCallAssistant)).toBe("pi");
});

test("a stopped worker never leaves the toolbar claiming a live mic", async ({ context, serviceWorker, extensionId }) => {
  test.setTimeout(90_000);
  await seedAutoSubmitFalse(serviceWorker);
  const chat = await openDecoratedPiPage(context);
  await callState(chat).click();
  await expect(callState(chat)).toHaveAttribute("data-call-state", "active", { timeout: 20_000 });
  await expect.poll(() => toolbar(serviceWorker)).toEqual(LIVE);
  await evictServiceWorker(context, chat, extensionId);
  await expect(callState(chat)).toHaveAttribute("data-call-state", "inactive");
  // Nothing in this test wakes the worker. Losing the microphone does.
  const worker = await reacquireServiceWorker(context);
  await expect.poll(() => toolbar(worker)).toEqual(IDLE);
  await chat.locator(".saypi-call-recovery-retry").press("Enter");
  await expect.poll(() => toolbar(worker), { timeout: 20_000 }).toEqual(LIVE);
});

for (const exit of ["closing the tab", "leaving the page"]) {
  test(`${exit} clears the toolbar`, async ({ context, serviceWorker }) => {
    await seedAutoSubmitFalse(serviceWorker);
    const chat = await openDecoratedPiPage(context);
    await context.newPage();
    await chat.bringToFront();
    await callState(chat).click();
    await expect.poll(() => toolbar(serviceWorker), { timeout: 20_000 }).toEqual(LIVE);
    if (exit === "closing the tab") await chat.close();
    else await chat.goto("about:blank");
    await expect.poll(() => toolbar(serviceWorker)).toEqual(IDLE);
  });
}

test("hanging up works while the page in the call is stuck, and starts nothing in the chat in front", async ({
  context, serviceWorker,
}) => {
  test.setTimeout(90_000);
  await seedAutoSubmitFalse(serviceWorker);
  const chat = await openDecoratedPiPage(context);
  await callState(chat).click();
  await expect(callState(chat)).toHaveAttribute("data-call-state", "active", { timeout: 20_000 });
  await expect.poll(() => toolbar(serviceWorker)).toEqual(LIVE);
  const front = await context.newPage();
  const composer = readFileSync(new URL("../../test/fixtures/claude-composer.html", import.meta.url), "utf8");
  await front.route("https://claude.ai/new", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><style>[contenteditable]{min-height:36px}</style><body>${composer}`,
  }));
  await front.goto("https://claude.ai/new");
  await expect(callState(front)).toBeVisible({ timeout: 20_000 });
  await front.bringToFront();

  let stuck = true;
  const block = chat.evaluate(() => { const until = Date.now() + 12_000; while (Date.now() < until); })
    .then(() => { stuck = false; });
  await pressShortcut(serviceWorker);
  await expect.poll(() => toolbar(serviceWorker), { timeout: 10_000 }).toEqual(IDLE);
  expect(stuck).toBe(true);
  await block;
  await expect(callState(chat)).toHaveAttribute("data-call-state", "inactive");
  await expect(callState(front)).toHaveAttribute("data-call-state", "inactive");
  expect(await toolbar(serviceWorker)).toEqual(IDLE);
  // Nothing left over: the same page can take another call.
  await chat.bringToFront();
  await callState(chat).click();
  await expect.poll(() => toolbar(serviceWorker), { timeout: 20_000 }).toEqual(LIVE);
});

test("a chat still loading its composer is not passed over for one in the background", async ({ context, serviceWorker }) => {
  const chat = await openDecoratedPiPage(context);
  // Used before, so a call could start there without anyone seeing it.
  await chat.locator("#saypi-prompt").click();
  const front = await context.newPage();
  await front.goto("https://claude.ai/new"); // The mock has no composer.
  await front.bringToFront();
  await serviceWorker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: "https://claude.ai/*" });
    (chrome.commands.onCommand as any).dispatch("toggle-call", tab);
  });
  await chat.waitForTimeout(4000);
  await expect(callState(chat)).toHaveAttribute("data-call-state", "inactive");
  expect(await toolbar(serviceWorker)).toEqual(IDLE);
  expect(await front.evaluate(() => document.visibilityState)).toBe("visible");
});

test("with no chat open, the shortcut opens one and says what to press", async ({ context, serviceWorker }) => {
  // First run opens a setup tab of its own.
  const chats = () => context.pages().filter(page => page.url() === "https://pi.ai/talk");
  await pressShortcut(serviceWorker);
  await expect.poll(() => chats().length).toBe(1);
  const [chat] = chats();
  await expect(callState(chat)).toBeVisible({ timeout: 20_000 });
  await expect(chat.getByText("Ready when you are.")).toBeVisible({ timeout: 10_000 });
  await expect(callState(chat)).toHaveAttribute("data-call-state", "inactive");
  expect(await toolbar(serviceWorker)).toEqual(IDLE);
});

test("More options shows the assigned keys and opens the browser's shortcuts page", async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/settings.html`);
  await page.getByRole("button", { name: "More options" }).click();
  const row = page.getByRole("dialog").locator("#call-shortcut-preference");
  await expect(row).toBeVisible();
  await expect(row.locator("#call-shortcut-keys")).toHaveText(/M$/);
  await expect(row.locator("#edit-shortcut-keys")).toHaveText(/E$/);
  await row.getByRole("button", { name: "Change" }).click();
  await expect.poll(() => context.pages().map(tab => tab.url())).toContain("chrome://extensions/shortcuts");
});
