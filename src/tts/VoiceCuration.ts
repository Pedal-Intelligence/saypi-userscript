import { SpeechSynthesisVoiceRemote } from "./SpeechModel";

/**
 * Client-side voice curation (doc/plans/2026-07-02-voice-selection-ux.md §3, §5).
 *
 * The in-host voice menus stay capped at a constant size while the server
 * catalog grows; the full catalog lives one click deeper (extension settings).
 *
 * GET /voices now carries a curation manifest (saypi-api #293): `section` gives
 * the tier, `featured` marks the in-host shortlist, `deprecated` retires a
 * voice, and `availability` reports the provider's live health (#321). The
 * client obeys those fields when present and falls back to the local price/rank
 * heuristic when they are absent, so it renders correctly against both new and
 * old server deployments (the additive-optional contract). Two invariants the
 * manifest can never override: a voice that is retired OR temporarily
 * unreachable keeps rendering (and working) if it is the user's current
 * selection (grandfathering), and the menu never renders empty.
 */

export type VoiceTier = "hd" | "everyday";

/**
 * Max voice rows in the in-host menus ("Voice off" and "More voices…" excluded).
 * Kept deliberately short (2026-07-05 redesign) — a handful of sensible defaults,
 * with the full catalog one click deeper in settings. The user's current voice
 * still pins first, so the visible menu is at most current + 3 featured.
 */
export const CLAUDE_MENU_CAP = 4;

/**
 * Credits/1k chars boundary between value voices (OpenAI: 50) and premium
 * voices (ElevenLabs: 1000+). Sits far from both so neither drifts across.
 */
const HD_CREDITS_THRESHOLD = 300;

/** How many premium voices the shortlist features ahead of the value picks. */
const HD_FEATURED_COUNT = 2;

/**
 * Featured order for value-tier voices, most-preferred first (2026-07
 * popularity research: Coral fronts OpenAI's own demos, Nova is the enduring
 * community favourite, Ash/Onyx are the standout male voices; Alloy reads as
 * the bland default and is deliberately last).
 */
const EVERYDAY_RANK = [
  "coral",
  "nova",
  "ash",
  "onyx",
  "sage",
  "echo",
  "shimmer",
  "ballad",
  "fable",
  "alloy",
];

export function getVoiceTier(voice: SpeechSynthesisVoiceRemote): VoiceTier {
  // The server's shelf key is authoritative when present (design §5). Only "hd"
  // drives the premium tier / HD chip; "everyday" and the "language" shelf both
  // read as everyday for tier purposes (the language shelf itself is Patch C).
  if (voice.section === "hd") return "hd";
  if (voice.section === "everyday" || voice.section === "language") {
    return "everyday";
  }
  // Fallback for catalogs that don't carry the manifest yet.
  const credits = voice.price_per_thousand_chars_in_credits;
  if (typeof credits === "number" && !isNaN(credits)) {
    return credits >= HD_CREDITS_THRESHOLD ? "hd" : "everyday";
  }
  return voice.powered_by === "ElevenLabs" ? "hd" : "everyday";
}

/**
 * Does it cost what an HD voice costs? A voice on the "language" shelf counts as
 * everyday above, whatever its price.
 */
export function hasHdPrice(voice: SpeechSynthesisVoiceRemote): boolean {
  return getVoiceTier(voice) === "hd" || voice.price_per_thousand_chars_in_credits >= HD_CREDITS_THRESHOLD;
}

/**
 * Is the server telling us this voice cannot speak right now (saypi-api #321)?
 *
 * Strictly `"unavailable"` — a hard-down provider. Everything else fails OPEN:
 * absent, `null`, `"degraded"` (erroring but still serving, which the server
 * deliberately does not de-feature), and any value a future server might send
 * that this client doesn't recognise. The server sends `null` whenever health
 * is unknown *on purpose*, so silence must never be read as trouble — hiding a
 * working voice is worse than briefly offering a broken one, because a user
 * cannot route around a voice they cannot see.
 */
export function isVoiceUnavailable(voice: SpeechSynthesisVoiceRemote): boolean {
  return voice.availability === "unavailable";
}

/**
 * Drop voices that shouldn't be offered to a NEW selector — retired
 * (`deprecated`) ones, and ones whose provider is currently hard-down
 * (`availability: "unavailable"`) — EXCEPT the user's current voice, which must
 * always keep rendering (grandfathering, design §5).
 *
 * This is the single seam every surface goes through: the in-host shortlist
 * (via `curateShortlist`), its fill-to-cap padding, user-pin membership, and
 * the settings studio's full catalog. The server already drops unavailable
 * voices from `featured`/`recommended`, so the residue this closes is
 * client-side: padding that seats a non-featured voice when the server features
 * fewer than the cap, a pinned voice the user chose before the outage, and the
 * studio rail, which renders the whole catalog rather than the shortlist.
 *
 * The server keeps synthesising TTS for prior selectors; this governs only what
 * the menus and settings catalog OFFER.
 */
export function visibleCatalog(
  voices: SpeechSynthesisVoiceRemote[],
  currentVoiceId: string | null
): SpeechSynthesisVoiceRemote[] {
  return voices.filter(
    (v) =>
      v.id === currentVoiceId || (!v.deprecated && !isVoiceUnavailable(v))
  );
}

