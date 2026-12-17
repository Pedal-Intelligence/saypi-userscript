import { DEFAULT_TRANSCRIPT } from "../support/transcribe-response";
import { test, expect } from "../fixtures/extension";
import { hasOffscreenDocument } from "../support/lifecycle";

test.beforeEach(async ({ page }) => {
  await page.route("https://hey.pi.ai/", route => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><input aria-label="Note" style="width: 350px; height: 42px">',
  }));
  await page.goto("https://hey.pi.ai/");
  await page.getByRole("textbox").focus();
  await expect(page.getByRole("button", { name: "Start dictation" })).toBeVisible();
});

test("secondary presses, cancelled clicks and page scripts leave the mic idle", async ({ page }) => {
  const button = page.locator(".saypi-dictation-button");
  const idle = async () => expect(await button.getAttribute("aria-label")).toBe("Start dictation");
  await button.click({ button: "right" });
  await idle();
  await button.click({ button: "middle" });
  await idle();
  await button.hover();
  await page.mouse.down();
  await page.mouse.move(600, 300);
  await page.mouse.up();
  await idle();
  await button.evaluate(el => {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    (el as HTMLButtonElement).click();
  });
  await idle();
});

test("Tab reaches the mic, Enter starts and Space stops it", async ({ page }) => {
  const button = page.locator(".saypi-dictation-button");
  await page.keyboard.press("Tab");
  await expect(button).toBeFocused();
  // Stay focused past the field's old blur timeout.
  await page.waitForTimeout(300);
  await expect(button).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await expect(button).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await page.keyboard.press("Space");
  await expect(button).toHaveAttribute("aria-label", "Start dictation");
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("textbox")).toBeFocused();
});

for (const action of ["start", "stop"]) {
  test(`holding Enter to ${action} dictation toggles the microphone only once`, async ({ page, serviceWorker }) => {
    const mic = page.locator(".saypi-dictation-button");
    await page.keyboard.press("F2");
    await expect(mic).toBeFocused();
    if (action === "stop") {
      await page.keyboard.press("Enter");
      await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
    }

    const label = action === "start" ? /Stop dictation/ : /^Start dictation$/;
    await page.keyboard.down("Enter");
    await expect(mic).toHaveAttribute("aria-label", label, { timeout: 15000 });
    // Another keydown without keyup is auto-repeat, even after the action changed.
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    expect(await mic.getAttribute("aria-label")).toMatch(label);
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(action === "start");

    if (action === "start") {
      await page.keyboard.press("Enter");
      await expect(mic).toHaveAttribute("aria-label", "Start dictation");
    }
  });
}

