import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
