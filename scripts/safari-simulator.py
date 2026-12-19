#!/usr/bin/env python3
"""Wrap a production, Pi-only Safari build for iOS Simulator. Never sign or install."""
import argparse
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RESOURCES = ROOT / ".output" / "safari-mv3"
APP, EXTENSION = "Say, Pi", "Say, Pi Extension"
IDENTIFIERS = {APP: "ai.saypi.ios", EXTENSION: "ai.saypi.ios.safari"}
MIN_IOS = "17.6"
PI = "https://pi.ai/*"
HOSTS = {"https://api.saypi.ai/*", "https://www.saypi.ai/*"}
CONTENT, STYLE = "content-scripts/saypi.js", "content-scripts/saypi.css"
VAD_FILES = {"silero_vad_v6.onnx", "vad.worklet.bundle.min.js", "ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.mjs"}
VAD_PATTERNS = {"silero_vad*.onnx", "vad.worklet*.js", "*.wasm", "*.mjs", "*.js", "ort-wasm*"}
TEXT = {".js", ".mjs", ".html", ".json", ".css", ".svg", ".txt"}
ALLOWED = TEXT | {".mp3", ".png", ".wav", ".ttf", ".wasm", ".onnx", ".jpg"}
SERVERS = {b"API": b"https://api.saypi.ai", b"AUTH": b"https://www.saypi.ai", b"APP": b"https://app.saypi.ai"}
ENDPOINT = re.compile(rb'\b(?:VITE_)?(API|APP|AUTH)_SERVER_URL["\x27]?\s*:\s*["\x27]([^"\x27]*)')

# A bare "localhost" occurs in the production fetch helper. Reject URLs, not
# that string comparison. Never print the contents of a rejected resource.
UNSAFE = re.compile(
    rb'//(?:[\w.-]*localhost\b|127\.|0\.0\.0\.0|\[::1\]|[\w.-]*\bmock[\w.-]*)'
    rb'|\bDEV["\x27]?\s*:\s*(?:true|!0)|\bPROD["\x27]?\s*:\s*(?:false|!1)'
    rb'|\bMODE["\x27]?\s*:\s*["\x27]development'
    rb'|saypi:dev-|__SAYPI_DEV_|__saypiOffscreenTestHooks|VAD_USE_SYNTHETIC_AUDIO'
    rb'|test-csp-bypass\.html|api_secret=|google-analytics\.com|GA_API_SECRET|GA_MEASUREMENT_ID|GA_ENDPOINT',
    re.I,
)


def check_manifest(manifest):
    version = manifest["version"]
    if (manifest["manifest_version"] != 3 or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version)
            or version != json.loads((ROOT / "package.json").read_bytes())["version"]):
        raise ValueError("Expected a current MV3 build matching package.json")
    if manifest.get("background") != {"service_worker": "background.js"}:
        raise ValueError("Expected Safari's classic background.js worker")
    if manifest.get("options_ui") != {"page": "settings.html"}:
        raise ValueError("Expected the Safari settings page")
    scripts = manifest["content_scripts"]
    exposed = manifest["web_accessible_resources"]
    if (len(scripts) != 1 or scripts[0]["matches"] != [PI] or scripts[0]["js"] != [CONTENT]
            or scripts[0].get("css") != [STYLE] or scripts[0].get("all_frames")
            or scripts[0].get("match_about_blank") or scripts[0].get("match_origin_as_fallback")
            or not exposed or any(item["matches"] != [PI] or "extension_ids" in item for item in exposed)):
        raise ValueError("Only Pi may receive the content script or access its resources")
    if not VAD_PATTERNS <= {pattern for item in exposed for pattern in item["resources"]}:
        raise ValueError("Missing web-accessible voice detection resources")
    if (set(manifest["host_permissions"]) not in (HOSTS, HOSTS | {PI})
            or set(manifest["permissions"]) != {"storage", "cookies", "tabs", "alarms"}
            or {"externally_connectable", "optional_permissions", "optional_host_permissions"} & manifest.keys()):
        raise ValueError("Unexpected Safari permissions")
    return version


