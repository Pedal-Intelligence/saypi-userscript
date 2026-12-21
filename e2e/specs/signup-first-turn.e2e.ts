import { readFileSync } from "node:fs";
import { test, expect } from "../fixtures/extension";

type TestWorker = typeof self & {
  signupTest: { complete: boolean; pending: number; issued: number };
  jwtManager: { isAuthenticated(): boolean };
};

test("open tabs get an auth update when one signed-in account replaces another (#913)", async ({
  context, serviceWorker,
}) => {
  const page = await context.newPage();
  await page.goto("about:blank");
  const replaceAccount = async (userId: string) => serviceWorker.evaluate(async id => {
    const claims = btoa(JSON.stringify({ userId: id }));
    await chrome.storage.local.set({ jwtToken: `e30.${claims}.hermetic`, tokenExpiresAt: Date.now() + 900_000 });
  }, userId);
  await serviceWorker.evaluate(() => {
    const updates = new Set<string>();
    Object.assign(self, { updates });
    const send = chrome.tabs.sendMessage.bind(chrome.tabs);
    chrome.tabs.sendMessage = new Proxy(send, {
      apply(target, receiver, args) {
        if (args[1]?.type === "AUTH_STATUS_CHANGED") {
          const worker = self as unknown as { jwtManager: { getClaims(): { userId: string } | null } };
          updates.add(worker.jwtManager.getClaims()?.userId ?? "");
        }
        return Reflect.apply(target, receiver, args);
      },
    });
  });
  for (const id of ["first", "second"]) {
    await replaceAccount(id);
    await expect.poll(() => serviceWorker.evaluate(account =>
      (self as unknown as { updates: Set<string> }).updates.has(account), id)).toBe(true);
  }
});

for (const timing of ["before", "after"] as const) {
  test(`ChatGPT opened ${timing} signup sends its first turn as the new account (#913)`, async ({
    context, serviceWorker,
  }) => {
    const page = await context.newPage();
    const composer = readFileSync(new URL("../../test/fixtures/chatgpt-guest-composer.html", import.meta.url), "utf8");
    await page.route("https://chatgpt.com/", route => route.fulfill({
      contentType: "text/html", body: `<!doctype html><main>${composer}</main>`,
    }));
    if (timing === "before") {
      await page.goto("https://chatgpt.com/");
      await expect(page.locator("#saypi-callButton")).toBeVisible();
    }
    // Verification sets a session cookie before the user chooses a goal.
    // Finishing the wizard does not set another cookie.
    await serviceWorker.evaluate((holdUntilSpeech) => {
      const state = { complete: false, pending: 0, issued: 0 };
      Object.assign(self, { signupTest: state });
      // Let the first phrase finish while the pickup refresh is still pending.
      const speechReady = new Promise<void>(resolve => {
        chrome.runtime.onMessage.addListener(message => {
          if (message.type === "API_REQUEST" && message.url.includes("/transcribe")) resolve();
        });
      });
      const fetchResource = self.fetch.bind(self);
      self.fetch = async (input, init) => {
        if (String(input) !== "https://www.saypi.ai/api/auth/refresh") return fetchResource(input, init);
        if (!state.complete) {
          state.pending++;
          return Response.json({ error: "onboarding_incomplete", requiresOnboarding: true });
        }
        state.issued++;
        if (holdUntilSpeech) await speechReady;
        const claims = btoa(JSON.stringify({ userId: "new-user", name: "Demo" }));
        return Response.json({ token: `e30.${claims}.hermetic`, expiresIn: "15m" });
      };
    }, timing === "before");
    await context.addCookies([{
      url: "https://www.saypi.ai/", name: "auth_session", value: "local-only", secure: true, httpOnly: true,
    }]);
    await expect.poll(() => serviceWorker.evaluate(() => (self as TestWorker).signupTest.pending)).toBeGreaterThan(0);
    await serviceWorker.evaluate(() => { (self as TestWorker).signupTest.complete = true; });

    if (timing === "after") await page.goto("https://chatgpt.com/");
    const request = context.waitForEvent("request", {
      predicate: r => r.method() === "POST" && new URL(r.url()).pathname === "/transcribe",
      timeout: 20_000,
    });
    await page.locator("#saypi-callButton").click();
    const speech = await request;
    expect(Boolean(speech.headers().authorization)).toBe(true);
    const status = await serviceWorker.evaluate(() => ({
      signedIn: (self as TestWorker).jwtManager.isAuthenticated(),
      issued: (self as TestWorker).signupTest.issued,
    }));
    expect(status.signedIn).toBe(true);
    expect(status.issued).toBeLessThanOrEqual(2);
  });
}
