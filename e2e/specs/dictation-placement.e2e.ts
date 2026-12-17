import { test, expect } from "../fixtures/extension";
import { hasOffscreenDocument } from "../support/lifecycle";

test.beforeEach(async ({ page }) => {
  await page.route("https://hey.pi.ai/", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html>
      <style>
        form { display: flex; }
        input { box-sizing: border-box; height: 40px; width: 240px; }
        .digit { width: 40px; text-align: center; }
        .ProseMirror { width: 360px; height: 120px; border: 1px solid; }
        p { margin: 0; line-height: 24px; }
      </style>
      <form><input aria-label="Name">
        <input class="digit" inputmode="numeric" maxlength="1">
        <input class="digit" inputmode="numeric" maxlength="1">
        <input class="digit" inputmode="numeric" maxlength="1">
        <input class="digit" inputmode="numeric" maxlength="1">
      </form>
      <div contenteditable="true" class="ProseMirror"><p>Notes</p><p><br></p><p>More <strong>images</strong></p></div>`,
  }));
  await page.goto("https://hey.pi.ai/");
  await page.getByLabel("Name").focus();
  await expect(page.getByRole("button", { name: "Start dictation" })).toBeVisible();
});

test("each PIN digit stays clickable, selectable and free of microphone shortcuts", async ({ page }) => {
  const cells = page.locator(".digit");
  for (const cell of await cells.all()) {
    await page.keyboard.press("Tab");
    await expect(cell).toBeFocused();
    expect(await cell.evaluate(el => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
    })).toBe(true);
    await page.keyboard.press("F2");
    await expect(cell).toBeFocused();
    await cell.press("2");
    await cell.dblclick();
    await page.keyboard.type("8");
    await expect(cell).toHaveValue("8");
  }
  await expect(page.locator(".saypi-dictation-button:visible")).toHaveCount(0);
});

test("a narrow box also stays clear without maxlength and regains its mic on resize", async ({ page }) => {
  const field = page.getByLabel("Name");
  const mic = page.locator(".saypi-dictation-button:visible");
  await field.evaluate(el => el.classList.add("digit"));
  await expect(mic).toHaveCount(0, { timeout: 1500 });
  await field.click();
  await field.evaluate(el => el.classList.remove("digit"));
  await expect(mic).toHaveCount(1);
  await field.evaluate(el => el.setAttribute("maxlength", "1"));
  await expect(mic).toHaveCount(0, { timeout: 1500 });
  await field.evaluate(el => el.removeAttribute("maxlength"));
  await expect(mic).toHaveCount(1);
});

test("tabbing from an active recording into a digit ends capture", async ({ page, serviceWorker }) => {
  const mic = page.locator(".saypi-dictation-button:visible");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await page.keyboard.press("Tab");
  await expect(page.locator(".digit").first()).toBeFocused();
  await expect(mic).toHaveCount(0, { timeout: 1500 });
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
  await expect(page.locator(".digit").first()).toHaveValue("");
});

test("a line that grows under the mic stays selectable without moving the editor", async ({ page }) => {
  const field = page.locator(".ProseMirror");
  await field.focus();
  const mic = page.locator(".saypi-dictation-button:visible");
  await expect(mic).toHaveCount(1);
  const before = await field.boundingBox();
  // Change only the contents. Neither the editor nor the page resizes.
  await field.locator("strong").evaluate(el => {
    el.parentElement!.style.textAlign = "right";
    el.textContent = "More images";
  });
  const word = field.locator("strong");
  const clear = () => word.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const text = range.getBoundingClientRect();
    const button = [...document.querySelectorAll(".saypi-dictation-button")]
      .find(node => node.checkVisibility());
    if (!button) return false;
    const rect = button.getBoundingClientRect();
    return rect.left >= text.right || rect.right <= text.left || rect.top >= text.bottom || rect.bottom <= text.top;
  });
  await expect.poll(clear, { timeout: 2000 }).toBe(true);
  await word.dblclick({ position: { x: (await word.boundingBox())!.width - 10, y: 8 } });
  expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe("images");
  await page.setViewportSize({ width: 387, height: 480 });
  await expect.poll(clear).toBe(true);
  expect(await field.boundingBox()).toEqual(before);
  await page.keyboard.press("F2");
  await expect(mic).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
});

test("a packed viewport keeps Stop reachable, then yields the last word to the editor", async ({ page }) => {
  const field = page.locator(".ProseMirror");
  await page.setViewportSize({ width: 360, height: 240 });
  await field.focus();
  const mic = page.locator(".saypi-dictation-button:visible");
  await expect(mic).toHaveCount(1);
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  await field.evaluate(el => {
    el.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0;font:16px/24px monospace";
    el.innerHTML = ("<p>" + "x".repeat(37) + "</p>").repeat(10);
  });
  await expect.poll(() => mic.evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(106);
  await mic.click();
  await expect(mic).toHaveCount(0, { timeout: 1800 });
  await expect(field).toBeFocused();
  await field.evaluate(el => { el.textContent = "More room"; });
  await expect(mic).toHaveAttribute("aria-label", "Start dictation");
});

test("a narrow, CSS-only cell cannot inherit live speech, even before the next layout callback", async ({ page, serviceWorker }) => {
  const mic = page.locator(".saypi-dictation-button:visible");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-label", /Stop dictation/, { timeout: 15000 });
  const result = await page.evaluate(() => {
    const next = document.createElement("input");
    next.className = "digit";
    document.querySelector("form")!.append(next);
    next.focus();
    return [...document.querySelectorAll(".saypi-dictation-button")]
      .some(el => el.checkVisibility({ visibilityProperty: true }) && el.getAttribute("aria-label")?.includes("Stop dictation"));
  });
  expect(result).toBe(false);
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(false);
});

test("formatting a paragraph can move a word under the microphone without an input event", async ({ page }) => {
  const field = page.locator(".ProseMirror");
  await field.focus();
  const mic = page.locator(".saypi-dictation-button:visible");
  await expect(mic).toHaveCount(1);
  // Wait until initial intersection and resize notifications have settled.
  await field.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await field.locator("p").last().evaluate(p => { p.style.textAlign = "right"; });
  await expect.poll(() => field.locator("strong").evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.right - 12, rect.top + rect.height / 2));
  }), { timeout: 1500 }).toBe(true);
});

test("a wide text field that uses size for layout still takes dictation", async ({ page }) => {
  const name = page.getByLabel("Name");
  await name.evaluate(el => el.setAttribute("size", "1"));
  await page.keyboard.press("F2");
  await expect(page.getByRole("button", { name: "Start dictation" })).toBeFocused({ timeout: 1500 });
});

test("a middle-row link leaves the clear rows available", async ({ page }) => {
  const field = page.locator(".ProseMirror");
  await field.evaluate(el => {
    el.innerHTML = '<p style="padding-top:48px;text-align:right"><a href="#">Read the instructions here</a></p>';
  });
  await field.focus();
  const mic = page.getByRole("button", { name: "Start dictation" });
  await expect(mic).toHaveCount(1);
  await page.keyboard.press("F2");
  await expect(mic).toBeFocused({ timeout: 1500 });
  await field.locator("a").click({ trial: true });
});

test("F2 focus returns to the editor when text fills the screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 240 });
  const field = page.locator(".ProseMirror");
  await field.focus();
  const mic = page.getByRole("button", { name: "Start dictation" });
  await expect(mic).toHaveCount(1);
  await page.keyboard.press("F2");
  await expect(mic).toBeFocused();
  await field.evaluate(el => {
    el.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0;text-align:right";
    el.innerHTML = "<p>Right-aligned text</p>".repeat(10);
  });
  await expect(mic).toBeHidden();
  await expect(field).toBeFocused({ timeout: 1500 });
});

test("an editable body ignores its own microphone and status panel", async ({ page, serviceWorker }) => {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ vadStatusIndicatorEnabled: true }));
  await page.route("https://hey.pi.ai/document", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><style>body{width:360px;height:228px;border:1px solid;font:16px/24px monospace}
      p{margin:0}</style><body contenteditable="true"><p>Header</p><p><br></p><p><br></p><p><br></p>
      <p style="text-align:right">Right aligned</p><p><br></p><p>Last</p></body>`,
  }));
  await page.goto("https://hey.pi.ai/document");
  await page.locator("body").click();
  const mic = page.getByRole("button", { name: "Start dictation" });
  await expect(mic).toBeVisible();
  await mic.click({ trial: true, timeout: 2000 });
  expect(await mic.evaluate(async el => {
    const positions = new Set<number>();
    for (let i = 0; i < 10; i++) {
      await new Promise(requestAnimationFrame);
      positions.add(el.getBoundingClientRect().top);
    }
    return positions.size;
  })).toBe(1);
});

