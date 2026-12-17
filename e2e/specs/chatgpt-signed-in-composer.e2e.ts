import type { BrowserContext, Worker } from "@playwright/test";
import { resolve } from "node:path";
import { test, expect } from "../fixtures/extension";
import { hasOffscreenDocument } from "../support/lifecycle";
import { DEFAULT_TRANSCRIPT } from "../support/transcribe-response";

// Signed-in ChatGPT, 15 Dec 2026. A block in the composer's grid contains
// one flex row for all the native controls. Drafts can start with Send
// already present, and expanded editors give the native row full width.
for (const layout of ["home", "draft", "late controls"]) {
  const draft = layout === "draft";
  const late = layout === "late controls";
  const action = draft ? "Send" : "Start Voice";
  test(`ChatGPT keeps the call button beside ${action} on signed-in ${layout} (#805)`, async ({ context }) => {
    const page = await context.newPage();
    await page.route("https://chatgpt.com/", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html>
        <style>
          * { box-sizing: border-box }
          svg { display: block }
          .actions svg { margin: auto }
          body { background: black; color: white; font: 16px system-ui }
          .grid { background: #1e1e1e; padding: 8px; border-radius: 26px; display: grid;
            width: 100%; max-width: 768px; margin: 20vh auto; grid-template-columns: auto 1fr auto; align-items: center }
          button { display: block; color: inherit; background: transparent; padding: 0; border: 0; font: inherit }
          button[aria-label="Add files"], .actions button { width: 36px; height: 36px; border-radius: 50% }
          button.action { color: black; background: white }
          .flex { display: flex; align-items: center; justify-content: end; min-width: 0 }
          .shrink-0 { flex-shrink: 0 }
          .w-full { width: 100% }
          .model { height: 36px; min-width: 0; width: 140px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis }
          .actions { margin-inline-start: 8px; gap: 8px }
          .ProseMirror { padding: 6px; min-width: 0; color: #bbb }
          .ProseMirror:empty::before { content: "Ask ChatGPT" }
          [data-composer-trailing-controls] { min-width: 0 }
          .expanded .ProseMirror { grid-area: 1 / 1 / 2 / -1 }
          .expanded [data-composer-trailing-controls] { grid-area: 2 / 2 / 3 / -1 }
          @media (max-width: 640px) {
            .ProseMirror { grid-area: 1 / 1 / 2 / -1 }
            [data-composer-trailing-controls] { grid-area: 2 / 2 / 3 / -1 }
          }
        </style>
        <main>
          <form class="relative flex" ${draft ? 'data-chatgpt-composer data-thread-find-composer="true"' : ""}>
            <div class="grid ${draft ? "expanded" : ""}">
              <button type="button" aria-label="Add files">＋</button>
              <div id="prompt-textarea" contenteditable="true" class="ProseMirror">${draft ? "Make a plan for tomorrow" : ""}</div>
              <div data-composer-trailing-controls="true">
                ${late ? "<template>" : ""}
                <div class="flex ${draft ? "w-full" : "shrink-0"}">
                  <div class="flex"><button type="button" class="model" aria-label="Select ChatGPT model">6.2 Sol Medium</button></div>
                  <div class="flex actions shrink-0">
                    <div><button type="button" aria-label="Dictate">
                      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="7" y="2" width="6" height="10" rx="3"/><path d="M4 10a6 6 0 0 0 12 0 M10 16v3"/>
                      </svg></button></div>
                    <div><button type="${draft ? "submit" : "button"}" class="action" aria-label="${action}">
                      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2">
                        <path d="${draft ? "M4 10l6-6 6 6 M10 4v12" : "M3 9v3 M8 4v12 M12 6v8 M17 9v2"}"/>
                      </svg></button></div>
                  </div>
                </div>
                ${late ? "</template>" : ""}
              </div>
            </div>
          </form>
        </main>`,
    }));
    await page.goto("https://chatgpt.com/");
    const call = page.locator("#saypi-callButton");
    const native = page.getByRole("button", { name: action, exact: true });
    const row = page.locator("[data-composer-trailing-controls]");
    const grid = page.locator(".grid");
    await expect(call).toBeVisible();
    if (late) {
      await row.evaluate(cell => {
        const template = cell.querySelector("template")!;
        template.remove();
        cell.append(template.content);
      });
    }
    for (const width of [1050, 360, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await test.info().attach(`Signed-in ${action} at ${width}px`, {
        body: await grid.screenshot(),
        contentType: "image/png",
      });
      const box = (await native.boundingBox())!;
      expect(await call.boundingBox()).toEqual({ x: box.x + box.width + 8, y: box.y, width: 36, height: 36 });
      expect((await row.boundingBox())!.height).toBe(36);
      for (const name of ["Select ChatGPT model", "Dictate", "Add files"]) {
        const control = await page.getByRole("button", { name }).boundingBox();
        expect(control!.y).toBe(box.y);
        expect(control!.width).toBeGreaterThanOrEqual(36);
      }
      expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(await grid.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await grid.locator(".ProseMirror").click({ trial: true });
      for (const button of await grid.getByRole("button").all()) await button.click({ trial: true });
      await native.focus();
      await page.keyboard.press("Tab");
      await expect(call).toBeFocused();
    }

    // ChatGPT can replace just its controls, leaving the focused call
    // button in place. The same button must stay focused throughout.
    const original = await call.elementHandle();
    await call.evaluate(el => el.addEventListener("blur", () => el.dataset.blurred = "true"));
    await row.evaluate(cell => {
      const actions = cell.querySelector(":scope > .flex")!;
      actions.remove();
      cell.append(actions.cloneNode(true));
    });
    await expect(page.locator("[data-composer-trailing-controls] > #saypi-callButton:last-child")).toBeFocused();
    expect(await original.evaluate(el => el.isConnected && !el.dataset.blurred)).toBe(true);
    await page.keyboard.press("Shift+Tab");
    await expect(native).toBeFocused();
  });
}

const signedInComposer = `<!doctype html><main>
  <form data-chatgpt-composer data-thread-find-composer="true">
    <div id="prompt-textarea" contenteditable="true" class="ProseMirror"><p><br></p></div>
    <div data-composer-trailing-controls="true"><div class="flex">
      <button type="button" aria-label="Select ChatGPT model">Instant</button>
      <button type="button" aria-label="Dictate">Mic</button>
      <button type="submit" aria-label="Send">Send</button>
    </div></div>
  </form>
  <output></output>
  <script>
    document.querySelector("form").onsubmit = event => {
      event.preventDefault();
      document.querySelector("output").textContent = "sent";
    };
  </script>
</main>`;

for (const focus of [false, true]) {
  test(`Switching ${focus ? "out of" : "into"} Temporary Chat ends the call in ${focus ? "Focus" : "chat"} (#834)`, async ({
    context, serviceWorker,
  }) => {
    const page = await context.newPage();
    const temporary = "/?temporary-chat=true";
    const url = "https://chatgpt.com" + (focus ? temporary : "/");
    await page.route(url, route => route.fulfill({ contentType: "text/html", body: signedInComposer }));
    await page.goto(url);
    const call = page.locator("#saypi-callButton");
    if (focus) await page.locator(".saypi-focus-entry").click();
    await call.click();
    await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });
    expect(await hasOffscreenDocument(serviceWorker)).toBe(true);
    const editor = page.locator(".ProseMirror");
    await editor.evaluate((field, next) => {
      history.pushState(null, "", next);
      field.textContent = "Keep my new draft";
    }, focus ? "/" : temporary);
    await expect(call).toHaveAttribute("data-call-state", "inactive");
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
    await expect(page.locator(".saypi-focus")).toHaveCount(0);
    await expect(editor).toHaveText("Keep my new draft");
  });
}

