# e2e-firefox — advisory Firefox MV2 lane

Began as the first slice of the **Firefox coverage decision** (#527) — see
[doc/specs/2026-07-07-firefox-coverage-decision.md](../doc/specs/2026-07-07-firefox-coverage-decision.md)
for the full evaluation (MV2 smoke lane vs MV3 migration) and why this lane
exists. It is deliberately **separate from `e2e/`** (the Chromium Layer-3
harness): Playwright cannot load Firefox extensions, so this lane uses
**selenium-webdriver 4 + geckodriver** instead, and keeps its own tiny,
dependency-free harness rather than sharing the Playwright one.

## What it proves (and doesn't)

`smoke.mjs` is one assertion chain: the exact `.output/firefox-mv2-dev` artifact
(same MV2 shape we ship to AMO, built in development mode like the Chromium
harness's static dev build) **temporary-installs into a real headless Firefox**,
the background starts, the universal dictation content script
(`entrypoints/saypi-universal.content.ts`, matches `http://*/*`) injects into a
plain-HTTP localhost fixture page, and a focused text field gets a visible
`.saypi-dictation-button`. The smoke also blurs and immediately refocuses the
field, then verifies visibility after the delayed blur handler has run (#622).

On a fresh install the welcome tab can move in front of the fixture while
Selenium still targets the fixture and Firefox still reports its input as
`activeElement`. Focusing that input again has no effect in a background tab.
The smoke brings the original tab forward and checks visibility, document
focus and the active field before it accepts the microphone button (#683).
The rapid refocus check observes the result directly, without recovery.

- It verifies that page-generated events leave the microphone idle, then clicks the button through WebDriver with Firefox's fake microphone enabled
  (`media.navigator.streams.fake`) and asserts the **in-page VAD starts and keeps
  running** for a few seconds (#655). Firefox has no offscreen document, so this
  is the only automated check that onnxruntime-web's WASM + `.mjs` glue, the
  Silero model and the audio processor load in a Gecko content script. It caught
  two vad-web 0.0.31 regressions before they shipped.
- Manifest rejection, bundle-load errors, content-script injection breakage on
  Gecko, decoration regressions and in-page VAD startup failures all fail the smoke.
- **Not covered (yet):** decoration on Pi, and speech detection → STT. The fake mic plays a tone, not speech, so
  the VAD starting is as far as this goes.

### Say, Pi voices on Claude

`claude-voice.mjs` serves a Claude chat page with claude.ai's `media-src`, signs
in, writes a reply and follows its speech into the extension's background page.
It checks that:

- the page's own `<audio>` is blocked, so the test page is as strict as Claude
- the reply starts playing with no click, while it is still arriving, and plays
  to its end
- the background page refuses audio that isn't ours
- leaving the page or closing the tab stops the sound and closes the connection
- the page itself knows when it is speaking: through a voice change mid-reply,
  after another tab takes the player over and closes, and after going back to
  the page (a call pauses the microphone on that knowledge)
- no notice says that voices are unavailable

Firefox is pointed at a proxy (`mocks.mjs`) that sends claude.ai, api.saypi.ai and
www.saypi.ai to a local HTTPS mock and refuses every other host.

### Listen

`listen.mjs` selects text on a page that forbids media and chooses **Listen with
Say, Pi** from the real context menu. It checks that:

- the menu item is there after the background page has started again without an
  install, as it does when Firefox restarts. Firefox forgets the items of a
  persistent background page. A temporary add-on doesn't survive a restart, so the
  test disables the add-on and enables it again
- the selection is read aloud, in the everyday voice
- Pause and Play work while the page has a modal dialog open, without paying twice
- leaving the page stops the sound and closes the connection

### Running the two voice checks

The machine needs no sound card. Without one Gecko gives up partway through, so
the test mutes the player just after `play()` has been allowed. Set
`SAYPI_E2E_AUDIBLE=1` to hear it.

## Run it locally

```bash
npm run e2e:build:firefox   # wxt build -b firefox --mv2 -m development → .output/firefox-mv2-dev
npm run test:e2e:firefox    # node e2e-firefox/smoke.mjs
npm run test:e2e:firefox:voice   # node e2e-firefox/claude-voice.mjs
npm run test:e2e:firefox:listen  # node e2e-firefox/listen.mjs
```

Needs a Firefox install (set `FIREFOX_BIN=/path/to/firefox` to pick a specific
binary; otherwise Selenium finds the system one). **geckodriver needs no manual
install**: Selenium Manager (bundled with `selenium-webdriver`) downloads a
matching driver on first run, or an existing one on `PATH` is used.

On failure the script writes `e2e-firefox/artifacts/` (page HTML, screenshot,
last decoration-probe state) — CI uploads that directory as a failure artifact.

## CI status: ADVISORY

The [`e2e-firefox` workflow](../.github/workflows/e2e-firefox.yaml) runs on
every PR and push to `main` but is **not a required status check** — a red run
is a signal, not a merge block. Promotion to required follows the same bar the
Chromium `e2e` job cleared (2026-06-20): five consecutive first-attempt-green
runs on distinct, non-docs-only PRs.

## Notes / gotchas

- **Temporary add-on install is by PATH, not by upload.** The smoke sends
  geckodriver's `install addon` command with `path` = the unpacked build dir
  (the about:debugging "Load Temporary Add-on" mechanism), **not**
  `driver.installAddon(dir, true)`. The latter base64-zips the directory and
  geckodriver stages it as a temp XPI that does not reliably survive for later
  loads: on Firefox 140 ESR the background loads but every content-script
  injection then fails with `NS_ERROR_FILE_ACCESS_DENIED` ("Unable to load
  script: moz-extension://…/saypi-universal.js") — the first CI run caught
  exactly this. Path-based install works on 140 ESR and 152; it needs no
  signing (`xpinstall.signatures.required=false` is still set defensively) and
  requires geckodriver + Firefox on the same host as the script (true locally
  and on CI).
- **Diagnosability:** `devtools.console.stdout.content=true` plus geckodriver
  stdio inheritance stream the extension's console (background + content
  script) into the smoke's own output — a content-script crash shows up in the
  CI log instead of an opaque "button never appeared".
- **Hermetic-ish:** Firefox has no `--host-resolver-rules`; the
  `network.dns.localDomains` pref resolves the bundle's real hostnames
  (`api.saypi.ai`, …) to loopback so nothing leaves the machine and fail-soft
  bootstrap (#292) is exercised on Firefox too. Unlike the Chromium harness
  there is no `MAP * ~NOTFOUND` fail-closed sinkhole — an unlisted host would
  resolve normally, which is acceptable for an advisory smoke but should be
  revisited when the mock-Pi slice lands.
- The build script (`scripts/e2e-firefox-build.mjs`) mirrors
  `scripts/e2e-build.mjs`, including the never-bare-`wxt build` rule (a bare
  build loads `.env.production`) and a manifest guard adapted for MV2
  (`content_security_policy` is a plain string in MV2).