for (const timing of ["idle", "during pickup"] as const) {
  test(`a new Send control takes back its margin ${timing}`, async ({ page, serviceWorker }) => {
    const field = page.locator(".ProseMirror");
    await field.evaluate(el => {
      el.style.cssText = "margin-left:80px;text-align:right";
      el.innerHTML = "<p>Right-aligned text</p>".repeat(5);
      const send = document.createElement("button");
      send.id = "send";
      send.textContent = "Send";
      send.style.cssText = "position:absolute;left:454px;top:95px;height:28px";
      send.hidden = true;
      el.after(send);
    });
    await field.focus();
    const mic = page.locator(".saypi-dictation-button:visible");
    await expect(mic).toHaveCount(1);
    await expect.poll(() => mic.evaluate(el => el.getBoundingClientRect().left)).toBe(454);
    // Let initial resize notifications settle before a sibling appears.
    await page.waitForTimeout(300);
    if (timing === "idle") {
      await page.locator("#send").evaluate(el => { el.hidden = false; });
    } else {
      await mic.evaluate(el => el.addEventListener("click", () => {
        document.querySelector<HTMLElement>("#send")!.hidden = false;
      }, { capture: true, once: true }));
      await mic.click();
    }
    await expect(mic).toHaveAttribute("aria-label", "Start dictation", { timeout: 1800 });
    await page.locator("#send").click({ trial: true, timeout: 1500 });
    expect(await hasOffscreenDocument(serviceWorker)).toBe(false);
  });
}

