import { readFileSync } from "node:fs";
import { test, expect } from "../fixtures/extension";

/**
 * Layer 3 guards for SayPi's message-action buttons on pi.ai, verified against
 * the REAL built extension CSS (.output/chrome-mv3-dev via --load-extension).
 *
 * pi.ai now ships its own native "Copy message" button, so SayPi's copy button
 * is redundant and must be hidden; and SayPi's remaining action button
 * (telemetry) must be visually seamless with pi.ai's native action-bar buttons
 * (Copy / 👍 / 👎 / …), which are `size-8` (32px), `rounded-[0.625rem]` (10px),
 * `p-1.5` (6px), `text-text-secondary` coloured, full-strength, with 16px icons.
 *
 * Strategy mirrors pi-call-button.e2e.ts: load the pi.ai mock host so Chrome
 * injects the extension's real content-script stylesheet and SayPi tags
 * <body class="pi">, then inject a representative action-bar subtree plus pi's
 * own theme variables (which the mock host doesn't ship) and read computed
 * styles off the shipped CSS.
 *
 * Pre-fix values (measured live on pi.ai) the assertions beat: container had a
 * tinted pill background rgb(245 234 220); telemetry button was 24×24,
 * opacity 0.6, border-radius 0, padding 0; the copy button was present.
 */
test("SayPi's Pi action buttons are seamless with native (copy hidden, telemetry matches) (real build)", async ({
  context,
}) => {
  const page = await context.newPage();
  await page.goto("https://pi.ai/talk", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.body.classList.contains("pi"), {
    timeout: 20_000,
  });

  const result = await page.evaluate(() => {
    // The base telemetry CSS is scoped under html.desktop-view (SayPi adds this
    // on desktop; the mock host doesn't). It MUST be present, otherwise the base
    // rule never applies and this test would false-pass without exercising the
    // real cascade (where the base 24px rule must be out-specified by pi.scss).
    document.documentElement.classList.add("desktop-view");

    // pi.ai defines these theme variables; the mock host doesn't, so recreate
    // them so the extension's `var(--color-…)` references resolve to pi's values.
    document.documentElement.style.setProperty("--color-text-secondary", "#655E55");
    document.documentElement.style.setProperty("--color-fill-hover", "#E9DDCD");
    document.documentElement.style.setProperty("--color-fill-tap", "#E4D7C6");

    // Inject a representative SayPi action-bar subtree (what PiMessageControls
    // builds), so the shipped CSS styles it exactly as on a real message.
    const bar = document.createElement("div");
    bar.className = "message-action-bar";
    bar.style.cssText = "display: flex; height: 48px; align-items: flex-start";
    // Chromium 160 serializes flex-end as flow-end. Compare with a known
    // bottom-aligned sibling in the same engine, including its rendered edge.
    const native = document.createElement("div");
    native.style.cssText = "align-self: flex-end; width: 32px; height: 32px";
    bar.appendChild(native);
    const ctrls = document.createElement("div");
    ctrls.className = "saypi-tts-controls";
    const copy = document.createElement("button");
    copy.className = "saypi-button tooltip tts-item saypi-copy-button";
    const tel = document.createElement("button");
    tel.className = "saypi-telemetry-button";
    tel.innerHTML =
      '<svg viewBox="0 0 768 768"><path d="M384 96 L384 384"></path></svg>';
    ctrls.appendChild(copy);
    ctrls.appendChild(tel);
    bar.appendChild(ctrls);
    document.body.appendChild(bar);

    const csCtrls = getComputedStyle(ctrls);
    const csCopy = getComputedStyle(copy);
    const csTel = getComputedStyle(tel);
    const path = tel.querySelector("path") as SVGElement;
    const csPath = getComputedStyle(path);
    const csSvg = getComputedStyle(tel.querySelector("svg") as SVGElement);

    return {
      containerBg: csCtrls.backgroundColor,
      ctrlsAlignSelf: csCtrls.alignSelf,
      nativeAlignSelf: getComputedStyle(native).alignSelf,
      nativeBottom: native.getBoundingClientRect().bottom,
      telemetryBottom: tel.getBoundingClientRect().bottom,
      copyDisplay: csCopy.display,
      telWidth: csTel.width,
      telHeight: csTel.height,
      telRadius: csTel.borderRadius,
      telPadding: csTel.padding,
      telOpacity: csTel.opacity,
      telColor: csPath.fill,
      svgWidth: csSvg.width,
      svgHeight: csSvg.height,
    };
  });

  // Copy button: hidden (pi.ai has its own native copy).
  expect(result.copyDisplay, "SayPi copy button must be hidden on Pi").toBe(
    "none"
  );

  // Container: no tinted "pill" — sits inline with native buttons.
  expect(
    result.containerBg,
    `controls container must be transparent (was ${result.containerBg})`
  ).toBe("rgba(0, 0, 0, 0)");

  // Vertical alignment: the native action-bar buttons sit at the BOTTOM of the
  // ~48px bar (their pt-4 top offset). Our controls zero that padding, so they
  // must bottom-align explicitly to line the telemetry button up with native —
  // otherwise it floats ~16px too high.
  expect(
    result.ctrlsAlignSelf,
    `controls must bottom-align with native buttons (was ${result.ctrlsAlignSelf})`
  ).toBe(result.nativeAlignSelf);
  expect(result.telemetryBottom).toBe(result.nativeBottom);

  // Telemetry button: native size / radius / padding / full strength.
  expect(result.telWidth, "telemetry width must match native 32px").toBe("32px");
  expect(result.telHeight, "telemetry height must match native 32px").toBe(
    "32px"
  );
  expect(result.telRadius, "telemetry radius must be native 10px").toBe("10px");
  expect(result.telPadding, "telemetry padding must be native 6px").toBe("6px");
  expect(result.telOpacity, "telemetry must be full-strength, not faded").toBe(
    "1"
  );

  // Telemetry icon: native 16px, coloured with pi's text-secondary.
  expect(result.svgWidth, "telemetry icon must be native 16px").toBe("16px");
  expect(result.svgHeight, "telemetry icon must be native 16px").toBe("16px");
  expect(
    result.telColor,
    `telemetry icon must use pi's text-secondary (was ${result.telColor})`
  ).toBe("rgb(101, 94, 85)");
});

