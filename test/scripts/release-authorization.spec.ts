import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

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
    for (const folder of ["scripts", "dist", "_locales/en"]) mkdirSync(join(cwd, folder), { recursive: true });
    for (const file of ["release.mjs", "release-lib.mjs", "release-publish.mjs"]) {
      copyFileSync(join("scripts", file), join(cwd, "scripts", file));
    }
    writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$2" in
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
    git("add", ".");
    git("commit", "-qm", "Release");
    const sha = git("rev-parse", "HEAD");
    git("clone", "--bare", "-q", ".", "../origin.git");
    git("remote", "add", "origin", "../origin.git");
    git("fetch", "-q", "origin");
    git("archive", "--format=zip", "-o", "source-code.zip", sha);
    writeFileSync(notes, "Different notes");
    git("commit", "-qam", "Version bump to v1.2.3");
    git("tag", "unrelated");
    const hash = createHash("sha256");
    for (const name of ["dist/saypi.chrome.zip", "dist/saypi.edge.zip", "dist/saypi.firefox.xpi", "source-code.zip"]) {
      if (name.startsWith("dist")) writeFileSync(join(cwd, name), "fixture");
      hash.update(createHash("sha256").update(readFileSync(join(cwd, name))).digest());
    }
    const build = hash.digest("hex");
    const receipt = (store: string) => writeFileSync(join(cwd, "dist/submission-" + store + ".json"),
      JSON.stringify({ store, sha, version: "1.2.3", state: "IN_REVIEW", build }));
    receipt("chrome");
    receipt("edge");
    expect(run("tag", "--yes").status).not.toBe(0);
    expect(git("tag", "-l", "v1.2.3")).toBe("");
    receipt("firefox");
    expect(run("tag").status).toBe(2);
    expect(run("tag", "--yes").status).toBe(0);
    expect(git("rev-parse", "refs/tags/v1.2.3")).toBe(sha);
    expect(run("finalize", "--yes").status).not.toBe(0); // GitHub failure must be visible
    expect(git("ls-remote", "--refs", "origin").split("\n").sort()).toEqual([
      sha + "\trefs/heads/main", sha + "\trefs/tags/v1.2.3",
    ]);
    expect(readFileSync(join(dir, "notes"), "utf8").trim()).toBe("Reviewed notes");
    writeFileSync(join(dir, "published.json"), JSON.stringify({
      tagName: "v1.2.3", body: "Reviewed notes", isDraft: false, isPrerelease: false,
    }));
    expect(run("finalize", "--yes").status).toBe(0);
    writeFileSync(join(cwd, "dist/saypi.edge.zip"), "changed");
    expect(run("finalize", "--yes").status).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
