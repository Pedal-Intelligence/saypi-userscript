import { readFileSync } from "node:fs";
import { test, expect } from "../fixtures/extension";
import { getTranscribeHits } from "../support/dictation";
import { hasOffscreenDocument } from "../support/lifecycle";
import { DEFAULT_TRANSCRIPT } from "../support/transcribe-response";

const composer = readFileSync(new URL("../../test/fixtures/claude-composer.html", import.meta.url), "utf8");

// The empty composer has a toolbar. Once a conversation starts, its left and
// right groups float over the editor and Claude reserves only their own widths.
const layout = `
  * { box-sizing: border-box }
  body { margin: 0; padding: 20vh 12px; font: 14px sans-serif }
  fieldset { margin: auto; min-width: 0; max-width: 656px; padding: 8px; border-radius: 12px }
  .mock-box { position: relative; line-height: 28px }
  .font-normal { padding: 0 0 30px 8px; min-height: 87px }
  p { margin: 0; min-height: 24px }
  .mock-row, .mock-left, .mock-right, .mock-footer { display: flex }
  .mock-row { margin-top: -28px; flex-wrap: wrap; align-items: end }
  .mock-left { padding-right: 8px }
  .mock-right { flex: 1 1 min-content; justify-content: end; gap: 8px }
  .mock-row button { width: 28px; height: 28px; padding: 0 }
  .mock-right > button + button { width: 14px }
  .mock-grid { display: grid }
  .mock-grid > div { grid-area: 1 / 1 }
  .mock-grid:has([disabled]) > div:first-child { visibility: hidden }
  .mock-footer { margin-top: 8px; align-items: center; gap: 4px }
  .mock-footer > span { flex: 1 }
  .mock-options { display: flex }
  .mock-options button { width: 68px; height: 28px }
  .mock-options button:first-child { width: 153px }
  .mock-project button { width: 85px; height: 28px }
  .in-chat .font-normal { min-height: 28px; padding: 0 88px 0 36px }
  .in-chat .mock-row { display: contents }
  .in-chat .mock-left, .in-chat .mock-right { position: absolute; inset-block: 0 }
  .in-chat .mock-left { left: 0 }
  .in-chat .mock-right { right: 0 }
`;