// Pi's nav labels moved from Legacy Oracle to text-body-s. Exercise the
// extension's actual sidebar builder and change themes without remounting.
test("Pi sidebar follows the host typography, icon stroke and collapsed layout", async ({ context }) => {
  const page = await context.newPage();
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      document.body.insertAdjacentHTML("afterbegin", `
        <nav data-testid="side-navbar">
          <div class="pt-4 pb-4"><div class="flex flex-col items-start">
            <button><span class="text-body-s">Activities</span></button>
          </div></div>
        </nav><div class="flex items-center grow"></div>`);
    });
  });
  await page.goto("https://pi.ai/talk");
  await page.addStyleTag({ content: `
    nav { width: 256px; font-family: DM_SANS, sans-serif; --font-oracle: LEGACY_ORACLE;
          --color-text-secondary-base: #655e55; --color-secondary-hover: #e9ddcd; }
    .dark nav { --color-text-secondary-base: #b4afa7; --color-secondary-hover: #4b4844; }
    nav button { font: inherit; color: var(--color-text-secondary-base); }
    .text-body-s { font-size: 16px; font-weight: 500; line-height: 1.4; letter-spacing: -0.01em; }
    .flex { display: flex; } .flex-col { flex-direction: column; }
    .h-10 { height: 40px; } .w-full { width: 100%; }
  ` });
  const nav = page.locator("#saypi-sidebar");
  const native = nav.getByText("Activities");
  const rows = [nav.locator(".immersive-mode-button"), nav.locator(".settings-button")];
  await expect(rows[0]).toBeVisible({ timeout: 15_000 });
  await expect(nav.getByRole("button")).toHaveText(["Focus", "Voice settings", "Activities"]);
  for (const dark of [false, true]) {
    await page.evaluate(d => document.documentElement.classList.toggle("dark", d), dark);
    const reference = await native.evaluate(el => {
      const { color, fontFamily, fontWeight, letterSpacing, lineHeight } = getComputedStyle(el);
      return { color, fontFamily, fontWeight, letterSpacing, lineHeight };
    });
    for (const row of rows) {
      const label = row.locator("span");
      await expect(label).toHaveCSS("font-family", reference.fontFamily);
      await expect(label).toHaveCSS("font-weight", reference.fontWeight);
      await expect(label).toHaveCSS("letter-spacing", reference.letterSpacing);
      await expect(label).toHaveCSS("line-height", reference.lineHeight);
      await expect(label).toHaveCSS("color", reference.color);
      const svg = row.locator("svg");
      await expect(svg).toHaveCSS("width", "20px");
      await expect(svg.locator("path").first()).toHaveCSS("stroke", reference.color);
      const stroke = await svg.evaluate(el =>
        parseFloat(getComputedStyle(el).strokeWidth) * el.getBoundingClientRect().width / (el as SVGSVGElement).viewBox.baseVal.width);
      expect(stroke).toBeCloseTo(1.5);
      await row.hover();
      await expect(row).toHaveCSS("background-color", dark ? "rgb(75, 72, 68)" : "rgb(233, 221, 205)");
    }
  }
  await nav.evaluate(el => el.classList.add("w-16"));
  for (const row of rows) {
    await expect(row).toHaveCSS("width", "40px");
    await expect(row.locator("span")).toBeHidden();
    await expect(row).toHaveAccessibleName(/.+/);
  }
});