export interface CuratedShortlist {
  /** The rows to render, in order: current voice first, then featured picks. */
  voices: SpeechSynthesisVoiceRemote[];
  /** Catalog voices not shown — drives the "More voices…" door row. */
  hiddenCount: number;
  /** Both tiers exist in the full catalog — drives the HD chip + footer. */
  tiersCoexist: boolean;
}

/**
 * Rank by id first (stable across server re-skins of display names — plan
 * §7.3), falling back to name for catalogs whose ids aren't the voice names.
 * Curation must never throw on a malformed catalog entry, so both reads are
 * null-safe.
 */
function everydayRank(voice: SpeechSynthesisVoiceRemote): number {
  const byId = EVERYDAY_RANK.indexOf(String(voice.id ?? "").toLowerCase());
  if (byId !== -1) return byId;
  const byName = EVERYDAY_RANK.indexOf(String(voice.name ?? "").toLowerCase());
  return byName === -1 ? EVERYDAY_RANK.length : byName;
}

/**
 * Featured premium pair: first in server order, then the next voice of a
 * different gender (server order is already founder-curated; gender diversity
 * keeps the pair from reading as one flavour). Duplicate display names are
 * skipped (the Pi catalog carries two "Paola" variants), and any shortfall
 * fills from the front in server order.
 */
function pickHdFeatured(
  hdVoices: SpeechSynthesisVoiceRemote[]
): SpeechSynthesisVoiceRemote[] {
  const featured: SpeechSynthesisVoiceRemote[] = [];
  const genders = new Set<string>();
  const names = new Set<string>();

  const nameOf = (voice: SpeechSynthesisVoiceRemote) =>
    String(voice.name ?? "").toLowerCase();

  const add = (voice: SpeechSynthesisVoiceRemote) => {
    featured.push(voice);
    genders.add(String(voice.gender ?? "").toUpperCase());
    names.add(nameOf(voice));
  };

  for (const voice of hdVoices) {
    if (featured.length >= HD_FEATURED_COUNT) break;
    if (names.has(nameOf(voice))) continue;
    const gender = String(voice.gender ?? "").toUpperCase();
    if (featured.length === 0 || !genders.has(gender)) {
      add(voice);
    }
  }
  for (const voice of hdVoices) {
    if (featured.length >= HD_FEATURED_COUNT) break;
    if (names.has(nameOf(voice))) continue;
    add(voice);
  }
  return featured;
}

/**
 * Order and cap a voice catalog for an in-host menu: pin the user's current
 * voice first (it must never vanish from the menu), then the shortlist — the
 * server's `featured` set when the manifest is present, otherwise the local
 * featured pair + value voices by popularity rank — then fill any spare
 * capacity in server order (covers single-tier catalogs and short featured
 * sets). Deprecated voices are dropped first, except the current one.
 *
 * `pinnedIds` (Phase-2 user pins) overrides shortlist membership when the user
 * has curated their own: membership IS the pinned set, in catalog order, with
 * the current voice still pinned first. In that mode there is NO fill-to-cap
 * padding — an empty pinned set legitimately yields just the current voice, and
 * the "More voices…" door (added by the menu, not here) keeps it non-empty. A
 * null/absent `pinnedIds` leaves every existing path exactly as it was, so a
 * user who has never pinned sees the unchanged server-featured behaviour.
 */
export function curateShortlist(
  voices: SpeechSynthesisVoiceRemote[],
  currentVoiceId: string | null,
  cap: number,
  pinnedIds?: ReadonlySet<string> | null
): CuratedShortlist {
  const catalog = visibleCatalog(voices, currentVoiceId);
  // Once the server serves `featured`, it drives shortlist membership; until
  // then the local price/rank heuristic does. Detected at the field level so a
  // server that marks nothing featured still counts as server-curated (the
  // fill-to-cap below then keeps the menu populated in server order).
  const serverCurated = catalog.some((voice) => voice.featured !== undefined);

  const tiersCoexist = new Set(catalog.map(getVoiceTier)).size > 1;

  const shortlist: SpeechSynthesisVoiceRemote[] = [];
  const taken = new Set<string>();
  const take = (voice: SpeechSynthesisVoiceRemote) => {
    if (shortlist.length < cap && !taken.has(voice.id)) {
      shortlist.push(voice);
      taken.add(voice.id);
    }
  };

  const current = currentVoiceId
    ? catalog.find((voice) => voice.id === currentVoiceId)
    : undefined;
  if (current) take(current);

  if (pinnedIds) {
    // User-curated membership: the pinned set in catalog order, current-first
    // (already taken above). Deliberately NOT filled to the cap — the pins
    // ARE the shortlist.
    catalog.filter((voice) => pinnedIds.has(voice.id)).forEach(take);
  } else {
    if (serverCurated) {
      catalog.filter((voice) => voice.featured).forEach(take);
    } else {
      pickHdFeatured(catalog.filter((v) => getVoiceTier(v) === "hd")).forEach(
        take
      );

      catalog
        .map((voice, serverIndex) => ({ voice, serverIndex }))
        .filter(({ voice }) => getVoiceTier(voice) === "everyday")
        .sort(
          (a, b) =>
            everydayRank(a.voice) - everydayRank(b.voice) ||
            a.serverIndex - b.serverIndex
        )
        .forEach(({ voice }) => take(voice));
    }

    // Fill any spare capacity in server order (server-featured + heuristic
    // paths only; pin mode owns its own membership).
    catalog.forEach(take);
  }

  return {
    voices: shortlist,
    hiddenCount: catalog.length - shortlist.length,
    tiersCoexist,
  };
}
