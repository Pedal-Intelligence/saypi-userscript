import { readFileSync } from "node:fs";
import type { BrowserContext } from "@playwright/test";
import { test, expect } from "../fixtures/extension";

async function openFocus(context: BrowserContext) {
  const page = await context.newPage();
  const url = "https://claude.ai/new";
  const composer = readFileSync(new URL("../../test/fixtures/claude-composer.html", import.meta.url), "utf8");
  await page.setViewportSize({ width: 390, height: 800 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route(url, route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html>${composer}<input id="host-search">`,
  }));
  await page.goto(url);
  const launch = page.locator(".saypi-focus-entry");
  const exit = page.locator("#saypi-exit-button");
  await launch.press("Enter");
  await expect(exit).toBeFocused();
  return { page, launch, exit };
}

test("A covered dialog cannot release Tab into chat (#831)", async ({ context }) => {
  const { page, exit, launch } = await openFocus(context);
  const call = page.locator("#saypi-callButton");
  const search = page.locator("#covered-search");
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", `
      <div role="dialog" style="position:fixed;top:200px"><input id="covered-search"></div>`);
  });
  await page.keyboard.press("Shift+Tab");
  await expect(call).toBeFocused();
  await search.focus();
  await page.keyboard.type("x");
  await expect(search).toHaveValue("");
  await expect(call).toBeFocused();

  await exit.press("Enter");
  await expect(launch).toBeFocused();
});

test("A locked handset stays out of reach with a background dialog (#831)", async ({ context }) => {
  const { page } = await openFocus(context);
  await page.locator("#saypi-lockButton").press("Enter");
  const unlock = page.locator("#saypi-unlockButton");
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<div role="dialog"><button>Behind Lock</button></div>');
  });
  await unlock.focus();
  await page.keyboard.press("Tab");
  await expect(unlock).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(unlock).toBeHidden();
  await expect(page.locator("#saypi-callButton")).toHaveAttribute("data-call-state", "inactive");
});

test("An aria-hidden modal in a leaving portal cannot reach the host (#831)", async ({ context }) => {
  const { page } = await openFocus(context);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", `
      <div aria-hidden="true" style="position:fixed;top:200px;z-index:20000">
        <div role="alertdialog" aria-modal="true"><button>Dismiss</button></div>
      </div>`);
  });
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator("#saypi-callButton")).toBeFocused();
});

test("A real modal owns Tab and Escape and breaks the double Escape sequence (#831)", async ({ context }) => {
  const { page, exit, launch } = await openFocus(context);
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    const modal = document.createElement("dialog");
    modal.innerHTML = "<button>Sign in</button><button>Later</button>";
    modal.oncancel = event => event.preventDefault();
    document.body.append(modal);
    modal.showModal();
  });
  await page.keyboard.press("Tab");
  await expect(page.locator("dialog button").last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(exit).toBeVisible();
  await page.locator("dialog").evaluate((modal: HTMLDialogElement) => modal.close());
  await page.keyboard.press("Escape");
  await expect(exit).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(launch).toBeFocused();
});

test("A foreground alert keeps its keys and dismissing it does not count towards Escape (#831)", async ({ context }) => {
  const { page, exit } = await openFocus(context);
  await page.evaluate(() => {
    const modal = document.createElement("div");
    modal.setAttribute("role", "alertdialog");
    modal.setAttribute("aria-modal", "true");
    modal.style.cssText = "position:fixed;top:200px;z-index:20000";
    modal.innerHTML = "<button>Confirm</button><button>Dismiss</button>";
    modal.onkeydown = event => {
      if (event.key === "Escape") modal.remove();
    };
    document.body.append(modal);
    modal.querySelector("button")!.focus();
  });
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Dismiss" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(exit).toBeVisible();
});

test("The full sign-in prompt keeps Tab and Escape after losing focus (#831)", async ({ context }) => {
  const { page, exit } = await openFocus(context);
  const call = page.locator("#saypi-callButton");
  await call.focus();
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", `
      <div class="saypi-auth-overlay visible"></div>
      <div class="saypi-auth-prompt saypi-auth-modal visible" role="dialog" aria-modal="true">
        <p>Sign in to track usage</p><button>Dismiss</button><button>Later</button>
      </div>`);
    const modal = document.querySelector<HTMLElement>(".saypi-auth-modal")!;
    const [first, last] = modal.querySelectorAll("button");
    // AuthPromptUI owns Tab at the edges once focus is inside the full prompt.
    modal.onkeydown = event => {
      if (event.key === "Tab" && event.shiftKey && document.activeElement === first) {
        modal.dataset.trapped = String(!event.defaultPrevented);
        event.preventDefault();
        last.focus();
      }
    };
    first.focus();
  });
  const modal = page.locator(".saypi-auth-modal");
  const dismiss = modal.getByRole("button", { name: "Dismiss" });
  await page.locator("#host-search").focus();
  await expect.soft(dismiss).toBeFocused({ timeout: 1000 });
  await modal.locator("p").click();
  await page.keyboard.press("Tab");
  await expect.soft(dismiss).toBeFocused({ timeout: 1000 });
  await dismiss.press("Shift+Tab");
  await expect(modal.getByRole("button", { name: "Later" })).toBeFocused();
  await expect(modal).toHaveAttribute("data-trapped", "true");
  await modal.locator("p").click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(exit).toBeVisible();
  await expect(call).toHaveAttribute("data-call-state", "inactive");
});

test("The soft sign-in prompt owns Tab without moving focus on mount (#831)", async ({ context }) => {
  const { page, exit } = await openFocus(context);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", `
      <div class="saypi-auth-overlay saypi-auth-overlay-soft visible"></div>
      <div class="saypi-auth-prompt saypi-auth-modal saypi-auth-modal-soft visible"
          role="dialog" aria-modal="true"><button>Sign in</button><button>Later</button></div>`);
  });
  const buttons = page.locator(".saypi-auth-modal button");
  await page.keyboard.press("Tab");
  await expect(buttons.first()).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(buttons.last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(buttons.first()).toBeFocused();
  await page.evaluate(() => document.querySelectorAll(".saypi-auth-overlay, .saypi-auth-modal").forEach(el => el.remove()));
  await page.keyboard.press("Tab");
  await expect(exit).toBeFocused();
});

test("Holding Enter cannot toggle Focus twice as focus moves between controls (#831)", async ({ context }) => {
  const { page, exit, launch } = await openFocus(context);
  for (const target of [launch, exit]) {
    await page.keyboard.down("Enter");
    await expect(target).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(target).toBeFocused();
  }
});

test("A held Escape counts as a single press (#831)", async ({ context }) => {
  const { page, exit, launch } = await openFocus(context);
  await page.keyboard.down("Escape");
  await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await expect(exit).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(launch).toBeFocused();
});