test("The first manual Send can assign a thread from Temporary Chat (#834)", async ({ context }) => {
  const page = await context.newPage();
  const url = "https://chatgpt.com/?temporary-chat=true";
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: signedInComposer }));
  await page.goto(url);
  const call = page.locator("#saypi-callButton");
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });
  await page.locator(".ProseMirror").fill("Saturday?");
  await page.locator("form").evaluate(form => form.addEventListener("submit", () => {
    form.querySelector(".ProseMirror")!.replaceChildren();
    history.pushState(null, "", "/c/assigned");
  }));
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page).toHaveURL("https://chatgpt.com/c/assigned");
  await expect(call).toHaveAttribute("data-call-state", "active");
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});

test("Space still ends the call after a manual ChatGPT voice draft (#823)", async ({ context, serviceWorker }) => {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: false }));
  const page = await context.newPage();
  const url = "https://chatgpt.com/c/keyboard";
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: signedInComposer }));
  await page.goto(url);
  const call = page.locator("#saypi-callButton");
  const editor = page.locator(".ProseMirror");
  await expect(call).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(
    new CustomEvent("saypi:dev-feed-speech", { detail: { loop: false } }),
  ));
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  await call.press("Enter");
  await expect(editor).toHaveText(DEFAULT_TRANSCRIPT, { timeout: 30_000 });
  const draft = await editor.textContent();
  await expect(call).toBeFocused();
  // Using call.press here would refocus the button and hide the regression.
  await page.keyboard.press("Space");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  expect(await editor.textContent()).toBe(draft);
  await expect(page.locator("output")).toBeEmpty();
  await page.close();
});

