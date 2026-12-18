#!/usr/bin/env node
/**
 * release — CLI for the `release-extension` skill.
 *
 * Compiles in a public-only staging directory. Packaging and source archives
 * use package-extension.sh and git archive. See doc/release/README.md.
 *
 *   node scripts/release.mjs preflight        # read-only: repo/tooling/version state
 *   node scripts/release.mjs plan [--save]    # read-only: derive version + changelog digest
 *   node scripts/release.mjs packet [--version X]  # write dist/submission-packet-v<x>.md
 *   node scripts/release.mjs bump [version] --yes  # set package.json version (no git tag)
 *   node scripts/release.mjs build --yes           # approved build + packaging for all stores
 *   node scripts/release.mjs tag <version> --yes   # after three confirmed submissions
 *   node scripts/release.mjs finalize <version> --yes  # push only the verified tag and publish notes
 *
 * See AGENTS.md for the scope of release approval. The compiler
 * consumes public inputs only. Only submit may load publishing credentials.
 */
import {
  cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync,
  writeFileSync, mkdirSync, rmSync, statSync, symlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import {
  categorizeCommits,
  summarizePayload,
  decideVersion,
  renderReleaseDigest,
  renderPacket,
  parseSemver,
  compareSemver,
  formatSemver,
  checkChromeManifest,
  checkFirefoxManifest,
  checkSourceEntries,
  checkBundleText,
  isEnvFile,
  publicBuildEnv,
  chooseReleaseCommit,
  PUBLISH_STORES,
  listingUrlsFrom,
  probeListingUrls,
} from "./release-lib.mjs";
import { submitToStore } from "./release-publish.mjs";

const repoRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
const STORES_PATH = join(repoRoot, "doc", "release", "stores.json");
const RELEASE_NOTES_PATH = join(repoRoot, "_locales", "en", "release_notes.txt");
const DIST = join(repoRoot, "dist");
// Gitignored, founder-provided publishing credentials (#412). Loaded ONLY for `submit`,
// and ONLY this file — never .env.production (which carries build secrets, see SAFETY above).
const ENV_PUBLISH_PATH = join(repoRoot, ".env.publish");

const C = { reset: "\x1b[0m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", dim: "\x1b[2m", bold: "\x1b[1m" };
const log = (m) => console.log(m);
const ok = (m) => console.log(`${C.green}✓${C.reset} ${m}`);
const warn = (m) => console.log(`${C.yellow}⚠${C.reset}  ${m}`);
const bad = (m) => console.log(`${C.red}✘${C.reset} ${m}`);
const dateISO = () => new Date().toISOString().slice(0, 10);

function git(args, { allowFail = false } = {}) {
  try {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch (e) {
    if (allowFail) return "";
    throw e;
  }
}

function pkgVersion() {
  return JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version;
}

/** Highest submitted version tag (vX.Y.Z), or null if there are none. */
function baselineTag() {
  const tags = git(["tag", "-l", "v*"], { allowFail: true }).split("\n").filter(Boolean);
  const semvers = tags.map((t) => parseSemver(t)).filter(Boolean).map(formatSemver);
  if (!semvers.length) return null;
  return semvers.sort(compareSemver).at(-1);
}

/** Categorized commits since the baseline tag (or all of HEAD if no tag). */
function payloadSince(baseline) {
  const range = baseline ? `v${baseline}..HEAD` : "HEAD";
  const out = git(["log", range, "--oneline", "--no-merges"], { allowFail: true });
  return categorizeCommits(out);
}

function loadStores() {
  if (!existsSync(STORES_PATH)) throw new Error(`stores config not found at ${STORES_PATH}`);
  return JSON.parse(readFileSync(STORES_PATH, "utf8"));
}

/**
 * Probe every listing URL from stores.json (homepage/support/privacy/…) several times.
 * Prints one line per URL; returns the number of failing URLs. Used by preflight
 * (blocking) and re-run by submit (abort before upload) — see release-lib.mjs.
 */
async function checkListingUrls() {
  const urls = listingUrlsFrom(loadStores());
  if (!urls.length) {
    warn(`no listingUrls in stores.json — the store validates them at publish time (add them)`);
    return 0;
  }
  const results = await probeListingUrls(urls, { fetchImpl: globalThis.fetch });
  let failing = 0;
  for (const r of results) {
    if (r.ok) ok(`listing URL ${r.label}: ${r.url} (200 ×${r.attempts})`);
    else {
      failing++;
      bad(`listing URL ${r.label}: ${r.url} — ${r.failures.join("; ")}`);
    }
  }
  if (failing) {
    bad(`${failing} listing URL(s) unhealthy — the store rejects the publish with an opaque "does not meet the requirements" error. Fix the site (or the URL in the store listing + stores.json) first.`);
  }
  return failing;
}

function gather() {
  const baseline = baselineTag();
  const pkg = pkgVersion();
  const commits = payloadSince(baseline);
  const decision = decideVersion({ baseline, pkgVersion: pkg, commits });
  const summary = summarizePayload(commits);
  return { baseline, pkg, commits, decision, summary };
}

// ── Commands ──────────────────────────────────────────────────────────────────────

async function cmdPreflight() {
  log(`${C.bold}Release preflight${C.reset}\n`);
  let problems = 0;

  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true });
  branch === "main" ? ok(`on main`) : warn(`on "${branch}" — a real release is cut from main`);

  const dirty = git(["status", "--porcelain"], { allowFail: true });
  dirty ? warn(`working tree has uncommitted changes`) : ok(`working tree clean`);

  const head = git(["rev-parse", "HEAD"], { allowFail: true });
  const origin = git(["rev-parse", "origin/main"], { allowFail: true });
  if (head && origin) {
    head === origin ? ok(`HEAD == origin/main`) : warn(`HEAD != origin/main (push/pull before releasing)`);
  } else {
    warn(`could not compare HEAD to origin/main`);
  }

  for (const tool of ["node", "npm", "jq", "zip", "unzip", "cmp"]) {
    try {
      execFileSync("which", [tool], { stdio: "ignore" });
      ok(`${tool} available`);
    } catch {
      bad(`${tool} NOT found${tool === "jq" ? " (needed for the Firefox build)" : ""}`);
      problems++;
    }
  }

  existsSync(join(repoRoot, "node_modules/wxt/bin/wxt.mjs"))
    ? ok("WXT installed for the public production build")
    : (bad("WXT missing — run npm ci first"), problems++);

  // Optional: latest test workflow status via gh.
  try {
    const out = execFileSync(
      "gh",
      ["run", "list", "--branch", "main", "--workflow", "test.yaml", "--limit", "1", "--json", "conclusion,status"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const [run] = JSON.parse(out);
    if (run?.conclusion === "success") ok(`latest test.yaml on main: success`);
    else if (run) warn(`latest test.yaml on main: ${run.status}/${run.conclusion ?? "pending"}`);
  } catch {
    log(`${C.dim}  (gh unavailable — skipped CI status check)${C.reset}`);
  }

  log(`\n${C.bold}Listing URLs${C.reset} ${C.dim}(validated by the stores at publish time)${C.reset}`);
  problems += await checkListingUrls();

  const { baseline, pkg, decision } = gather();
  log(`\n${C.bold}Version state${C.reset}`);
  log(`  release tag baseline: ${baseline ? "v" + baseline : "(none)"}`);
  log(`  package.json:       ${pkg}`);
  log(`  → would release:    ${C.bold}${decision.version}${C.reset} (${decision.level}, ${decision.source})`);
  decision.warnings.forEach(warn);

  log("");
  if (problems) {
    bad(`${problems} blocking issue(s) — resolve before releasing.`);
    process.exit(1);
  }
  ok(`Preflight looks releasable. Next: \`node scripts/release.mjs plan\`.`);
}

function cmdPlan({ save }) {
  const { baseline, pkg, commits, decision, summary } = gather();
  log(`${C.bold}Release plan${C.reset}\n`);
  log(`  release tag baseline: ${baseline ? "v" + baseline : "(none)"}`);
  log(`  package.json:       ${pkg}`);
  log(`  payload:            ${summary.total} commits — ${summary.userFacing.length} user-facing, ${summary.internalCount} internal`);
  log(`  ${C.bold}proposed version:   ${decision.version}${C.reset} (${decision.level} bump, source: ${decision.source})`);
  log(`  ${C.dim}${decision.reasoning}${C.reset}`);
  decision.warnings.forEach(warn);
  if (decision.drivers.length) {
    log(`\n  ${decision.level} driven by:`);
    decision.drivers.slice(0, 12).forEach((c) => log(`    - ${c.description}${c.pr ? ` (#${c.pr})` : ""}`));
  }

  const digest = renderReleaseDigest({ version: decision.version, dateISO: dateISO(), commits });
  log(`\n${"─".repeat(70)}\n`);
  log(digest);

  if (save) {
    mkdirSync(DIST, { recursive: true });
    const p = join(DIST, `release-notes-draft-v${decision.version}.md`);
    writeFileSync(p, digest);
    ok(`Saved changelog digest → ${p}`);
    log(`${C.dim}  Rewrite the user-facing items in brand voice → _locales/en/release_notes.txt${C.reset}`);
  }
}

function cmdPacket({ version }) {
  const { baseline, commits, decision, summary } = gather();
  const v = version || decision.version;
  const stores = loadStores();
  const digest = renderReleaseDigest({ version: v, dateISO: dateISO(), commits });

  // Prefer the founder-voiced release notes; fall back to the factual digest.
  let releaseNotes;
  if (existsSync(RELEASE_NOTES_PATH)) {
    releaseNotes = readFileSync(RELEASE_NOTES_PATH, "utf8").trim();
    log(`${C.dim}Using voiced release notes from _locales/en/release_notes.txt${C.reset}`);
  } else {
    releaseNotes = digest;
    warn(`No _locales/en/release_notes.txt yet — packet uses the factual digest as a placeholder.`);
  }

  const md = renderPacket({ version: v, dateISO: dateISO(), baseline: baseline || "?", stores, releaseNotes, digest, summary });
  mkdirSync(DIST, { recursive: true });
  const p = join(DIST, `submission-packet-v${v}.md`);
  writeFileSync(p, md);
  ok(`Wrote submission packet → ${p}`);
}

function requireYes(cmd, flags) {
  if (!flags.yes) {
    // `cmd` is the subcommand plus any positional, e.g. "bump" or "submit chrome".
    // Show the npm-correct form too: via `npm run`, flags MUST follow a `--` separator,
    // or npm swallows them and a bare `--yes`/`--dry-run` silently never reaches this script.
    const [sub, ...rest] = cmd.split(" ");
    const npmHint = `npm run release:${sub} -- ${[...rest, "--yes"].join(" ")}`;
    bad(`\`${cmd}\` requires founder approval. Re-run with --yes after approval.`);
    warn(`Via npm, flags need a \`--\` separator: ${npmHint}`);
    warn(`Check the approved scope in AGENTS.md before proceeding.`);
    process.exit(2);
  }
}

function cmdBump({ version, yes }) {
  requireYes("bump", { yes });
  const { decision } = gather();
  const v = version || decision.version;
  const cmp = compareSemver(v, pkgVersion());
  if (cmp === 0) {
    ok(`package.json is already at ${v} — nothing to bump.`);
    return;
  }
  if (cmp < 0) {
    bad(`Refusing to downgrade package.json (${pkgVersion()}) to ${v}.`);
    process.exit(2);
  }
  execFileSync("npm", ["version", v, "--no-git-tag-version"], { cwd: repoRoot, stdio: "inherit" });
  ok(`Bumped package.json to ${v} (no git tag created). Commit this with the release.`);
}

/**
 * Refuse to run from a linked git worktree (`.worktrees/<task>/`): the release artifacts,
 * `.env.publish`, and the bump commit all live in the MAIN checkout, and a worktree's
 * package.json silently reports the wrong version.
 */
function assertMainCheckout(cmd) {
  const gitDir = git(["rev-parse", "--git-dir"], { allowFail: true });
  const common = git(["rev-parse", "--git-common-dir"], { allowFail: true });
  if (gitDir && common && resolvePath(repoRoot, gitDir) !== resolvePath(repoRoot, common)) {
    bad(`\`${cmd}\` must run from the main checkout, not a linked worktree (${repoRoot}). \`cd\` to the repo root first.`);
    process.exit(2);
  }
}

function assertOnMain(cmd) {
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true });
  if (branch !== "main") {
    bad(`\`${cmd}\` must run on main (currently on "${branch || "?"}"). Releases are cut from main.`);
    process.exit(2);
  }
}

// WXT reads dotenv files in its working directory before Vite starts.
// Give it a new project root containing only the reviewed compiler inputs.
// AMO reviewers also run this from git archive, which has no .git directory.
function cmdCompile(browser) {
  if (!["chrome", "firefox", "safari"].includes(browser)) throw new Error("Expected chrome, firefox or safari");
  const inputs = [
    "src", "entrypoints", "public", "_locales", "wxt.config.ts", "tsconfig.json", "package.json",
    "tools/i18n/i18n-validate.cjs", "copy-onnx-files.js", "scripts/prune-onnx.js", "scripts/prune_onnx_model.py",
  ];
  const tracked = existsSync(join(repoRoot, ".git"))
    ? new Set(git(["ls-files", "-z", "--", ...inputs]).split("\0"))
    : null;
  const stage = mkdtempSync(join(tmpdir(), "saypi-public-"));
  try {
    const env = publicBuildEnv(process.env, stage);
    for (const input of inputs) {
      cpSync(join(repoRoot, input), join(stage, input), {
        recursive: true,
        filter(path) {
          const name = relative(repoRoot, path);
          if (isEnvFile(name)) return false;
          const file = lstatSync(path);
          return file.isDirectory() || (file.isFile() && (!tracked || tracked.has(name)));
        },
      });
    }
    symlinkSync(join(repoRoot, "node_modules"), join(stage, "node_modules"), "dir");
    const run = (args, childEnv = env) =>
      execFileSync(process.execPath, args, { cwd: stage, env: childEnv, stdio: "inherit" });
    run(["tools/i18n/i18n-validate.cjs"]);
    run(["copy-onnx-files.js"]);
    const python = join(repoRoot, ".venv/bin/python");
    run(["scripts/prune-onnx.js"], existsSync(python) ? { ...env, PYTHON: python } : env);
    // WXT defaults Safari to MV2. The iOS app uses a classic MV3 worker.
    const extra = browser === "safari" ? ["--mv3"] : [];
    run(["node_modules/wxt/bin/wxt.mjs", "build", "-b", browser, "-m", "production", ...extra]);

    const target = browser === "firefox" ? "firefox-mv2" : browser + "-mv3";
    const output = join(stage, ".output", target);
    const issues = checkBundleText(bundleBytes(output));
    if (issues.length) throw new Error(issues.join("\n"));
    const destination = join(repoRoot, ".output", target);
    rmSync(destination, { recursive: true, force: true });
    cpSync(output, destination, { recursive: true });
    ok(target + " built with public URLs and no Google Analytics sender");
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function bundleBytes(dir, archiveEntries) {
  let files = readdirSync(dir, { recursive: true }).filter(name => {
    if (isEnvFile(name)) throw new Error("Unexpected environment file in production output");
    const file = lstatSync(join(dir, name));
    if (file.isSymbolicLink()) throw new Error("Unexpected link in production output");
    return file.isFile();
  });
  if (archiveEntries) {
    // Read in ZIP order, using only paths we found on disk.
    const expected = new Set(files);
    const ordered = archiveEntries.filter(name => !name.endsWith("/"));
    if (!ordered.every(name => expected.delete(name)) || expected.size) {
      throw new Error("Unpacked Firefox files differ from the XPI");
    }
    files = ordered;
  }
  return Buffer.concat(files.map(name => readFileSync(join(dir, name))));
}

function cmdBuild({ yes, version }) {
  requireYes("build", { yes });
  assertMainCheckout("build");
  assertOnMain("build");
  if (git(["status", "--porcelain"]) || git(["rev-parse", "HEAD"]) !== git(["rev-parse", "origin/main"])) {
    throw new Error("Build requires a clean checkout at origin/main.");
  }
  const v = version || pkgVersion();
  // Loud, unambiguous: the stale-build near-miss happened because a build ran in a different
  // checkout. Print exactly what/where, and clear stale output so nothing carries over.
  log(`${C.bold}Building v${v}${C.reset} from ${repoRoot}`);
  if (pkgVersion() !== v) {
    bad(`package.json is ${pkgVersion()} but you asked to build ${v}. Bump first (or drop --version).`);
    process.exit(2);
  }
  warn(`Building all stores with public configuration only.`);
  for (const stale of [".output", "dist", "source-code.zip"]) {
    rmSync(join(repoRoot, stale), { recursive: true, force: true });
  }
  execFileSync("bash", [join(repoRoot, "package-extension.sh"), "chrome", "edge", "firefox"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  execFileSync("npm", ["run", "source-archive"], { cwd: repoRoot, stdio: "inherit" });
  ok(`Built + packaged: dist/saypi.chrome.zip, dist/saypi.edge.zip, dist/saypi.firefox.xpi, source-code.zip`);
  log(`\n${C.bold}Verifying the release candidates…${C.reset}`);
  const clean = verifyArtifacts(v);
  if (!clean) {
    bad(`Build verification FAILED — do NOT submit these artifacts. See issues above.`);
    process.exit(1);
  }
}

// ── Artifact verification ─────────────────────────────────────────────────────────

function sourceCommit() {
  return execFileSync("unzip", ["-z", join(repoRoot, "source-code.zip")], { encoding: "utf8" }).trim().split("\n").at(-1);
}

/** Parse manifest.json out of a zip/xpi (without extracting). */
function manifestFromZip(zipPath) {
  const raw = execFileSync("unzip", ["-p", zipPath, "manifest.json"], { cwd: repoRoot, encoding: "utf8" });
  return JSON.parse(raw);
}

/** List entry paths inside a zip. */
function zipEntries(zipPath) {
  return execFileSync("unzip", ["-Z1", zipPath], { cwd: repoRoot, encoding: "utf8" })
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Verify the built release candidates against the target version. Returns true if clean
 * (no hard issues). Codifies the manual checks from the 1.11.0 wet run.
 */
function verifyArtifacts(version) {
  const chromeZip = join(DIST, "saypi.chrome.zip");
  const edgeZip = join(DIST, "saypi.edge.zip");
  const firefoxXpi = join(DIST, "saypi.firefox.xpi");
  const sourceZip = join(repoRoot, "source-code.zip");

  const allIssues = [];
  const allWarnings = [];
  const note = (label, { issues, warnings }) => {
    issues.forEach((i) => allIssues.push(`[${label}] ${i}`));
    warnings.forEach((w) => allWarnings.push(`[${label}] ${w}`));
  };

  for (const [label, p] of [["chrome.zip", chromeZip], ["edge.zip", edgeZip], ["firefox.xpi", firefoxXpi], ["source-code.zip", sourceZip]]) {
    if (!existsSync(p)) allIssues.push(`[${label}] missing — run \`build\` first.`);
  }
  if (allIssues.length) {
    allIssues.forEach(bad);
    return false;
  }

  // Read each archive defensively: a corrupt/unreadable zip becomes a clean failure on the
  // same reporting path, not an uncaught stack trace.
  try { note("chrome", checkChromeManifest(manifestFromZip(chromeZip), version)); }
  catch (e) { allIssues.push(`[chrome] could not read manifest: ${e.message}`); }
  try { note("firefox", checkFirefoxManifest(manifestFromZip(firefoxXpi), version)); }
  catch (e) { allIssues.push(`[firefox] could not read manifest: ${e.message}`); }
  try { note("source", checkSourceEntries(zipEntries(sourceZip))); }
  catch (e) { allIssues.push(`[source] could not read entries: ${e.message}`); }

  for (const [label, archive] of [["chrome", chromeZip], ["firefox", firefoxXpi]]) {
    try {
      const entries = zipEntries(archive);
      if (entries.some(isEnvFile)) allIssues.push("[" + label + "] unexpected environment file");
      const bytes = execFileSync("unzip", ["-p", archive], { maxBuffer: 96 * 1024 * 1024 });
      note(label, { issues: checkBundleText(bytes), warnings: [] });
      // web-ext signs the directory, so check the files it will actually upload.
      if (label === "firefox" && !bytes.equals(bundleBytes(join(repoRoot, ".output/firefox-mv2"), entries))) {
        allIssues.push("[firefox] unpacked upload differs from verified XPI.");
      }
    } catch {
      allIssues.push("[" + label + "] could not inspect packaged files.");
    }
  }
  try {
    if (sourceCommit() !== git(["rev-parse", "HEAD"])) allIssues.push("Source archive does not match HEAD.");
  } catch {
    allIssues.push("Could not verify the source revision.");
  }

  // Edge must be a byte-identical copy of Chrome.
  try {
    execFileSync("cmp", ["-s", chromeZip, edgeZip]);
    ok(`edge.zip is byte-identical to chrome.zip`);
  } catch {
    allIssues.push(`[edge] edge.zip differs from chrome.zip (should be an identical copy).`);
  }

  // Freshness: the artifacts should be newer than package.json (else they predate the bump).
  const pkgMtime = statSync(join(repoRoot, "package.json")).mtimeMs;
  for (const [label, p] of [["chrome.zip", chromeZip], ["firefox.xpi", firefoxXpi]]) {
    const m = statSync(p).mtimeMs;
    if (m < pkgMtime) allWarnings.push(`[${label}] is OLDER than package.json — possible stale build.`);
  }

  allIssues.forEach(bad);
  allWarnings.forEach(warn);
  if (!allIssues.length) {
    ok(`All archives report version ${version}; permissions, manifests, and source archive look good.`);
  }
  return allIssues.length === 0;
}

function cmdVerify({ version }) {
  const v = version || gather().decision.version;
  log(`${C.bold}Verifying release candidates for v${v}…${C.reset}\n`);
  if (!verifyArtifacts(v)) {
    bad(`Verification FAILED — do NOT submit these artifacts.`);
    process.exit(1);
  }
  ok(`Release candidates verified.`);
}

// Keep confirmations next to this build, outside the bundles and the source archive.
// Hash the four verified archives, not web-ext's working directory (AMO adds a local receipt).
function buildFingerprint() {
  const hash = createHash("sha256");
  for (const name of ["dist/saypi.chrome.zip", "dist/saypi.edge.zip", "dist/saypi.firefox.xpi", "source-code.zip"]) {
    hash.update(createHash("sha256").update(readFileSync(join(repoRoot, name))).digest());
  }
  return hash.digest("hex");
}

const receiptPath = store => join(DIST, `submission-${store}.json`);

// Use the same repository for checking, creating and publishing the tag.
// Git's read URL and push URLs can differ. This path never pushes a branch or sends commits.
const repository = "Pedal-Intelligence/saypi-userscript";
const gh = (args, input) => execFileSync("gh", args, { cwd: repoRoot, encoding: "utf8", input, stdio: "pipe" });
const gitApi = (path, ...args) => gh(["api", `repos/${repository}/git/${path}`, "--hostname", "github.com", ...args]);

function hasRemoteTag(tag, sha) {
  const matches = JSON.parse(gitApi(`matching-refs/tags/${tag}`));
  const remote = matches.find(item => item.ref === `refs/tags/${tag}`);
  if (!remote) return false;
  if (remote.object.type !== "commit" || remote.object.sha !== sha) throw new Error(`Conflicting remote tag ${tag}.`);
  return true;
}

function closeoutTarget(command, { version, yes, dryRun, ghRelease }) {
  requireYes(command, { yes });
  assertMainCheckout(command);
  assertOnMain(command);
  if (!ghRelease) throw new Error("Close-out requires verification of the GitHub release.");
  if (!version || dryRun) throw new Error("Specify the approved release version. Close-out has no dry run.");
  const receipts = PUBLISH_STORES.map(store => {
    const file = receiptPath(store);
    if (!existsSync(file)) throw new Error(`Missing ${store} acceptance. Check the store before retrying.`);
    const receipt = JSON.parse(readFileSync(file, "utf8"));
    if (receipt?.store !== store) throw new Error(`Mismatched ${store} receipt.`);
    return receipt;
  });
  const sha = chooseReleaseCommit(receipts, version);
  if (!sha || sha !== sourceCommit() || receipts[0].build !== buildFingerprint()) {
    throw new Error("All three stores must have accepted the same verified release artifacts.");
  }
  git(["merge-base", "--is-ancestor", sha, "refs/remotes/origin/main"]);
  if (JSON.parse(git(["show", `${sha}:package.json`])).version !== version) {
    throw new Error("Version does not match the submitted commit.");
  }
  const notes = git(["show", `${sha}:_locales/en/release_notes.txt`]);
  if (!notes) throw new Error("Missing release notes at the submitted commit.");
  const tag = `v${version}`;
  const ref = `refs/tags/${tag}`;
  const local = git(["tag", "--list", tag]);
  if (local && git(["rev-parse", ref]) !== sha) throw new Error(`Conflicting local tag ${tag}.`);
  const remote = hasRemoteTag(tag, sha);
  return { tag, ref, sha, notes, local, remote };
}

function cmdTag(flags) {
  const { tag, ref, sha, local } = closeoutTarget("tag", flags);
  if (!local) git(["tag", tag, sha]);
  if (git(["rev-parse", ref]) !== sha) throw new Error(`Unexpected local tag target for ${tag}.`);
  ok(`Verified ${tag} → ${sha}. Run finalize for the same version.`);
}

function cmdFinalize(flags) {
  const { tag, ref, sha, local, remote, notes } = closeoutTarget("finalize", flags);
  if (!local) throw new Error(`Create and check ${tag} with the tag command first.`);
  if (!remote) gitApi("refs", "-X", "POST", "-f", `ref=${ref}`, "-f", `sha=${sha}`);
  if (!hasRemoteTag(tag, sha)) throw new Error(`Could not verify ${tag} on GitHub.`);
  ok(`Verified remote tag ${tag} → ${sha}.`);

  const repo = `github.com/${repository}`;
  // A retry can find the release already published. Never overwrite another release.
  try {
    gh(["release", "create", tag, "--title", tag, "--notes-file", "-", "--verify-tag", "--repo", repo], notes);
  } catch {
    warn(`Checking whether ${tag} was already published.`);
  }
  const release = JSON.parse(gh(["release", "view", tag, "--json", "tagName,isDraft,isPrerelease,body", "--repo", repo]));
  if (release.tagName !== tag || release.isDraft !== false || release.isPrerelease !== false ||
      release.body?.trim() !== notes) throw new Error(`GitHub release ${tag} does not match the approved release.`);
  ok(`Verified published GitHub release ${tag}.`);
}

/**
 * ⛔ Submit a built artifact to a store via its publishing API (#412). The most dangerous
 * command: a real submit publishes to a live store. `--dry-run` only auth-checks (no publish);
 * a real submit requires --yes and explicit release approval. Credentials come from env (founder-provided).
 */
// Load .env.publish into process.env so `submit` works without a manual
// `set -a; source .env.publish; set +a`. Already-exported shell vars win (we never
// override), and values are never logged — only the names of keys loaded. Returns the
// count loaded. A simple KEY=VALUE parser: optional leading `export `, `#` comments and
// blank lines skipped, surrounding quotes stripped. (Deliberately only .env.publish.)
function loadPublishEnv() {
  if (!existsSync(ENV_PUBLISH_PATH)) return 0;
  const loaded = [];
  for (const raw of readFileSync(ENV_PUBLISH_PATH, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    const [, key, rawVal] = m;
    if (key in process.env) continue; // explicit shell env takes precedence
    process.env[key] = rawVal.replace(/^(['"])(.*)\1$/, "$2");
    loaded.push(key);
  }
  if (loaded.length) log(`${C.dim}Loaded ${loaded.length} credential(s) from .env.publish: ${loaded.join(", ")}${C.reset}`);
  return loaded.length;
}

async function cmdSubmit({ store, version, yes, dryRun }) {
  if (!PUBLISH_STORES.includes(store)) {
    bad(`\`submit\` needs a store: ${PUBLISH_STORES.join(" | ")} (e.g. \`npm run release:submit -- chrome --dry-run\`).`);
    process.exit(2);
  }
  // v1.14.0 lesson: a `!`-prefixed command inherits the agent shell's cwd, which had
  // drifted into a feature worktree — so `submit edge` ran against the unbumped 1.13.0
  // tree with no .env.publish. Refuse anything but the main checkout on `main`.
  assertOnMain(`submit ${store}`);
  assertMainCheckout(`submit ${store}`);
  if (!dryRun) {
    requireYes(`submit ${store}`, { yes });
    if (existsSync(receiptPath(store))) {
      throw new Error(`Check the existing ${store} receipt and store status before considering another upload.`);
    }
  }
  const v = version || pkgVersion();
  log(`${C.bold}${dryRun ? "Dry-run" : "Submitting"} ${store} — v${v}${C.reset}`);
  // Never upload what `build` didn't verify: re-check the artifacts against the target
  // version (catches a stale dist/ from a previous release as well as the cwd drift above).
  if (!dryRun && !verifyArtifacts(v)) {
    bad(`aborting ${store} submission — dist/ artifacts don't verify for v${v} (run \`build\` first).`);
    process.exit(1);
  }
  const candidate = dryRun ? null : { store, version: v, sha: sourceCommit(), build: buildFingerprint() };
  if (await checkListingUrls()) {
    bad(`aborting ${store} ${dryRun ? "dry-run" : "submission"} before upload — listing URLs must answer 200.`);
    process.exit(1);
  }
  const releaseNotes = dryRun ? "" : git(["show", `${candidate.sha}:_locales/en/release_notes.txt`]);
  const approvalNotes =
    "Build with Node 22, npm 10 and Python 3.11. Run npm ci && npm run setup:python && npm run build:firefox. " +
    "No private configuration is needed. Source in source-code.zip " +
    "(pre-minification). The onnxruntime eval() is in the WASM-unused fallback path and is never executed.";
  if (candidate && (candidate.build !== buildFingerprint() || candidate.sha !== git(["rev-parse", "HEAD"]))) {
    throw new Error("Release changed during listing checks. Verify the packages again.");
  }
  // web-ext signs a directory and writes a local receipt into it. Isolate that
  // directory so a concurrent Firefox build cannot change what AMO receives.
  let sourceDir;
  if (candidate && store === "firefox") {
    sourceDir = mkdtempSync(join(DIST, "firefox-signing-"));
    cpSync(join(repoRoot, ".output/firefox-mv2"), sourceDir, { recursive: true });
    const archive = join(DIST, "saypi.firefox.xpi");
    const bytes = execFileSync("unzip", ["-p", archive], { maxBuffer: 96 * 1024 * 1024 });
    if (!bytes.equals(bundleBytes(sourceDir, zipEntries(archive)))) {
      throw new Error("Firefox upload changed during listing checks.");
    }
  }
  let accepted;
  try {
    loadPublishEnv();
    const result = await submitToStore(store, {
      env: process.env,
      dryRun,
      log,
      notes: `Automated release of v${v}.`,
      releaseNotes,
      approvalNotes,
      ...(sourceDir ? { sourceDir } : {}),
      onAccepted: state => { accepted = state; },
    });
    ok(result);
  } catch (e) {
    bad(`${store} submission failed: ${e.message}`);
    process.exit(1);
  }
  if (candidate) {
    if (!accepted) throw new Error(`Check ${store} before retrying. No confirmed public review submission.`);
    try {
      if (candidate.build !== buildFingerprint()) throw new Error("Packages changed during submission.");
      writeFileSync(receiptPath(store), JSON.stringify({ ...candidate, state: accepted }) + "\n", { flag: "wx" });
    } catch (error) {
      throw new Error(`${store} accepted the submission but recording it failed. Do not resubmit. ${error.message}`);
    }
  }
}

// ── Entry ───────────────────────────────────────────────────────────────────────

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const flags = {
    yes: argv.includes("--yes"),
    save: argv.includes("--save"),
    dryRun: argv.includes("--dry-run"),
    ghRelease: !argv.includes("--no-gh-release"),
    store: argv[1] && !argv[1].startsWith("-") ? argv[1] : null,
    version: (() => {
      const i = argv.indexOf("--version");
      if (i >= 0 && argv[i + 1]) return argv[i + 1].replace(/^v/, "");
      // positional version for bump/tag/finalize
      const pos = argv[1];
      if (pos && /^v?\d+\.\d+\.\d+$/.test(pos)) return pos.replace(/^v/, "");
      return null;
    })(),
  };

  switch (command) {
    case "preflight":
      return cmdPreflight();
    case "plan":
    case "dry-run":
      return cmdPlan(flags);
    case "packet":
      return cmdPacket(flags);
    case "bump":
      return cmdBump(flags);
    case "compile":
      return cmdCompile(flags.store);
    case "build":
      return cmdBuild(flags);
    case "verify":
      return cmdVerify(flags);
    case "tag":
      return cmdTag(flags);
    case "finalize":
      return cmdFinalize(flags);
    case "submit":
      return cmdSubmit(flags);
    default:
      log(`Usage: node scripts/release.mjs <preflight|plan|packet|bump|build|verify|tag|finalize|submit> [--save] [--version X] [--dry-run] [--yes]`);
      log(`       submit <chrome|edge|firefox> [--dry-run | --yes]   # ⛔ founder-approved API submission (#412)`);
      log(`Via npm, put flags after \`--\` or npm drops them, e.g. \`npm run release:submit -- chrome --dry-run\`.`);
      process.exit(command ? 1 : 0);
  }
}

main().catch((e) => {
  bad(e?.message || String(e));
  process.exit(1);
});