// Claude's Reply footer reserves space for the disclaimer with an absolute
// link and space-between. Its last group gets an invisible permission label.
test("Claude keeps the Reply disclaimer and controls clear of each other (#824)", async ({ context }) => {
  const page = await context.newPage();
  await page.route("https://claude.ai/chat/a", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><style>${layout}
      fieldset { position: relative; max-width: 768px; padding: 0; border: 0; font-size: 13px }
      .mock-footer { min-height: 40px; margin: 0; padding: 0 8px; justify-content: space-between; gap: normal }
      .mock-footer > a {
        position: absolute; inset-inline: 0; margin-inline: 16px auto;
        width: fit-content; flex: 1; min-width: 0; white-space: nowrap
      }
      .mock-options { gap: 4px }
      .mock-options > :not(button) { display: none }
      .mock-options button { width: 46px; height: 24px }
      .mock-options button:first-child { width: 140px }
      .mock-footer > div:last-child::after { content: "Auto"; visibility: hidden; padding-inline: 8px }
    </style><body class="in-chat">${composer}</body>`,
  }));
  await page.goto("https://claude.ai/chat/a");
  const footer = page.locator(".mock-footer");
  const focus = footer.getByRole("button", { name: "Enter Focus Mode" });
  await expect(focus).toBeVisible();
  await footer.evaluate(row => {
    row.querySelector(".mock-project")!.replaceChildren();
    row.querySelector('[data-testid="model-selector-dropdown"]')!.textContent = "Sonnet 5.5 Medium";
    row.querySelector(":scope > span")!.outerHTML = '<a href="#help">Claude is AI and can make mistakes.</a>';
  });
  const link = footer.getByRole("link");
  const model = footer.getByTestId("model-selector-dropdown");
  const controls = [model, footer.getByRole("button", { name: "Permission mode: Auto" }),
    footer.locator("#claude-voice-selector > button"), footer.locator("#saypi-callButton"), focus];
  for (const width of [1024, 540, 360, 320]) {
    await page.setViewportSize({ width, height: 640 });
    const notice = (await link.boundingBox())!;
    const row = (await footer.boundingBox())!;
    for (const control of controls) {
      const box = (await control.boundingBox())!;
      expect(box.x >= notice.x + notice.width || box.y >= notice.y + notice.height).toBe(true);
      await control.click({ trial: true, timeout: 3_000 });
    }
    await link.click({ trial: true, timeout: 3_000 });
    await link.focus();
    await page.keyboard.press("Tab");
    await expect(model).toBeFocused();
    const edge = (await focus.boundingBox())!;
    if (width === 1024) expect(row.height).toBe(40);
    expect(edge.x + edge.width).toBeCloseTo(row.x + row.width - 8);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});

test("Claude keeps its own controls alongside a keyboard-operated Say, Pi call (#752)", async ({
  context, serviceWorker,
}) => {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: true }));
  const page = await context.newPage();
  await page.route("https://claude.ai/new", route => route.fulfill({
    contentType: "text/html; charset=utf-8", body: `<!doctype html><style>${layout}</style>${composer}`,
  }));
  await page.goto("https://claude.ai/new");
  const call = page.locator("#saypi-callButton");
  const voice = page.locator("#claude-voice-selector > button");
  const editor = page.getByTestId("chat-input");
  await expect(editor).toHaveId("saypi-prompt");
  await expect(call).toBeVisible();
  await expect(voice).toBeVisible();

  await page.evaluate(() => {
    document.querySelector("form")!.addEventListener("submit", e => {
      e.preventDefault();
      throw new Error("Say, Pi triggered the native form");
    });
    document.querySelector('[data-testid="chat-input"]')!.addEventListener("keydown", event => {
      if ((event as KeyboardEvent).key !== "Enter") return;
      const sent = document.createElement("output");
      sent.textContent = (event.target as HTMLElement).textContent;
      document.body.append(sent);
    });
  });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));

  for (const width of [1024, 360, 320]) {
    await page.setViewportSize({ width, height: 768 });
    if (width === 360) {
      await page.evaluate(() => {
        history.pushState({}, "", "/chat/example");
        document.body.classList.add("in-chat");
        // React replaces the actions but keeps the same textbox.
        const actions = document.querySelector(".mock-footer")!;
        actions.replaceWith(actions.cloneNode(false));
        document.querySelector(".mock-footer")!.append(...Array.from(actions.children).slice(0, 3));
      });
    }
    if (width === 320) {
      await page.locator(".mock-project").evaluate(div => {
        div.textContent = "No history, memory, or Claude training.";
      });
    } else {
      await page.getByRole("button", { name: "Project" }).click({ trial: true });
    }
    await expect(call).toHaveAccessibleName(/hands-free conversation/i);
    await editor.click({ trial: true, timeout: 3_000 });
    await expect(voice).toHaveAccessibleName(/.+/);
    for (const button of [call, voice, page.getByTestId("voice-mode-button"),
      page.getByTestId("model-selector-dropdown"), page.getByTestId("chat-input-attach"),
      page.getByRole("button", { name: "Permission mode: Auto" }),
      page.getByRole("button", { name: "Microphone settings" }),
      page.getByRole("button", { name: "Dictate" })]) {
      await expect(button).toBeInViewport({ ratio: 1 });
      await button.click({ trial: true });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await expect(page.locator("fieldset")).toHaveCSS("padding-right", "8px", { timeout: 1_000 });
    // Claude's Voice mode uses 20px artwork inside a 28px button (#819).
    const target = (await call.boundingBox())!;
    const icon = (await call.locator("svg").boundingBox())!;
    const picker = (await voice.boundingBox())!;
    expect(target).toMatchObject({ width: 28, height: 28 });
    expect(icon).toEqual({ x: target.x + 4, y: target.y + 4, width: 20, height: 20 });
    expect(target.y + target.height / 2).toBe(picker.y + picker.height / 2);
    if (width <= 360) expect(picker.width).toBe(28);
    await voice.press("Enter");
    await expect(page.getByRole("menu")).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem").nth(1)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(voice).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(call).toBeFocused();
  }
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech")));
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  await page.keyboard.press("Space");
  await expect(page.locator("output")).toHaveText([DEFAULT_TRANSCRIPT], { timeout: 30_000 });
  await expect(call).toHaveAccessibleName(/end hands-free conversation/i);
  await call.press("Enter");
  await expect(call).toHaveAccessibleName(/start a hands-free conversation/i);
  expect(await getTranscribeHits(serviceWorker)).toBe(1);
  expect(errors).toEqual([]);
});

for (const mobile of [false, true]) {
  test(`Claude ArrowUp reveals the last voice action in a short ${mobile ? "mobile modal" : "desktop menu"}`, async ({
    context,
  }) => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 520, height: 320 });
    await page.route("https://claude.ai/new", route => route.fulfill({
      contentType: "text/html; charset=utf-8", body: `<!doctype html><style>${layout}</style>${composer}`,
    }));
    await page.goto("https://claude.ai/new");
    const trigger = page.locator("#claude-voice-selector > button");
    await expect(trigger).toBeVisible();
    await page.evaluate(mobile => document.documentElement.classList.toggle("mobile-device", mobile), mobile);
    await trigger.press("ArrowUp");
    const menu = page.getByRole("menu");
    const last = menu.getByRole("menuitem").last();
    await expect(last).toBeFocused();
    await expect.poll(() => menu.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await expect(last).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  });
}

test("Claude retires a hidden composer and stops its call before a draft can move to another editor", async ({
  context, serviceWorker,
}) => {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: true }));
  const page = await context.newPage();
  await page.route("https://claude.ai/new", route => route.fulfill({
    contentType: "text/html; charset=utf-8", body: `<!doctype html><style>${layout}</style>${composer}`,
  }));
  await page.goto("https://claude.ai/new");
  const call = page.locator("#saypi-callButton");
  await expect(call).toBeVisible();
  await page.evaluate(() => {
    document.addEventListener("keydown", event => {
      if (event.key === "Enter") document.body.append(document.createElement("output"));
    }, true);
    window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech"));
  });
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  await call.click();
  // Wait for a real draft so this also exercises cancellation of auto-send.
  await expect(page.locator("#claude-placeholder")).toHaveAttribute("data-placeholder", DEFAULT_TRANSCRIPT, {
    timeout: 30_000,
  });
  await page.evaluate(html => {
    const old = document.querySelector("fieldset")!;
    old.classList.add("opacity-0");
    old.style.opacity = "0";
    document.body.insertAdjacentHTML("beforeend", html);
  }, composer);
  const visible = page.locator("fieldset:not(.opacity-0)");
  await expect(visible.locator("#saypi-prompt")).toHaveCount(1);
  await expect(visible.locator("#saypi-callButton")).toHaveAttribute("data-call-state", "inactive");
  await expect(visible.locator("#claude-voice-selector > button")).toBeVisible();
  await expect(call).toHaveCount(1);
  await expect(page.getByTestId("chat-input")).toHaveText(["", ""]);
  await expect(page.locator("output")).toHaveCount(0);

  // The host can also re-use both editors, switching only their classes.
  await page.evaluate(() => {
    document.querySelectorAll("fieldset").forEach(fieldset => {
      fieldset.style.opacity = "";
      fieldset.classList.toggle("opacity-0");
    });
  });
  await expect(visible.locator("#saypi-prompt")).toHaveCount(1);
  await expect(visible.locator("#saypi-callButton")).toHaveAttribute("data-call-state", "inactive");
  await expect(page.locator("#claude-voice-selector")).toHaveCount(1);
});

test("Claude keeps an existing draft private and explains why the call did not start (#760)", async ({
  context,
}) => {
  const page = await context.newPage();
  await page.route("https://claude.ai/new", route => route.fulfill({
    contentType: "text/html; charset=utf-8", body: `<!doctype html><style>${layout}</style>${composer}`,
  }));
  await page.goto("https://claude.ai/new");
  const call = page.locator("#saypi-callButton");
  const editor = page.locator("#saypi-prompt");
  await expect(call).toBeVisible();
  await expect(editor.locator("p")).toBeVisible();
  await editor.focus();
  await page.keyboard.insertText("Private draft");
  await expect(editor).toHaveText("Private draft");
  await call.press("Enter");
  const notice = page.locator("#saypi-notification");
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("role", "status", { timeout: 1500 });
  await expect(notice).toHaveText("Send or clear your draft before starting a call.");
  await expect(editor).toHaveText("Private draft");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await editor.fill("");
  await call.press("Enter");
  await expect(call).toHaveAttribute("aria-label", "End hands-free conversation");
  await call.press("Space");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});

for (const mode of ["existing", "history", "Enter", "click", "voice"]) {
  test(`Claude keeps a call only in its own thread with a reused editor (${mode}, #816)`, async ({
    context, serviceWorker,
  }) => {
    await serviceWorker.evaluate(autoSubmit => chrome.storage.local.set({ autoSubmit }), mode === "voice");
    const page = await context.newPage();
    const path = mode === "existing" ? "/chat/a" : mode === "click" ? "/project/example" : "/new";
    const url = "https://claude.ai" + path;
    await page.route(url, route => route.fulfill({
      contentType: "text/html", body: `<!doctype html><style>${layout}</style>${composer}`,
    }));
    await page.goto(url);
    const call = page.locator("#saypi-callButton");
    const editor = page.getByTestId("chat-input");
    await expect(call).toBeVisible();
    await page.evaluate(() => {
      const field = document.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
      const send = document.querySelector<HTMLButtonElement>('[data-testid="chat-input-send"]')!;
      send.disabled = false;
      document.querySelector('[data-testid="voice-mode-button"]')!.parentElement!.remove();
      const submit = (event: Event) => {
        event.preventDefault();
        if (!field.textContent?.trim()) return;
        field.replaceChildren();
        history.pushState({}, "", "/chat/first");
      };
      field.addEventListener("keydown", event => { if (event.key === "Enter") submit(event); });
      send.addEventListener("click", submit);
    });
    if (mode === "voice") {
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech")));
      await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
    }
    await call.click();
    await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });

    if (mode === "existing") {
      // Switch while the fake microphone is hearing the fixture.
      await expect.poll(() => call.evaluate(b => Number(b.style.getPropertyValue("--saypi-speech"))),
        { timeout: 15_000 }).toBeGreaterThan(0);
    } else if (mode !== "history") {
      if (mode !== "voice") {
        await editor.fill("A new idea");
        if (mode === "click") await page.getByTestId("chat-input-send").click({ timeout: 3000 });
        else await editor.press("Enter");
      }
      await expect(page).toHaveURL(/\/chat\/first$/, { timeout: 30_000 });
      // Force another observer pass on the assigned thread before leaving it.
      await page.evaluate(() => { document.body.append(document.createElement("article")); });
      await expect(call).toHaveAttribute("data-call-state", "active");
    }

    await page.evaluate(() => history.pushState({}, "", "/chat/other"));
    await expect(call).toHaveAttribute("data-call-state", "inactive");
    await expect(editor).toHaveText("");
    expect(await getTranscribeHits(serviceWorker)).toBe(mode === "voice" ? 1 : 0);
    await page.close();
  });
}

test("keyboard history on Claude cannot use a pending first Send (#816)", async ({ context }) => {
  const page = await context.newPage();
  const url = "https://claude.ai/new";
  await page.route(url, route => route.fulfill({
    contentType: "text/html", body: `<!doctype html><style>${layout}</style>${composer}`,
  }));
  await page.goto(url);
  const call = page.locator("#saypi-callButton");
  const editor = page.getByTestId("chat-input");
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });
  await editor.evaluate(field => {
    field.addEventListener("keydown", event => {
      if ((event as KeyboardEvent).key !== "Enter") return;
      event.preventDefault();
      field.replaceChildren();
    });
    const older = document.createElement("button");
    older.textContent = "Earlier conversation";
    older.onclick = () => history.pushState(null, "", "/chat/earlier");
    document.body.append(older);
  });
  await editor.fill("A new idea");
  await editor.press("Enter");
  await expect(editor).toHaveText("");
  await page.getByText("Earlier conversation").press("Enter");
  await expect(page).toHaveURL(/\/chat\/earlier$/);
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});
