/**
 * release-lib — pure logic for the `release-extension` skill.
 *
 * No I/O, no git, no fs: everything here is a pure function so it can be unit-tested
 * (test/scripts/release-lib.spec.ts) and reused by both today's packet generator and a
 * future browser-driver / publishing-API path. The CLI wrapper (scripts/release.mjs)
 * does the git/fs/shell work and calls into here.
 *
 * The headline rule (founder-emphasized): the release version is DERIVED from the
 * published baseline + the actual payload — never assumed from package.json, which a
 * developer may have bumped (or not, or wrongly) for this payload. See decideVersion().
 */

/** Conventional-commit types we recognize. */
export const COMMIT_TYPES = [
  "feat",
  "fix",
  "perf",
  "refactor",
  "docs",
  "test",
  "build",
  "ci",
  "chore",
  "style",
  "revert",
];

/**
 * Scopes that are internal-only (tooling/tests/infra) and therefore NOT user-facing,
 * even on a feat/fix/perf. Used to keep the store changelog about what users actually
 * see, and to let the founder judge whether a feat(...) really warrants a minor bump.
 */
export const INTERNAL_SCOPES = new Set([
  "tooling",
  "dev",
  "ci",
  "test",
  "e2e",
  "layer35",
  "layer4cdp",
  "layer4",
  "deps",
  "agents",
  "repo",
  "build",
  "synthetic-audio",
]);

/** Types that are never user-facing regardless of scope. */
const NON_USER_FACING_TYPES = new Set([
  "refactor",
  "docs",
  "test",
  "build",
  "ci",
  "chore",
  "style",
  "revert",
]);

/**
 * @typedef {Object} Commit
 * @property {string} hash
 * @property {string} subject
 * @property {string|null} type
 * @property {string|null} scope
 * @property {boolean} breaking
 * @property {string} description
 * @property {number|null} pr
 * @property {boolean} userFacing
 */

/**
 * Parse one `git log --oneline` line ("<hash> <subject>") into structured form.
 * Returns null only when the line is empty. Non-conventional subjects parse with
 * type=null so they still count toward the payload (and land in "other").
 *
 * @param {string} line
 * @returns {Commit|null}
 */