def resource_hashes():
    if RESOURCES.parent.is_symlink() or RESOURCES.is_symlink() or not RESOURCES.is_dir():
        raise ValueError("Expected a local .output/safari-mv3 directory")
    hashes = {}
    for path in RESOURCES.rglob("*"):
        if path.is_symlink() or path.name.startswith("."):
            raise ValueError("Refusing symlinks or private resources")
        if path.is_dir():
            continue
        if not path.is_file() or path.suffix.lower() not in ALLOWED:
            raise ValueError("Unexpected Safari resource type")
        data = path.read_bytes()
        if path.suffix.lower() in TEXT:
            if UNSAFE.search(data) or any(SERVERS[key] != value for key, value in ENDPOINT.findall(data)):
                raise ValueError("Refusing development, local, mock or analytics configuration")
        hashes[path.relative_to(RESOURCES)] = hashlib.sha256(data).digest()

    if not {"background.js", "settings.html", CONTENT, STYLE, *VAD_FILES} <= {str(path) for path in hashes}:
        raise ValueError("Incomplete Safari build: missing worker, settings, content, styles or voice detection files")
    script = (RESOURCES / CONTENT).read_bytes()
    markers = (b'BROWSER:"safari"', b'MODE:"production"', b'PROD:!0', b'DEV:!1')
    if dict(ENDPOINT.findall(script)) != SERVERS or any(marker not in script for marker in markers):
        raise ValueError("Expected WXT's production Safari content script and public endpoints")
    return hashes


def build(work, version, number):
    # Xcode needs its system tools, not the caller's build or publishing environment.
    env = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": os.environ["HOME"],
           "TMPDIR": str(work) + "/", "LANG": "en_US.UTF-8"}

    def run(*command):
        subprocess.run(command, cwd=work, env=env, check=True, stdout=subprocess.DEVNULL)

    project = work / APP / (APP + ".xcodeproj")
    derived = work / "DerivedData"
    run("xcrun", "safari-web-extension-packager", RESOURCES, "--app-name", APP,
        "--project-location", work, "--bundle-identifier", IDENTIFIERS[APP],
        "--ios-only", "--swift", "--no-open", "--no-prompt", "--copy-resources")
    # Replace the packager's WebKit placeholder in the containing app only.
    # The separate extension Resources group carries the verified web build.
    host = project.parent / APP
    for destination in (host / "ViewController.swift", host / "Base.lproj/Main.storyboard"):
        if not destination.is_file() or destination.is_symlink():
            raise ValueError("Unexpected Safari app template")
        shutil.copyfile(ROOT / "ios" / destination.name, destination)
    run("xcrun", "xcodeproj", "group", "remove", "--project", project, f"/{APP}/Resources", "--force")
    # The packager derives the extension ID from the app. Preserve both original
    # identifiers and stop Xcode converting web PNGs to its private CgBI format.
    setting = ("xcrun", "xcodeproj", "setting", "set", "--project", project)
    run(*setting, "IPHONEOS_DEPLOYMENT_TARGET", MIN_IOS)
    for target, bundle_id in IDENTIFIERS.items():
        settings = {"PRODUCT_BUNDLE_IDENTIFIER": bundle_id, "IPHONEOS_DEPLOYMENT_TARGET": MIN_IOS,
                    "MARKETING_VERSION": version, "CURRENT_PROJECT_VERSION": number}
        if target == EXTENSION:
            settings.update(COMPRESS_PNG_FILES="NO", STRIP_PNG_TEXT="NO")
        for key, value in settings.items():
            run(*setting, "--target", target, key, value)

    run("xcodebuild", "-project", project, "-scheme", APP, "-configuration", "Debug",
        "-sdk", "iphonesimulator", "-destination", "generic/platform=iOS Simulator",
        "-derivedDataPath", derived, "-disableAutomaticPackageResolution", "-skipPackageUpdates",
        "CODE_SIGNING_ALLOWED=NO", "CODE_SIGNING_REQUIRED=NO", "CODE_SIGN_IDENTITY=",
        "AD_HOC_CODE_SIGNING_ALLOWED=NO", "COMPILER_INDEX_STORE_ENABLE=NO", "build")
    return derived / "Build/Products/Debug-iphonesimulator" / (APP + ".app")


