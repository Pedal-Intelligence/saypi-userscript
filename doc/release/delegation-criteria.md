# Release delegation: staged criteria

> **STATUS: ACCEPTED — all three stages (founder, 2026-07-07,
> [PR #538](https://github.com/Pedal-Intelligence/saypi-userscript/pull/538): "All
> stages approved").** Stage 1 is authorized now (operational once the #525 routine
> activates). Stages 2 and 3 activate **only when their evidence bars below are
> verifiably met** — the bars are the grant; nothing is skipped by the acceptance.
> The AGENTS.md release paragraph carries the grant line. Promotion of the
> secret-scan/path-guard checks (a Stage 2/3 precondition) is tracked in #554.

## Design constraints (non-negotiable)

1. **Keep secrets private.** On 2026-12-13 the founder delegated production builds
   through the existing release process. The [local runbook](README.md) governs that
   path. Only trusted tools may consume their designated configuration. Agents must
   never inspect, copy or print secret values. Anything in a browser bundle is public.
   The local grant leaves the CI requirements below intact. CI release credentials
   must be environment-scoped on the protected `store-release` environment, with
   deployments restricted to `main`. Repository-level secrets are forbidden.
2. **Evidence bars are objective and checkable** — mirroring the e2e-promotion
   delegation (5 first-attempt-green runs), so "when met, the agent executes" needs no
   judgment call.
3. **A stage can be revoked** by the founder at any time by reverting the AGENTS.md
   grant; the machinery must degrade cleanly to the previous stage.

## Private beta testing

The [standing beta grant](../../AGENTS.md#private-beta-delivery) covers on-demand
delivery to approved testers without per-build approval. It leaves the criteria
for unattended public releases below unchanged.

## Local releases under founder direction

Agents may prepare notes, run read-only checks and generate packets at any time.
For an approved release they may prepare the version PR, build and verify the
production packages, and submit to the authorized stores. A build-only request
stops after verification. Under the 2026-12-16 grant, release approval includes
[tagging and close-out](README.md#6-close-out-after-all-three-submissions)
once Chrome, Edge and Firefox accept the same verified release for review.
Proceed without a second approval or waiting for publication. This applies
to explicitly approved incident releases too. The 2026-12-15 grant also covers [replacing an older pending submission](README.md#replacing-a-pending-submission)
on any store with a verified, approved release that supersedes it on the same listing.
Only the founder can unpublish. Agents push only the verified tag, never `main`.
The local grant leaves the evidence required for unattended releases and new CI
infrastructure unchanged.

## Stage 1 — automated release-candidate prep (process change, no new trust)

**What changes:** a scheduled hermetic routine (see #525) watches unreleased merges and,
when the threshold trips, runs `release:plan` + `release:packet`, drafts the changelog,
and opens a **release-candidate issue** carrying the packet, the derived version, and the
`awaiting-founder` label. The founder reviews the prepared packet and decides whether to release.

**Threshold (tunable):** ≥5 user-facing merged PRs since the last store release, **or**
≥14 days since the last release with ≥1 user-facing merge waiting.

**Evidence bar to enable:** none — every step is read-only and already authorized.
Authorized immediately on founder acceptance of this document; operational once the
#525 scheduled-routine machinery it rides on exists.

## Stage 2 — founder-approves, pipeline executes (one click per release)

**What changes:** the version bump, production build, tag, and store submission move
into a **GitHub Actions release workflow** whose secrets (store API credentials, prod
env) live as **environment-scoped secrets** (never repo-level — see constraint 1). The
workflow deploys to a `store-release` **environment with a required reviewer: the
founder**, restricted to deployments from `main`. The workflow needs `contents: write`
to push the version-bump commit and tag; that push is founder-approved machinery
executing, not an agent pushing — the never-push-to-`main` guardrail on agents is
unchanged. The agent prepares the
release-candidate (Stage 1), then dispatches the workflow; GitHub holds it until the
founder clicks *Approve* on the deployment. One founder click replaces five founder-run
commands, and the credentials boundary *strengthens* (secrets leave the founder's
laptop for GitHub's secret store; the agent still can't read them).

**Evidence bar to enable:**
- **3 consecutive releases** where the agent-prepared packet, changelog, and derived
  version needed **zero substantive founder corrections** (typo-level edits don't count
  against; a wrong version, missing payload item, or store-metadata error does).
- The release workflow has produced artifacts **content-equivalent** to a founder-local
  build for 1 release (dry-run job, no submit): compare **per-file content hashes of the
  unpacked artifacts** (zip container timestamps/ordering are non-deterministic, so
  whole-zip byte equality is not the test), and `release:verify` self-checks pass
  in-workflow.
- The secret-scanning gate (#531) is live as a required check.
- Founder sign-off on the workflow itself (it is store-submission plumbing — already
  founder-gated machinery; building it is the implementation task of this stage).

## Stage 3 — agent-initiated patch releases with a veto window

**What changes:** for **patch-scope payloads only** — bug fixes, no manifest /
permission / injection-scope changes, no new user-facing features except behind a
server-side kill-switch (#532) — the agent may dispatch the Stage-2 workflow where the
environment gate is a **24h wait timer instead of a required reviewer**. Dispatch
applies `awaiting-founder` + notification (per the #524 marker), so the founder gets a
ping and a full day to cancel; silence lets the release proceed. Minor/major payloads
stay Stage 2 (explicit founder click) indefinitely.

**Evidence bar to enable:**
- **5 consecutive incident-free releases** through Stage 2 (no
  `doc/release/incident-response.md` activation attributable to release mechanics or
  payload triage).
- The **post-release observability loop (#526) is operational** and has produced a
  written health report for each of those releases — i.e. demonstrated the agent would
  notice a bad release without a user report.
- The **kill-switch rule (#532) is in force** and the payload-classifier (patch-scope
  test above) is codified in `release-lib.mjs` with unit tests, so "is this
  patch-scope?" is computed, not judged.
- The **path-guard gate (#530) is live as a merge-blocking required check, explicitly
  covering `.github/workflows/**` and `scripts/release*`.** This is load-bearing, not
  hygiene: once the environment gate is a wait timer rather than a required reviewer,
  the release workflow file itself becomes the security boundary — without a
  merge-blocking guard on it, an agent with repo write and self-merge could
  (policy-forbidden but structurally) alter the workflow and reach the environment
  secrets after 24h of founder silence. With path-guard required + the environment
  restricted to `main` deployments, modifying the release plumbing mechanically
  requires founder sign-off first, restoring "structurally cannot" for Stage 3.

## What is never delegated

- Reading or handling any store credential or `.env.production` value (permanent).
- Store-listing identity changes (name, publisher, privacy policy, pricing).
- `unpublish` / takedown decisions (incident-response calls them founder-decided).
- Weakening any of the gates named in the evidence bars.

## Decision history

The founder accepted the staged criteria in [#538](https://github.com/Pedal-Intelligence/saypi-userscript/pull/538) on 2026-07-07, delegated local production builds on 2026-12-13, store uploads on 2026-12-15 and close-out on 2026-12-16. See [AGENTS.md](../../AGENTS.md) for the operative grant.