export function parseCommitLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return null;

  const m = trimmed.match(/^([0-9a-f]{7,40})\s+(.*)$/i);
  const hash = m ? m[1] : "";
  const subject = m ? m[2] : trimmed;

  // type(scope)!: subject
  const cc = subject.match(/^(\w+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/);
  const type = cc ? cc[1].toLowerCase() : null;
  const scope = cc && cc[2] ? cc[2].toLowerCase() : null;
  const breaking = Boolean(cc && cc[3]) || /BREAKING[ -]CHANGE/.test(subject);

  // Last (#NNN) wins — squash-merges append the PR number, sometimes after a cherry-pick ref.
  const prMatches = [...subject.matchAll(/\(#(\d+)\)/g)];
  const pr = prMatches.length ? Number(prMatches[prMatches.length - 1][1]) : null;

  // Strip the trailing PR ref(s) from the description — the PR is tracked separately and
  // the renderer re-appends it, so keeping it here would double-print "(#392) (#392)".
  const description = (cc ? cc[4] : subject).replace(/\s*(?:\(#\d+\)\s*)+$/, "").trim();

  const knownType = type && COMMIT_TYPES.includes(type) ? type : null;
  const userFacing =
    knownType !== null &&
    !NON_USER_FACING_TYPES.has(knownType) &&
    !(scope && INTERNAL_SCOPES.has(scope));

  return { hash, subject, type: knownType, scope, breaking, description, pr, userFacing };
}

/**
 * Parse a block of `git log --oneline` output (string or array of lines).
 * @param {string|string[]} input
 * @returns {Commit[]}
 */
export function categorizeCommits(input) {
  const lines = Array.isArray(input) ? input : String(input || "").split("\n");
  return lines.map(parseCommitLine).filter((c) => c !== null);
}

/**
 * Summarize a categorized payload: counts, whether it has feats/breaking changes, and
 * the user-facing vs internal split that drives both the version and the changelog.
 * @param {Commit[]} commits
 */
export function summarizePayload(commits = []) {
  const byType = {};
  for (const c of commits) {
    const key = c.type || "other";
    byType[key] = (byType[key] || 0) + 1;
  }
  const userFacing = commits.filter((c) => c.userFacing);
  const featDrivers = commits.filter((c) => c.type === "feat");
  const breakingDrivers = commits.filter((c) => c.breaking);
  return {
    total: commits.length,
    byType,
    userFacing,
    internalCount: commits.length - userFacing.length,
    hasFeat: featDrivers.length > 0,
    hasBreaking: breakingDrivers.length > 0,
    featDrivers,
    breakingDrivers,
  };
}

// ── SemVer helpers ──────────────────────────────────────────────────────────────

/** Strip a leading "v" and parse "X.Y.Z" → [major, minor, patch]. */
export function parseSemver(v) {
  const m = String(v || "").trim().replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function formatSemver(parts) {
  return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

/** -1 / 0 / 1 comparing a vs b (accepts "v"-prefixed or bare). */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`compareSemver: invalid version (${a} vs ${b})`);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** Bump a version by level ("major" | "minor" | "patch"). */
export function bumpSemver(v, level) {
  const p = parseSemver(v);
  if (!p) throw new Error(`bumpSemver: invalid version "${v}"`);
  if (level === "major") return formatSemver([p[0] + 1, 0, 0]);
  if (level === "minor") return formatSemver([p[0], p[1] + 1, 0]);
  if (level === "patch") return formatSemver([p[0], p[1], p[2] + 1]);
  throw new Error(`bumpSemver: unknown level "${level}"`);
}

/**
 * Decide the release version from the release tag baseline + the payload, reconciling
 * against whatever package.json currently holds (which may be wrong for this payload).
 *
 * @param {object} args
 * @param {string|null} args.baseline   Highest published version (e.g. last release tag "1.10.7"). Falls back to pkgVersion.
 * @param {string} args.pkgVersion Current package.json version.
 * @param {Commit[]} args.commits  Categorized payload since baseline.
 * @returns {{version:string, level:string, baseline:string, candidate:string, pkgVersion:string,
 *   source:'candidate'|'staged', warnings:string[], reasoning:string, drivers:object[]}}
 */
export function decideVersion({ baseline, pkgVersion, commits = [] }) {
  const summary = summarizePayload(commits);
  const base = parseSemver(baseline) ? formatSemver(parseSemver(baseline)) : null;
  const pkg = parseSemver(pkgVersion) ? formatSemver(parseSemver(pkgVersion)) : null;
  if (!pkg) throw new Error(`decideVersion: invalid package.json version "${pkgVersion}"`);

  // No tags yet: treat the package version as the baseline so we never go backwards.
  const effectiveBaseline = base || pkg;

  const level = summary.hasBreaking ? "major" : summary.hasFeat ? "minor" : "patch";
  const candidate = bumpSemver(effectiveBaseline, level);
  const drivers = summary.hasBreaking ? summary.breakingDrivers : summary.hasFeat ? summary.featDrivers : [];

  const warnings = [];
  let version;
  let source;

  const pkgVsBase = compareSemver(pkg, effectiveBaseline);
  if (pkgVsBase <= 0) {
    // package.json is at or behind the release tag baseline → it was never bumped for this release.
    version = candidate;
    source = "candidate";
    if (pkgVsBase < 0) {
      warnings.push(
        `package.json (${pkg}) is BEHIND the release tag baseline (${effectiveBaseline}) — unusual; ignoring it and using the derived version.`,
      );
    }
  } else {
    // package.json is ahead of baseline → a bump was staged. Trust it only if it covers the payload.
    const pkgVsCandidate = compareSemver(pkg, candidate);
    if (pkgVsCandidate >= 0) {
      version = pkg;
      source = "staged";
    } else {
      version = candidate;
      source = "candidate";
      warnings.push(
        `Staged package.json version ${pkg} UNDER-COUNTS this payload, which warrants a ${level} bump ` +
          `(${drivers.length} ${level === "minor" ? "feature" : level} commit(s)). Proposing ${candidate} instead.`,
      );
    }
  }

  if (!base) {
    warnings.push(`No published baseline tag found — used package.json (${pkg}) as the baseline.`);
  }

  const reasoning =
    `Baseline (last release tag) ${effectiveBaseline}; payload of ${summary.total} commit(s) ` +
    `(${summary.userFacing.length} user-facing, ${summary.internalCount} internal) warrants a ${level} bump ` +
    `→ candidate ${candidate}. ` +
    (source === "staged"
      ? `package.json (${pkg}) already covers it, so releasing ${version}.`
      : `Releasing the derived ${version}.`);

  return {
    version,
    level,
    baseline: effectiveBaseline,
    candidate,
    pkgVersion: pkg,
    source,
    warnings,
    reasoning,
    drivers,
  };
}

// ── Rendering ────────────────────────────────────────────────────────────────────

const FIX_SCOPE_LABELS = {
  claude: "Claude",
  chatgpt: "ChatGPT",
  pi: "Pi",
  tts: "Voice output (TTS)",
  vad: "Voice detection",
  stt: "Transcription",
  settings: "Settings",
  ui: "Interface",
  telemetry: "Telemetry",
  audio: "Audio",
  auth: "Sign-in",
  i18n: "Translations",
  prefs: "Preferences",
};

function bullet(c) {
  const ref = c.pr ? ` (#${c.pr})` : "";
  return `- ${c.description}${ref}`;
}

/**
 * Render a data-driven changelog DIGEST from the payload. This is NOT the final store
 * copy — the skill rewrites the user-facing items into Say, Pi brand voice (see
 * references/brand-voice.md). The digest exists so that rewrite starts from facts.
 *
 * @param {object} args
 * @param {string} args.version
 * @param {string} args.dateISO   e.g. "2026-06-20" (caller supplies; lib is time-free)
 * @param {Commit[]} args.commits
 */
export function renderReleaseDigest({ version, dateISO, commits = [] }) {
  const summary = summarizePayload(commits);
  const feats = summary.userFacing.filter((c) => c.type === "feat");
  const fixes = summary.userFacing.filter((c) => c.type === "fix");
  const perf = summary.userFacing.filter((c) => c.type === "perf");

  const lines = [`# Changelog digest — v${version} (${dateISO})`, ""];
  lines.push(
    `_${summary.total} commits since the last release · ${summary.userFacing.length} user-facing, ` +
      `${summary.internalCount} under-the-hood. This is a factual digest; rewrite the user-facing items ` +
      `in brand voice for the stores._`,
    "",
  );

  if (feats.length) {
    lines.push("## ✨ New", ...feats.map(bullet), "");
  }
  if (perf.length) {
    lines.push("## ⚡ Performance", ...perf.map(bullet), "");
  }
  if (fixes.length) {
    lines.push("## 🐛 Fixes", ...fixes.map(bullet), "");
  }
  if (!feats.length && !perf.length && !fixes.length) {
    lines.push("_No user-facing changes detected — this is an internal/maintenance release._", "");
  }
  lines.push(
    `## 🔧 Under the hood`,
    `- ${summary.internalCount} internal change(s): tooling, tests, refactors, and docs.`,
    "",
  );
  return lines.join("\n");
}

/**
 * Render the per-store submission packet from store config + the final (voiced) release
 * notes. Pure string assembly — the CLI writes it to dist/submission-packet-v<x>.md.
 *
 * @param {object} args
 * @param {string} args.version
 * @param {string} args.dateISO
 * @param {string} args.baseline
 * @param {object} args.stores       Parsed stores.json
 * @param {string} args.releaseNotes Final, voiced "what's new" text (may be the digest if not yet written)
 * @param {string} [args.digest]     The factual digest, included for reference
 * @param {object} [args.summary]    summarizePayload() result, for the header
 */
export function renderPacket({ version, dateISO, baseline, stores, releaseNotes, digest, summary }) {
  const out = [];
  out.push(`# Say, Pi — submission packet v${version}`, "");
  out.push(`**Date:** ${dateISO}  ·  **Previous release tag:** v${baseline}`, "");
  if (summary) {
    out.push(
      `**Payload:** ${summary.total} commits — ${summary.userFacing.length} user-facing, ` +
        `${summary.internalCount} under-the-hood.`,
      "",
    );
  }
  out.push(
    "> Use the same verified build for the approved stores in order (Chrome → Edge → Firefox). Review rollback risks before submission.",
    "> Agents can upload routine and incident releases with explicit founder approval for this version and the intended stores.",
    "> Store submissions are **irreversible once users auto-update**. Record each receipt and check publication separately.",
    "> A build request alone stops at verification. Unpublishing stays with the founder.",
    "> Once Chrome, Edge and Firefox accept the same approved build for review, close out without another approval or waiting for publication.",
    "> Hold if any receipt is missing, unclear or inconsistent. Push only the verified tag and publish the reviewed GitHub release. Never push main.",
    "",
    "**Pre-submission checks (release-level):**",
    "- [ ] Agents may withdraw an older pending submission for the same listing only when a " +
      "verified, approved replacement supersedes it. Confirm withdrawal before submitting the replacement. " +
      "Never unpublish the live version. See [replacement steps](../doc/release/README.md#replacing-a-pending-submission).",
    "- [ ] **Kill-switch coverage** — every payload change with a user-visible failure mode is " +
      "neutralizable server-side (flag / config / feature-absence on saypi-api) or its residual risk " +
      "is explicitly accepted. Rule + test: `doc/release/kill-switch-policy.md`.",
    "",
    "---",
    "",
  );

  out.push("## 📝 What's new (this release)", "", releaseNotes.trim(), "", "---", "");

  const order = stores.order || Object.keys(stores.stores || {});
  for (const key of order) {
    const s = (stores.stores || {})[key];
    if (!s) continue;
    out.push(`## ${s.displayName}`, "");

    const idBits = [];
    if (s.id) idBits.push(`**ID:** \`${s.id}\``);
    if (s.idTodo) idBits.push(`**ID:** _${s.idTodo}_`);
    if (idBits.length) out.push(idBits.join("  ·  "), "");

    out.push(`- **Upload:** \`${s.packageFile}\``);
    if (s.sourceArchiveFile) out.push(`- **Also upload (source):** \`${s.sourceArchiveFile}\``);
    out.push(`- **Dashboard:** ${s.dashboardUrl}`);
    if (s.listingUrl) out.push(`- **Live listing:** ${s.listingUrl}`);

    if (s.hasReleaseNotesField) {
      out.push(`- **Release-notes field:** yes → paste the "What's new" text above${s.releaseNotesLocation ? ` (${s.releaseNotesLocation})` : ""}.`);
    } else {
      out.push(`- **Release-notes field:** none — ${s.releaseNotesFallback || "no per-version changelog field on this store."}`);
    }
    if (s.reviewerNotesField) {
      out.push(`- **Reviewer notes:** ${s.reviewerNotes || "optional; describe the changes to speed review."}`);
    }
    if (typeof s.autoPublishOnApproval === "boolean") {
      out.push(
        `- **Go-live:** ${s.autoPublishOnApproval ? "**auto-publishes on approval**." : "manual publish available after approval."}`,
      );
    }
    if (s.reviewEta) out.push(`- **Review ETA:** ${s.reviewEta}`);
    out.push("");

    if (Array.isArray(s.declarations) && s.declarations.length) {
      out.push("**Declarations to re-confirm** (see `doc/WEB_STORE_PERMISSIONS.md` for the canonical answers):");
      out.push(...s.declarations.map((d) => `- ${d}`), "");
    }

    if (Array.isArray(s.checklist) && s.checklist.length) {
      out.push("**Checklist:**");
      out.push(...s.checklist.map((c) => `- [ ] ${c}`), "");
    }

    if (Array.isArray(s.gotchas) && s.gotchas.length) {
      out.push("**Watch out:**");
      out.push(...s.gotchas.map((g) => `- ⚠️ ${g}`), "");
    }
    out.push("---", "");
  }

  if (digest) {
    out.push("## Appendix — factual changelog digest", "", digest.trim(), "");
  }
  return out.join("\n");
}

// ── Release-candidate verification (pure checks) ──────────────────────────────────
//
// These codify the manual checks that caught the 1.11.0 stale-build near-miss. The CLI
// (scripts/release.mjs `verify`, and `build` automatically) does the unzip/IO and calls
// these on the parsed manifests + archive entry lists. `issues` block the release;
// `warnings` are things to confirm.

/** The Chrome/Edge MV3 production permission set. Drift from this is flagged for review. */
export const EXPECTED_PROD_PERMISSIONS = [
  "storage",
  "cookies",
  "tabs",
  "contextMenus",
  "alarms",
  "offscreen",
  "audio",
  "identity",
];

/** Permissions that must NEVER appear in a production build (dev-only). */
export const DEV_ONLY_PERMISSIONS = ["downloads"];

/** @returns {{added: string[], removed: string[]}} actual-vs-expected permission diff. */
export function diffPermissions(actual = [], expected = EXPECTED_PROD_PERMISSIONS) {
  const e = new Set(expected);
  const a = new Set(actual);
  return {
    added: actual.filter((p) => !e.has(p)).sort(),
    removed: expected.filter((p) => !a.has(p)).sort(),
  };
}

/**
 * Check a built Chrome/Edge MV3 manifest.
 * @returns {{issues: string[], warnings: string[]}}
 */
export function checkChromeManifest(manifest = {}, version) {
  const issues = [];
  const warnings = [];
  if (manifest.version !== version) {
    issues.push(`Chrome manifest version is ${manifest.version}, expected ${version} (STALE BUILD?).`);
  }
  if (manifest.manifest_version !== 3) {
    issues.push(`Chrome manifest_version is ${manifest.manifest_version}, expected 3.`);
  }
  const perms = manifest.permissions || [];
  for (const dev of DEV_ONLY_PERMISSIONS) {
    if (perms.includes(dev)) issues.push(`Production build contains dev-only permission "${dev}".`);
  }
  const { added, removed } = diffPermissions(perms.filter((p) => !DEV_ONLY_PERMISSIONS.includes(p)));
  if (added.length) warnings.push(`Permission(s) ADDED vs the known set: ${added.join(", ")} — add justifications + expect extra review scrutiny.`);
  if (removed.length) warnings.push(`Permission(s) REMOVED vs the known set: ${removed.join(", ")} — confirm intended.`);
  return { issues, warnings };
}

/**
 * Check a built Firefox MV2 manifest.
 * @returns {{issues: string[], warnings: string[]}}
 */
export function checkFirefoxManifest(manifest = {}, version, geckoId = "gecko@saypi.ai") {
  const issues = [];
  const warnings = [];
  if (manifest.version !== version) {
    issues.push(`Firefox manifest version is ${manifest.version}, expected ${version} (STALE BUILD?).`);
  }
  if (manifest.manifest_version !== 2) {
    issues.push(`Firefox manifest_version is ${manifest.manifest_version}, expected 2 (MV2).`);
  }
  const gecko = manifest.browser_specific_settings?.gecko?.id;
  if (gecko !== geckoId) issues.push(`Firefox gecko id is "${gecko}", expected "${geckoId}".`);
  // The Firefox MV2 build strips Chrome-only permissions (wxt.config.ts); their presence
  // means the build didn't target Firefox correctly.
  for (const chromeOnly of ["offscreen", "audio"]) {
    if ((manifest.permissions || []).includes(chromeOnly)) {
      issues.push(`Firefox manifest must not include the "${chromeOnly}" permission (Chrome-only; stripped for MV2).`);
    }
  }
  return { issues, warnings };
}

const PUBLIC_URLS = {
  VITE_APP_SERVER_URL: "https://app.saypi.ai",
  VITE_AUTH_SERVER_URL: "https://www.saypi.ai",
  VITE_API_SERVER_URL: "https://api.saypi.ai",
};

// WXT serializes import.meta.env into the client. Never inherit arbitrary
// VITE_*, WXT_*, NODE_OPTIONS, publishing credentials or local config.
export function publicBuildEnv({ PATH }, home) {
  return { PATH, HOME: home, NODE_ENV: "production", ...PUBLIC_URLS };
}

/** Accept a string or Buffer. Don't print matching text from a rejected build. */
export function checkBundleText(bundle) {
  const issues = [];
  for (const [name, url] of Object.entries(PUBLIC_URLS)) {
    if (!bundle.includes(url)) issues.push("Missing public URL for " + name);
  }
  const devHooks = [
    "saypi:dev-feed-speech", "saypi:dev-reload", "__SAYPI_DEV_", "__saypiOffscreenTestHooks",
    "VAD_USE_SYNTHETIC_AUDIO", "test-csp-bypass.html",
  ];
  if (devHooks.some(marker => bundle.includes(marker))) {
    issues.push("Found development-only extension hooks in a production build.");
  }
  if (["api_secret=", "google-analytics.com", "GA_API_SECRET", "GA_MEASUREMENT_ID", "GA_ENDPOINT"]
    .some(marker => bundle.includes(marker))) {
    issues.push("Found a Google Analytics sender or configuration in the production bundle.");
  }
  return issues;
}

export function isEnvFile(name) {
  return /(^|\/)\.env(?:\.|$)/i.test(name);
}

/**
 * Check the AMO source archive's entry list (array of path strings).
 * @returns {{issues: string[], warnings: string[]}}
 */
export function checkSourceEntries(entries = []) {
  const issues = [];
  const warnings = [];
  const has = (re) => entries.some((e) => re.test(e));
  const templates = [".env.example", ".env.production.example"];
  const secret = entries.filter(e => isEnvFile(e) && !templates.includes(e));
  if (secret.length) issues.push(`Source archive contains secret env file(s): ${secret.join(", ")}.`);
  if (has(/(^|\/)node_modules\//)) issues.push(`Source archive contains node_modules/ (should be excluded).`);
  if (!has(/(^|\/)package-lock\.json$/)) issues.push(`Source archive is missing package-lock.json (AMO reviewers need it).`);
  if (!has(/(^|\/)src\//)) warnings.push(`Source archive has no src/ entries — confirm it contains the real sources.`);
  return { issues, warnings };
}

/**
 * A version number can span several commits or builds. Require one acceptance
 * from each store for the same verified artifacts, even when main has moved.
 */
export function chooseReleaseCommit(receipts, version) {
  const target = String(version).replace(/^v/, "");
  const first = receipts[0];
  if (!/^\d+\.\d+\.\d+$/.test(target) || receipts.length !== PUBLISH_STORES.length ||
      !/^[a-f0-9]{40}$/.test(first?.sha) || !/^[a-f0-9]{64}$/.test(first?.build)) return null;

  const accepted = PUBLISH_STORES.every(store => receipts.some(r =>
    r?.store === store && String(r.version).replace(/^v/, "") === target &&
    r.sha === first.sha && r.build === first.build &&
    ["PENDING_REVIEW", "IN_REVIEW", "PUBLISHED"].includes(r.state)
  ));
  return accepted ? first.sha : null;
}

// ── Publishing-API helpers (pure) — for #412 store-submission automation ──────────
//
// Pure request builders + response interpreters for the three stores' publishing APIs.
// The I/O (fetch/spawn, credentials, polling) lives in scripts/release-publish.mjs; these
// are extracted so they're unit-tested without secrets or network. Specs verified 2026-06
// from official docs — see doc/release/publishing-credentials.md.

/**
 * Validate that the given env var names are all present; throw a clear error listing the
 * missing ones (never echoes values). Returns an object of the requested vars.
 * @param {string[]} names
 * @param {Record<string,string|undefined>} env
 */
export function requireEnv(names, env = {}) {
  const missing = names.filter((n) => !env[n]);
  if (missing.length) {
    throw new Error(`Missing required env var(s): ${missing.join(", ")}. See doc/release/publishing-credentials.md.`);
  }
  return Object.fromEntries(names.map((n) => [n, env[n]]));
}

// — Chrome Web Store API V2 —
export const CWS_API = "https://chromewebstore.googleapis.com";
export const CWS_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const CWS_SCOPE = "https://www.googleapis.com/auth/chromewebstore";
export const CWS_ENV = ["CWS_CLIENT_ID", "CWS_CLIENT_SECRET", "CWS_REFRESH_TOKEN", "CWS_PUBLISHER_ID", "CWS_EXTENSION_ID"];

export function cwsTokenBody({ clientId, clientSecret, refreshToken }) {
  return new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
  }).toString();
}
export function cwsUploadUrl(publisherId, extensionId) {
  return `${CWS_API}/upload/v2/publishers/${publisherId}/items/${extensionId}:upload`;
}
export function cwsPublishUrl(publisherId, extensionId) {
  return `${CWS_API}/v2/publishers/${publisherId}/items/${extensionId}:publish`;
}
export function cwsStatusUrl(publisherId, extensionId) {
  return `${CWS_API}/v2/publishers/${publisherId}/items/${extensionId}:fetchStatus`;
}
/** Interpret an upload (or fetchStatus.lastAsyncUploadState) state. V2 enums: SUCCEEDED|IN_PROGRESS|FAILED|NOT_FOUND. */
export function interpretCwsUpload(json = {}) {
  const state = json.uploadState || json.lastAsyncUploadState;
  return { ok: state === "SUCCEEDED", inProgress: state === "IN_PROGRESS", state, version: json.crxVersion, raw: json };
}
/** A publish is accepted once it reaches a review/published state (PENDING_REVIEW is normal for an update). */
export function interpretCwsPublish(json = {}) {
  const state = json.state;
  return { ok: ["PENDING_REVIEW", "STAGED", "PUBLISHED", "PUBLISHED_TO_TESTERS"].includes(state), state, warnings: json.warningInfo?.warnings || [], raw: json };
}
/**
 * Format a Chrome API failure for a clear CI message. Two shapes occur:
 *  - V2 store API: {error:{code,status,message}} → "STATUS: message".
 *  - OAuth token endpoint: {error:"invalid_grant", error_description:"…"} where `error` is
 *    a STRING. Must NOT be treated as the object shape (that rendered "undefined: undefined").
 */
export function cwsErrorMessage(json = {}) {
  const e = json.error;
  if (e && typeof e === "object") return `${e.status || e.code}: ${e.message}`;
  if (json.error_description || e) return json.error_description || e; // oauth token error shape (string `error`)
  return "unknown error";
}

// — Edge Add-ons API v1.1 —
export const EDGE_API = "https://api.addons.microsoftedge.microsoft.com";
export const EDGE_ENV = ["EDGE_PRODUCT_ID", "EDGE_API_KEY", "EDGE_CLIENT_ID"];

export function edgeHeaders({ apiKey, clientId }) {
  return { Authorization: `ApiKey ${apiKey}`, "X-ClientID": clientId };
}
export function edgeUploadUrl(productId) {
  return `${EDGE_API}/v1/products/${productId}/submissions/draft/package`;
}
export function edgeUploadPollUrl(productId, operationId) {
  return `${EDGE_API}/v1/products/${productId}/submissions/draft/package/operations/${operationId}`;
}
export function edgePublishUrl(productId) {
  return `${EDGE_API}/v1/products/${productId}/submissions`;
}
export function edgePublishPollUrl(productId, operationId) {
  return `${EDGE_API}/v1/products/${productId}/submissions/operations/${operationId}`;
}
/** The operation id arrives in the Location header — may be a bare id or a URL/path; take the last segment. */
export function operationIdFromLocation(location = "") {
  const clean = String(location).split("?")[0].replace(/\/+$/, "");
  return clean.split("/").filter(Boolean).pop() || "";
}
/** Edge operation polling: status InProgress|Succeeded|Failed. */
export function interpretEdgeOperation(json = {}) {
  const status = json.status;
  return {
    ok: status === "Succeeded",
    inProgress: status === "InProgress",
    failed: status === "Failed" || (!status && Boolean(json.message)),
    status,
    message: json.message,
    errorCode: json.errorCode,
    errors: json.errors,
    raw: json,
  };
}

// — Firefox AMO via web-ext (v8: `sign` submits via AMO API v5) —
export const AMO_ENV = ["WEB_EXT_API_KEY", "WEB_EXT_API_SECRET"]; // JWT issuer + secret

/**
 * Build the amo-metadata.json object. release_notes/approval_notes nest under `version`.
 * @param {{releaseNotes?: string, approvalNotes?: string, license?: string, locale?: string}} [opts]
 */
export function buildAmoMetadata({ releaseNotes, approvalNotes, license = "MPL-2.0", locale = "en-US" } = {}) {
  const version = {};
  if (releaseNotes) version.release_notes = { [locale]: releaseNotes };
  if (approvalNotes) version.approval_notes = approvalNotes;
  if (license) version.license = license;
  return { version };
}
/**
 * Build the `web-ext sign` argv for a LISTED update. Signs from --source-dir (NOT a pre-built xpi).
 * @param {{sourceDir?: string, artifactsDir?: string, sourceCode?: string, metadataFile?: string, approvalTimeout?: number}} [opts]
 */
export function webExtSignArgs({ sourceDir, artifactsDir, sourceCode, metadataFile, approvalTimeout = 0 } = {}) {
  const args = ["web-ext", "sign", "--channel=listed", `--source-dir=${sourceDir}`, `--artifacts-dir=${artifactsDir}`];
  if (sourceCode) args.push(`--upload-source-code=${sourceCode}`);
  if (metadataFile) args.push(`--amo-metadata=${metadataFile}`);
  args.push(`--approval-timeout=${approvalTimeout}`);
  return args;
}

export const PUBLISH_STORES = ["chrome", "edge", "firefox"];

// ── Listing-URL liveness (lesson from the v1.14.0 wet run) ───────────────────────
//
// The Chrome Web Store validates every URL on the listing (homepage, support, privacy
// policy, terms, promo video, …) at PUBLISH time and refuses the submission with an
// opaque `INVALID_ARGUMENT: Your submission does not meet the requirements` when one of
// them doesn't answer 200. v1.14.0 tripped this because the site was *intermittently*
// serving a 404 for the support route. So: probe every listing URL up front, several
// times, and treat anything but a clean 200 (redirects included — the store's fetcher
// is not guaranteed to follow them) as a release blocker.

/** Flatten `stores.json`'s `listingUrls` block into [{ label, url }]. */
export function listingUrlsFrom(stores = {}) {
  const block = stores.listingUrls ?? {};
  return Object.entries(block)
    .filter(([, url]) => typeof url === "string" && url.length > 0)
    .map(([label, url]) => ({ label, url }));
}

/**
 * Interpret one probe outcome. `redirected`/`finalUrl` come from fetch's Response;
 * `error` is a thrown network error's message.
 * @param {{ status?: number, redirected?: boolean, finalUrl?: string, url?: string, error?: string }} [probe]
 * @returns {{ ok: boolean, detail: string }}
 */
export function interpretUrlProbe({ status, redirected = false, finalUrl, url, error } = {}) {
  if (error) return { ok: false, detail: `network error: ${error}` };
  if (redirected && finalUrl && finalUrl !== url) {
    return { ok: false, detail: `redirects to ${finalUrl} — store validators may not follow; use the final URL` };
  }
  if (status === 200) return { ok: true, detail: "200" };
  return { ok: false, detail: `HTTP ${status}` };
}

/**
 * Probe each URL `attempts` times (the v1.14.0 failure was intermittent, so a single
 * 200 proves nothing). A URL passes only if EVERY attempt is a clean 200. Pure w.r.t.
 * I/O: the caller injects `fetchImpl` (and an optional `sleep`), so tests need no network.
 */
/**
 * @param {Array<{ label: string, url: string }>} urls
 * @param {{ fetchImpl?: (url: string, init?: any) => Promise<{ status: number, redirected: boolean, url: string }>, attempts?: number, delayMs?: number, sleep?: (ms: number) => Promise<void> }} [opts]
 * @returns {Promise<Array<{ label: string, url: string, ok: boolean, attempts: number, failures: string[] }>>}
 */
export async function probeListingUrls(urls = [], { fetchImpl, attempts = 3, delayMs = 750, sleep } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("probeListingUrls needs a fetchImpl");
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const results = [];
  for (const { label, url } of urls) {
    const failures = [];
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await wait(delayMs);
      let verdict;
      try {
        const res = await fetchImpl(url, { method: "GET", redirect: "follow" });
        verdict = interpretUrlProbe({ status: res.status, redirected: res.redirected, finalUrl: res.url, url });
      } catch (e) {
        verdict = interpretUrlProbe({ url, error: e?.message ?? String(e) });
      }
      if (!verdict.ok) failures.push(`attempt ${i + 1}: ${verdict.detail}`);
    }
    results.push({ label, url, ok: failures.length === 0, attempts, failures });
  }
  return results;
}

// ── Transient-failure retry (#628) ──────────────────────────────────────────────
//
// For IDEMPOTENT calls only (status polls, token exchanges) — never wrap an upload or
// publish POST in this. Linear backoff: delayMs, 2·delayMs, …; the last error is rethrown.

/**
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ attempts?: number, delayMs?: number, sleep?: (ms: number) => Promise<void>, onRetry?: (attempt: number, err: Error) => void }} [opts]
 * @returns {Promise<T>}
 */
export async function retryTransient(fn, { attempts = 3, delayMs = 1000, sleep, onRetry } = {}) {
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i === attempts) break;
      onRetry?.(i, e);
      await wait(delayMs * i);
    }
  }
  throw lastErr;
}