test("rapid Tab reaches only the last field's microphone", async ({ page }) => {
  await page.evaluate(() => { document.querySelector("input")!.after(document.createElement("input")); });
  const fields = page.getByRole("textbox");
  const buttons = page.locator(".saypi-dictation-button");
  await expect(buttons).toHaveCount(2);
  await page.keyboard.press("Tab");
  await expect(fields.last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(buttons.last()).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Shift+Tab");
  await expect(fields.last()).toBeFocused();
});

test("reach the first microphone without tabbing through the rest of the form", async ({ page }) => {
  await page.evaluate(() => { document.querySelector("input")!.after(document.createElement("input"), document.createElement("button")); });
  const fields = page.getByRole("textbox");
  const mic = page.locator(".saypi-dictation-button").first();
  await page.keyboard.press("F2");
  await expect(mic).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await page.keyboard.press("Space");
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
  await page.keyboard.press("Shift+Tab");
  await expect(fields.first()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(fields.last()).toBeFocused();
  await expect(fields.last()).toHaveValue("");
});

test("switching fields moves speech feedback with the microphone", async ({ page }) => {
  await page.evaluate(() => {
    const first = document.querySelector("input")!;
    first.placeholder = "From";
    const second = document.createElement("input");
    second.placeholder = "To";
    first.after(second);
  });
  const fields = page.getByRole("textbox");
  const mics = page.locator(".saypi-dictation-button");
  await expect(mics).toHaveCount(2);
  await mics.first().click();
  await expect(mics.first()).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await fields.last().focus();
  await expect(mics.last()).toHaveAttribute("aria-label", /Stop dictation/);
  // A full speech cycle triggers several updates after the switch.
  await expect(fields.last()).toHaveValue(/.+/, { timeout: 20000 });
  await expect(fields.first()).toHaveAttribute("placeholder", "From");
  await mics.last().click();
  await expect(fields.last()).toHaveAttribute("placeholder", "To");
  await expect(fields.first()).toHaveAttribute("placeholder", "From");
});

test("a field added and focused in one step gets the next phrase", async ({ page }) => {
  const mic = page.locator(".saypi-dictation-button:visible");
  // Switch as soon as the microphone starts. Waiting for a Playwright poll
  // can let the looping WAV start its first phrase in the original field.
  await mic.evaluate(button => {
    const observer = new MutationObserver(() => {
      if (!button.getAttribute("aria-label")?.includes("Stop dictation")) return;
      observer.disconnect();
      const next = document.createElement("textarea");
      next.style.cssText = "display:block;width:360px;height:60px";
      document.querySelector("input")!.after(next);
      next.focus();
    });
    observer.observe(button, { attributes: true, attributeFilter: ["aria-label"] });
  });
  await mic.click();
  await expect(page.locator("textarea")).toBeFocused({ timeout: 15000 });
  await expect(mic).toHaveCount(1);
  await expect(page.locator("textarea")).toHaveValue(/.+/, { timeout: 20000 });
  await expect(page.locator("input")).toHaveValue("");
  await page.keyboard.press("F2");
  await expect(mic).toBeFocused();
  await page.keyboard.press("Space");
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
});

test("losing the Stop button closes the audio document", async ({ page, serviceWorker }) => {
  const mic = page.locator(".saypi-dictation-button");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  await mic.evaluate(button => button.remove());
  await expect.poll(() => hasOffscreenDocument(serviceWorker), { timeout: 8000 }).toBe(false);
  await page.locator("input").blur();
  await page.locator("input").focus();
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
});

for (const change of ["inner scroll", "layout shift"] as const) {
  test(`the mic follows the field during ${change}`, async ({ page }) => {
    await page.evaluate(() => {
      const panel = document.createElement("section");
      panel.style.cssText = "height:200px;overflow:auto;width:480px";
      panel.innerHTML = '<div style="height:100px"></div><input style="width:380px;height:40px"><div style="height:250px"></div>';
      document.body.prepend(panel);
    });
    const field = page.locator("section input");
    await field.focus();
    const mic = page.locator(".saypi-dictation-button:visible");
    await expect(mic).toHaveCount(1);
    const distance = () => field.evaluate(el => {
      const input = el.getBoundingClientRect();
      const button = [...document.querySelectorAll(".saypi-dictation-button")].find(b => b.getClientRects().length)!;
      const rect = button.getBoundingClientRect();
      return Math.abs((rect.top + rect.bottom - input.top - input.bottom) / 2);
    });
    await expect.poll(distance).toBeLessThan(1);
    await page.locator("section").evaluate((el, change) => {
      if (change === "inner scroll") el.scrollTop = 70;
      else (el.firstElementChild as HTMLElement).style.height = "12px";
    }, change);
    await expect.poll(distance, { timeout: 1500 }).toBeLessThan(1);
    await mic.click({ trial: true, timeout: 2000 });
    await page.locator("section").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(mic).toHaveCount(0, { timeout: 1500 });
    await page.locator("section").evaluate(el => { el.scrollTop = 0; });
    await expect(mic).toHaveCount(1, { timeout: 1500 });
    await expect.poll(distance).toBeLessThan(1);
    await field.evaluate(el => el.remove());
    await expect(mic).toHaveCount(0);
  });
}

test("a tall editor keeps a keyboard stop control in the visible area", async ({ page }) => {
  await page.evaluate(() => {
    document.body.innerHTML = '<section style="overflow:auto;height:200px;width:300px">' +
      '<textarea style="width:380px;height:600px"></textarea></section>';
  });
  const field = page.locator("textarea");
  await field.focus();
  const panel = page.locator("section");
  await panel.evaluate(el => { el.scrollTop = 18; el.scrollLeft = 4; });
  const mic = page.locator(".saypi-dictation-button");
  await expect(mic).toBeVisible({ timeout: 1500 });
  await mic.click({ timeout: 2000 });
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await panel.evaluate(el => { el.scrollTop = 340; });
  await page.keyboard.press("F2");
  await expect(mic).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Space");
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
});

test("resizing a clipping panel keeps the entire microphone inside it", async ({ page }) => {
  await page.evaluate(() => {
    document.body.innerHTML = '<section style="overflow:hidden;width:400px;height:80px">' +
      '<input style="width:380px;height:40px"></section>';
  });
  const panel = page.locator("section");
  await panel.locator("input").focus();
  const mic = page.locator(".saypi-dictation-button");
  await expect(mic).toBeVisible();
  for (const width of [300, 400]) {
    await panel.evaluate((el, width) => { el.style.width = width + "px"; }, width);
    await expect.poll(() => panel.evaluate(el => {
      const field = el.querySelector("input")!.getBoundingClientRect();
      const rect = document.querySelector(".saypi-dictation-button")!.getBoundingClientRect();
      return Math.min(field.right, el.getBoundingClientRect().right) - rect.right;
    }), { timeout: 1500 }).toBeCloseTo(4);
  }
  await panel.evaluate(el => { el.style.height = "10px"; });
  await expect(mic).toBeHidden({ timeout: 1500 });
});

test("a mic cannot cover a sticky heading or leave an invisible recording running", async ({ page }) => {
  await page.evaluate(() => {
    document.body.innerHTML = '<section style="height:180px;width:420px;overflow:auto">' +
      '<header style="position:sticky;top:0;height:80px;background:white">Heading</header>' +
      '<input style="width:380px;height:40px"><div style="height:300px"></div></section>';
  });
  await page.locator("section input").focus();
  const mic = page.locator(".saypi-dictation-button");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await page.locator("section").evaluate(el => { el.scrollTop = 70; });
  await expect(mic).toBeHidden({ timeout: 1500 });
  await expect(mic).toHaveAttribute("aria-label", "Start dictation", { timeout: 1500 });
  await page.locator("section").evaluate(el => { el.scrollTop = 0; });
  await expect(mic).toBeVisible();
});

test("stopping after moving to a select hides the previous microphone", async ({ page }) => {
  await page.evaluate(() => {
    document.querySelector("input")!.after(document.createElement("select"), document.createElement("p"));
    document.querySelector("p")!.textContent = "Outside";
  });
  const mic = page.locator(".saypi-dictation-button");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await page.keyboard.press("Tab");
  await expect(page.locator("select")).toBeFocused();
  await page.waitForTimeout(250);
  await page.locator("p").click();
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
  await expect(mic).toBeHidden({ timeout: 1500 });
});

for (const obstruction of ["body class", "cover", "pointer events"] as const) {
  test(`releases dictation if a stationary Stop control loses access through ${obstruction}`, async ({ page, serviceWorker }) => {
    const mic = page.locator(".saypi-dictation-button");
    await page.addStyleTag({ content: "body.saving button { display: none !important }" });
    await mic.click();
    await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
    await page.evaluate(kind => {
      if (kind === "body class") document.body.classList.add("saving");
      if (kind === "cover") {
        const panel = document.createElement("section");
        panel.style.cssText = "position:fixed;inset:0;background:white;z-index:20000";
        document.body.append(panel);
      }
      if (kind === "pointer events") document.querySelector<HTMLElement>(".saypi-dictation-button")!.style.pointerEvents = "none";
    }, obstruction);
    await expect(mic).toHaveAttribute("aria-label", "Start dictation", { timeout: 2000 });
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);

    await page.evaluate(() => {
      document.body.classList.remove("saving");
      document.querySelector("section")?.remove();
      document.querySelector<HTMLElement>(".saypi-dictation-button")!.style.removeProperty("pointer-events");
    });
    await expect(mic).toBeVisible();
    await expect(mic).toHaveAttribute("aria-label", "Start dictation");
    await mic.click();
    await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
    await mic.click();
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
  });
}

for (const state of ["before recording", "after Stop"] as const) {
  test(`tracks the idle microphone when a focused field fades out ${state}`, async ({ page, serviceWorker }) => {
    const field = page.locator("input");
    const mic = page.locator(".saypi-dictation-button");
    if (state === "after Stop") {
      await mic.click();
      await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
      await mic.click();
      await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
    }
    // Wait for the first intersection report. Changing opacity preserves the
    // focused field's layout and does not trigger a new intersection.
    await expect.poll(() => mic.evaluate(button => button.style.visibility)).toBe("visible");
    if (state === "after Stop") {
      // Hide on the shortcut itself, before the next animation frame.
      await field.evaluate(input => {
        input.addEventListener("keydown", () => { input.style.opacity = "0"; }, { capture: true, once: true });
      });
      await page.keyboard.press("F2");
      await expect(field).toBeFocused();
    } else {
      await field.evaluate(input => { input.style.opacity = "0"; });
    }
    await expect(mic).toBeHidden({ timeout: 1500 });
    await page.keyboard.press("F2");
    await expect(field).toBeFocused();

    await field.evaluate(input => { input.style.removeProperty("opacity"); });
    await expect(mic).toBeVisible({ timeout: 1500 });
    await expect(mic).toHaveAttribute("aria-label", "Start dictation");
    expect(await hasOffscreenDocument(serviceWorker)).toBe(false);
    await page.keyboard.press("F2");
    await expect(mic).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
    await page.keyboard.press("Space");
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
  });
}

for (const hide of ["form visibility", "input opacity"] as const) {
  test(`releases dictation when the field disappears via ${hide}`, async ({ page, serviceWorker }) => {
    const field = page.locator("input");
    const mic = page.locator(".saypi-dictation-button");
    await field.evaluate(input => {
      const form = document.createElement("form");
      input.before(form);
      form.append(input);
    });
    await field.focus();
    await mic.click();
    await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
    await field.evaluate((input, kind) => {
      if (kind === "form visibility") input.form!.style.visibility = "hidden";
      else input.style.opacity = "0";
    }, hide);

    await expect(mic).toHaveAttribute("aria-label", "Start dictation", { timeout: 2000 });
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
    await expect(mic).toBeHidden();
    await expect(field).toHaveValue("");
    await field.evaluate(input => {
      input.form!.style.removeProperty("visibility");
      input.style.removeProperty("opacity");
    });
    await field.focus();
    await expect(mic).toBeVisible();
    await expect(mic).toHaveAttribute("aria-label", "Start dictation");
    await mic.click();
    await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
    await mic.click();
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
  });
}

for (const hide of ["source", "destination"] as const) {
  test(`does not hand off a recording with an invisible ${hide}`, async ({ page, serviceWorker }) => {
    const field = page.locator("input").first();
    await field.evaluate(input => {
      const second = input.cloneNode() as HTMLInputElement;
      input.after(second);
    });
    const mics = page.locator(".saypi-dictation-button");
    await expect(mics).toHaveCount(2);
    await mics.first().click();
    await expect(mics.first()).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
    await page.evaluate(kind => {
      const [first, second] = document.querySelectorAll("input");
      (kind === "source" ? first : second).style.opacity = "0";
      second.focus();
    }, hide);
    await expect(mics.last()).toHaveAttribute("aria-label", "Start dictation", { timeout: 2000 });
    await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
  });
}

test("context menu cannot start with a hidden Stop button and works after resize", async ({ page, serviceWorker }) => {
  const field = page.getByRole("textbox");
  const button = page.locator(".saypi-dictation-button");
  const start = () => serviceWorker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: "https://hey.pi.ai/*" });
    return chrome.tabs.sendMessage(tab.id!, { type: "start-dictation-from-context-menu" });
  });
  await field.evaluate(el => { el.style.width = "16px"; });
  await expect(button).toBeHidden();
  await start();
  await expect(button).toHaveAttribute("aria-label", "Start dictation", { timeout: 1000 });
  await field.evaluate(el => { el.style.width = "320px"; });
  await expect(button).toBeVisible();
  await start();
  await expect(button).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await button.click();
  await expect(button).toHaveAttribute("aria-label", "Start dictation");
});

