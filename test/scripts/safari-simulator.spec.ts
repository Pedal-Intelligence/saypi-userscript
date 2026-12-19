import { spawnSync } from "node:child_process";
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

// Run the actual CLI on Linux and macOS with only Apple's subprocesses replaced.
// Keep the fake out of the packager: no test switch can bypass its checks.
const fakeXcode = String.raw`
import plistlib, runpy, shutil, subprocess
from pathlib import Path
targets = {}
def xcode(command, **kwargs):
    args = list(map(str, command))
    Path("invoked").touch()
    assert "VITE_UNTRUSTED" not in kwargs["env"]
    if "safari-web-extension-packager" in args:
        assert {"--ios-only", "--no-open", "--no-prompt", "--copy-resources"} <= set(args)
        assert Path(args[2]).joinpath("manifest.json").is_file()
        host = Path(kwargs["cwd"]) / "Say, Pi/Say, Pi"
        (host/"Base.lproj").mkdir(parents=True)
        (host/"ViewController.swift").write_text("Apple starter screen")
        (host/"Base.lproj/Main.storyboard").write_text("webView")
    elif "xcodeproj" in args:
        if args[2:4] == ["group", "remove"]:
            assert args[-2:] == ["/Say, Pi/Resources", "--force"]
            Path("removed-starter-resources").touch()
        if "--target" in args:
            targets.setdefault(args[args.index("--target")+1], {})[args[-2]] = args[-1]
    else:
        assert Path(args[0]).name == "xcodebuild"
        host = Path(kwargs["cwd"]) / "Say, Pi/Say, Pi"
        if Path("check-guide").exists():
            controller = (host/"ViewController.swift").read_text()
            assert "https://pi.ai/talk" in controller, "Missing Pi shortcut in the packaged app"
            assert "SFSafariSettings.openExtensionsSettings" in controller
            assert "SFSafariExtensionManager.stateOfExtension" in controller
            assert "Manage Extensions" in controller
            assert "welcome" in controller, "First-time users must get through Pi's welcome before calling"
            assert controller == Path("ios/ViewController.swift").read_text()
            assert "ai.saypi.ios.safari" in controller
            storyboard = (host/"Base.lproj/Main.storyboard").read_text()
            assert storyboard == Path("ios/Main.storyboard").read_text()
            assert 'customClass="ViewController"' in storyboard and "webView" not in storyboard
            assert Path("removed-starter-resources").exists()
        assert args[args.index("-sdk")+1] == "iphonesimulator"
        assert args[args.index("-destination")+1] == "generic/platform=iOS Simulator"
        assert {"CODE_SIGNING_ALLOWED=NO", "CODE_SIGNING_REQUIRED=NO", "CODE_SIGN_IDENTITY=",
                "AD_HOC_CODE_SIGNING_ALLOWED=NO", "-disableAutomaticPackageResolution", "-skipPackageUpdates"} <= set(args)
        app = Path(args[args.index("-derivedDataPath")+1]) / "Build/Products/Debug-iphonesimulator/Say, Pi.app"
        ext = app / "PlugIns/Say, Pi Extension.appex"
        shutil.copytree(".output/safari-mv3", ext)
        for bundle in (app, ext):
            settings = targets[bundle.stem]
            info = dict(CFBundleIdentifier=settings["PRODUCT_BUNDLE_IDENTIFIER"],
                        CFBundleVersion=settings["CURRENT_PROJECT_VERSION"],
                        CFBundleShortVersionString=settings["MARKETING_VERSION"],
                        MinimumOSVersion=settings["IPHONEOS_DEPLOYMENT_TARGET"],
                        CFBundleSupportedPlatforms=["iPhoneSimulator"])
            if bundle == ext:
                info["NSExtension"] = dict(NSExtensionPointIdentifier="com.apple.Safari.web-extension")
                if Path("bad-id").exists(): info["CFBundleIdentifier"] = "invalid"
            (bundle/"Info.plist").write_bytes(plistlib.dumps(info))
        for name in ("Say, Pi Extension", "Say, Pi Extension.debug.dylib", "__preview.dylib"):
            (ext/name).write_bytes(b"native")
        if Path("extra-js").exists(): (ext/"content-scripts/unstaged.js").write_bytes(b"extra")
        if Path("rewrite").exists(): (ext/"icon.png").write_bytes(b"rewritten")
        if Path("signed").exists(): (app/"_CodeSignature").mkdir()
        if Path("starter").exists():
            (app/"Base.lproj").mkdir()
            (app/"Base.lproj/Main.html").write_text("Apple starter screen")
    return subprocess.CompletedProcess(args, 0)
subprocess.run = xcode
runpy.run_path("scripts/safari-simulator.py", run_name="__main__")
`;

