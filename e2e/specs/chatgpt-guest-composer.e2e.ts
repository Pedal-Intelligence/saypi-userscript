import type { BrowserContext, Worker } from "@playwright/test";
import { readFileSync } from "node:fs";
import { test, expect } from "../fixtures/extension";
import { getTranscribeHits } from "../support/dictation";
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
          form.reset();
          history.replaceState(null, "", "/uc/assigned");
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
  await expect(page).toHaveURL("https://chatgpt.com/uc/assigned");
  await expect(call).toHaveAttribute("data-call-state", "active");
  await expect(call).toBeFocused();
  await call.click({ trial: true, timeout: 3_000 });
  await page.keyboard.press("Space");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await expect(page.locator("output")).toHaveText(DEFAULT_TRANSCRIPT);
});

test("guest Focus sends once when ChatGPT reveals Send after the final input (#874)", async ({
  context, serviceWorker,
}) => {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: true }));
  const page = await context.newPage();
  await page.route("https://chatgpt.com/", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><main>${composer}<output></output></main>
      <script>
        const form = document.querySelector("form");
        const submit = document.querySelector("[data-composer-submit]");
        let render;
        form.oninput = () => {
          clearTimeout(render);
          submit.hidden = true;
          submit.setAttribute("aria-disabled", "true");
          render = setTimeout(() => {
            submit.hidden = false;
            submit.removeAttribute("aria-disabled");
          }, 60);
        };
        form.onsubmit = event => {
          event.preventDefault();
          document.querySelector("output").append(new FormData(form).get("prompt"));
        };
      </script>`,
  }));
  await page.goto("https://chatgpt.com/");
  const call = page.locator("#saypi-callButton");
  await page.locator(".saypi-focus-entry").press("Enter");
  await expect(page.locator(".saypi-focus")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech")));
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  await call.press("Enter");
  await expect(page.locator("output")).toHaveText(DEFAULT_TRANSCRIPT, { timeout: 30_000 });
  await call.press("Space");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await expect(page.locator("output")).toHaveText(DEFAULT_TRANSCRIPT);
});

async function startGuestReply(context: BrowserContext, serviceWorker: Worker) {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: true }));
  const page = await context.newPage();
  await page.route("https://chatgpt.com/uc/first", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html>
      <main>
        <section data-web-mobile-conversation><ol data-conversation-transcript></ol></section>
        ${composer}
      </main>
      <script>
        const form = document.querySelector("form");
        const submit = document.querySelector("[data-composer-submit]");
        form.oninput = () => {
          submit.hidden = false;
          submit.removeAttribute("aria-disabled");
        };
        form.onsubmit = event => {
          event.preventDefault();
          form.reset();
          const reply = document.createElement("li");
          reply.id = "pending-a";
          reply.setAttribute("data-message-role", "assistant");
          reply.innerHTML = "<div data-assistant-markdown data-assistant-markdown-root></div>";
          document.querySelector("ol").append(reply);
        };
      </script>`,
  }));
  await page.goto("https://chatgpt.com/uc/first");
  const field = page.locator("#mobile-composer-prompt");
  const call = page.locator("#saypi-callButton");
  await expect(call).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech")));
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  await call.click();
  const reply = page.locator("#pending-a");
  await expect(reply).toBeAttached({ timeout: 30_000 });
  await expect(field).toHaveAttribute("placeholder", /thinking/i);
  return { page, field, call, reply };
}

test("a guest reply returns the call to listening without a timeout (#793)", async ({
  context, serviceWorker,
}) => {
  const { field, call, reply } = await startGuestReply(context, serviceWorker);
  await reply.evaluate(el => {
    el.id = "answer";
    el.setAttribute("data-assistant-content-started", "");
    el.innerHTML = "<div data-assistant-markdown data-assistant-markdown-root>Howth.</div>";
    el.setAttribute("data-message-complete", "");
  });
  await expect(field).toHaveAttribute("placeholder", /listening/i, { timeout: 4000 });
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});

test("switching chats while ChatGPT writes ends the previous call (#799)", async ({
  context, serviceWorker,
}) => {
  const { page, field, call, reply } = await startGuestReply(context, serviceWorker);
  await reply.evaluate(el => {
    el.id = "answer";
    el.setAttribute("data-assistant-content-started", "");
    el.innerHTML = "<div data-assistant-markdown data-assistant-markdown-root>Howth is</div>";
  });
  await expect(field).toHaveAttribute("placeholder", /writing/i);
  await page.evaluate(() => {
    history.pushState(null, "", "/uc/second");
    document.querySelector("ol")!.replaceChildren();
  });
  await expect(call).toHaveAttribute("data-call-state", "inactive", { timeout: 3000 });
  await expect(field).not.toHaveAttribute("placeholder", /writing/i);
  await expect(field).toHaveValue("");
});