async function startChatGPTReply(context: BrowserContext, serviceWorker: Worker, pending = false) {
  await serviceWorker.evaluate(() => chrome.storage.local.set({
    allowInterruptions: false, autoSubmit: true, conversationPause: "short", autoReadAloudChatGPT: true,
  }));
  const page = await context.newPage();
  const url = "https://chatgpt.com/c/focus";
  await page.route(url, route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><main style="width: 650px; margin: 35vh auto">
      <div data-thread-find-target="conversation"></div>
      <form data-chatgpt-composer data-thread-find-composer="true">
        <div id="prompt-textarea" contenteditable="true" class="ProseMirror"><p><br></p></div>
        <div data-composer-trailing-controls="true"><div class="flex">
          <button type="button" aria-label="Dictate">Mic</button>
          <button type="submit" aria-label="Send">Send</button>
        </div></div>
      </form>
      <audio data-reply loop></audio>
      <output></output>
      <script>
        document.querySelector("form").onsubmit = event => {
          event.preventDefault();
          const prompt = document.querySelector(".ProseMirror");
          document.querySelector("output").textContent = prompt.textContent;
          prompt.textContent = "";
        };
      </script>
    </main>`,
  }));
  await page.route("https://chatgpt.com/reply.mp3", route => route.fulfill({
    path: resolve(import.meta.dirname, "../fixtures/voices/onyx.mp3"), contentType: "audio/mpeg",
  }));
  await page.goto(url);
  const scene = page.locator(".saypi-focus");
  const call = page.locator("#saypi-callButton");
  await expect(page.locator(".saypi-focus-entry")).toBeVisible();
  await page.locator(".saypi-focus-entry").click();
  await expect(scene).toHaveAttribute("data-phase", "idle");
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech")));
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });

  await expect(page.locator("output")).toHaveText(DEFAULT_TRANSCRIPT, { timeout: 30_000 });

  // The host portals the menu into body. Only Say, Pi can open it and
  // activate Read Aloud here. The test never clicks the host controls.
  await page.locator('[data-thread-find-target="conversation"]').evaluate((list, pending) => {
    const turn = document.createElement("div");
    turn.dataset.turnKey = "morning";
    turn.innerHTML = `<div data-talvt-turn-state="complete">
      <div data-turn-response="answer"><div data-chatgpt-assistant-response>
        <div data-response-body>We could walk down to the harbour.</div>
      </div></div>
      <div class="turn-action-controls">
        <button aria-haspopup="menu" aria-label="More actions" aria-expanded="false">…</button>
      </div>
    </div>`;
    const trigger = turn.querySelector("button")!;
    trigger.onclick = () => {
      const menu = document.createElement("div");
      menu.id = "answer-menu";
      menu.setAttribute("role", "menu");
      trigger.setAttribute("aria-controls", menu.id);
      trigger.setAttribute("aria-expanded", "true");
      menu.innerHTML = '<div role="menuitem" tabindex="-1" data-testid="voice-play-turn-action-button">Read aloud</div>';
      const item = menu.querySelector("div")!;
      const copy = document.createElement("div");
      copy.role = "menuitem";
      copy.textContent = "Copy reply";
      copy.onclick = () => {
        menu.remove();
        trigger.setAttribute("aria-expanded", "false");
      };
      menu.append(copy);
      if (trigger.dataset.requested) item.removeAttribute("data-testid");
      item.onclick = () => {
        menu.remove();
        trigger.setAttribute("aria-expanded", "false");
        if (pending && !trigger.dataset.requested) {
          trigger.dataset.requested = "true";
          return;
        }
        const audio = document.querySelector<HTMLAudioElement>("audio[data-reply]")!;
        audio.src = "/reply.mp3";
        void audio.play();
      };
      document.body.append(menu);
    };
    list.append(turn);
  }, pending);
  const reply = page.locator("audio[data-reply]");
  if (pending) {
    await expect(page.locator("button[data-requested]")).toHaveCount(1);
    return { page, reply, call, scene };
  }
  await expect(scene).toHaveAttribute("data-phase", "pi");
  await expect(call).toBeFocused();
  expect(await reply.evaluate((a: HTMLAudioElement) => !a.paused && !a.muted)).toBe(true);
  return { page, reply, call, scene };
}

test("ChatGPT Focus follows native Read Aloud through More actions (#815)", async ({ context, serviceWorker }) => {
  const { page, reply, call, scene } = await startChatGPTReply(context, serviceWorker);
  await reply.evaluate((a: HTMLAudioElement) => {
    a.loop = false;
    a.currentTime = a.duration - 0.1;
  });
  await expect(reply).toHaveJSProperty("ended", true);
  await expect(scene).toHaveAttribute("data-phase", "listening");
  await page.locator("#saypi-exit-button").click();
  await expect(call).toHaveAttribute("data-call-state", "active");
  await call.click();
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});

test("Ending a ChatGPT call stops automatic Read Aloud and leaves manual replay available (#864)", async ({
  context, serviceWorker,
}) => {
  const { page, reply, call, scene } = await startChatGPTReply(context, serviceWorker);
  await page.keyboard.press("Space");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await expect(scene).toHaveAttribute("data-phase", "idle");
  await expect(reply).toHaveJSProperty("paused", true);
  await page.locator("#saypi-exit-button").click();

  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Read aloud" }).click();
  await expect(reply).toHaveJSProperty("paused", false);
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});

test("A manual ChatGPT menu replay takes over a pending request (#864)", async ({
  context, serviceWorker,
}) => {
  const { page, reply, call } = await startChatGPTReply(context, serviceWorker, true);
  await page.locator("#saypi-exit-button").click();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Read aloud" }).click();
  await expect(reply).toHaveJSProperty("readyState", 4);
  await call.press("Enter");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  expect(await reply.evaluate((audio: HTMLAudioElement) => !audio.paused)).toBe(true);
});

test("Copying a ChatGPT reply keeps its automatic playback tied to the call (#864)", async ({
  context, serviceWorker,
}) => {
  const { page, reply, call } = await startChatGPTReply(context, serviceWorker);
  await page.locator("#saypi-exit-button").click();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Copy reply" }).click();
  expect(await reply.evaluate((audio: HTMLAudioElement) => !audio.paused)).toBe(true);
  await call.press("Enter");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await expect(reply).toHaveJSProperty("paused", true);
});

test("ChatGPT toolbar and Focus controls preserve a pending automatic reply (#864)", async ({
  context, serviceWorker,
}) => {
  const { page, reply, call } = await startChatGPTReply(context, serviceWorker, true);
  await page.locator(".saypi-focus-theme button").click();
  await page.locator("#saypi-exit-button").click();
  await page.locator(".turn-action-controls").evaluate(actions => {
    const copy = document.createElement("button");
    copy.dataset.testid = "copy-turn-action-button";
    copy.textContent = "Copy";
    actions.append(copy);
  });
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await page.locator(".saypi-focus-entry").click();
  await page.locator("#saypi-exit-button").click();
  await reply.evaluate((audio: HTMLAudioElement) => {
    audio.src = "/reply.mp3";
    return audio.play();
  });
  await call.press("Enter");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await expect(reply).toHaveJSProperty("paused", true);
});

test("Manual playback on the same player after hanging up stays audible (#864)", async ({
  context, serviceWorker,
}) => {
  const { page, reply, call } = await startChatGPTReply(context, serviceWorker, true);
  await call.press("Enter");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await page.locator("#saypi-exit-button").click();
  await reply.evaluate((audio: HTMLAudioElement) => {
    const play = document.createElement("button");
    play.textContent = "Listen to music";
    play.onclick = () => {
      audio.src = "/reply.mp3";
      void audio.play();
    };
    document.body.append(play);
  });
  await page.getByRole("button", { name: "Listen to music" }).click();
  await expect(reply).toHaveJSProperty("readyState", 4);
  await expect(reply).toHaveJSProperty("paused", false);
});
