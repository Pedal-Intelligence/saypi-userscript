import { readFileSync } from "node:fs";
import { test, expect } from "../fixtures/extension";
import { hasOffscreenDocument } from "../support/lifecycle";

const signedIn = `<main><form data-chatgpt-composer data-thread-find-composer="true">
  <div id="prompt-textarea" contenteditable="true" class="ProseMirror"><p><br></p></div>
  <div data-composer-trailing-controls="true"><div class="flex">
    <button type="button" aria-label="Dictate">Mic</button>
    <button type="button" aria-label="Start Voice">Voice</button>
  </div></div>
</form></main>`;
const fixture = (name: string) =>
  readFileSync(new URL(`../../test/fixtures/${name}.html`, import.meta.url), "utf8");

for (const [name, url, composer] of [
  ["ChatGPT", "https://chatgpt.com/", signedIn],
  ["ChatGPT guest", "https://chatgpt.com/", fixture("chatgpt-guest-composer")],
  ["Claude", "https://claude.ai/new", fixture("claude-composer")],
]) {
  test(`${name} ribbon follows the mic, theme and countdown without moving the button (#813)`, async ({
    context, serviceWorker,
  }) => {
    await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: true, conversationPause: "long" }));
    const page = await context.newPage();
    await page.route(url, route => route.fulfill({
      contentType: "text/html", body: `<!doctype html><style>
        button { border: 0; padding: 0 }
        .actions, .mock-footer, .flex { display: flex; align-items: center }
      </style>${composer}`,
    }));
    await page.goto(url);
    const call = page.locator("#saypi-callButton");
    await expect(call).toBeVisible();
    // A site script must not turn a previous microphone grant into a call.
    await call.evaluate(button => button.click());
    await expect(call).toHaveAttribute("data-call-state", "inactive");
    expect(await hasOffscreenDocument(serviceWorker)).toBe(false);
    const idle = await call.boundingBox();
    // The browser's fake mic loops. Under load it can join two clips into
    // one long turn, so give the real detector a single phrase then silence.
    await page.evaluate(() => window.dispatchEvent(
      new CustomEvent("saypi:dev-feed-speech", { detail: { loop: false } }),
    ));
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
    await call.hover();
    await call.press("Enter");
    await expect(call).toHaveClass(/\bglow\b/, { timeout: 15_000 });
    const layers = () => call.evaluate(button => ["::before", "::after"].map(pseudo => {
      const css = getComputedStyle(button, pseudo);
      return {
        mask: css.maskImage !== "none", gradient: css.backgroundImage,
        pointer: css.pointerEvents, motion: css.animationName, z: css.zIndex,
        width: parseFloat(css.width), disc: button.querySelector("svg")!.getBoundingClientRect().width,
      };
    }));
    const light = await layers();
    for (const layer of light) {
      expect(layer).toMatchObject({ mask: true, pointer: "none", motion: "saypi-ribbon" });
      expect(layer.z).not.toBe("-1");
      expect(layer.width).toBeGreaterThan(layer.disc);
      expect(layer.width).toBeLessThanOrEqual(layer.disc * 1.41);
    }
    await expect(call).toHaveCSS("box-shadow", "none");
    await expect(call).toBeFocused();
    // The focus indicator must fit inside the disc, clear of the moving
    // strands and the countdown arc (the outer 4 of 64 SVG units).
    const keyboardRing = () => call.evaluate(button => {
      const css = getComputedStyle(button);
      const width = button.getBoundingClientRect().width;
      const disc = button.querySelector("svg")!.getBoundingClientRect().width;
      return {
        visible: button.matches(":focus-visible") && css.outlineStyle !== "none",
        innerEdge: width / 2 + parseFloat(css.outlineOffset),
        handset: button.querySelector(".phone-receiver")!.getBoundingClientRect().width / 2,
        outerEdge: width / 2 + parseFloat(css.outlineOffset) + parseFloat(css.outlineWidth),
        arc: disc * 28 / 64,
      };
    });
    const focus = await keyboardRing();
    expect(focus.visible).toBe(true);
    expect(focus.outerEdge).toBeLessThanOrEqual(focus.arc);
    expect(focus.innerEdge).toBeGreaterThan(focus.handset);
    expect(await call.boundingBox()).toEqual(idle);
    await page.evaluate(claude => {
      if (claude) document.documentElement.dataset.mode = "dark";
      else document.documentElement.classList.add("dark");
    }, name === "Claude");
    expect((await layers())[0].gradient).not.toBe(light[0].gradient);
    await expect.poll(() => call.evaluate(b => Number(b.style.getPropertyValue("--saypi-speech"))),
      { timeout: 15_000 }).toBeGreaterThan(0);
    // Speech progress must remain visible without replacing the red handset
    // with an entirely grey, blue or green button mid-call (#821).
    await expect(call.locator("#saypi-segments-group path").first()).toBeAttached();
    const progress = await call.evaluate(b => {
      const disc = b.querySelector("path.background")!;
      return {
        opacity: getComputedStyle(disc).fillOpacity,
        fill: getComputedStyle(disc).fill,
        disc: disc.getBoundingClientRect().width,
        receiver: b.querySelector(".phone-receiver")!.getBoundingClientRect().width,
        progress: b.querySelector("#saypi-segments-group")!.getBoundingClientRect().width,
      };
    });
    expect(progress).toMatchObject({ opacity: "1", fill: "rgb(183, 73, 57)" });
    expect(progress.disc).toBeGreaterThan(progress.receiver);
    expect(progress.progress).toBeGreaterThan(progress.disc);
    // Keep the white keyboard ring entirely on red. Otherwise the outline
    // can hide all of the status colour left inside the countdown arc.
    const speaking = await keyboardRing();
    expect(speaking.visible).toBe(true);
    expect(speaking.innerEdge).toBeGreaterThan(speaking.handset);
    expect(speaking.outerEdge).toBeLessThanOrEqual(progress.disc / 2);
    expect(progress.disc / 2).toBeLessThan(speaking.arc);
    await expect(call).toHaveClass(/glow-fade-out/, { timeout: 12_000 });
    expect((await layers()).map(s => s.motion)).toEqual(["saypi-ribbon-fade", "saypi-ribbon-fade"]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect((await layers()).map(s => s.motion)).toEqual(["none", "none"]);
    await call.click();
    await expect(call).not.toHaveClass(/glow/);
    expect((await layers()).some(s => s.mask)).toBe(false);
    await page.close();
  });
}
