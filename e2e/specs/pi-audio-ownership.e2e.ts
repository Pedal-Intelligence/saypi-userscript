import { waitForVoiceDefaults } from "../support/voices";
import { test, expect } from "../fixtures/extension";
import { MOCK_VOICE_IDS } from "../support/voice-catalog";
import { resolve } from "node:path";

test("an open Pi conversation follows a voice selected in another extension document", async ({
  context, serviceWorker, extensionId,
}) => {
  // Wait for the fresh-install writer before seeding an existing user.
  await waitForVoiceDefaults(serviceWorker);
  await serviceWorker.evaluate(async () => {
    const expiresAt = Date.now() + 3_600_000;
    const claims = btoa(JSON.stringify({ sub: "ownership-test", exp: expiresAt / 1000 }));
    await chrome.storage.local.set({
      jwtToken: `e30.${claims}.hermetic`, tokenExpiresAt: expiresAt,
      prefs_migration_completed: true, shareData: false,
      saypi_voice_default_pending_hosts: [], voicePreferences: { pi: "voice4" },
    });
  });
  const pi = await context.newPage();
  await pi.route("https://pi.ai/api/chat/voice*", route => route.fulfill({
    path: resolve(import.meta.dirname, "../fixtures/voices/onyx.mp3"), contentType: "audio/mpeg",
  }));
  await pi.goto("https://pi.ai/talk");
  const player = pi.locator("audio#saypi-audio-main");
  await expect(player).toHaveCount(1);
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.muted)).toBe(false);
  await player.evaluate(async (audio: HTMLAudioElement) => {
    audio.src = "https://pi.ai/api/chat/voice?voice=voice4&messageSid=ownership-test";
    audio.loop = true;
    await audio.play();
  });
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeGreaterThan(0.15);

  // A distinct extension document is crucial: calling setVoice inside Pi would
  // deliver the old process-local provider event and conceal the storage gap.
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extensionId}/settings.html`);
  await settings.evaluate((id) => chrome.storage.local.set({ voicePreferences: { pi: id } }), MOCK_VOICE_IDS.onyx);
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.muted)).toBe(true);
  // Real native playback can continue to advance, but it must be inaudible.
  // This catches a mute attached only to the next loadstart instead of ownership.
  expect(await player.evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(false);

  // Native players can coexist, arrive directly, or be nested in one DOM batch.
  // Every native stream must stay silent without losing its host-owned source.
  await player.evaluate((audio: HTMLAudioElement) => { audio.dataset.nativeTest = "original"; });
  await pi.evaluate(async () => {
    const direct = document.createElement("audio");
    const nested = document.createElement("audio");
    const wrapper = document.createElement("div");
    wrapper.append(nested);
    for (const [index, audio] of [direct, nested].entries()) {
      audio.dataset.nativeTest = String(index);
      audio.src = `https://pi.ai/api/chat/voice?voice=voice4&messageSid=native-${index}`;
      audio.loop = true;
    }
    document.body.append(direct, wrapper);
    await Promise.all([direct.play(), nested.play()]);
  });
  await expect.poll(() => pi.locator("audio[data-native-test]").evaluateAll((elements: HTMLAudioElement[]) =>
    elements.every(audio => audio.muted && !audio.paused && audio.currentTime > 0.15),
  )).toBe(true);
  await expect(pi.locator("audio#saypi-audio-main")).toHaveCount(1);

  await settings.evaluate(() => chrome.storage.local.set({ voicePreferences: {} }));
  await expect.poll(() => pi.locator("audio[data-native-test]").evaluateAll((elements: HTMLAudioElement[]) =>
    elements.every(audio => !audio.muted && !audio.paused),
  )).toBe(true);
  await settings.evaluate((id) => chrome.storage.local.set({ voicePreferences: { pi: id } }), MOCK_VOICE_IDS.onyx);
  await expect.poll(() => pi.locator("audio[data-native-test]").evaluateAll((elements: HTMLAudioElement[]) =>
    elements.every(audio => audio.muted),
  )).toBe(true);

  // A resumed SPA route retains the live actor. A full reload separately proves
  // that a choice made before audio startup is picked up too.
  await pi.evaluate(() => history.pushState({}, "", "/talk/existing-conversation"));
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.muted)).toBe(true);
  await pi.reload();
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.muted)).toBe(true);

  await settings.evaluate(() => chrome.storage.local.set({ voicePreferences: {} }));
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.muted)).toBe(false);
  await player.evaluate(async (audio: HTMLAudioElement) => {
    audio.src = "https://pi.ai/api/chat/voice?voice=voice4&messageSid=ownership-test";
    await audio.play();
  });
  await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeGreaterThan(0.15);
  expect(await player.evaluate((audio: HTMLAudioElement) => audio.muted)).toBe(false);
});

test("a signed-in fresh install keeps Pi playing until a voice is explicitly applied", async ({
  context, serviceWorker, extensionId,
}) => {
  // Wait for installation, but leave the actual pending hosts and choices untouched.
  await waitForVoiceDefaults(serviceWorker);
  await serviceWorker.evaluate(async () => {
    const expiresAt = Date.now() + 3_600_000;
    const claims = btoa(JSON.stringify({ sub: "native-first-test", exp: expiresAt / 1000 }));
    await chrome.storage.local.set({ jwtToken: `e30.${claims}.hermetic`, tokenExpiresAt: expiresAt });
  });
  const pi = await context.newPage();
  await pi.route("https://pi.ai/api/chat/voice*", route => route.fulfill({
    path: resolve(import.meta.dirname, "../fixtures/voices/onyx.mp3"), contentType: "audio/mpeg",
  }));
  await pi.goto("https://pi.ai/talk");
  const player = pi.locator("audio#saypi-audio-main");
  await player.evaluate(async (audio: HTMLAudioElement) => {
    audio.src = "https://pi.ai/api/chat/voice?voice=voice4&messageSid=native-first";
    audio.loop = true;
    await audio.play();
  });
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extensionId}/settings.html`);
  await settings.locator(".assistant-picker select").selectOption("pi");
  const choice = settings.locator(".voice-choice strong");
  await expect(settings.locator(".voice-tile").first()).toBeVisible();
  const saved = () => serviceWorker.evaluate(async () =>
    (await chrome.storage.local.get("voicePreferences")).voicePreferences?.pi);
  const playing = () => player.evaluate((a: HTMLAudioElement) =>
    !a.muted && !a.paused && a.volume > 0 && a.currentTime > 0.1);
  expect(await saved()).toBeUndefined();
  await expect(choice).toHaveText("Pi’s own voice");
  await expect.poll(playing).toBe(true);
  await settings.locator(".voice-tile").filter({ hasText: "Paola" }).click();
  await expect(settings.locator(".apply-voice")).toBeVisible();
  expect(await saved()).toBeUndefined();
  await expect.poll(playing).toBe(true);
  await settings.locator(".apply-voice").click();
  await expect.poll(saved).toBeTruthy();
  await expect.poll(() => player.evaluate((a: HTMLAudioElement) => a.muted)).toBe(true);
  await settings.reload();
  await expect(choice).toHaveText("Paola");
});
