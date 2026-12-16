import { readFileSync } from "node:fs";
import { test, expect } from "../fixtures/extension";
import { hasOffscreenDocument } from "../support/lifecycle";
import { waitForVoiceDefaults } from "../support/voices";
import { MOCK_VOICE_CATALOG, MOCK_VOICE_IDS } from "../support/voice-catalog";
import { DEFAULT_TRANSCRIPT } from "../support/transcribe-response";

const fixture = (name: string) =>
  readFileSync(new URL(`../../test/fixtures/${name}.html`, import.meta.url), "utf8");

const signedIn = `<main><form data-chatgpt-composer data-thread-find-composer="true">
  <div id="prompt-textarea" contenteditable="true" class="ProseMirror"><p><br></p></div>
  <div data-composer-trailing-controls="true"><div class="flex">
    <button type="button" aria-label="Dictate">Mic</button>
    <button type="button" aria-label="Start Voice">Voice</button>
  </div></div>
</form></main>`;

for (const [name, url, composer, paper] of [
  ["ChatGPT", "https://chatgpt.com/", signedIn, "rgb(17, 19, 22)"],
  ["ChatGPT guest", "https://chatgpt.com/", fixture("chatgpt-guest-composer"), "rgb(17, 19, 22)"],
  ["Claude", "https://claude.ai/new", fixture("claude-composer"), "rgb(33, 25, 23)"],
]) {
  test(`${name} Focus keeps the draft, call and keyboard route through a round trip (#815)`, async ({
    context, serviceWorker,
  }) => {
    await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: false }));
    const page = await context.newPage();
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.setViewportSize({width: 320, height: 800});
    await page.route(url, route => route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><style>
        [contenteditable] { min-height: 36px }
        .actions, .mock-footer, .flex { display: flex; align-items: center }
      </style><body class="dark">${composer}
      <script>document.addEventListener("submit", e => {
        e.preventDefault(); document.body.dataset.sent = "yes";
      })</script>`,
    }));
    await page.goto(url);

    const launch = page.locator(".saypi-focus-entry");
    const close = page.locator("#saypi-exit-button");
    const theme = page.locator("#saypi-themeToggleButton");
    const call = page.locator("#saypi-callButton");
    const scene = page.locator(".saypi-focus");
    const editor = page.locator("textarea, [contenteditable=true]").first();
    await expect(call).toBeVisible();
    await expect(launch).toHaveAccessibleName(/Focus/);
    // Compare the actual SVG, including its wash, across independent themes (#821).
    const disc = call.locator("svg");
    const start = async (dark: boolean) => {
      const ink = name === "Claude"
        ? (dark ? "rgb(255, 171, 124)" : "rgb(166, 66, 46)")
        : (dark ? "rgb(239, 244, 252)" : "rgb(38, 50, 61)");
      await expect(call).toHaveAccessibleName(name === "Claude" ? /Start a hands-free conversation/ : /Use standard voice mode/);
      await expect(disc).toHaveCSS("border-top-style", "solid");
      await expect(disc).toHaveCSS("border-top-color", ink);
      await expect(call.locator(".phone-receiver")).toHaveCSS("fill", ink);
      return {
        shape: await call.locator(".phone-receiver").getAttribute("d"),
        wash: await call.locator(".background").evaluate(el => getComputedStyle(el).fill),
      };
    };
    const end = async () => {
      await expect(call).toHaveAccessibleName(name === "Claude" ? /End hands-free conversation/ : /End voice mode/);
      await expect(disc).toHaveCSS("border-top-width", "0px");
      await expect(call.locator(".background")).toHaveCSS("fill", "rgb(183, 73, 57)");
      await expect(call.locator(".phone-receiver")).toHaveCSS("fill", "rgb(255, 250, 240)");
      return call.locator(".phone-receiver").getAttribute("d");
    };
    const lightStart = await start(false);
    await page.evaluate(claude => {
      if (claude) document.documentElement.dataset.mode = "dark";
      else document.documentElement.classList.add("dark");
    }, name === "Claude");
    const darkStart = await start(true);
    expect(darkStart.wash).not.toBe(lightStart.wash);
    await editor.fill("A half-written thought");
    const readDraft = () => editor.evaluate(el => el instanceof HTMLTextAreaElement ? el.value : el.textContent);
    const original = await call.elementHandle();
    const parent = await call.evaluateHandle(el => el.parentElement);
    await launch.press("Enter");
    await expect(scene.locator("canvas")).toBeVisible();
    await expect(scene).toHaveAttribute("data-phase", "idle");
    await expect(close).toBeFocused();
    await expect(page.locator("#saypi-panel")).toHaveCSS("background-color", paper);
    expect(await start(true)).toEqual(darkStart);
    expect(await disc.boundingBox()).toEqual(await call.boundingBox());
    await expect(call).toBeInViewport();
    await call.click({ trial: true });
    await page.keyboard.press("Tab");
    await expect(theme).toBeFocused();
    await theme.press("Space");
    await expect(page.locator("html")).toHaveAttribute("data-saypi-theme", "light");
    await expect(page.locator("body")).toHaveClass(/\bdark\b/);
    expect(await start(false)).toEqual(lightStart);
    expect(await disc.boundingBox()).toEqual(await call.boundingBox());
    await page.keyboard.press("Tab");
    await expect(page.locator("#saypi-lockButton")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(call).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await call.click();
    const notice = page.locator("#saypi-notification");
    await expect(notice).toContainText("draft");
    await expect(notice).toBeInViewport();
    expect(await notice.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })).toBe(true);
    await notice.click();
    await close.press("Space");
    await expect(scene).toHaveCount(0);
    await expect(launch).toBeFocused();
    expect(await readDraft()).toBe("A half-written thought");
    expect(await original.evaluate((el, host) => el.parentElement === host, parent)).toBe(true);
    await expect(call).toHaveAttribute("data-call-state", "inactive");
    expect(await start(true)).toEqual(darkStart);
    await editor.fill("");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await launch.click();
    await call.click();
    await expect(scene).toHaveAttribute("data-phase", /^(listening|user)$/, {timeout: 15000});
    await expect(scene.getByRole("status")).toContainText(name.split(" ")[0]);
    await expect(call).toHaveCSS("box-shadow", "none");
    const hangup = await end();
    expect(hangup).not.toEqual(lightStart.shape);
    const badge = page.locator(".saypi-vad-status-indicator");
    if (await badge.isVisible()) {
      const area = (await badge.boundingBox())!;
      expect(area.y + area.height).toBeLessThan((await call.boundingBox())!.y);
    }
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(scene).toHaveCount(0);
    await expect(launch).toBeFocused();
    await expect(call).toHaveAttribute("data-call-state", "active");
    expect(await end()).toEqual(hangup);
    await launch.click();
    await expect(scene).not.toHaveAttribute("data-phase", "idle");
    await call.click();
    await expect(scene).toHaveAttribute("data-phase", "idle");
    expect(await start(false)).toEqual(lightStart);
    expect(await disc.boundingBox()).toEqual(await call.boundingBox());
    await close.click();
    await expect(launch).toHaveCount(1);
    await expect(page.locator("body")).not.toHaveAttribute("data-sent", "yes");
    await page.close();
  });
}

for (const [url, composer] of [
  ["https://chatgpt.com/", signedIn],
  ["https://claude.ai/new", fixture("claude-composer")],
]) {
  test(`Focus keeps Lock after a phone theme reset before entry on ${url} (#815)`, async ({ context }) => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 800 });
    await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" + composer }));
    await page.goto(url);
    const launch = page.locator(".saypi-focus-entry");
    await expect(launch).toBeVisible();
    await expect(page.locator("html")).toHaveClass(/\bmobile-device\b/);
    await page.evaluate(() => { document.documentElement.className = "dark"; });
    await launch.press("Enter");
    await expect(page.locator("#saypi-lockButton")).toBeVisible();
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    await page.close();
  });
}

