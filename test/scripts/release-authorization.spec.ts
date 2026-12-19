import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// Beta delivery happens outside the web-store CLI. Keep its grant and audience
// in one place so the agent guides and both release paths cannot drift apart.
it("links each beta entry point to the standing grant and the private audience", () => {
  const read = (file: string) => readFileSync(file, "utf8");
  const grant = read("AGENTS.md").split("### Private beta delivery\n")[1]?.split("\n### ")[0] ?? "";
  expect(grant).toContain("2026-12-19");
  expect(grant).toContain("Ross Private iPhone Beta");
  expect(grant).toContain("doc/safari-simulator.md#private-testflight-builds");
  expect(read("doc/safari-simulator.md")).toContain("## Private TestFlight builds");
  for (const [file, prefix] of [
    ["CLAUDE.md", ""],
    ["doc/safari-simulator.md", "../"],
    ["doc/release/README.md", "../../"],
    ["doc/release/delegation-criteria.md", "../../"],
  ]) {
    expect(read(file), file).toContain(`](${prefix}AGENTS.md#private-beta-delivery)`);
  }
});

// Keep this test offline and independent of the developer's repository and credentials.
it("refuses unconfirmed or unverified submissions before loading publishing settings", () => {
  const cwd = mkdtempSync(join(tmpdir(), "saypi-submit-"));
  try {
    const env = { PATH: process.env.PATH, HOME: cwd };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd, env });
    // rev-parse --abbrev-ref HEAD needs a commit, even in an empty checkout.
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "commit", "--allow-empty", "-qm", "Fixture"], { cwd, env });
    mkdirSync(join(cwd, "scripts"));
    for (const script of ["release.mjs", "release-lib.mjs", "release-publish.mjs"]) {
      copyFileSync(join("scripts", script), join(cwd, "scripts", script));
    }
    // A directory in place of the file makes any premature read fail.
    mkdirSync(join(cwd, ".env.publish"));
    const submit = (...flags: string[]) =>
      spawnSync(process.execPath, ["scripts/release.mjs", "submit", "chrome", "--version", "1.2.3", ...flags], {
        cwd, env, encoding: "utf8",
      });

    const unconfirmed = submit();
    expect(unconfirmed.stdout).toContain("requires founder approval");
    expect(unconfirmed.status).toBe(2);

    const unverified = submit("--yes");
    expect(unverified.stdout).toContain("aborting chrome submission");
    expect(unverified.status).toBe(1);

    mkdirSync(join(cwd, "dist"));
    writeFileSync(join(cwd, "dist/submission-chrome.json"), "{}");
    const duplicate = submit("--yes");
    expect(duplicate.status).not.toBe(0);
    expect(duplicate.stdout).toContain("existing chrome receipt");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// Use a private local remote and a fake gh. Real store submissions and GitHub are never contacted.
