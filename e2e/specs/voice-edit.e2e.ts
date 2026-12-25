import type { BrowserContext, Page, Worker } from "@playwright/test";
import { test, expect } from "../fixtures/extension";
import { getTranscribeHits, openDecoratedPiPage, seedAutoSubmitFalse } from "../support/dictation";
import { useRealVisibility } from "../support/page-visibility";
import { DEFAULT_TRANSCRIPT } from "../support/transcribe-response";

const SITE = "https://hey.pi.ai/";
const SHORTER = "Make this shorter. Keep the meaning and the important details.";
const FRIENDLIER = "Make this friendlier and warmer. Keep the meaning.";

// Headless Chrome has neither shortcut handling nor a context menu, so raise
// the browser's own events in the worker. Everything after them is real.
const pressShortcut = (worker: Worker) => worker.evaluate(async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  (chrome.commands.onCommand as any).dispatch("edit-selection", tab);
});
const chooseMenuItem = (worker: Worker, frameId = 0) => worker.evaluate(async frameId => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  (chrome.contextMenus.onClicked as any).dispatch({ menuItemId: "edit-selection", editable: true, frameId }, tab);
}, frameId);
const badge = (worker: Worker) => worker.evaluate(() => chrome.action.getBadgeText({}));
const panel = (page: Page) => page.locator(".saypi-voice-edit");
const press = (page: Page, name: string) => panel(page).getByRole("button", { name, exact: true }).click();

async function signIn(worker: Worker) {
  await worker.evaluate(async () => {
    const expiresAt = Date.now() + 3_600_000;
    const claims = btoa(JSON.stringify({ sub: "voice-edit-test", exp: expiresAt / 1000 }));
    await chrome.storage.local.set({
      jwtToken: `e30.${claims}.hermetic`, tokenExpiresAt: expiresAt,
      prefs_migration_completed: true, shareData: false,
    });
  });
}

async function openForm(context: BrowserContext) {
  const page = await context.newPage();
  await page.route(SITE, route => route.fulfill({
    contentType: "text/html",
    // Pages often forbid everything they don't use themselves.
    headers: { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" },
    body: `<!doctype html><style>textarea,[contenteditable]{display:block;width:400px;height:80px}</style>
      <textarea id="message">Dear team, send it now. Thanks</textarea>
      <div id="rich" contenteditable="true"><p>Please <b>send</b> it now</p></div>
      <input id="secret" type="password" value="hunter2"><button id="other" style="position:fixed;top:0;right:0">Other</button>
      <iframe id="frame" srcdoc="<input>" style="position:fixed;top:60px;right:0;width:200px;height:80px"></iframe>`,
  }));
  await page.goto(SITE);
  await expect(page.locator(".saypi-dictation-button").first()).toBeAttached({ timeout: 20_000 });
  await page.bringToFront();
  return page;
}
const select = (page: Page, text: string) => page.locator("#message").evaluate((field: HTMLTextAreaElement, text) => {
  field.focus();
  field.setSelectionRange(field.value.indexOf(text), field.value.indexOf(text) + text.length);
}, text);

test("a spoken instruction replaces the selection, and Undo brings it back", async ({ context, serviceWorker }) => {
  test.setTimeout(90_000);
  await signIn(serviceWorker);
  const assigned = await serviceWorker.evaluate(() => chrome.commands.getAll());
  expect(assigned.find(command => command.name === "edit-selection")).toMatchObject({
    shortcut: expect.stringMatching(/E/), description: "Edit the selected text with your voice",
  });
  const page = await openForm(context);
  await select(page, "send it now.");
  await pressShortcut(serviceWorker);
  await expect(panel(page)).toContainText("Say what to change");
  await expect.poll(() => badge(serviceWorker)).toBe("●");
  await expect(panel(page)).toContainText("Done. Your text is updated.", { timeout: 30_000 });
  await expect(page.locator("#message")).toHaveValue(`Dear team, [send it now.|${DEFAULT_TRANSCRIPT}] Thanks`);
  await expect.poll(() => badge(serviceWorker)).toBe("");
  expect(await getTranscribeHits(serviceWorker)).toBe(1);

  await press(page, "Undo");
  await expect(page.locator("#message")).toHaveValue("Dear team, send it now. Thanks");
  await expect(panel(page)).toHaveCount(0);
});

test("a quick edit from the context menu works in a rich editor, and Undo keeps its formatting", async ({
  context, serviceWorker,
}) => {
  await signIn(serviceWorker);
  const page = await openForm(context);
  await page.locator("#rich").evaluate(editor => {
    (editor as HTMLElement).focus();
    getSelection()!.selectAllChildren(editor.querySelector("p")!);
  });
  await chooseMenuItem(serviceWorker);
  await press(page, "Friendlier");
  await expect(page.locator("#rich")).toHaveText(`[Please send it now|${FRIENDLIER}]`);
  await expect.poll(() => badge(serviceWorker)).toBe("");
  await press(page, "Undo");
  await expect(page.locator("#rich")).toHaveText("Please send it now");
  await expect(page.locator("#rich b")).toHaveText("send");
});

test("Escape releases the microphone and the page never hears the key", async ({ context, serviceWorker }) => {
  await signIn(serviceWorker);
  const page = await openForm(context);
  await page.evaluate(() => addEventListener("keydown", event => {
    if (event.key === "Escape") document.body.dataset.escaped = "yes";
  }));
  await select(page, "send it now.");
  await pressShortcut(serviceWorker);
  await expect.poll(() => badge(serviceWorker)).toBe("●");
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => badge(serviceWorker)).toBe("");
  await expect(page.locator("#message")).toHaveValue("Dear team, send it now. Thanks");
  await expect(page.locator("body")).not.toHaveAttribute("data-escaped");
  // Nothing left over: the key belongs to the page again, and another edit works.
  await page.keyboard.press("Escape");
  await expect(page.locator("body")).toHaveAttribute("data-escaped", "yes");
  await pressShortcut(serviceWorker);
  await press(page, "Shorter");
  await expect(panel(page)).toContainText("Done.");
});