async function manualGuest(context: BrowserContext) {
  const page = await context.newPage();
  await page.route("https://chatgpt.com/", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><main>${composer}</main>
      <script>
        history.replaceState(null, "", "/uc/older");
        history.pushState(null, "", "/");
        const form = document.querySelector("form");
        const send = document.querySelector("[data-composer-submit]");
        const field = document.querySelector("textarea");
        form.oninput = () => { send.hidden = false; send.removeAttribute("aria-disabled"); };
        form.onsubmit = e => { e.preventDefault(); form.reset(); history.pushState(null, "", "/uc/new"); };
        field.onkeydown = e => {
          if (e.key === "Enter" && !e.shiftKey && field.value === "Send this") {
            e.preventDefault();
            form.requestSubmit(send);
          }
        };
      </script>`,
  }));
  await page.goto("https://chatgpt.com/");
  const call = page.locator("#saypi-callButton");
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "active");
  return { page, call, field: page.locator("#mobile-composer-prompt") };
}

test("opening history before the first voice prompt ends the call (#801)", async ({ context }) => {
  const { page, call } = await manualGuest(context);
  await page.evaluate(() => history.pushState(null, "", "/uc/older"));
  await expect(call).toHaveAttribute("data-call-state", "inactive", { timeout: 3000 });
});

test("Back after an Enter that inserted a line break is not a new conversation (#801)", async ({ context }) => {
  const { page, field, call } = await manualGuest(context);
  await field.fill("Still drafting");
  await field.press("Enter");
  await expect(field).toHaveValue("Still drafting\n");
  await page.goBack();
  await expect(call).toHaveAttribute("data-call-state", "inactive", { timeout: 3000 });
});

for (const gesture of ["Enter", "click"]) {
  test(`manual ${gesture} keeps the call when ChatGPT assigns the first URL (#801)`, async ({ context }) => {
    const { page, field, call } = await manualGuest(context);
    await field.fill("Send this");
    if (gesture === "Enter") await field.press("Enter");
    else await page.locator("[data-composer-submit]").click();
    await expect(page).toHaveURL("https://chatgpt.com/uc/new");
    await page.evaluate(() => document.querySelector("main")!.append(document.createElement("div")));
    await expect(call).toHaveAttribute("data-call-state", "active");
    await call.click();
    await expect(call).toHaveAttribute("data-call-state", "inactive");
  });
}

for (const gesture of ["Enter", "click"]) {
  for (const resetDraft of [false, true]) {
    test(`cancelled ${gesture} then opening history (reset=${resetDraft}) stays silent (#801)`, async ({ context }) => {
      const { page, field, call } = await manualGuest(context);
      await field.fill("Not sent");
      await page.evaluate(reset => {
        const suppress = (event: Event) => event.preventDefault();
        document.querySelector("textarea")!.addEventListener("keydown", suppress);
        document.querySelector("[data-composer-submit]")!.addEventListener("click", suppress);
        const older = document.createElement("button");
        older.textContent = "Earlier conversation";
        older.onclick = () => {
          if (reset) document.querySelector("form")!.reset();
          history.pushState(null, "", "/uc/earlier");
        };
        document.body.append(older);
      }, resetDraft);
      if (gesture === "Enter") await field.press("Enter");
      else await page.locator("[data-composer-submit]").click();
      await expect(field).toHaveValue("Not sent");
      await page.getByText("Earlier conversation").click();
      await expect(call).toHaveAttribute("data-call-state", "inactive", { timeout: 3000 });
    });
  }
}

async function awaitingGuestThread(context: BrowserContext) {
  const { page, field, call } = await manualGuest(context);
  await page.evaluate(() => {
    const form = document.querySelector("form")!;
    form.onsubmit = event => { event.preventDefault(); form.reset(); };
  });
  await field.fill("Send this");
  await field.press("Enter");
  await expect(field).toHaveValue("");
  return { page, field, call };
}

test("an earlier ChatGPT conversation button cannot use the pending Send (#816)", async ({ context }) => {
  const { page, call } = await awaitingGuestThread(context);
  await page.evaluate(() => {
    const older = document.createElement("button");
    older.textContent = "Earlier conversation";
    older.onclick = () => history.pushState(null, "", "/uc/earlier");
    document.body.append(older);
  });
  await page.getByText("Earlier conversation").click();
  await expect(page).toHaveURL(/\/uc\/earlier$/);
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});

test("starting the next draft keeps the first confirmed Send (#801)", async ({ context }) => {
  const { page, field, call } = await awaitingGuestThread(context);
  // Using playback controls should not revoke the pending Send.
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend",
      '<div class="saypi-tts-controls"><button>Sound</button></div>');
  });
  await page.getByText("Sound", { exact: true }).press("Enter");
  await field.pressSequentially("Next");
  await field.press("Shift+Enter");
  await page.evaluate(() => {
    history.replaceState(null, "", "/uc/assigned");
    document.querySelector("main")!.append(document.createElement("div"));
  });
  await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 1000 });
  await expect(field).toHaveValue("Next\n");
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});

test("ChatGPT stops startup when the host reuses its editor in another chat (#816)", async ({
  context, serviceWorker,
}) => {
  const page = await context.newPage();
  const url = "https://chatgpt.com/uc/first";
  await page.route(url, route => route.fulfill({
    contentType: "text/html", body: `<!doctype html><main>${composer}</main>`,
  }));
  await page.goto(url);
  const call = page.locator("#saypi-callButton");
  await call.evaluate(button => {
    const observer = new MutationObserver(() => {
      if (button.getAttribute("data-call-state") !== "starting") return;
      observer.disconnect();
      history.pushState(null, "", "/uc/other");
    });
    observer.observe(button, { attributes: true, attributeFilter: ["data-call-state"] });
  });
  await call.click();
  await expect(page).toHaveURL(/\/uc\/other$/);
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  expect(await getTranscribeHits(serviceWorker)).toBe(0);
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});
