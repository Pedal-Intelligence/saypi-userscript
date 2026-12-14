import { openSurface } from "../support/settings";
import { test, expect } from "../fixtures/extension";

test("the library, assistant settings and dictation share one studio without system speech", async ({
  context,
  extensionId,
  serviceWorker,
}) => {
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => {
    Object.defineProperty(window, "speechSynthesis", {
      get() {
        throw new Error("System voice requested");
      },
    });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      this.addEventListener(
        "playing",
        () => {
          document.body.dataset.samples =
            (document.body.dataset.samples ?? "") +
            this.currentSrc.split("/").pop() +
            " ";
        },
        { once: true },
      );
      return play.call(this);
    };
  });
  await page.goto(`chrome-extension://${extensionId}/settings.html`);
  await expect(page.locator("nav .tab-button")).toHaveCount(2);
  await page.locator(".browse-voices").click();
  await expect(
    page.locator(".voice-library .voice-tile").first(),
  ).toBeVisible();
  await page.locator(".voice-library input").fill("Paola");
  await expect(page.locator(".voice-library .voice-tile")).toHaveCount(2);
  await page.locator(".assistant-picker select").selectOption("chatgpt");
  await expect(page.locator("#chatgpt-auto-read-aloud")).toBeVisible();
  await expect(page.locator("#tts-volume")).toBeHidden();
  await page.locator("#more-link").click();
  await expect(page.locator("#assistant-nickname")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("radio", { name: "Long" }).click();
  await page.locator(".play-example").click();
  await expect(page.locator(".wave")).toHaveAttribute("data-beat", "sent", {
    timeout: 10000,
  });
  await expect(page.locator("body")).toHaveAttribute(
    "data-samples",
    /greeting.*introduction/,
  );
  await expect(page.locator(".notice")).toHaveCount(0);
  await page.locator('[data-tab="dictation"]').click();
  await page.locator("#language-open").click();
  await page.locator("#language-dialog input").fill("French");
  await page.locator("#language-dialog button[lang=fr]").click();
  await page.locator("#accuracy").click();
  await expect(page.locator(".dictation-transcript")).toContainText("Hi, hi,");
  await page.locator(".wavebox .listen").click();
  await expect(page.locator("body")).toHaveAttribute("data-samples", /dictate/);
  await page.locator("#remove-filler-words").check();
  await expect(page.locator(".dictation-transcript")).toHaveText(
    "“Hi, I’m Ash.”",
  );
  await expect
    .poll(() =>
      serviceWorker.evaluate(() =>
        chrome.storage.local.get([
          "language",
          "prefer",
          "conversationPause",
          "removeFillerWords",
        ]),
      ),
    )
    .toMatchObject({
      language: "fr",
      prefer: "accuracy",
      conversationPause: "long",
      removeFillerWords: true,
    });
  await page.locator("#account-link").click();
  await expect(page.locator("#auth-button")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator("#theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(errors).toEqual([]);
  await page.close();
});

test("Account stays open and confirms sign-in after cancellation and retry", async ({
  context,
  extensionId,
}) => {
  const page = await context.newPage();
  const url = `chrome-extension://${extensionId}/settings.html`;
  await page.goto(url + "#account");
  const button = page.locator("#auth-button");
  const result = page.locator("#account-result");
  await expect(button).toHaveAttribute("data-i18n", "signIn");
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    let attempts = 0;
    chrome.runtime.sendMessage = ((
      message: { type: string },
      callback: (response: unknown) => void,
    ) => {
      if (message.type === "AUTHENTICATE_WITH_PKCE") {
        attempts++;
        return setTimeout(
          () =>
            callback(
              attempts === 1 ? { error: "auth_cancelled" } : { success: true },
            ),
          150,
        );
      }
      if (message.type === "GET_JWT_CLAIMS" && attempts === 2) {
        return callback({ claims: { name: "Demo" } });
      }
      return send(message, callback);
    }) as typeof chrome.runtime.sendMessage;
  });
  await button.click();
  await expect(button).toBeDisabled();
  await expect(button).toBeEnabled();
  await expect(result).toHaveText(/cancelled/i);
  await button.click();
  await expect(result).toHaveText(/window/);
  await expect(button).toHaveAttribute("data-i18n", "signOut");
  await expect(result).toHaveText("You’re signed in.");
  await expect(page.locator("#profile-name")).toContainText("Demo");
  await expect(page).toHaveURL(url);
  await page.close();
});

async function fallbackLogin(
  context: import("@playwright/test").BrowserContext,
  extensionId: string,
) {
  const url = `chrome-extension://${extensionId}/settings.html`;
  async function startLogin() {
    const page = await context.newPage();
    await page.goto(url + "#account");
    const button = page.locator("#auth-button");
    await expect(button).toHaveAttribute("data-i18n", "signIn");
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = ((
        message: { type: string },
        callback: (response: unknown) => void,
      ) => {
        if (message.type === "AUTHENTICATE_WITH_PKCE")
          return callback({ useFallback: true });
        return send(message, callback);
      }) as typeof chrome.runtime.sendMessage;
    });
    const newTab = context.waitForEvent("page");
    await button.click();
    const login = await newTab;
    await expect(login).toHaveTitle("Mock sign-in");
    return { page, login, button };
  }
  // The local API mock has no login page. Serve just the landing document here.
  const loginUrl = "https://www.saypi.ai/auth/login";
  await context.route(loginUrl, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>Mock sign-in</title>",
    }),
  );
  return { startLogin, url };
}