for (const scenario of ["lock", "escape", "notice", "remount", "host reset", "idle navigation"]) {
  test("Focus recovery on a phone — " + scenario + " (#815)", async ({ context }) => {
    const page = await context.newPage();
    await page.setViewportSize({width: 390, height: 800});
    await page.route("https://chatgpt.com/", route => route.fulfill({
      contentType: "text/html", body: "<!doctype html>" + signedIn,
    }));
    await page.goto("https://chatgpt.com/");
    const launch = page.locator(".saypi-focus-entry");
    const lock = page.locator("#saypi-lockButton");
    const call = page.locator("#saypi-callButton");
    const close = page.locator("#saypi-exit-button");
    await launch.click();
    await expect(close).toBeFocused();
    if (scenario === "lock" || scenario === "escape") {
      await lock.press("Enter");
      const unlock = page.locator("#saypi-unlockButton");
      await expect(unlock).toBeVisible();
      if (scenario === "lock") {
        await unlock.press("Space");
        await close.click();
        await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false);
      } else {
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await expect(launch).toBeVisible();
        await launch.click();
        await expect(lock).toBeVisible();
      }
    } else if (scenario === "host reset") {
      await call.click();
      await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15000 });
      await page.evaluate(() => { document.documentElement.className = "dark"; });
      await expect(page.locator(".saypi-focus")).toHaveCount(0);
      await expect(page.locator("[data-composer-trailing-controls] > #saypi-callButton")).toBeVisible();
      await expect(call).toHaveAttribute("data-call-state", "active");
      await expect(launch).toBeFocused();
      await call.click();
      await expect(call).toHaveAttribute("data-call-state", "inactive");
      await launch.click();
      await expect(lock).toBeVisible();
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    } else if (scenario === "idle navigation") {
      await page.evaluate(() => history.pushState(null, "", "/c/another"));
      await expect(page.locator(".saypi-focus")).toHaveCount(0);
      await expect(launch).toBeFocused();
    } else if (scenario === "notice") {
      await page.evaluate(() => {
        document.body.insertAdjacentHTML("beforeend", '<div id="saypi-notification" class="active"><button>Still here</button></div>');
      });
      await call.focus();
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "Still here" })).toBeFocused();
    } else {
      await page.locator("[data-composer-trailing-controls]").evaluate(row => {
        row.outerHTML = '<div data-composer-trailing-controls="true"><div><button>New row</button></div></div>';
      });
      await close.click();
      await expect(page.locator("[data-composer-trailing-controls] > #saypi-callButton")).toBeVisible();
      await expect(launch).toBeFocused();
      await expect(launch).toHaveCount(1);
    }
    await page.close();
  });
}

