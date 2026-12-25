/**
 * Proves that a Say, Pi voice reads a Claude reply in Firefox.
 *
 * Claude's CSP stops its page loading audio from our API, and Firefox has no
 * offscreen document, so the reply plays in the extension's background page
 * (src/svc/backgroundAudioPlayer.ts). Only a real Firefox can show that the CSP
 * bites, that the background page may play without a click, and that sound stops
 * when its page goes away.
 *
 * The page, the voice catalogue and the speech are local mocks. The hosts keep
 * their real names and HTTPS: Firefox is pointed at a proxy that sends those names
 * to the mock server and refuses every other host, so nothing leaves the machine.
 *
 * Run: npm run e2e:build:firefox && npm run test:e2e:firefox:voice
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import selfsigned from "selfsigned";
import { buildDir, buildDriver, installUnpackedAddon } from "./driver.mjs";

const API = "https://api.saypi.ai";
const CHAT = "https://claude.ai/chat/a";
// The directive claude.ai serves; see doc/BROWSER_COMPATIBILITY.md.
const CLAUDE_CSP = "media-src 'self' blob: data: https://cdn.jsdelivr.net";
const HOSTS = new Set(["claude.ai", "api.saypi.ai", "www.saypi.ai"]);
const TIMEOUT_MS = Number(process.env.SAYPI_SMOKE_TIMEOUT_MS) || 45_000;

const read = path => readFileSync(resolve(import.meta.dirname, path));
const clip = read("../e2e/fixtures/voices/onyx.mp3");
const composer = read("../test/fixtures/claude-composer.html");
const voice = {
  id: "onyx", name: "Onyx", provider_voice_id: "onyx", powered_by: "OpenAI", model: null, default: false,
  price: 50, price_per_thousand_chars_in_usd: 0.015, price_per_thousand_chars_in_credits: 50,
  languages: ["en"], gender: "male", accent: "en-US", description: "Deep", section: "everyday",
  sample_url: `${API}/voices/onyx/sample?v=1`,
};
const otherVoice = { ...voice, id: "nova", name: "Nova", provider_voice_id: "nova", gender: "female" };

/** What the mock API saw. */
const spoken = []; // { path, open } for each audio request
let openEnded = false; // keep streaming until the browser hangs up

function serve(req, res) {
  const url = new URL(req.url, `https://${req.headers.host}`);
  const cors = {
    "access-control-allow-origin": req.headers.origin ?? "*", "access-control-allow-credentials": "true",
    "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "*",
  };
  if (url.hostname === "claude.ai") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CLAUDE_CSP });
    return res.end(url.pathname.startsWith("/chat")
      ? `<!doctype html><body><div data-testid="transcript-list" role="feed"></div>${composer}</body>`
      : "<!doctype html><title>Somewhere else</title>");
  }
  if (url.pathname === "/voices") {
    res.writeHead(200, { ...cors, "content-type": "application/json" });
    return res.end(JSON.stringify([voice, otherVoice]));
  }
  const speech = /^\/(speak|voices)\/[^/]+\/(stream|sample)$/.test(url.pathname);
  if (speech && req.method === "GET") {
    const request = { path: url.pathname, open: true };
    spoken.push(request);
    res.on("close", () => { request.open = false; });
    res.writeHead(200, { ...cors, "content-type": "audio/mpeg" });
    // The API sends speech while it is still being made, so do the same.
    res.write(clip);
    let clips = 1;
    const timer = setInterval(() => {
      if (!openEnded && clips === 2) { clearInterval(timer); return res.end(); }
      clips++;
      res.write(clip);
    }, 1000);
    return res.on("close", () => clearInterval(timer));
  }
  const known = speech || req.method === "OPTIONS";
  req.resume().on("end", () => res.writeHead(known ? 200 : 404, cors).end());
}