test("a successful fallback closes its login tab, focuses the original Account and persists through reload", async ({
  context,
  extensionId,
  serviceWorker,
}) => {
  const { startLogin, url } = await fallbackLogin(context, extensionId);
  const dashboard = await context.newPage();
  const dashboardUrl = "https://www.saypi.ai/app/settings";
  await dashboard.route(dashboardUrl, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>Dashboard</title>",
    }),
  );
  await dashboard.goto(dashboardUrl);
  const { page, login, button } = await startLogin();
  // Only the remote provider is simulated. The extension's real cookie event,
  // refresh, local storage, tab return and Account display all run together.
  await serviceWorker.evaluate(() => {
    const fetchResource = self.fetch.bind(self);
    self.fetch = async (input, init) => {
      if (String(input) === "https://www.saypi.ai/api/auth/refresh") {
        const claims = btoa(
          JSON.stringify({
            name: "Demo",
            sub: "mock",
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        );
        return Response.json({
          token: `e30.${claims}.hermetic`,
          expiresIn: "1h",
        });
      }
      return fetchResource(input, init);
    };
  });
  await context.addCookies([
    {
      url: "https://www.saypi.ai",
      name: "auth_session",
      value: "hermetic",
      secure: true,
    },
  ]);
  await expect(button).toHaveAttribute("data-i18n", "signOut");
  await expect.poll(() => login.isClosed()).toBe(true);
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
  await expect(page.locator("#account-result")).toHaveText("You’re signed in.");
  expect(context.pages().filter((p) => p.url() === url)).toHaveLength(1);
  expect(dashboard.isClosed()).toBe(false);
  await page.reload();
  await page.locator("#account-link").click();
  await expect(page.locator("#profile-name")).toContainText("Demo");
  await expect(button).toHaveAttribute("data-i18n", "signOut");
});

test("closing concurrent fallback login tabs leaves both accounts ready to retry", async ({
  context,
  extensionId,
  serviceWorker,
}) => {
  const { startLogin, url } = await fallbackLogin(context, extensionId);
  const first = await startLogin();
  const { page, login, button } = await startLogin();
  await first.login.close();
  await expect(first.button).toBeEnabled();
  await expect(first.page.locator("#account-result")).toHaveText(/cancelled/i);
  await first.page.close();
  const contextStored = () =>
    serviceWorker.evaluate(
      async () =>
        (await chrome.storage.local.get("authReturnUrl")).authReturnUrl,
    );
  const originId = await page.evaluate(
    async () => (await chrome.tabs.getCurrent())?.id,
  );
  expect(await contextStored()).toMatchObject({
    settingsId: originId,
    loginId: expect.any(Number),
    url,
  });
  await login.close();
  await expect(button).toBeEnabled();
  await expect(page.locator("#account-result")).toHaveText(/cancelled/i);
  await expect.poll(contextStored).toBeUndefined();
  await page.close();
});

test("an unlisted system language can be restored separately from auto-detection", async ({
  context,
  extensionId,
  serviceWorker,
}) => {
  const page = await context.newPage();
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "language", { value: "ga-IE" }),
  );
  await page.goto(`chrome-extension://${extensionId}/settings.html`);
  await openSurface(page, "dictation");
  await expect(page.locator("#language-open")).toContainText("ga-IE");
  await page.locator("#language-open").click();
  await page.locator('#language-dialog button[lang=""]').click();
  const stored = () =>
    serviceWorker.evaluate(
      async () => (await chrome.storage.local.get("language")).language,
    );
  await expect.poll(stored).toBe("");
  await page.locator("#language-open").click();
  await page.locator('#language-dialog button[lang="ga-IE"]').click();
  await expect.poll(stored).toBe("ga-IE");
});

test("a dialog stops playback in comparison and owns Escape", async ({
  context,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/settings.html`);
  await openSurface(page, "voices");
  await page.locator(".voice-play-all").click();
  await expect(page.locator(".voice-play-label")).toHaveText(/Stop/);
  await page.locator("#privacy-link").click();
  await expect(page.locator(".voice-play-label")).toHaveText(/Play (all|new)/, {
    timeout: 1500,
  });
  await page.keyboard.press("Escape");
  await expect(page.locator("#privacy-dialog")).toBeHidden();
});

test("Account waits for its first action before accepting a click", async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.addInitScript(() => {
    const get = chrome.storage.local.get.bind(chrome.storage.local);
    chrome.storage.local.get = ((keys: string[], ...args: unknown[]) => {
      if (Array.isArray(keys) && keys.includes("jwtToken") && keys.includes("token")) {
        document.documentElement.dataset.pendingAccount = "true";
        return new Promise(resolve => {
          window.addEventListener("release-account", () => resolve({}), { once: true });
        });
      }
      return Reflect.apply(get, chrome.storage.local, [keys, ...args]);
    }) as typeof chrome.storage.local.get;
  });
  await page.goto(`chrome-extension://${extensionId}/settings.html#account`);
  const button = page.locator("#auth-button");
  await expect(page.locator("html")).toHaveAttribute("data-pending-account", "true");
  await expect(button).toBeVisible();
  expect(await button.isDisabled()).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("release-account")));
  await expect(button).toBeEnabled();
  await expect(button).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-dialog")).toBeHidden();
  await page.close();
});
