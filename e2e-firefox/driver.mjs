import { resolve } from "node:path";
import { Builder } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";
import { Command } from "selenium-webdriver/lib/command.js";

/** What `npm run e2e:build:firefox` produces. */
export const buildDir = resolve(import.meta.dirname, "../.output/firefox-mv2-dev");

/** A headless Firefox that can take the unsigned build. `prefs` go into its profile. */
export async function buildDriver(prefs = {}, { acceptInsecureCerts = false, allowSystemAccess = false } = {}) {
  const options = new firefox.Options();
  options.setAcceptInsecureCerts(acceptInsecureCerts);
  options.addArguments("-headless");
  // Temporary add-ons (installAddon(path, /*temporary=*/true)) do not require
  // signing, but keep the pref explicit so a future switch to a packed .xpi
  // doesn't silently start failing on signature checks.
  options.setPreference("xpinstall.signatures.required", false);
  // Echo page/extension console output to Firefox's stdout, and surface that
  // stdout (via geckodriver) in this process's output — without this a
  // content-script crash on CI is an opaque "button never appeared".
  options.setPreference("devtools.console.stdout.content", true);
  for (const [name, value] of Object.entries(prefs)) options.setPreference(name, value);
  if (process.env.FIREFOX_BIN) {
    options.setBinary(process.env.FIREFOX_BIN);
  }
  const service = new firefox.ServiceBuilder().setStdio("inherit");
  if (allowSystemAccess) service.addArguments("--allow-system-access");
  return new Builder()
    .forBrowser("firefox")
    .setFirefoxOptions(options)
    .setFirefoxService(service)
    .build();
}

/**
 * Temporary-install the UNPACKED build directory by filesystem path — the same
 * mechanism as about:debugging's "Load Temporary Add-on".
 *
 * Deliberately NOT `driver.installAddon(dir, true)`: that base64-zips the
 * directory and geckodriver stages the zip as a temp XPI which does not
 * reliably survive for later loads — on Firefox 140 ESR the background loads
 * (read at install time) but every content-script injection then fails with
 * `NS_ERROR_FILE_ACCESS_DENIED` / "Unable to load script:
 * moz-extension://…/content-scripts/saypi-universal.js" (reproduced locally;
 * Firefox 152 happened to tolerate it). Passing `path` instead makes Firefox
 * read the unpacked directory directly, which works on both. Requires
 * geckodriver + Firefox on the same host as this script — true locally and on
 * the CI runner.
 */
export async function installUnpackedAddon(driver, dir) {
  // "install addon" is registered on the driver's command executor by
  // selenium-webdriver/firefox.js (POST /session/:id/moz/addon/install).
  return driver.execute(
    new Command("install addon").setParameter("path", dir).setParameter("temporary", true),
  );
}