test("text that changed meanwhile is left alone and the new version offered to copy", async ({
  context, serviceWorker,
}) => {
  await signIn(serviceWorker);
  const page = await openForm(context);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: SITE });
  await select(page, "send it now.");
  await pressShortcut(serviceWorker);
  await expect(panel(page)).toContainText("Say what to change");
  await page.locator("#message").evaluate((field: HTMLTextAreaElement) => { field.value += ", Sam"; });
  await press(page, "Friendlier");
  await expect(panel(page)).toContainText("it was left alone");
  await expect(page.locator("#message")).toHaveValue("Dear team, send it now. Thanks, Sam");
  await press(page, "Copy");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`[send it now.|${FRIENDLIER}]`);
});

test("says why it can't start, without opening the microphone", async ({ context, serviceWorker }) => {
  await signIn(serviceWorker);
  const page = await openForm(context);
  await page.locator("#message").focus();
  await page.locator("#message").press("End");
  await pressShortcut(serviceWorker);
  await expect(panel(page)).toContainText("Select the text you want to change");
  await page.locator("#secret").selectText();
  await chooseMenuItem(serviceWorker);
  await expect(panel(page)).toContainText("doesn’t edit passwords");
  await chooseMenuItem(serviceWorker, 7);
  await expect(panel(page)).toContainText("can’t edit text in this part of the page");
  await expect(panel(page)).toHaveCount(1);
  expect(await badge(serviceWorker)).toBe("");
});

test("clicking elsewhere stops listening", async ({ context, serviceWorker }) => {
  await signIn(serviceWorker);
  const page = await openForm(context);
  await select(page, "send it now.");
  await pressShortcut(serviceWorker);
  await expect.poll(() => badge(serviceWorker)).toBe("●");
  await page.locator("#other").click({ timeout: 2_000 });
  await expect(panel(page)).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("Dear team, send it now. Thanks");
  await expect.poll(() => badge(serviceWorker)).toBe("");
});

test("a signed-out user is asked to sign in and nothing is recorded", async ({ context, serviceWorker }) => {
  const page = await openForm(context);
  await select(page, "send it now.");
  await pressShortcut(serviceWorker);
  await expect(page.getByRole("button", { name: /sign in/i }).first()).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  expect(await badge(serviceWorker)).toBe("");
  await expect(page.locator("#message")).toHaveValue("Dear team, send it now. Thanks");
});

