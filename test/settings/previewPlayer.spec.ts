import { afterEach, expect, it, vi } from "vitest";
import { previewPlayer } from "../../entrypoints/settings/conversation/previewPlayer";
import type { VoiceStudioDeps } from "../../entrypoints/settings/tabs/voices/voices-controller";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("plays packaged examples at the user's speed, cancels stale audio and never uses a system voice", async () => {
  vi.useFakeTimers();
  const speak = vi.fn();
  vi.stubGlobal("speechSynthesis", { speak, cancel: vi.fn() });
  vi.stubGlobal("SpeechSynthesisUtterance", class {});
  document.body.innerHTML =
    '<input id="tts-playback-rate" value="1.25"><input id="tts-volume" value="60">';
  const clips: HTMLAudioElement[] = [];
  class Clip extends window.EventTarget {
    play = vi.fn().mockResolvedValue(undefined);
    pause = vi.fn();
    constructor(public src: string) {
      super();
      clips.push(this as unknown as HTMLAudioElement);
    }
  }

  const done = vi.fn(),
    fail = vi.fn();
  const player = previewPlayer(
    {} as VoiceStudioDeps,
    vi.fn(),
    fail,
    (url: string) => new Clip(url) as unknown as HTMLAudioElement,
  );
  player.play("greeting", done);
  expect(speak).not.toHaveBeenCalled();
  expect(clips[0].src).toContain("greeting.mp3");
  expect(clips[0].playbackRate).toBe(1.25);
  expect(clips[0].volume).toBeCloseTo(0.6);
  player.play("introduction", done);
  expect(clips[0].pause).toHaveBeenCalled();
  clips[0].dispatchEvent(new Event("ended"));
  expect(done).not.toHaveBeenCalled();
  clips[1].dispatchEvent(new Event("error"));
  vi.runAllTimers();
  expect(done).toHaveBeenCalledTimes(1);
  expect(fail).toHaveBeenCalledOnce();
  expect(speak).not.toHaveBeenCalled();
});