test("a short word at the end of a packed row still leaves room for the mic", async ({ page }) => {
  const field = page.locator(".ProseMirror");
  await field.evaluate(el => {
    el.style.cssText = "position:fixed;left:0;top:0;width:100%;height:40px;border:0;text-align:right;line-height:40px";
    el.innerHTML = "<strong>Yes</strong>";
    const toolbar = document.createElement("button");
    toolbar.style.cssText = "position:fixed;left:0;top:40px;width:100%;height:40px";
    el.after(toolbar);
  });
  await field.focus();
  await page.keyboard.press("F2");
  const mic = page.locator(".saypi-dictation-button:focus");
  await expect(mic).toBeVisible({ timeout: 1500 });
  const word = field.locator("strong");
  expect((await mic.boundingBox())!.x + 28).toBeLessThan((await word.boundingBox())!.x);
  await word.dblclick();
  expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe("Yes");
});

test("a plain text hint beside the editor keeps its space", async ({ page }) => {
  const field = page.locator(".ProseMirror");
  await field.evaluate(el => {
    el.style.cssText = "display:inline-block;vertical-align:middle;margin-left:80px;text-align:right";
    el.innerHTML = "<p>Right-aligned text</p>".repeat(5);
    el.after(" Hint for this field");
  });
  await field.focus();
  const mic = page.locator(".saypi-dictation-button:visible");
  await expect(mic).toHaveCount(1);
  await expect.poll(() => field.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el.nextSibling!);
    const word = range.getBoundingClientRect();
    const hit = document.elementFromPoint(word.left + 12, word.top + word.height / 2);
    return hit === el.parentElement;
  }), { timeout: 1600 }).toBe(true);
  await mic.click({ trial: true });
});

test("a full editor leaves its edge text and neighbouring controls clickable", async ({ page }) => {
  const field = page.locator(".ProseMirror");
  await field.evaluate(el => {
    el.style.cssText = "margin-left:80px;font:16px/24px monospace";
    el.innerHTML = "<p>" + "x".repeat(37) + "</p>";
    el.innerHTML = el.innerHTML.repeat(5);
    const neighbour = document.createElement("button");
    neighbour.textContent = "Send";
    neighbour.style.cssText = "position:absolute;left:450px;top:48px;height:122px";
    el.after(neighbour);
  });
  await field.focus();
  const mic = page.locator(".saypi-dictation-button:visible");
  await expect(mic).toHaveCount(1);
  await expect.poll(() => mic.evaluate(button => {
    const rect = button.getBoundingClientRect();
    const texts = document.querySelectorAll(".ProseMirror p,button:not(.saypi-dictation-button)");
    return [...texts].every(node => {
      const box = node.getBoundingClientRect();
      return rect.right <= box.left || rect.left >= box.right || rect.bottom <= box.top || rect.top >= box.bottom;
    });
  }), { timeout: 1800 }).toBe(true);
  await mic.click({ trial: true });
  await page.getByRole("button", { name: "Send" }).click({ trial: true });

  // When neither side fits, there is still empty space below the editor.
  await page.setViewportSize({ width: 380, height: 480 });
  await field.evaluate(el => { el.style.marginLeft = "0px"; });
  await expect.poll(() => mic.evaluate(button => {
    const editor = document.querySelector(".ProseMirror")!.getBoundingClientRect();
    const box = button.getBoundingClientRect();
    return box.top >= editor.bottom && box.left >= 0 && box.right <= innerWidth;
  }), { timeout: 1500 }).toBe(true);
});