def verify(app, version, number, hashes):
    if app.is_symlink() or any(path.is_symlink() for path in app.rglob("*")):
        raise ValueError("Unexpected symlink in the simulator app")
    extensions = list((app / "PlugIns").glob("*.appex"))
    if len(extensions) != 1:
        raise ValueError("Expected exactly one embedded extension")
    extension = extensions[0]
    if (app / "Base.lproj/Main.html").exists():
        raise ValueError("Unexpected Safari starter screen")
    targets = []
    for name, path in [(APP, app), (EXTENSION, extension)]:
        info = plistlib.loads((path / "Info.plist").read_bytes())
        expected = {"CFBundleIdentifier": IDENTIFIERS[name], "CFBundleVersion": number,
                    "CFBundleShortVersionString": version, "MinimumOSVersion": MIN_IOS,
                    "CFBundleSupportedPlatforms": ["iPhoneSimulator"]}
        for key, value in expected.items():
            if info.get(key) != value:
                raise ValueError(f"{name} has unexpected {key}")
        if (path / "_CodeSignature").exists() or (path / "embedded.mobileprovision").exists():
            raise ValueError("Unexpected signing or provisioning metadata")
        if name == EXTENSION and info["NSExtension"]["NSExtensionPointIdentifier"] != "com.apple.Safari.web-extension":
            raise ValueError("Unexpected extension type")
        targets.append(expected)
    # Only the native target's own files may appear in addition to the staged web build.
    native = {"Info.plist", EXTENSION, EXTENSION + ".debug.dylib", "__preview.dylib"}
    packaged = {str(path.relative_to(extension)) for path in extension.rglob("*") if path.is_file()}
    if packaged - native != {str(path) for path in hashes}:
        raise ValueError("Safari extension contains extra or missing web resources")
    for relative, digest in hashes.items():
        if hashlib.sha256((extension / relative).read_bytes()).digest() != digest:
            raise ValueError(f"Packaged resource differs from input: {relative}")
    return targets


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-number", required=True, help="Positive integer for both CFBundleVersion values")
    parser.add_argument("--output", required=True, type=Path, help="New absolute directory for app and verified.json")
    args = parser.parse_args()
    output = args.output
    if not re.fullmatch(r"[1-9][0-9]*", args.build_number):
        parser.error("--build-number must be a positive integer")
    if (not output.is_absolute() or output.is_symlink() or output.exists()
            or not output.parent.is_dir() or output.parent.resolve() != output.parent or RESOURCES in output.parents):
        parser.error("--output needs a new absolute path outside the input with an existing, symlink-free parent")
    try:
        hashes = resource_hashes()
        version = check_manifest(json.loads((RESOURCES / "manifest.json").read_bytes()))
        # Keep intermediates out of the checkout. Publish only verified outputs.
        with tempfile.TemporaryDirectory(prefix="saypi-ios-", dir=output.parent) as temp:
            work = Path(temp)
            app = build(work, version, args.build_number)
            targets = verify(app, version, args.build_number, hashes)
            ready = work / "ready"
            ready.mkdir()
            app.rename(ready / app.name)
            report = {"scope": "non-distributable, simulator only", "app": str(output / app.name),
                      "targets": targets, "byte_identical_resources": len(hashes)}
            (ready / "verified.json").write_text(json.dumps(report, indent=2) + "\n")
            ready.rename(output)
    except (OSError, ValueError, KeyError, TypeError, plistlib.InvalidFileException, subprocess.CalledProcessError) as error:
        parser.error(str(error))
    print("App:", output / app.name)
    print("Report:", output / "verified.json")


if __name__ == "__main__":
    main()