test("a full field keeps its selection and offers the phrase without posting it to the page", async ({ page, serviceWorker }) => {
  await page.setViewportSize({ width: 320, height: 460 });
  const field = page.getByRole("textbox");
  await field.evaluate((input: HTMLInputElement) => {
    input.style.cssText = "position:fixed; bottom:12px; left:12px; width:270px; height:42px";
    input.maxLength = 10;
    input.value = "On Friday.";
    input.setSelectionRange(3, 9);
  });
  const button = page.locator(".saypi-dictation-button");
  await button.click();
  const copy = page.getByRole("button", { name: "Copy full phrase" });
  await expect(copy).toBeVisible({ timeout: 30000 });
  await expect(field).toHaveValue("On Friday.");
  await expect(field).toBeFocused();
  expect(await field.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([3, 9]);
  await expect(button).toHaveAttribute("aria-label", "Start dictation");
  await expect.poll(() => hasOffscreenDocument(serviceWorker), { timeout: 8000 }).toBe(false);
  expect(await page.locator("body").innerHTML()).not.toContain(DEFAULT_TRANSCRIPT);
  const uncovered = () => button.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  await expect.poll(uncovered).toBe(true);
  await field.evaluate(el => { el.style.bottom = "380px"; });
  await expect.poll(() => button.evaluate(el => el.getBoundingClientRect().top)).toBeLessThan(110);
  await expect.poll(uncovered).toBe(true);
  await copy.evaluate(el => (el as HTMLButtonElement).click());
  const dismiss = page.getByRole("button", { name: "Dismiss" });
  await dismiss.focus();
  await page.keyboard.press("Enter");
  await expect(copy).toHaveCount(0);
  await expect(field).toBeFocused();
  expect(await field.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([3, 9]);
  await expect(field).toHaveValue("On Friday.");
});
