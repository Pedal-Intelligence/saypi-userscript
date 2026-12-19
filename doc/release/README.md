# Releasing Say, Pi to the web stores

The canonical, version-controlled runbook for publishing a new version of the extension to
the **Chrome Web Store**, **Microsoft Edge Add-ons**, and **Firefox AMO** from one
versioned build. It backs the local `release-extension` Claude skill
(`.claude/skills/release-extension/SKILL.md`, gitignored like all `.claude/` skills) — but
this doc, the scripts, and the config are tracked so the machinery is shared and CI-tested.

Design rationale: [`doc/specs/2026-06-20-release-extension-skill-design.md`](../specs/2026-06-20-release-extension-skill-design.md).

## Who can run a release

For private testing, use the [standing beta grant](../../AGENTS.md#private-beta-delivery)
and the [iPhone TestFlight checklist](../safari-simulator.md#private-testflight-builds).
Agents can deliver to the approved audience without per-build approval. Skip the
public store commands, release tags and GitHub release for a private beta.

The founder [delegated production builds on 2026-12-13, store uploads on
2026-12-15 and close-out on 2026-12-16](../../AGENTS.md). These instructions supersede older local copies of
the release skill that require Ross to run those commands.

- **Preparation** includes read-only checks, draft notes and a submission packet.
- **Build approval** lets an agent run the standard production build and verify it.
  Work from clean, reviewed `main` in the primary checkout. Keep private values out
  of the conversation, build logs, worktrees, client packages and source archive.
  Never open or source secret files, including to diagnose a failure. Only approved
  tools may consume their designated settings. Stop and report failed checks or an
  execution denial.
- **A full release request** covers the approved version PR, build, verification
  and submission to the authorized stores. Review the rollback checklist first.
  Once the founder approves publication, the agent runs the uploads for that
  version, including during an incident. No second delegation is needed. A
  build-only request ends with the verified packages. Only the founder can
  unpublish an extension.
- **Close-out** comes with release approval. Once all three stores accept the
  same version and build for review, [tag and finalize](#6-close-out-after-all-three-submissions)
  without another approval or waiting for publication. Never push directly to `main`.
- **Shipped something bad?** The reverse path is
  [`doc/release/incident-response.md`](incident-response.md) — server-side kill-switch
  first, expedited patch second; escalate to the founder immediately.

## Layout

- `scripts/release.mjs` — gated CLI (below). Shells out to the existing, trusted
  packaging scripts after compiling with an allowlist of public inputs.
- `scripts/release-lib.mjs` — pure, unit-tested logic (version decision, payload
  categorization, changelog digest, packet rendering). Tests: `test/scripts/release-lib.spec.ts`.
- `scripts/store-status.mjs` / `scripts/store-status-lib.mjs` — read-only per-store review
  status check (`npm run release:status`, #529; see "Checking review status" below) and the
  credential-freshness check (`npm run release:freshness`, #534; rotation runbook in
  [`publishing-credentials.md`](publishing-credentials.md) § "Rotation & lifetimes").
  Tests: `test/scripts/store-status-lib.spec.ts`, `test/scripts/credential-freshness.spec.ts`.
- `doc/release/stores.json` — single source of truth for store identity + per-store facts.
  Consumed by the packet generator and any future browser-driver / API path.
- `doc/release/{chrome-web-store,edge-addons,firefox-amo}.md` — per-store submission detail.
- `doc/release/version-policy.md` — the derive-don't-assume version rule.
- `doc/release/kill-switch-policy.md` — the **kill-switch-by-default rule**: which changes
  must ship behind a server-side flag before store release (crisp test + the OpenAI-voices
  precedent). The packet's release-level "Kill-switch coverage" check comes from here.
- `doc/release/brand-voice.md` — Say, Pi voice guide for the "what's new" copy.

## Commands

```
node scripts/release.mjs preflight              # read-only: repo/tooling/version state
node scripts/release.mjs plan [--save]          # read-only: derive version + changelog digest
node scripts/release.mjs packet [--version X]   # write dist/submission-packet-v<x>.md
node scripts/release.mjs bump [version] --yes   # approved version in a PR (no tag)
node scripts/release.mjs build --yes            # approved production build and verification
node scripts/release.mjs tag <version> --yes    # verify all three receipts and tag the submitted commit
node scripts/release.mjs finalize <version> --yes  # publish only that tag and the GitHub release
```

Every command has a first-class npm alias (`npm run release:<cmd>`) for discoverability —
`npm run` lists them. Mutating commands require the `--yes` flag
passed through, e.g. `npm run release:bump -- 1.11.0 --yes`, `npm run release:build -- --yes`
(running them without `--yes` just prints the approval notice):

```
npm run release:preflight                  # = node scripts/release.mjs preflight
npm run release:plan                       # = … plan
npm run release:packet                     # = … packet
npm run release:bump -- <version> --yes    # = … bump <version> --yes
npm run release:build -- --yes             # = … build --yes  (clears stale output, then self-verifies)
npm run release:verify                     # = … verify  (re-check the built candidates; read-only)
npm run release:tag -- <version> --yes     # = … tag <version> --yes
npm run release:finalize -- <version> --yes  # = … finalize <version> --yes
npm run release:submit -- <store> --dry-run  # ⛔ #412: auth-check a store's publishing API
npm run release:submit -- <store> --yes      # ⛔ #412: API submission after release approval
npm run release:status                       # read-only: review/publish status per store (#529)
npm run release:freshness                    # read-only: publishing-credential health per store (#534)
```

Run preflight, packaging, submission and close-out from the **main checkout on `main`**.
Use an isolated worktree for the version PR. Keep production files out of worktrees.

## Runbook

### 0. Preflight (read-only)
`node scripts/release.mjs preflight`. Confirms on `main`, tree clean, `HEAD == origin/main`,
`node`/`npm`/`jq`/`zip` present, WXT installed, latest `test.yaml`
green, **every store-listing URL answers a clean 200** (probed 3× from `stores.json` →
`listingUrls`; Chrome validates them at publish time and fails with an opaque error
otherwise — v1.14.0's intermittent 404 on the support URL), and prints the version state. Resolve anything blocking first.
Some checks only warn. Independently confirm the branch, clean tree, remote parity
and green CI for the intended revision. Record `git rev-parse HEAD` before building.

### 1. Decide the version ⛔
`node scripts/release.mjs plan`. Derives the version from the **release tag + the
payload** (never trusting `package.json` blindly — see `version-policy.md`) and prints the
changelog digest. **Present the version + reasoning to the founder; get a yes** (or override).
Prepare notes as described in step 3. For an approved version, run `npm run release:bump -- <version> --yes` in the
version worktree and align the legacy root manifest. Merge through the normal PR
gate. Fast-forward the clean main checkout and repeat preflight before packaging.

### 2. Build and verify the approved version

Check that the primary checkout is clean, on the approved `main` revision, and that
the version matches the decision. User approval of the release covers this step.
Use `npm run release:build -- --version <version> --yes` with that exact version.
The build process handles its own configuration. Treat every value bundled into
the extension as public. A source archive filename check alone cannot establish
that compiled JavaScript contains no secrets. A production build must never put
private keys into client code.

**Build isolation.** Use Node 22, npm 10 and Python 3.11. Run `npm ci` and
`npm run setup:python` to provision a new checkout. Both `npm run build` and
`npm run build:firefox` stage the compiler inputs in a fresh directory.
Only tracked inputs are used in a checkout. An AMO reviewer can build directly
from the source archive. WXT receives a fresh home, the executable search path,
production mode and the three public URLs in `scripts/release-lib.mjs`.
Avoid running WXT directly in a working copy because it reads local dotenv files.

**Analytics check.** Version 1.17.0 keeps the saved Privacy choice and pauses
Google Analytics. Production compilation excludes the sender. Verification
rejects its endpoint, configuration markers and development hooks. Test changes
with synthetic settings only. Before restoring reports, rotate the old
reporting secret and keep the replacement on the server as
[Google advises](https://developers.google.com/analytics/devguides/collection/protocol/ga4/sending-events).

The command clears generated files in `.output`, `dist` and `source-code.zip`.
It runs `package-extension.sh chrome edge firefox` and `npm run source-archive`.
It then verifies the version inside each archive, Chrome and Edge byte equality,
Firefox's manifest and extension ID, permission drift and known environment
filenames in the source archive. Verification checks the archive commit against
HEAD and compares the Firefox upload directory with the XPI. See `scripts/release-lib.mjs` for the exact checks.

### 3. Check release notes

Prepare the copy before the build. Run `npm run release:plan -- --save` and use
the digest with [the voice guide](brand-voice.md) to draft
`_locales/en/release_notes.txt` for founder approval. Include any changes in a PR
before packaging so the source archive matches the release. Only AMO displays
per-version notes. Translate other locales on request.

### 4. Generate the submission packet
`node scripts/release.mjs packet` → `dist/submission-packet-v<x>.md`: one section per store
with the exact upload file, the "what's new" text, the declarations to re-confirm, and a
click-by-click checklist (driven by `stores.json`). The packet opens with a release-level
**Kill-switch coverage** check: every payload change with a user-visible failure mode must be
neutralizable server-side or its residual risk explicitly accepted —
per [`kill-switch-policy.md`](kill-switch-policy.md). Work it before submitting anywhere.

### 5. Submit to the approved stores
Work the packet top to bottom — **Chrome → Edge → Firefox**, one versioned build, same day.
Detail + gotchas in `chrome-web-store.md`, `edge-addons.md`, `firefox-amo.md`. Key reminders:
- **Chrome/Edge have no "what's new" field**; **AMO does** (paste the release notes there).
- **Edge** name/description are read-only (from the manifest), must not say "Chrome", and it
  **auto-publishes on approval**. Use the dashboard link in `stores.json` to check
  which release is in review.
- **AMO** requires uploading **`source-code.zip`** (+ build steps in Notes for Reviewers);
  the onnxruntime `eval` warning is non-blocking (and should no longer appear since the
  onnxruntime-web 1.30 upgrade, #655).

**Publishing APIs.** With [publishing credentials](publishing-credentials.md)
provisioned, run `npm run release:submit -- <store> --dry-run` to check readiness.
Only after the founder explicitly approves publication of this version to the
intended stores may the agent run `npm run release:submit -- <store> --yes`.
Follow the Edge configuration instructions below when applicable. Submit only
to the approved stores. Record each response and distinguish acceptance for review
from publication. If the result is unclear, check the store before retrying to
avoid a duplicate submission. Use the manual packet for listing changes and as a fallback.

**Guards on `submit` (v1.14.0 lessons):** it refuses to run off `main` or from a linked
worktree, re-runs the artifact verification against the target version before uploading,
and probes the listing URLs. The Edge status poll retries transient network errors and, if
it still can't confirm, says so explicitly (the operation may have succeeded — poll it before
re-submitting, or Edge answers `InProgressSubmission`). Issue #628.

### Replacing a pending submission

On 15 December 2026 the founder [authorized agents](../../AGENTS.md) to withdraw
a superseded pending submission on any store. No separate withdrawal approval
is needed. Withdrawing can cost the older submission its place in the queue.

1. Verify the replacement package, release approval, listing and store readiness.
   Confirm the newer release supersedes the pending one. A higher number alone
   cannot tell you whether it includes the changes being replaced.
2. Check the store's current listing, live version, pending version and draft.
   A conflict such as Edge's `InProgressSubmission` can also mean the desired
   release is already in review. If it is pending or live, record that and stop.
   When the target is unclear, leave the submission alone until you can identify it.
3. Withdraw only the confirmed older pending submission on that listing. Never
   unpublish the live version. Refresh until the store confirms the withdrawal.
   If the older version went live meanwhile, leave it live and use the normal update flow.
4. Recheck the draft against the verified replacement and submit it promptly.
   Record the withdrawal and the replacement's status separately. If submission
   fails, check the store before retrying and flag any gap in review immediately.

### Store checks and retries

Use the primary checkout for every store. When the rotated Edge key is provided
in the gitignored `.env.publish.edge`, use the same configuration for the status
check, dry run and authorized submission. The default configuration alone may
still carry an older key. The release tool gives the process environment priority.
Never display credentials or merge files by hand.

```sh
node --env-file=.env.publish.edge scripts/store-status.mjs
node --env-file=.env.publish.edge scripts/release.mjs submit edge --dry-run
```

For an approved Edge submission replace `--dry-run` with `--yes` after verification.
If a store times out after upload, check its status before trying again.

### 6. Close out after all three submissions

The founder's approval of this release covers the steps below, including for
incident fixes. Proceed as soon as the three stores accept the same verified
build. Reviews can finish days apart. Record which versions are live separately.

1. Check the listing, version and response for each submission. Chrome must
   accept it for public review or publication, Edge must accept it for
   certification, and Firefox must accept the listed submission with its
   matching source. A dry run, upload, draft, pending operation or test-only
   publication is insufficient. Resolve any rejection, withdrawal, conflicting
   result or timeout before close-out. Check the store before retrying an upload.
2. Keep the packages and `source-code.zip` in place. Each successful submission
   saves a local `dist/submission-<store>.json` with the version, commit,
   acceptance state and combined SHA-256 fingerprint of the four archives.
   The CLI refuses a second upload with an existing receipt. Firefox signs
   a separate, verified copy under `dist/firefox-signing-*` so its local
   upload ID stays outside the verified package directory.
   These records guard against mixing builds. Keep the store confirmations,
   commit and checksums in the release issue too. A rebuild clears `dist`.
   Never resubmit just to regenerate a missing receipt.
3. In the primary checkout on `main`, use the approved version for both commands.
   The agent supplies `--yes` under the existing release approval.

   ```sh
   npm run release:tag -- <version> --yes
   npm run release:finalize -- <version> --yes
   ```

   Both commands check all three receipts against the archives, the source
   commit and its package version. Even if `main` advances, the tag and English
   notes come from the submitted commit. Finalization uses GitHub CLI to
   create only that tag in `Pedal-Intelligence/saypi-userscript`, check its
   remote target and verify the published GitHub release. Git push URLs
   are never used.
   Never force a tag, push `main` or use an older finalizer that pushes a branch.
4. If a command fails, reconcile the local and remote tags and GitHub release
   with the recorded build. Retry only the incomplete step. Stop on any
   mismatch. Once verified, record the tag, commit and release link, close
   the tracking issue and report store reviews separately from availability.

## Checking review status (read-only, any time) — #529

`npm run release:status` (= `node scripts/store-status.mjs [--json] [--stall-days N]`)
reports where each store actually stands, so a stalled review is noticed on purpose rather
than incidentally. For every store in `stores.json` it hits **read-only** endpoints with the
same credentials `release:submit` uses (env vars / `.env.publish`,
per [`publishing-credentials.md`](publishing-credentials.md)) and prints a compact table:
live version · review state · last update · a **stall flag**.

- **Chrome:** OAuth token + CWS V2 `:fetchStatus` — published version and any
  `PENDING_REVIEW`/`REJECTED` submitted revision.
- **Edge:** the publish-API credentials probe (catches the ~72-day key expiry) + the public
  product-details endpoint for the live version. Edge's API exposes **no review state**, so
  stalls there are inferred from release lag (below).
- **Firefox (AMO):** JWT-authed v5 addon detail + versions list — live version plus any
  listed version still `unreviewed` in the queue, with its submission date.

**Stall flag** (default threshold 14 days, `--stall-days N`): a submission in review longer
than the threshold, **or** a store whose live version is still behind the latest release tag
even though that release is older than the threshold — the second rule is what catches Edge,
which offers no review-state visibility at all.

Degrades gracefully: a store whose credential env vars are absent is reported **SKIPPED**
(exit 0, no request made) — only a failed check (bad auth/network) exits 1. The tool never
uploads/publishes anything, never reads `.env.production`, and logs env var **names** only.
Intended future use: a scheduled routine that runs this and files an issue on a stall (#525).

## Future: one-click automation via publishing APIs (#412)
The 1.11.0 wet run established that **browser-driving is a dead end for releases:**
- **Chrome's dev console can't be scripted by an extension at all** (extensions-gallery block —
  *"The extensions gallery cannot be scripted"*). Edge Partner Center / AMO aren't on the gallery,
  so they *could* be driven from Chrome, but —
- the package upload is a **native OS file-picker** and the build is ~18 MB (over the in-browser
  10 MB cap), so the actual upload isn't automatable from the browser on **any** store.

So the real path to a (near) one-click, headless release is the **publishing APIs**, consuming the
same `stores.json` + built artifacts: **CWS V2** (OAuth refresh token), **Edge v1.1** (API key +
Client ID), **AMO** `web-ext sign --channel=listed` (JWT, `--upload-source-code`). Each store's API
+ auth model is in its per-store file. Tracked in **#412**.
