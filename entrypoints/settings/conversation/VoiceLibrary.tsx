import { useState } from "preact/hooks";
import { Check, ChevronLeft, Pin, Search, Square } from "lucide";
import t from "../../../src/i18n";
import {
  getVoiceTier,
  isVoiceUnavailable,
} from "../../../src/tts/VoiceCuration";
import type { SpeechSynthesisVoiceRemote as Voice } from "../../../src/tts/SpeechModel";
import {
  languageCount,
  type StudioViewModel,
} from "../tabs/voices/voices-view-model";
import { Ribbon } from "./Ribbon";
import { Icon } from "./Stage";

const filters = {
  all: "voicesShowAll",
  everyday: "studioEveryday",
  hd: "studioHD",
  pinned: "studioPinned",
};

export function VoiceLibrary({
  model,
  sample,
  playing,
  busy,
  back,
  play,
  stop,
  pin,
  clear,
  compare,
}: {
  model?: StudioViewModel;
  sample?: Voice;
  playing: boolean;
  busy: boolean;
  back: () => void;
  play: (voice: Voice) => void;
  stop: () => void;
  pin: (voice: Voice) => void;
  clear: () => void;
  compare: () => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<keyof typeof filters>("all");
  const matches = model?.catalog.filter((v) => {
    if (!v.name.toLowerCase().includes(query.trim().toLowerCase()))
      return false;
    if (filter === "pinned") return model.pinned.has(v.id);
    return filter === "all" || (filter === "hd") === (getVoiceTier(v) === "hd");
  });
  return (
    <section class="voice-library" aria-label={t("tabVoices")}>
      <div class="library-tools">
        <button class="back" onClick={back}>
          <Icon icon={ChevronLeft} />
          {t("conversationBack")}
        </button>
        <label class="studio-find">
          <Icon icon={Search} />
          <input
            type="search"
            placeholder={t("studioSearch")}
            aria-label={t("studioSearch")}
            value={query}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
        </label>
      </div>
      <div class="filters">
        {(Object.keys(filters) as Array<keyof typeof filters>).map(
          (k) =>
            (k !== "pinned" || model?.menu) && (
              <button
                key={k}
                aria-pressed={filter === k}
                onClick={() => setFilter(k)}
              >
                {t(filters[k])}
              </button>
            ),
        )}
      </div>
      <div class="library-grid">
        {model &&
          matches?.map((v) => {
            const current = v.id === model.currentId;
            const selected = v.id === sample?.id;
            const pinned = model.pinned.has(v.id);
            const duplicate = model.dupNames.get(v.name.toLowerCase());
            const edition =
              duplicate === "languages"
                ? t("voiceSpeaksNLanguages", String(languageCount(v)))
                : duplicate
                  ? v.description
                  : "";
            const silent = !v.sample_url;
            const unavailable = isVoiceUnavailable(v);
            return (
              <div key={v.id} class="library-entry">
                <button
                  class="voice-tile"
                  disabled={unavailable || busy}
                  aria-pressed={selected}
                  aria-label={[
                    selected && playing
                      ? t("voicesStopPlayback")
                      : silent
                        ? v.name
                        : t("voicesPreview", v.name),
                    edition,
                    current && t("conversationSaved"),
                    silent && t("studioNoSample"),
                  ]
                    .filter(Boolean)
                    .join(", ")}
                  onClick={() => (selected && playing ? stop() : play(v))}
                >
                  <Ribbon small id={v.id} />
                  <span>{v.name}</span>
                  {current && <Icon icon={Check} />}
                  {selected && playing && <Icon icon={Square} />}
                  {edition && <small>{edition}</small>}
                  {(unavailable || silent) && (
                    <small>
                      {t(
                        unavailable
                          ? "conversationUnavailable"
                          : "studioNoSample",
                      )}
                    </small>
                  )}
                </button>
                {model.menu && (
                  <button
                    class="pin-voice"
                    aria-pressed={pinned}
                    aria-label={t(
                      pinned
                        ? "voicesRemoveVoiceFromMenu"
                        : "voicesAddVoiceToMenu",
                      [v.name, model.host.label],
                    )}
                    disabled={
                      busy || (!pinned && (model.menu.full || unavailable))
                    }
                    onClick={() => pin(v)}
                  >
                    <Icon icon={Pin} />
                  </button>
                )}
              </div>
            );
          })}
      </div>
      {model && !matches?.length && (
        <p role="status">
          {t(
            model.catalog.length
              ? "studioNoMatches"
              : "conversationUnavailable",
          )}
        </p>
      )}
      {model?.menu?.full && <small>{t("voicesMenuFull")}</small>}
      <div class="library-actions">
        {(model?.currentId || model?.unavailable) && (
          <button disabled={busy} onClick={clear}>
            {model.host.id === "pi"
              ? t("voicesUseNativeHost", "Pi")
              : t("voiceOff")}
          </button>
        )}
        <button disabled={busy} onClick={compare}>
          {t("studioCompare")}
        </button>
      </div>
    </section>
  );
}