it("holds partial submissions, pins the submitted revision and publishes only its tag and notes", () => {
  const dir = mkdtempSync(join(tmpdir(), "saypi-closeout-"));
  const cwd = join(dir, "client");
  const env = { PATH: dir + ":" + process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const run = (cmd: string, ...args: string[]) =>
    spawnSync(process.execPath, ["scripts/release.mjs", cmd, "1.2.3", ...args], { cwd, env, encoding: "utf8" });
  try {
    mkdirSync(cwd);
    for (const folder of ["scripts", "dist", "_locales/en", "doc/release", ".output/firefox-mv2", "chrome"]) {
      mkdirSync(join(cwd, folder), { recursive: true });
    }
    for (const file of ["release.mjs", "release-lib.mjs"]) {
      copyFileSync(join("scripts", file), join(cwd, "scripts", file));
    }
    writeFileSync(join(cwd, "doc/release/stores.json"), '{"listingUrls":{"test":"https://listing.invalid/"}}');
    writeFileSync(join(cwd, "scripts/release-publish.mjs"), `
      import assert from "node:assert/strict";
      import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
      import { basename, dirname, join, resolve } from "node:path";
      const bundle = ".output/firefox-mv2/bundle.js";
      globalThis.fetch = async () => {
        if (process.env.CHANGE_FIREFOX) writeFileSync(bundle, "changed during probe");
        return { status: 200 };
      };
      export function submitToStore(store, { sourceDir, releaseNotes, onAccepted }) {
        appendFileSync("../uploads", store + " ");
        assert.equal(releaseNotes, "Reviewed notes");
        if (store === "firefox") {
          assert.equal(dirname(sourceDir), resolve("dist"));
          assert.ok(basename(sourceDir).startsWith("firefox-signing-"));
          const original = readFileSync(bundle, "utf8");
          writeFileSync(bundle, "changed during signing");
          assert.equal(readFileSync(join(sourceDir, "bundle.js"), "utf8"), original);
        }
        onAccepted(store === "chrome" ? "PENDING_REVIEW" : "IN_REVIEW");
      }
    `);
    writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$2" in
  repos/Pedal-Intelligence/saypi-userscript/git/matching-refs/tags/v1.2.3)
    if git --git-dir=../origin.git show-ref --verify --quiet refs/tags/v1.2.3; then
      printf '[{"ref":"refs/tags/v1.2.3","object":{"type":"commit","sha":"%s"}}]' "$(git --git-dir=../origin.git rev-parse refs/tags/v1.2.3)"
    else
      echo '[]'
    fi ;;
  repos/Pedal-Intelligence/saypi-userscript/git/refs)
    test "$3 $4 $5 $6 $7 $8 $9" = "--hostname github.com -X POST -f ref=refs/tags/v1.2.3 -f" || exit 3
    git --git-dir=../origin.git update-ref refs/tags/v1.2.3 "$(echo "\${10}" | sed 's/^sha=//')" "" ;;
  create) cat > ../notes; exit 1 ;;
  view) cat ../published.json ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(cwd, "package.json"), '{"version":"1.2.3"}');
    const notes = join(cwd, "_locales/en/release_notes.txt");
    writeFileSync(notes, "Reviewed notes");
    writeFileSync(join(cwd, "package-lock.json"), "{}");
    const urls = "https://app.saypi.ai https://www.saypi.ai https://api.saypi.ai";
    for (const folder of ["chrome", ".output/firefox-mv2"]) {
      writeFileSync(join(cwd, folder, "bundle.js"), urls);
      writeFileSync(join(cwd, folder, "manifest.json"), JSON.stringify(folder === "chrome"
        ? { version: "1.2.3", manifest_version: 3 }
        : { version: "1.2.3", manifest_version: 2, browser_specific_settings: { gecko: { id: "gecko@saypi.ai" } } }));
    }
    git("add", ".");
    git("commit", "-qm", "Release");
    const sha = git("rev-parse", "HEAD");
    git("clone", "--bare", "-q", ".", "../origin.git");
    git("remote", "add", "origin", "../origin.git");
    git("fetch", "-q", "origin");
    git("clone", "--bare", "-q", ".", "../other.git");
    git("remote", "set-url", "--push", "origin", "../other.git");
    git("archive", "--format=zip", "-o", "source-code.zip", sha);
    git("archive", "--format=zip", "-o", "dist/saypi.chrome.zip", sha + ":chrome");
    copyFileSync(join(cwd, "dist/saypi.chrome.zip"), join(cwd, "dist/saypi.edge.zip"));
    git("archive", "--format=zip", "-o", "dist/saypi.firefox.xpi", sha + ":.output/firefox-mv2");
    const submit = (store: string, changeFirefox = false) => spawnSync(process.execPath,
      ["scripts/release.mjs", "submit", store, "--version", "1.2.3", "--yes"],
      { cwd, env: { ...env, CHANGE_FIREFOX: changeFirefox ? "1" : "" }, encoding: "utf8" });
    for (const store of ["chrome", "edge"]) {
      const result = submit(store);
      expect(result.status, result.stdout).toBe(0);
    }
    expect(submit("chrome").stdout).toContain("existing chrome receipt");
    expect(run("tag", "--yes").status).not.toBe(0);
    expect(git("tag", "-l", "v1.2.3")).toBe("");
    const changed = submit("firefox", true);
    expect(changed.status).not.toBe(0);
    expect(changed.stdout).toContain("Firefox upload changed during listing checks");
    expect(readFileSync(join(dir, "uploads"), "utf8")).toBe("chrome edge ");
    writeFileSync(join(cwd, ".output/firefox-mv2/bundle.js"), urls);
    const retry = submit("firefox");
    expect(retry.status, retry.stdout).toBe(0);
    expect(readFileSync(join(dir, "uploads"), "utf8")).toBe("chrome edge firefox ");

    writeFileSync(notes, "Different notes");
    git("commit", "-qam", "Version bump to v1.2.3");
    git("tag", "unrelated");
    expect(run("tag").status).toBe(2);
    expect(run("tag", "--yes").status).toBe(0);
    expect(git("rev-parse", "refs/tags/v1.2.3")).toBe(sha);
    expect(run("finalize", "--yes", "--no-gh-release").status).not.toBe(0);
    expect(run("finalize", "--yes").status).not.toBe(0); // GitHub failure must be visible
    expect(git("ls-remote", "--refs", "../other.git")).toBe(sha + "\trefs/heads/main");
    expect(git("ls-remote", "--refs", "origin").split("\n").sort()).toEqual([
      sha + "\trefs/heads/main", sha + "\trefs/tags/v1.2.3",
    ]);
    expect(readFileSync(join(dir, "notes"), "utf8").trim()).toBe("Reviewed notes");
    writeFileSync(join(dir, "published.json"), JSON.stringify({
      tagName: "v1.2.3", body: "Reviewed notes", isDraft: false, isPrerelease: false,
    }));
    expect(run("finalize", "--yes").status).toBe(0);
    git("--git-dir=../origin.git", "update-ref", "refs/tags/v1.2.3", git("--git-dir=../origin.git", "rev-parse", "HEAD^{tree}"));
    expect(run("finalize", "--yes").stdout).toContain("Conflicting remote tag");
    git("--git-dir=../origin.git", "update-ref", "refs/tags/v1.2.3", sha);
    writeFileSync(join(cwd, "dist/saypi.edge.zip"), "changed");
    expect(run("finalize", "--yes").status).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
