import { test, expect } from "../fixtures/extension";

/**
 * Layer 3 guards for the SayPi call button on pi.ai, verified against the REAL
 * built extension CSS (.output/chrome-mv3-dev via --load-extension) — not an
 * injected rule. We navigate to the pi.ai mock host so Chrome injects the
 * extension's real content-script stylesheet, let SayPi decorate the page (it
 * creates #saypi-callButton and tags <body class="pi">), then assert computed
 * styles on the shipped button.
 */

/**
 * Bug: the prompt composer is ~16px taller with SayPi than native pi.ai.
 *
 * Root cause: Pi's getExtraCallButtonClasses() puts Tailwind `m-2` (0.5rem all
 * sides) on #saypi-callButton. On desktop the button is in-flow
 * (position:relative), so its 8px top+bottom margin makes it the tallest item in
 * Pi's `items-center` prompt-controls row and inflates the rounded box by 16px.
 * Pi's own submit button has margin 0. The fix neutralises the call button's
 * vertical margin (desktop + Pi scoped) so it matches the native button.
 *
 * This reproduces Pi's host environment — the `.m-2` utility pi.ai ships and the
 * `html.desktop-view` class SayPi sets on desktop — then reads the computed
 * vertical margin off the real shipped button. Before the fix it is 8px (the
 * bug); after, 0px. Horizontal spacing (margin-left) is preserved.
 */
test("Pi call button has no vertical margin, so it doesn't inflate the composer (real build)", async ({
  context,
}) => {
  const page = await context.newPage();
  await page.goto("https://pi.ai/talk", { waitUntil: "domcontentloaded" });

  // Wait for SayPi to decorate: body tagged `pi` and the call button injected.
  await page.waitForFunction(() => document.body.classList.contains("pi"), {
    timeout: 20_000,
  });
  await page.waitForSelector("#saypi-callButton", { timeout: 20_000 });

  const result = await page.evaluate(() => {
    // Reproduce Pi's host environment (NOT the extension's CSS, which is real):
    //  - desktop view: SayPi adds html.desktop-view on desktop, where the button
    //    is in-flow and its margin affects layout.
    //  - Pi's `m-2` utility (margin: 0.5rem) — Pi ships this; the e2e mock host
    //    doesn't, so define it to recreate the live margin the fix must beat.
    document.documentElement.classList.add("desktop-view");
    const hostUtil = document.createElement("style");
    hostUtil.textContent = ".m-2 { margin: 0.5rem; }";
    document.head.appendChild(hostUtil);

    const btn = document.getElementById("saypi-callButton");
    if (!btn) return null;
    const cs = getComputedStyle(btn);
    return {
      hasM2: btn.classList.contains("m-2"),
      marginTop: cs.marginTop,
      marginBottom: cs.marginBottom,
      marginLeft: cs.marginLeft,
    };
  });

  expect(result, "call button not found").not.toBeNull();
  // Sanity: the shipped button really carries Pi's m-2 utility (else the test
  // would trivially pass without exercising the cascade).
  expect(result!.hasM2, "call button should carry Pi's m-2 class").toBe(true);

  // The fix must zero the vertical margin so the button matches Pi's native
  // (margin-0) submit button and the composer keeps its native height.
  expect(
    result!.marginTop,
    `margin-top must be 0 (was ${result!.marginTop}); m-2's 8px inflates the composer`
  ).toBe("0px");
  expect(
    result!.marginBottom,
    `margin-bottom must be 0 (was ${result!.marginBottom}); m-2's 8px inflates the composer`
  ).toBe("0px");
});

/**
 * Bug: the ACTIVE (in-call) call button is "almost indistinguishable from the
 * background".
 *
 * The intended active disc colour is grey #776d6d (hangup.svg). But while Pi is
 * responding the button also gets the `disabled` class, and the shared rule
 * `#saypi-callButton.disabled svg path.background` (common.scss) paints the disc
 * `bg-cream-550` = rgb(245 238 223) — which on pi.ai's cream composer is the
 * page background, so the disc renders cream-on-cream (invisible). (This is why
 * the stuck-piThinking screenshot showed a near-invisible button: it was active
 * AND disabled.)
 *
 * The fix pins the in-call (active) disc to the intended grey at full opacity on
 * pi.ai, outranking the disabled→cream rule, so the active call button always
 * reads as "in a call" — even mid-response.
 *
 * Fail-first: before the fix an active+disabled disc computes cream
 * rgb(245, 238, 223); after, the intended grey rgb(119, 109, 109).
 */