test("A manual ChatGPT voice draft keeps Space on Hang Up in Focus (#815)", async ({ context, serviceWorker }) => {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: false }));
  const page = await context.newPage();
  const url = "https://chatgpt.com/c/work";
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" + signedIn }));
  await page.goto(url);
  const call = page.locator("#saypi-callButton");
  const editor = page.locator(".ProseMirror");
  await page.locator(".saypi-focus-entry").click();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech")));
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  await call.click();
  await expect(editor).toContainText(DEFAULT_TRANSCRIPT, {timeout: 30000});
  const draft = await editor.textContent();
  await expect(call).toBeFocused();
  await page.keyboard.press("Space");
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await page.locator("#saypi-exit-button").click();
  expect(await editor.textContent()).toBe(draft);
  await page.close();
});

for (const [url, next, composer] of [
  ["https://claude.ai/chat/a", "/chat/b", fixture("claude-composer")],
  ["https://claude.ai/new", "/settings", fixture("claude-composer")],
  ["https://chatgpt.com/c/a", "/c/b", signedIn],
]) {
  test(`Leaving a thread in Focus ends the call even with the same editor (${next})`, async ({ context }) => {
    const page = await context.newPage();
    await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" + composer }));
    await page.goto(url);
    const call = page.locator("#saypi-callButton");
    await page.locator(".saypi-focus-entry").click();
    await call.click();
    await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15000 });
    await page.evaluate(path => history.pushState(null, "", path), next);
    await expect(page.locator(".saypi-focus")).toHaveCount(0);
    await expect(call).toHaveAttribute("data-call-state", "inactive");
    await expect(page.locator(".ProseMirror")).toHaveText("");
    await page.close();
  });
}

test("Claude can assign a first thread after sending a voice turn in Focus", async ({ context, serviceWorker }) => {
  await waitForVoiceDefaults(serviceWorker);
  await serviceWorker.evaluate(async claude => {
    const expiresAt = Date.now() + 3_600_000;
    const claims = btoa(JSON.stringify({ sub: "focus-test", exp: expiresAt / 1000 }));
    await chrome.storage.local.set({
      jwtToken: `e30.${claims}.hermetic`, tokenExpiresAt: expiresAt,
      prefs_migration_completed: true, shareData: false, autoSubmit: true,
      saypi_voice_default_pending_hosts: [], voicePreferences: { claude },
    });
  }, MOCK_VOICE_IDS.onyx);
  const page = await context.newPage();
  const url = "https://claude.ai/new";
  await page.route(url, route => route.fulfill({
    contentType: "text/html", body: "<!doctype html>" + fixture("claude-composer"),
  }));
  await page.goto(url);
  const call = page.locator("#saypi-callButton");
  await page.locator(".ProseMirror").evaluate(editor => {
    editor.addEventListener("keydown", event => {
      if ((event as KeyboardEvent).key !== "Enter" || !editor.textContent?.trim()) return;
      editor.replaceChildren();
      editor.setAttribute("data-sent", "yes");
    });
  });
  await page.locator(".saypi-focus-entry").click();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech")));
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  await call.click();
  await expect(page.locator(".ProseMirror")).toHaveAttribute("data-sent", "yes", { timeout: 30000 });
  // Claude may clear the editor before the new conversation has a URL.
  // Changing views or theme while waiting is not a switch to an older thread.
  await page.locator("#saypi-exit-button").click();
  await page.locator(".saypi-focus-entry").press("Enter");
  await page.locator("#saypi-themeToggleButton").press("Space");
  await page.evaluate(() => history.pushState(null, "", "/chat/first"));
  await expect(page).toHaveURL(/\/chat\/first$/);
  await expect(page.locator(".saypi-focus")).toHaveAttribute("data-phase", /thinking|waiting|listening/);
  await expect(call).toHaveAttribute("data-call-state", "active");

  // Use the extension's real offscreen player with a local clip. The mock
  // host has no Claude account and does not request speech synthesis.
  const clip = MOCK_VOICE_CATALOG.find(voice => voice.id === MOCK_VOICE_IDS.onyx)!.sample_url!;
  await serviceWorker.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url: "https://claude.ai/*" });
    await chrome.runtime.sendMessage({
      type: "AUDIO_LOAD_REQUEST", origin: "background", proxiedByBackground: true,
      sourceTabId: tab.id, tabId: tab.id, url,
    });
  }, `${clip}&voice_id=${MOCK_VOICE_IDS.onyx}`);
  const scene = page.locator(".saypi-focus");
  await expect(scene).toHaveAttribute("data-phase", "pi");
  await expect(scene.getByRole("status")).toContainText("Claude");
  await expect(scene).toHaveAttribute("data-phase", "listening", { timeout: 15000 });
  await page.evaluate(() => history.pushState(null, "", "/chat/other"));
  await expect(page.locator(".saypi-focus")).toHaveCount(0);
  await expect(call).toHaveAttribute("data-call-state", "inactive");
  await page.close();
});