test("on a chat page it edits the draft without starting a call, and stays out of a live one", async ({
  context, serviceWorker,
}) => {
  test.setTimeout(90_000);
  await seedAutoSubmitFalse(serviceWorker);
  await signIn(serviceWorker);
  const page = await openDecoratedPiPage(context);
  const call = page.locator("#saypi-callButton");
  const prompt = page.locator("#saypi-prompt");
  await page.bringToFront();
  await prompt.fill("what is rain");
  await prompt.selectText();
  await pressShortcut(serviceWorker);
  await expect(panel(page)).toContainText("Done.", { timeout: 30_000 });
  await expect(prompt).toHaveValue(`[what is rain|${DEFAULT_TRANSCRIPT}]`);
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await expect.poll(() => badge(serviceWorker)).toBe("");
  await press(page, "Undo");
  await expect(prompt).toHaveValue("what is rain");
  await expect(panel(page)).toHaveCount(0);

  await prompt.fill("");
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 20_000 });
  await expect(prompt).toHaveValue(new RegExp(DEFAULT_TRANSCRIPT), { timeout: 30_000 });
  await prompt.selectText();
  await pressShortcut(serviceWorker);
  await expect(panel(page)).toContainText("Say, Pi is busy in this chat");
  await expect(call).toHaveAttribute("data-call-state", "active");
});

test("clicking into an embedded frame stops listening, because Escape can't reach us from there", async ({
  context, serviceWorker,
}) => {
  await signIn(serviceWorker);
  const page = await openForm(context);
  await select(page, "send it now.");
  await pressShortcut(serviceWorker);
  await expect.poll(() => badge(serviceWorker)).toBe("●");
  await page.locator("#frame").click({ timeout: 2_000 });
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => badge(serviceWorker)).toBe("");
  await expect(page.locator("#message")).toHaveValue("Dear team, send it now. Thanks");
});

test("a card number is refused with only its label to go by", async ({ context, serviceWorker }) => {
  await signIn(serviceWorker);
  const page = await openForm(context);
  await page.evaluate(() => document.body.insertAdjacentHTML("afterbegin",
    `<label>Card number <input id="card" name="field_1" value="4242 4242 4242 4242"></label>`));
  await page.locator("#card").selectText();
  await pressShortcut(serviceWorker);
  await expect(panel(page)).toContainText("doesn’t edit passwords, payment details");
  expect(await badge(serviceWorker)).toBe("");
});

const setMicrophone = async (page: Page, extensionId: string, setting: "denied" | "prompt") => {
  const session = await page.context().newCDPSession(page);
  await session.send("Browser.setPermission", {
    permission: { name: "microphone" }, setting, origin: `chrome-extension://${extensionId}`,
  });
};
const visibility = (page: Page) => page.evaluate(() => document.visibilityState);

test("the first time, it waits for the microphone question in another tab and then listens", async ({
  context, extensionId, serviceWorker,
}) => {
  test.setTimeout(90_000);
  await signIn(serviceWorker);
  const page = await openForm(context);
  await useRealVisibility(page);
  await setMicrophone(page, extensionId, "prompt");
  await select(page, "send it now.");
  const opening = context.waitForEvent("page");
  await pressShortcut(serviceWorker);
  const question = await opening;
  await expect.poll(() => visibility(page)).toBe("hidden");
  // The fake device answers yes. The tab then closes itself.
  await expect.poll(() => question.isClosed(), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => visibility(page)).toBe("visible");
  await expect(page.locator("#message")).toHaveValue(`Dear team, [send it now.|${DEFAULT_TRANSCRIPT}] Thanks`, { timeout: 30_000 });
  await expect(panel(page)).toContainText("Done.");
});

test.describe("microphone blocked", () => {
  test.use({ autoGrantMicrophone: false });

  test("quick edits work without opening a tab about it, unless asked to try again", async ({
    context, extensionId, serviceWorker,
  }) => {
    await signIn(serviceWorker);
    const page = await openForm(context);
    await useRealVisibility(page);
    await setMicrophone(page, extensionId, "denied");
    const tabs = context.pages().length;
    await select(page, "send it now.");
    await pressShortcut(serviceWorker);
    await expect(panel(page)).toContainText("choose a quick edit");
    await press(page, "Shorter");
    await expect(page.locator("#message")).toHaveValue(`Dear team, [send it now.|${SHORTER}] Thanks`);
    expect(context.pages()).toHaveLength(tabs);
    await press(page, "Undo");
    await expect(panel(page)).toHaveCount(0);

    await select(page, "send it now.");
    await pressShortcut(serviceWorker);
    const opening = context.waitForEvent("page");
    await press(page, "Try again");
    const recovery = await opening;
    await expect(recovery.locator("#recovery")).toBeVisible();
    await expect.poll(() => visibility(page)).toBe("hidden");
    await recovery.close();
    await page.bringToFront();
    await expect(panel(page)).toContainText("choose a quick edit");
    await press(page, "Shorter");
    await expect(page.locator("#message")).toHaveValue(`Dear team, [send it now.|${SHORTER}] Thanks`);
    expect(await badge(serviceWorker)).toBe("");
  });
});
