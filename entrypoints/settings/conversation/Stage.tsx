import { useLayoutEffect, useRef } from "preact/hooks";
import {
  createElement,
  Check,
  ChevronLeft,
  ChevronRight,
  Play,
  Square,
  type IconNode,
} from "lucide";
import t from "../../../src/i18n";
import { getVoiceIdentity } from "../../../src/tts/VoiceIdentity";
import type { SpeechSynthesisVoiceRemote as Voice } from "../../../src/tts/SpeechModel";
import type { Pause } from "../../../src/conversationPause";
import { Ribbon } from "./Ribbon";

export function Icon({ icon }: { icon: IconNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    ref.current!.replaceChildren(createElement(icon));
  }, [icon]);
  return <span ref={ref} aria-hidden="true" />;
}

export function Gallery({
  voices,
  current,
  sample,
  previewing,
  playing,
  running,
  turn,
  play,
  stop,
}: {
  voices: Voice[];
  current?: string | null;
  sample?: Voice;
  previewing: boolean;
  playing: boolean;
  running: boolean;
  turn: (by: number) => void;
  play: (voice?: Voice) => void;
  stop: () => void;
}) {
  const tagline = sample && getVoiceIdentity(sample).taglineKey;
  const missing = sample && !sample.sample_url;
  const name = sample?.name || t("recordedExample");
  return (
    <>
      <div class="bloom">
        <Ribbon id={sample?.id} playing={playing} />
        <button
          class="listen"
          disabled={!!missing}
          aria-label={
            missing ? t("studioNoSample") : running ? t("voicesStopPlayback") : t("voicesPreview", name)
          }
          onClick={() => (running ? stop() : play(sample))}
        >
          <Icon icon={running ? Square : Play} />
        </button>
      </div>
      <p class="sample-line" aria-live="polite">
        {sample
          ? (tagline && t(tagline)) ||
            (sample.id === current ? name : t("conversationPreview", name))
          : <span lang="en">“Hi, I’m Cedar.”</span>}
      </p>
      {missing && <small>{t("studioNoSample")}</small>}
      {!sample && <small>{t("recordedExample")}</small>}
      {voices.length > 0 && (
        <div class="gallery">
          <button
            disabled={voices.length <= 5}
            aria-label={t("conversationPrevious")}
            onClick={() => turn(-1)}
          >
            <Icon icon={ChevronLeft} />
          </button>
          {voices.slice(0, 5).map((voice) => (
            <button
              key={voice.id}
              class="voice-tile"
              onClick={() => play(voice)}
              title={voice.name}
              aria-pressed={previewing && voice.id === sample?.id}
              aria-label={
                t("voicesPreview", voice.name) +
                (voice.id === current ? ", " + t("conversationSaved") : "")
              }
            >
              <Ribbon small id={voice.id} />
              <span>{voice.name}</span>
              {voice.id === current && <Icon icon={Check} />}
            </button>
          ))}
          <button
            disabled={voices.length <= 5}
            aria-label={t("conversationNext")}
            onClick={() => turn(1)}
          >
            <Icon icon={ChevronRight} />
          </button>
        </div>
      )}
    </>
  );
}

export const modes = {
  short: "conversationShort",
  natural: "conversationNatural",
  long: "conversationLong",
};
export type Beat = "first" | "last" | "gap" | "sent";
const bars = [7, 15, 28, 40, 52, 71, 85, 58, 40, 22, 32, 49, 35, 22, 12];

export function PauseDemo({
  mode,
  beat,
  play,
  stop,
  back,
  wait,
}: {
  mode: Pause;
  beat?: Beat;
  play: () => void;
  stop: () => void;
  back: () => void;
  wait: number;
}) {
  const running = beat && beat !== "sent";
  return (
    <div class="pause-demo">
      <button class="back" onClick={back}>
        <Icon icon={ChevronLeft} />
        {t("conversationBack")}
      </button>
      <h2>{t("conversationRoom")}</h2>
      <div
        class="wave"
        data-beat={beat}
        style={{ "--wait": wait + "ms", "--gap": (wait / 2250) * 36 + "%" }}
      >
        {(["first", "last"] as const).map((part) => (
          <div class={part} key={part}>
            {bars.map((height) => (
              <i aria-hidden="true" style={{ height: height + "%" }} />
            ))}
            <em lang="en">
              {part === "first" ? "Hi," : "I’m Marin."}
            </em>
          </div>
        ))}
        <div class="silence">
          <i />
        </div>
        <span class="send-line">
          <em>{t("conversationSend")}</em>
        </span>
      </div>
      <button class="play-example" onClick={running ? stop : play}>
        <span class="listen">
          <Icon icon={running ? Square : Play} />
        </span>
        {t(running ? "voicesStopPlayback" : "conversationPlayExample")}
      </button>
      <p aria-live="polite">
        {t(beat === "sent" ? "conversationSent" : modes[mode] + "Note")}
      </p>
      <small>{t("conversationDemoNote")}</small>
    </div>
  );
}