test("Pi voice actions match native icon and target sizes across themes", async ({ context }) => {
  const page = await context.newPage();
  await page.goto("https://pi.ai/talk");
  await expect(page.locator("body.pi")).toBeAttached({ timeout: 15_000 });
  const icons = ["regenerate", "volume-mid"].map(icon =>
    readFileSync(new URL(`../../src/icons/${icon}.svg`, import.meta.url), "utf8"));
  await page.evaluate(([regenerate, speak]) => {
    document.documentElement.classList.add("desktop-view");
    const bar = document.createElement("div");
    bar.className = "message-action-bar";
    bar.innerHTML = '<div class="saypi-tts-controls pt-4 text-neutral-500 text-sm"></div>';
    for (const [name, icon] of Object.entries({ regenerate, speak })) {
      bar.firstElementChild!.insertAdjacentHTML("beforeend", `
        <button class="text-center saypi-button tooltip tts-item saypi-${name}-button">
          ${icon}
        </button>`);
    }
    document.body.prepend(bar);
  }, icons);
  for (const dark of [false, true]) {
    await page.evaluate(d => {
      const root = document.documentElement;
      root.classList.toggle("dark", d);
      root.style.setProperty("--color-text-secondary", d ? "#b4afa7" : "#655e55");
      root.style.setProperty("--color-fill-hover", d ? "#4b4844" : "#e9ddcd");
    }, dark);
    for (const name of ["regenerate", "speak"]) {
      const button = page.locator(`.saypi-${name}-button`);
      const box = await button.boundingBox();
      expect(box).toMatchObject({ width: 32, height: 32 });
      await expect(button).toHaveCSS("border-radius", "10px");
      await expect(button.locator("svg")).toHaveCSS("width", "16px");
      await expect(button.locator("svg")).toHaveCSS("height", "16px");
      await expect(button.locator("path").first()).toHaveCSS("fill", dark ? "rgb(180, 175, 167)" : "rgb(101, 94, 85)");
      await button.evaluate((el: HTMLButtonElement) => { el.disabled = true; });
      await expect(button).toHaveCSS("opacity", "0.5");
      await expect(button).toHaveCSS("pointer-events", "none");
      await button.evaluate((el: HTMLButtonElement) => { el.disabled = false; });
      await button.hover();
      await expect(button).toHaveCSS("background-color", dark ? "rgb(75, 72, 68)" : "rgb(233, 221, 205)");
    }
  }
});