const pi = "https://pi.ai/*";
const requiredFiles = ["background.js", "settings.html", "content-scripts/saypi.css", "silero_vad_v6.onnx",
  "vad.worklet.bundle.min.js", "ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.mjs"];
const manifest = {
  manifest_version: 3, version: "1.18.5", permissions: ["storage", "cookies", "tabs", "alarms"],
  options_ui: { page: "settings.html" },
  background: { service_worker: "background.js" },
  host_permissions: ["https://www.saypi.ai/*", "https://api.saypi.ai/*"],
  content_scripts: [{ matches: [pi], js: ["content-scripts/saypi.js"], css: ["content-scripts/saypi.css"] }],
  web_accessible_resources: [{ matches: [pi], resources: [
    "icon.png", "silero_vad*.onnx", "*.wasm", "*.mjs", "*.js", "ort-wasm*", "vad.worklet*.js",
  ] }],
};
const production = 'const env={BROWSER:"safari",DEV:!1,MODE:"production",PROD:!0,SAFARI:!0,' +
  'VITE_API_SERVER_URL:"https://api.saypi.ai",VITE_APP_SERVER_URL:"https://app.saypi.ai",' +
  'VITE_AUTH_SERVER_URL:"https://www.saypi.ai"};';

let cwd: string, resources: string, output: string;
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "saypi-safari-")));
  output = join(cwd, "Simulator output");
  resources = join(cwd, ".output/safari-mv3");
  mkdirSync(join(cwd, "scripts"));
  copyFileSync("scripts/safari-simulator.py", join(cwd, "scripts/safari-simulator.py"));
  cpSync("ios", join(cwd, "ios"), { recursive: true });
  mkdirSync(join(resources, "content-scripts"), { recursive: true });
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: manifest.version }));
  writeFileSync(join(resources, "manifest.json"), JSON.stringify(manifest));
  for (const file of requiredFiles) writeFileSync(join(resources, file), "present");
  writeFileSync(join(resources, "icon.png"), "original");
  writeFileSync(join(resources, "content-scripts/saypi.js"), production);
});

afterEach(() => rmSync(cwd, { force: true, recursive: true }));

function run(destination = output, build = "42") {
  return spawnSync("python3", ["-B", "-c", fakeXcode, "--build-number", build, "--output", destination], {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: cwd, VITE_UNTRUSTED: "ignored" },
  });
}

function expectRefused(result = run()) {
  expect(result.status, result.stderr).not.toBe(0);
  expect(existsSync(join(cwd, "invoked"))).toBe(false);
  expect(existsSync(join(output, "verified.json"))).toBe(false);
}

it("replaces Apple's placeholder with the Safari setup guide and Pi shortcut before compiling", () => {
  writeFileSync(join(cwd, "check-guide"), "");
  const result = run();
  expect(result.status, result.stderr).toBe(0);
});

it("refuses a package that still contains the starter screen", () => {
  writeFileSync(join(cwd, "starter"), "");
  const result = run();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Unexpected Safari starter screen");
  expect(existsSync(output)).toBe(false);
});