test("Pi active call button keeps its visible grey disc even while disabled (real build)", async ({
  context,
}) => {
  const page = await context.newPage();
  await page.goto("https://pi.ai/talk", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.body.classList.contains("pi"), {
    timeout: 20_000,
  });
  await page.waitForSelector("#saypi-callButton", { timeout: 20_000 });
  // The disc is an SVG sub-path (visibility checks are unreliable on SVG paths),
  // so wait for it to be attached, then read it inside evaluate.
  await page.waitForFunction(
    () => !!document.querySelector("#saypi-callButton svg path.background"),
    { timeout: 20_000 }
  );

  const fill = await page.evaluate(() => {
    const btn = document.getElementById("saypi-callButton")!;
    // Reproduce the in-call-during-response state the user reported: the button
    // is both active (hangup) and disabled (Pi responding).
    btn.classList.add("active", "disabled");
    const disc = btn.querySelector("svg path.background") as SVGElement | null;
    if (!disc) return null;
    return getComputedStyle(disc).fill;
  });

  expect(fill, "call button disc not found").not.toBeNull();
  // Must be the intended grey #776d6d, not cream-on-cream (rgb(245, 238, 223)).
  expect(
    fill,
    `active call disc must be the intended grey #776d6d, got "${fill}" (cream = invisible on pi's composer)`
  ).toBe("rgb(119, 109, 109)");
});

test("Pi listening ribbon follows speech without resizing the handset or duplicating Focus", async ({ context }) => {
  const page = await context.newPage();
  await page.goto("https://pi.ai/talk");
  const button = page.locator("#saypi-callButton");
  await expect(button).toBeVisible();
  const before = await button.boundingBox();
  await button.evaluate(b => b.classList.add("active", "glow"));
  await expect(button).toHaveCSS("box-shadow", "none");
  const ribbon = () => button.evaluate(b => {
    const s = getComputedStyle(b, "::before");
    return [s.content, s.pointerEvents, s.animationName, s.animationDuration, s.scale];
  });
  const quiet = await ribbon();
  expect(quiet[0]).toBe('""');
  expect(quiet[1]).toBe("none");
  expect(quiet[2]).not.toBe("none");
  await button.evaluate(b => b.style.setProperty("--saypi-speech", "1"));
  await expect.poll(async () => (await ribbon())[4]).not.toBe(quiet[4]);
  expect(await button.boundingBox()).toEqual(before);
  await button.evaluate(b => {
    b.classList.replace("glow", "glow-fade-out");
    b.style.animationDuration = "3.5s";
  });
  expect((await ribbon())[3]).toBe("3.5s");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect((await ribbon())[2]).toBe("none");
  await button.evaluate(b => b.classList.replace("glow-fade-out", "glow"));
  expect((await ribbon())[2]).toBe("none");
  await page.evaluate(() => document.documentElement.classList.add("immersive-view"));
  expect((await ribbon())[0]).toBe("none");
  await page.evaluate(() => document.documentElement.classList.remove("immersive-view"));
  await button.evaluate(b => b.classList.remove("active", "glow"));
  expect((await ribbon())[0]).toBe("none");
  await page.close();
});

test("Pi keeps the ribbon countdown after speech and clears it on hangup", async ({ context, serviceWorker }) => {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: true, conversationPause: "long" }));
  const page = await context.newPage();
  await page.goto("https://pi.ai/talk");
  const button = page.locator("#saypi-callButton");
  await button.click();
  await expect.poll(() => button.evaluate(b => Number(b.style.getPropertyValue("--saypi-speech"))),
    { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(button).toHaveClass(/glow-fade-out/, { timeout: 12_000 });
  await expect.poll(() => button.evaluate(b => getComputedStyle(b, "::before").animationName))
    .toBe("saypi-ribbon-fade");
  await button.click();
  await expect(button).not.toHaveClass(/glow/);
  await page.close();
});

test("Space ends a call started with Enter without refocusing the handset", async ({ context }) => {
  const page = await context.newPage();
  await page.goto("https://pi.ai/talk");
  const button = page.locator("#saypi-callButton");
  await button.focus();
  // Locator.press would refocus the button and hide a loss of focus during startup.
  await page.keyboard.press("Enter");
  await expect(button).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });
  await expect(button).toBeFocused();
  await page.keyboard.press("Space");
  await expect(button).toHaveAttribute("data-call-state", "inactive");
  await expect(button).toBeFocused();
  await page.close();
});

test("a held Enter activates the handset only once even as its action changes", async ({ context }) => {
  const page = await context.newPage();
  await page.goto("https://pi.ai/talk");
  const button = page.locator("#saypi-callButton");
  await button.focus();
  await button.evaluate(b => b.addEventListener("click", () => {
    b.dataset.clicks = String(Number(b.dataset.clicks ?? 0) + 1);
  }));
  await page.keyboard.down("Enter");
  await expect(button).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });
  await page.keyboard.down("Enter"); // auto-repeat while the same key is held
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await button.getAttribute("data-clicks")).toBe("1");
  await expect(button).toHaveAttribute("data-call-state", "active");
  await page.keyboard.press("Enter");
  await expect(button).toHaveAttribute("data-call-state", "inactive");
  await page.close();
});

test("releasing Space after startup ignores a press begun while connecting", async ({ context }) => {
  const page = await context.newPage();
  await page.goto("https://pi.ai/talk");
  const button = page.locator("#saypi-callButton");
  await button.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.down("Space");
  expect(await button.getAttribute("data-call-state")).toBe("starting");
  await expect(button).toHaveAttribute("data-call-state", "active", { timeout: 15_000 });
  await page.keyboard.up("Space");
  expect(await button.getAttribute("data-call-state")).toBe("active");
  await page.keyboard.press("Space");
  await expect(button).toHaveAttribute("data-call-state", "inactive");
  await page.close();
});
