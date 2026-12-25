/**
 * Proves that Listen reads selected text aloud in Firefox, from the context menu.
 *
 * Firefox forgets the menu items of a persistent background page each time that
 * page goes away, such as when the browser restarts. A temporary add-on doesn't
 * survive a restart, so this disables the add-on and enables it again, which
 * starts the background page without an install in the same way.
 *
 * Run: npm run e2e:build:firefox && npm run test:e2e:firefox:listen
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { By, Origin } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";
import { buildDir, buildDriver, installUnpackedAddon } from "./driver.mjs";
import { startMocks, until } from "./mocks.mjs";

const PAGE = "https://news.example/tide";
const HOSTS = ["news.example", "api.saypi.ai", "www.saypi.ai"];
const clip = readFileSync(resolve(import.meta.dirname, "../e2e/fixtures/voices/onyx.mp3"));
const voice = {
  id: "onyx", name: "Onyx", powered_by: "OpenAI", price: 50, price_per_thousand_chars_in_usd: 0.015,
  price_per_thousand_chars_in_credits: 50, languages: ["en"], gender: "male", description: "Deep", section: "everyday",
};

const written = []; // the body of each POST
const spoken = []; // { path, open } for each audio request

function serve(req, res) {
  const url = new URL(req.url, `https://${req.headers.host}`);
  if (url.hostname === "news.example") {
    // Pages often forbid everything they don't use themselves, media included.
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'" });
    return res.end("<!doctype html><html lang=en><p id=text>The tide came in slowly that evening.</p><dialog><button>OK</button></dialog>");
  }
  const cors = {
    "access-control-allow-origin": req.headers.origin ?? "*", "access-control-allow-credentials": "true",
    "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "*",
  };
  if (url.pathname === "/voices") {
    res.writeHead(200, { ...cors, "content-type": "application/json" });
    return res.end(JSON.stringify([voice]));
  }
  const speech = /^\/speak\/[^/]+\/stream$/.test(url.pathname);
  if (speech && req.method === "GET") {
    const request = { path: url.pathname, open: true };
    spoken.push(request);
    res.writeHead(200, { ...cors, "content-type": "audio/mpeg" });
    // Goes on until the browser hangs up.
    res.write(clip);
    const timer = setInterval(() => res.write(clip), 1000);
    return res.on("close", () => { clearInterval(timer); request.open = false; });
  }
  let body = "";
  req.on("data", data => { body += data; }).on("end", () => {
    if (speech && req.method === "POST") written.push(JSON.parse(body));
    res.writeHead(speech || req.method === "OPTIONS" ? 200 : 404, cors).end();
  });
}

const pass = message => console.log(`[e2e-firefox] PASS: ${message}`);

async function main() {
  if (!existsSync(resolve(buildDir, "manifest.json"))) {
    throw new Error(`No built extension at ${buildDir}. Run \`npm run e2e:build:firefox\` first.`);
  }
  const mocks = await startMocks(HOSTS, serve);
  let driver;
  try {
    driver = await buildDriver(mocks.prefs, { acceptInsecureCerts: true, allowSystemAccess: true });
    await driver.manage().setTimeouts({ script: 20_000 });
    const pageTab = await driver.getWindowHandle();
    const addon = await installUnpackedAddon(driver, buildDir);
    /** Runs in Firefox itself rather than in a page. */
    const inBrowser = async (script, ...args) => {
      await driver.setContext(firefox.Context.CHROME);
      try { return await driver.executeAsyncScript(script, ...args); }
      finally { await driver.setContext(firefox.Context.CONTENT); }
    };

    const welcomeTab = await until("the welcome tab opens", async () =>
      (await driver.getAllWindowHandles()).find(handle => handle !== pageTab));
    await driver.switchTo().window(welcomeTab);
    await until("the welcome tab loads", () =>
      driver.executeScript(() => location.protocol === "moz-extension:" && document.readyState === "complete"));
    const settings = await driver.executeAsyncScript(async done => {
      const encode = part => btoa(JSON.stringify(part));
      const claims = { userId: "u", teamId: "t", planId: "pro", name: "Test", iat: 1, exp: 4102444800 };
      await browser.storage.local.set({
        jwtToken: `${encode({ alg: "HS256" })}.${encode(claims)}.x`,
        tokenExpiresAt: Date.now() + 3_600_000,
      });
      done(browser.runtime.getURL("settings.html"));
    });

    await driver.switchTo().window(pageTab);
    await inBrowser(async (id, done) => {
      const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
      const addon = await AddonManager.getAddonByID(id);
      await addon.disable();
      await addon.enable();
      done();
    }, addon);

    // WebDriver may not open moz-extension: URLs, but Firefox itself can.
    const known = await driver.getAllWindowHandles();
    await inBrowser((url, done) => {
      gBrowser.addTab(url, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
      done();
    }, settings);
    const extensionTab = await until("Settings opens", async () =>
      (await driver.getAllWindowHandles()).find(handle => !known.includes(handle)));
    await driver.switchTo().window(extensionTab);
    await until("Settings loads", () => driver.executeScript(() => document.readyState === "complete" && !!window.browser?.extension));
    if (process.env.SAYPI_E2E_AUDIBLE !== "1") {
      // CI has no sound card, where Gecko fails playback partway. Mute, but only
      // after play() has passed the autoplay check.
      await driver.executeScript(() => {
        const { document } = browser.extension.getBackgroundPage();
        const createElement = document.createElement;
        document.createElement = function (tag) {
          const element = createElement.call(this, tag);
          if (tag !== "audio") return element;
          const play = element.play;
          element.play = function () {
            this.muted = false;
            const started = play.call(this);
            this.muted = true;
            return started;
          };
          return element;
        };
      });
    }

    await driver.switchTo().window(pageTab);
    await driver.get(PAGE);
    // A page that hasn't got our content script yet can't answer the menu.
    await until("the content script runs", () => driver.executeScript(() =>
      [...document.styleSheets].length > 0 || !!document.querySelector("[class*=saypi], [id*=saypi]")));
    const text = await driver.findElement(By.css("#text"));
    await driver.executeScript(() => getSelection().selectAllChildren(document.querySelector("#text")));
    await driver.actions().move({ origin: Origin.POINTER }).contextClick(text).perform();
    const chosen = await inBrowser(async done => {
      const menu = document.getElementById("contentAreaContextMenu");
      for (let tries = 0; menu.state !== "open" && tries < 50; tries++) await new Promise(go => setTimeout(go, 100));
      const item = menu.querySelector('[label="Listen with Say, Pi"]');
      if (item) item.doCommand();
      const labels = [...menu.querySelectorAll('[id*="saypi"], [label*="Say, Pi"]')].map(({ label }) => label);
      menu.hidePopup();
      done({ found: !!item, state: menu.state, labels });
    });
    assert.ok(chosen.found, `the menu has no Listen item: ${JSON.stringify(chosen)}`);
    pass("the menu still has Listen after the background page has started again");

    const player = () => driver.executeScript(() => {
      const host = document.querySelector(".saypi-listen");
      if (!host) return null;
      const { left, top, width, height } = host.getBoundingClientRect();
      return {
        text: host.textContent, buttons: [...host.querySelectorAll("button")].map(button => button.textContent || button.ariaLabel),
        elapsed: Number(host.querySelector("progress")?.value ?? 0),
        reachable: host.contains(document.elementFromPoint(left + width / 2, top + height / 2)),
      };
    });
    const press = async name => {
      for (const button of await driver.findElements(By.css(".saypi-listen button"))) {
        if ((await button.getText()) === name || (await button.getAttribute("aria-label")) === name) return button.click();
      }
      throw new Error(`No ${name} button in ${JSON.stringify(await player())}`);
    };
    await until("it is read aloud", async () => (await player())?.elapsed > 0);
    assert.deepEqual(written.map(({ text, voice }) => ({ text, voice })),
      [{ text: "The tide came in slowly that evening.", voice: "onyx" }]);
    pass("the selection is read aloud on a page that forbids media");

    await driver.executeScript(() => document.querySelector("dialog").showModal());
    await until("the player joins the page's dialog", async () => (await player()).reachable);
    await press("Pause");
    const { elapsed } = await player();
    await press("Play");
    await until("it carries on", async () => (await player()).elapsed > elapsed);
    assert.equal(spoken.length, 1, "carrying on doesn't pay again");
    pass("Pause and Play work, even while the page has a dialog open");

    await driver.get("about:blank");
    await until("leaving the page stops it", () => !spoken[0].open);
    pass("leaving the page stops it and closes the connection");
  } finally {
    if (driver) await driver.quit().catch(() => {});
    mocks.close();
  }
}

main().catch(error => {
  console.error("[e2e-firefox] FAIL:", error);
  process.exitCode = 1;
});
