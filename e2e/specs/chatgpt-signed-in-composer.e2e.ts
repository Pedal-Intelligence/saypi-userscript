import { test, expect } from "../fixtures/extension";

// Signed-in ChatGPT, 15 Dec 2026. A block in the composer's grid contains
// one flex row for all the native controls. Drafts can start with Send
// already present, and expanded editors give the native row full width.
for (const layout of ["home", "draft", "late controls"]) {
  const draft = layout === "draft";
  const late = layout === "late controls";
  const action = draft ? "Send" : "Start Voice";
  test(`ChatGPT keeps the call button beside ${action} on signed-in ${layout} (#805)`, async ({ context }) => {
    const page = await context.newPage();
    await page.route("https://chatgpt.com/", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html>
        <style>
          * { box-sizing: border-box }
          svg { display: block }
          .actions svg { margin: auto }
          body { background: black; color: white; font: 16px system-ui }
          .grid { background: #1e1e1e; padding: 8px; border-radius: 26px; display: grid;
            width: 100%; max-width: 768px; margin: 20vh auto; grid-template-columns: auto 1fr auto; align-items: center }
          button { display: block; color: inherit; background: transparent; padding: 0; border: 0; font: inherit }
          button[aria-label="Add files"], .actions button { width: 36px; height: 36px; border-radius: 50% }
          button.action { color: black; background: white }
          .flex { display: flex; align-items: center; justify-content: end; min-width: 0 }
          .shrink-0 { flex-shrink: 0 }
          .w-full { width: 100% }
          .model { height: 36px; min-width: 0; width: 140px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis }
          .actions { margin-inline-start: 8px; gap: 8px }
          .ProseMirror { padding: 6px; min-width: 0; color: #bbb }
          .ProseMirror:empty::before { content: "Ask ChatGPT" }
          [data-composer-trailing-controls] { min-width: 0 }
          .expanded .ProseMirror { grid-area: 1 / 1 / 2 / -1 }
          .expanded [data-composer-trailing-controls] { grid-area: 2 / 2 / 3 / -1 }
          @media (max-width: 640px) {
            .ProseMirror { grid-area: 1 / 1 / 2 / -1 }
            [data-composer-trailing-controls] { grid-area: 2 / 2 / 3 / -1 }
          }
        </style>
        <main>
          <form class="relative flex" ${draft ? 'data-chatgpt-composer data-thread-find-composer="true"' : ""}>
            <div class="grid ${draft ? "expanded" : ""}">
              <button type="button" aria-label="Add files">＋</button>
              <div id="prompt-textarea" contenteditable="true" class="ProseMirror">${draft ? "Make a plan for tomorrow" : ""}</div>
              <div data-composer-trailing-controls="true">
                ${late ? "<template>" : ""}
                <div class="flex ${draft ? "w-full" : "shrink-0"}">
                  <div class="flex"><button type="button" class="model" aria-label="Select ChatGPT model">6.2 Sol Medium</button></div>
                  <div class="flex actions shrink-0">
                    <div><button type="button" aria-label="Dictate">
                      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="7" y="2" width="6" height="10" rx="3"/><path d="M4 10a6 6 0 0 0 12 0 M10 16v3"/>
                      </svg></button></div>
                    <div><button type="${draft ? "submit" : "button"}" class="action" aria-label="${action}">
                      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2">
                        <path d="${draft ? "M4 10l6-6 6 6 M10 4v12" : "M3 9v3 M8 4v12 M12 6v8 M17 9v2"}"/>
                      </svg></button></div>
                  </div>
                </div>
                ${late ? "</template>" : ""}
              </div>
            </div>
          </form>
        </main>`,
    }));
    await page.goto("https://chatgpt.com/");
    const call = page.locator("#saypi-callButton");
    const native = page.getByRole("button", { name: action, exact: true });
    const row = page.locator("[data-composer-trailing-controls]");
    const grid = page.locator(".grid");
    await expect(call).toBeVisible();
    if (late) {
      await row.evaluate(cell => {
        const template = cell.querySelector("template")!;
        template.remove();
        cell.append(template.content);
      });
    }
    for (const width of [1050, 360, 320]) {
      await page.setViewportSize({ width, height: 740 });
      await test.info().attach(`Signed-in ${action} at ${width}px`, {
        body: await grid.screenshot(),
        contentType: "image/png",
      });
      const box = (await native.boundingBox())!;
      expect(await call.boundingBox()).toEqual({ x: box.x + box.width + 8, y: box.y, width: 36, height: 36 });
      expect((await row.boundingBox())!.height).toBe(36);
      for (const name of ["Select ChatGPT model", "Dictate", "Add files"]) {
        const control = await page.getByRole("button", { name }).boundingBox();
        expect(control!.y).toBe(box.y);
        expect(control!.width).toBeGreaterThanOrEqual(36);
      }
      expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(await grid.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await grid.locator(".ProseMirror").click({ trial: true });
      for (const button of await grid.getByRole("button").all()) await button.click({ trial: true });
      await native.focus();
      await page.keyboard.press("Tab");
      await expect(call).toBeFocused();
    }

    // ChatGPT can replace just its controls, leaving the focused call
    // button in place. The same button must stay focused throughout.
    const original = await call.elementHandle();
    await call.evaluate(el => el.addEventListener("blur", () => el.dataset.blurred = "true"));
    await row.evaluate(cell => {
      const actions = cell.querySelector(":scope > .flex")!;
      actions.remove();
      cell.append(actions.cloneNode(true));
    });
    await expect(page.locator("[data-composer-trailing-controls] > #saypi-callButton:last-child")).toBeFocused();
    expect(await original.evaluate(el => el.isConnected && !el.dataset.blurred)).toBe(true);
    await page.keyboard.press("Shift+Tab");
    await expect(native).toBeFocused();
  });
}
