import { test, expect } from "../fixtures/extension";
import { DEFAULT_TRANSCRIPT } from "../support/transcribe-response";
import { openDecoratedPiPage, getTranscribeHits } from "../support/dictation";
import { hasOffscreenDocument } from "../support/lifecycle";

test("a discarded sound after speech lets the original voice turn send once", async ({
  context, extensionId, serviceWorker,
}) => {
  await serviceWorker.evaluate(() => chrome.storage.local.set({ autoSubmit: true }));
  const page = await openDecoratedPiPage(context);
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "saypi-submitButton";
    button.addEventListener("click", () => {
      const sent = document.createElement("output");
      sent.className = "mock-sent";
      sent.textContent = document.querySelector<HTMLTextAreaElement>("#saypi-prompt")!.value;
      document.body.append(sent);
    });
    document.body.append(button);
    window.dispatchEvent(new CustomEvent("saypi:dev-feed-speech", { detail: { loop: false } }));
  });
  await expect.poll(() => hasOffscreenDocument(serviceWorker)).toBe(true);
  // Capture just the routing fields for this real turn. A tab ID alone
  // could deliver a delayed sound to a different recording in the same tab.
  type Routing = { targetTabId: number; ownerId: string; requestMessageId: string };
  type TestWorker = typeof globalThis & { turnRouting?: Routing };
  await serviceWorker.evaluate(() => {
    chrome.runtime.onMessage.addListener(function heard(message) {
      if (message.origin !== "offscreen-document" || message.type !== "VAD_SPEECH_START") return;
      const { targetTabId, ownerId, requestMessageId } = message;
      (globalThis as TestWorker).turnRouting = { targetTabId, ownerId, requestMessageId };
      chrome.runtime.onMessage.removeListener(heard);
    });
  });
  await page.click("#saypi-callButton");
  await expect(page.locator("#saypi-prompt")).toHaveAttribute("placeholder", DEFAULT_TRANSCRIPT, { timeout: 30000 });

  // Replay only the two VAD notifications via the real offscreen sender. The
  // speech, transcription and draft above all went through the normal pipeline.
  const tabId = await serviceWorker.evaluate(async () =>
    (await chrome.tabs.query({ url: "https://pi.ai/*" }))[0].id,
  );
  expect(tabId).toBeDefined();
  const routing = await serviceWorker.evaluate(() => (globalThis as TestWorker).turnRouting);
  expect(routing).toEqual({ targetTabId: tabId, ownerId: expect.any(String), requestMessageId: expect.any(String) });
  const cdp = await context.newCDPSession(page);
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const offscreen = targetInfos.find(t => t.url === `chrome-extension://${extensionId}/offscreen.html`)!;
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: offscreen.targetId });
    const expression = `(async () => {
      for (const type of ["VAD_SPEECH_START", "VAD_MISFIRE"]) {
        await chrome.runtime.sendMessage({type, origin:"offscreen-document", ...${JSON.stringify(routing)}});
      }
    })()`;
    const reply = new Promise<void>((resolve, reject) => {
      cdp.on("Target.receivedMessageFromTarget", event => {
        if (event.sessionId !== sessionId) return;
        const result = JSON.parse(event.message);
        if (result.id !== 1) return;
        const error = result.error ?? result.result?.exceptionDetails;
        if (error) reject(new Error(JSON.stringify(error)));
        else resolve();
      });
    });
    await cdp.send("Target.sendMessageToTarget", {
      sessionId, message: JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true } }),
    });
    await reply;
  } finally {
    await cdp.detach();
  }
  await expect(page.locator(".saypi-vad-status-indicator")).toContainText("Misfire");
  await expect(page.locator(".mock-sent")).toHaveText([DEFAULT_TRANSCRIPT], { timeout: 12000 });
  expect(await getTranscribeHits(serviceWorker)).toBe(1);
});