/** An HTTPS mock behind a proxy that knows only our hosts. */
async function startMocks() {
  const pems = await selfsigned.generate([{ name: "commonName", value: "saypi-e2e" }], { days: 1 });
  const server = https.createServer({ key: pems.private, cert: pems.cert }, serve);
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const refuse = (_req, res) => res.writeHead(502).end();
  const proxy = http.createServer(refuse).on("connect", (req, client) => {
    client.on("error", () => client.destroy());
    if (!HOSTS.has(req.url.replace(/:443$/, ""))) return client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    const upstream = net.connect(server.address().port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      client.pipe(upstream).pipe(client);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise(done => proxy.listen(0, "127.0.0.1", done));
  return { port: proxy.address().port, close: () => { proxy.close(); server.close(); server.closeAllConnections(); } };
}

async function until(what, probe) {
  const deadline = Date.now() + TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last;
    await new Promise(done => setTimeout(done, 200));
  }
  throw new Error(`Timed out waiting until ${what}`);
}

const pass = message => console.log(`[e2e-firefox] PASS: ${message}`);

async function main() {
  if (!existsSync(resolve(buildDir, "manifest.json"))) {
    throw new Error(`No built extension at ${buildDir}. Run \`npm run e2e:build:firefox\` first.`);
  }
  const mocks = await startMocks();
  let driver;
  try {
    driver = await buildDriver({
      "network.proxy.type": 1,
      "network.proxy.http": "127.0.0.1", "network.proxy.http_port": mocks.port,
      "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": mocks.port,
    }, { acceptInsecureCerts: true, allowSystemAccess: true });
    await driver.manage().setTimeouts({ script: 20_000 });
    const chatTab = await driver.getWindowHandle();
    await installUnpackedAddon(driver, buildDir);

    // An extension page can reach the background page. Use it to sign in, pick a
    // voice and watch the player, which has no other outward sign.
    // WebDriver may not open moz-extension: URLs, so borrow the welcome tab.
    const extensionTab = await until("the welcome tab opens", async () =>
      (await driver.getAllWindowHandles()).find(handle => handle !== chatTab));
    await driver.switchTo().window(extensionTab);
    await until("the welcome tab loads", () =>
      driver.executeScript(() => location.protocol === "moz-extension:" && document.readyState === "complete"));
    await driver.executeAsyncScript(async (silence, done) => {
      const { browser } = window.wrappedJSObject ?? window;
      const background = browser.extension.getBackgroundPage();
      const createElement = background.document.createElement;
      background.document.createElement = function (tag) {
        const element = createElement.call(this, tag);
        if (tag !== "audio") return element;
        window.player = element;
        window.log = [];
        for (const type of ["playing", "ended", "error"]) element.addEventListener(type, () => window.log.push(type));
        const play = element.play;
        // CI has no sound card, where Gecko fails playback partway. Mute, but only
        // after play() has passed the autoplay check that this test is about.
        if (silence) element.play = function () {
          this.muted = false;
          const started = play.call(this);
          this.muted = true;
          return started;
        };
        return element;
      };
      const encode = part => btoa(JSON.stringify(part));
      const claims = { userId: "u", teamId: "t", planId: "pro", name: "Test", iat: 1, exp: 4102444800 };
      await browser.storage.local.set({
        jwtToken: `${encode({ alg: "HS256" })}.${encode(claims)}.x`,
        tokenExpiresAt: Date.now() + 3_600_000,
        voicePreferences: { claude: "onyx" },
      });
      done();
    }, process.env.SAYPI_E2E_AUDIBLE !== "1");

    const player = async () => {
      await driver.switchTo().window(extensionTab);
      return driver.executeScript(() => window.player && ({
        src: window.player.getAttribute("src"), time: window.player.currentTime,
        paused: window.player.paused, log: [...window.log],
      }));
    };
    const openChat = async tab => {
      await driver.switchTo().window(tab);
      await driver.get(CHAT);
      await until("the call button appears on Claude", () =>
        driver.executeScript(() => !!document.querySelector("#saypi-callButton")));
    };
    /** Claude writes a reply, a few words at a time. */
    const reply = tab => driver.switchTo().window(tab).then(() => driver.executeAsyncScript(async done => {
      const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
      const row = document.createElement("div");
      row.dataset.testid = "assistant-message";
      row.dataset.isStreaming = "true";
      row.innerHTML = `<div class="flex flex-col"><div data-reply-words="true"><p></p></div></div>
        <div data-testid="message-actions" role="toolbar"></div>`;
      document.querySelector('[role="feed"]').append(row);
      for (const words of ["The kettle is on. ", "It takes about three minutes, ", "so there is time to find a mug."]) {
        await pause(300);
        row.querySelector("p").append(words);
      }
      await pause(300);
      row.dataset.isStreaming = "false";
      done();
    }));

    /** What the page believes. A call pauses the microphone on the strength of it. */
    const speaking = async tab => {
      await driver.switchTo().window(tab);
      return driver.executeScript(() => document.querySelector("#saypi-callButton").classList.contains("disabled"));
    };
    /** Writes a reply, then waits until it is heard and the page has noticed. */
    const speak = async (what, tab) => {
      const before = spoken.length;
      await reply(tab);
      await until(`${what} plays`, async () => {
        const { paused, time } = await player();
        return spoken.length === before + 1 && !paused && time > 1;
      });
      await until(`the page knows that ${what} is playing`, () => speaking(tab));
      return spoken.at(-1);
    };
    const chooseVoice = async id => {
      await driver.switchTo().window(extensionTab);
      await driver.executeAsyncScript((id, done) => {
        browser.storage.local.set({ voicePreferences: { claude: id } }).then(done);
      }, id);
    };

    await openChat(chatTab);

    // The control: the page itself really can't play our audio.
    const blocked = await driver.executeAsyncScript((url, done) => {
      document.addEventListener("securitypolicyviolation", event => done(event.effectiveDirective), { once: true });
      new Audio(url).load();
    }, `${API}/voices/onyx/sample`);
    assert.equal(blocked, "media-src");
    assert.equal(spoken.length, 0);
    pass("Claude's CSP blocks our audio inside the page");

    await reply(chatTab);
    await until("the reply plays in the background page", async () => (await player())?.time > 0.5);
    assert.equal(spoken.length, 1);
    assert.match(spoken[0].path, /^\/speak\/[^/]+\/stream$/);
    assert.ok(spoken[0].open, "playback should start before the whole reply has arrived");
    await until("the reply plays to its end", async () => (await player()).log.includes("ended"));
    assert.deepEqual((await player()).log.filter(type => type === "error"), []);
    await until("the page knows that the reply is over", async () => !(await speaking(chatTab)));
    pass("a Claude reply starts while it is still streaming, and plays to its end");

    await driver.switchTo().window(chatTab);
    assert.equal(await driver.executeScript(() =>
      document.querySelectorAll("[data-issue-key]").length), 0);
    pass("no notice says that voices are unavailable");

    await driver.switchTo().window(extensionTab);
    const refused = await driver.executeAsyncScript(async done => {
      done(await browser.runtime.sendMessage({
        type: "AUDIO_LOAD_REQUEST", source: "content-script", url: "https://claude.ai/files/a.mp3",
      }));
    });
    assert.equal(refused.success, false);
    assert.match((await player()).src, /^https:\/\/api\.saypi\.ai\/speak\//);
    pass("the background page refuses audio from anywhere else");

    openEnded = true;
    const interrupted = await speak("a second reply", chatTab);
    await chooseVoice("nova");
    await until("a voice change stops the reply", async () => !(await player()).src && !interrupted.open);
    await until("the page knows that it was stopped", async () => !(await speaking(chatTab)));
    await speak("a reply in the new voice", chatTab);
    pass("changing voice stops the reply, and the page follows the next one");

    await driver.switchTo().newWindow("tab");
    const doomedTab = await driver.getWindowHandle();
    await openChat(doomedTab);
    const doomed = await speak("a reply in a second tab", doomedTab);
    assert.equal(await speaking(chatTab), false);
    await driver.switchTo().window(doomedTab);
    await driver.close();
    await until("closing the tab stops its reply", async () => !(await player()).src && !doomed.open);
    pass("closing the tab stops its reply and closes the connection");
    const left = await speak("the first tab's next reply", chatTab);
    pass("a tab that lost the player to another follows its own next reply");

    await driver.switchTo().window(chatTab);
    await driver.get("https://claude.ai/elsewhere");
    await until("leaving the page stops its reply", async () => !(await player()).src && !left.open);
    pass("leaving the page stops its reply and closes the connection");

    await driver.switchTo().window(chatTab);
    await driver.navigate().back();
    await until("the page is back, and silent", async () =>
      await driver.executeScript(() => !!document.querySelector("#saypi-callButton")) && !(await speaking(chatTab)));
    await speak("a reply after going back", chatTab);
    pass("going back to the page leaves it following its next reply");
  } finally {
    if (driver) await driver.quit().catch(() => {});
    mocks.close();
  }
}

main().catch(error => {
  console.error("[e2e-firefox] FAIL:", error);
  process.exitCode = 1;
});