it.each([false, true])("wraps only Pi with both original IDs and unsigned simulator metadata (explicit Pi permission %s)", extra => {
  if (extra) writeFileSync(join(resources, "manifest.json"),
    JSON.stringify({ ...manifest, host_permissions: [...manifest.host_permissions, pi] }));
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(readFileSync(join(output, "verified.json"), "utf8"));
  expect(report.app).toBe(join(output, "Say, Pi.app"));
  expect(existsSync(join(report.app, "PlugIns/Say, Pi Extension.appex/manifest.json"))).toBe(true);
  expect(report.byte_identical_resources).toBe(3 + requiredFiles.length);
  expect(report.targets).toMatchObject(["ai.saypi.ios", "ai.saypi.ios.safari"].map(CFBundleIdentifier => ({
    CFBundleIdentifier, CFBundleVersion: "42", CFBundleShortVersionString: "1.18.5",
    CFBundleSupportedPlatforms: ["iPhoneSimulator"], MinimumOSVersion: "17.6",
  })));
});

it.each([
  { version: "1.18.4" }, { manifest_version: 2 },
  { options_ui: undefined }, { options_ui: { ...manifest.options_ui, open_in_tab: true } },
  { background: undefined }, { background: { ...manifest.background, type: "module" } },
  { permissions: [] }, { permissions: [...manifest.permissions, "activeTab"] }, { optional_host_permissions: ["<all_urls>"] },
  { host_permissions: [...manifest.host_permissions, "https://claude.ai/*"] },
  { host_permissions: ["https://api.saypi.ai/*"] },
  { content_scripts: [{ ...manifest.content_scripts[0], all_frames: true }] },
  { content_scripts: [{ ...manifest.content_scripts[0], css: [] }] },
  { web_accessible_resources: [{ matches: [pi], resources: ["icon.png"] }] },
  { content_scripts: [] }, { content_scripts: [...manifest.content_scripts, { matches: ["<all_urls>"] }] },
  { content_scripts: [{ ...manifest.content_scripts[0], matches: [pi, "https://chatgpt.com/*"] }] },
  { web_accessible_resources: [{ matches: ["<all_urls>"], resources: ["icon.png"] }] },
  { web_accessible_resources: [{ matches: [pi], extension_ids: ["*"], resources: ["icon.png"] }] },
  { externally_connectable: { matches: ["<all_urls>"] } },
])("rejects unexpected manifest access or stale version %j before Xcode", fields => {
  writeFileSync(join(resources, "manifest.json"), JSON.stringify({ ...manifest, ...fields }));
  expectRefused();
});

it.each(requiredFiles)("requires %s before invoking Xcode", file => {
  rmSync(join(resources, file));
  expectRefused();
});

it.each(["private.p8", "certificate.cer", "fixture.txt"])("rejects unsafe resource %s", name => {
  writeFileSync(join(resources, name), "http://localhost:3000");
  expectRefused();
});

it.each(["http://127.0.0.1:8080/", "http://localhost/", "https://[::1]/", "https://mock.saypi.ai/",
  "saypi:dev-feed-speech", "GA_API_SECRET", "DEV:!0", '"DEV": true', 'MODE:"development"',
  "PROD:!1", 'VITE_API_SERVER_URL:"https://staging.saypi.ai"', 'VITE_AUTH_SERVER_URL:"https://www.saypi.ai.example"'])(
  "rejects a development or private marker in any chunk (%s)", marker => {
    writeFileSync(join(resources, "other.js"), marker);
    expectRefused();
  });

it("requires a production build even without development markers", () => {
  writeFileSync(join(resources, "content-scripts/saypi.js"), "");
  expectRefused();
});

it("refuses symlinks in packaged resources", () => {
  symlinkSync(join(resources, "icon.png"), join(resources, "alias.png"));
  expectRefused();
});

it("refuses a symlink in the destination path", () => {
  const alias = join(cwd, "alias");
  symlinkSync(cwd, alias, "dir");
  expectRefused(run(join(alias, "new-output")));
});

it("does not overwrite an existing destination or accept unsafe arguments", () => {
  expectRefused(run("relative"));
  expectRefused(run(output, "release"));
  mkdirSync(output);
  expectRefused();
  expect(existsSync(output)).toBe(true);
});

it.each(["rewrite", "bad-id", "signed", "extra-js"])("withholds the output on failed verification (%s)", fault => {
  writeFileSync(join(cwd, fault), "");
  expect(run().status).not.toBe(0);
  expect(existsSync(join(cwd, "invoked"))).toBe(true);
  expect(existsSync(output)).toBe(false);
});