for (const scenario of [
  "removed", "removed at startup", "hidden", "inert", "collapsed", "cloned at startup",
  "replaced immediately", "replaced at startup",
]) {
  test("Leaving Focus with the ChatGPT composer " + scenario + " (#837)", async ({ context, serviceWorker }) => {
    const page = await context.newPage();
    const url = "https://chatgpt.com/";
    await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" + signedIn }));
    await page.goto(url);
    const call = page.locator("#saypi-callButton");
    const launch = page.locator(".saypi-focus-entry");
    await expect(launch).toBeVisible();
    const original = (await page.locator("form").elementHandle())!;
    // A framework may restore an earlier DOM snapshot with IDs but no handlers.
    const snapshot = scenario === "cloned at startup"
      ? await original.evaluateHandle(form => form.cloneNode(true)) : null;
    await launch.click();
    const handset = (await call.elementHandle())!;
    const replaced = scenario.startsWith("replaced");
    if (scenario.endsWith("at startup")) {
      // Exit synchronously on the first startup render, before the mic is ready.
      await handset.evaluate((button, { replacement, snapshot }) => {
        const observer = new MutationObserver(() => {
          if (button.getAttribute("data-call-state") !== "starting") return;
          observer.disconnect();
          if (snapshot) document.querySelector("form")!.replaceWith(snapshot);
          else if (replacement) document.querySelector("main")!.outerHTML = replacement;
          else document.querySelector("form")!.remove();
          document.getElementById("saypi-exit-button")!.click();
        });
        observer.observe(button, { attributes: true, attributeFilter: ["data-call-state"] });
      }, { replacement: replaced ? signedIn : "", snapshot });
      await call.click();
      await expect(page.locator("form")).toHaveCount(replaced || snapshot ? 1 : 0);
    } else {
      await call.click();
      await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });
      expect(await hasOffscreenDocument(serviceWorker)).toBe(true);
      if (replaced) {
        await page.evaluate(composer => {
          document.querySelector("main")!.outerHTML = composer;
          document.getElementById("saypi-exit-button")!.click();
        }, signedIn);
      } else {
        await original.evaluate((form, action) => {
          if (action === "removed") form.remove();
          else if (action === "collapsed") (form as HTMLElement).style.transform = "scale(0)";
          else form.setAttribute(action, "");
        }, scenario);
        await page.locator("#saypi-exit-button").click();
      }
    }
    await expect(page.locator(".saypi-focus")).toHaveCount(0);
    if (!replaced) {
      // The old handset remains observable even when the form was detached.
      await expect.poll(() => handset.getAttribute("data-call-state")).toBe("inactive");
      await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
      if (!snapshot) await original.evaluate(form => {
        form.removeAttribute("hidden");
        form.removeAttribute("inert");
        (form as HTMLElement).style.removeProperty("transform");
        if (!form.isConnected) document.querySelector("main")!.append(form);
      });
      await expect(call).toHaveAttribute("data-call-state", "inactive");
      if (snapshot) {
        await launch.click();
        await page.locator("#saypi-exit-button").click();
      }
      await call.click();
    }
    await expect(launch).toHaveCount(1);
    await expect(call).toHaveCount(1);
    await expect(call).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });
    await call.press("Space");
    await expect(call).toHaveAttribute("data-call-state", "inactive");
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
  });
}
