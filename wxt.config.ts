import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "wxt";
import { CHAT_APP_HOSTNAMES } from "./src/chatbots/ChatbotIdentifier";
import type { ConfigEnv, Entrypoint, UserConfig } from "wxt";
import type { InlineConfig as ViteInlineConfig } from "vite";

// Build-identity stamp injected into the bundle as `__SAYPI_BUILD_STAMP__`
// (see src/build-stamp.ts). Lets a loaded build be matched against the current
// commit so a stale dev build is detectable rather than a guess. Computed once
// at config load; falls back gracefully outside a git checkout.
function computeBuildStamp(): { sha: string; branch: string; time: string } {
  const cwd = fileURLToPath(new URL(".", import.meta.url));
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    return {
      sha: git(["rev-parse", "--short", "HEAD"]),
      branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
      time: new Date().toISOString(),
    };
  } catch {
    return { sha: "unknown", branch: "unknown", time: new Date().toISOString() };
  }
}
const BUILD_STAMP = computeBuildStamp();

const applyBuildStampDefine = (config: { define?: Record<string, any> }) => {
  config.define ??= {};
  config.define.__SAYPI_BUILD_STAMP__ = JSON.stringify(BUILD_STAMP);
};

// These constants are used for renaming CommonJS helper files generated during the build.
// Chrome requires safe filenames for extension chunks, and specifically does not allow underscores in chunk names.
// This is because Chrome's extension loader may fail to load chunks with underscores in their filenames.
const COMMONJS_CHUNK_PATTERN = "chunks/chunk-[hash].js";
const COMMONJS_HELPER_REGEX = /^_commonjsHelpers\.([^.]+)\.js(\.map)?$/;
const COMMONJS_HELPER_PREFIX = "chunks/commonjs-";
const TEXT_EXTENSIONS = new Set([".js", ".mjs", ".css", ".html", ".json", ".map"]);
const VAD_WORKLET_BUNDLE = fileURLToPath(
  new URL("./node_modules/@ricky0123/vad-web/dist/vad.worklet.bundle.min.js", import.meta.url),
);
const ICON_SIZES = ["16", "32", "48", "128"] as const;
const ICON_FILE_NAMES = new Map(
  ICON_SIZES.map((size) => [size, `bubble-${size}px.png`]),
);

const EXTRA_ICON_FILES = [
  "bubble-green.svg",
  "bubble-bw.svg",
  "bubble-300px.png",
];

const FLAGS_DIR = fileURLToPath(new URL("./src/icons/flags", import.meta.url));

const replaceAllMappings = (input: string, mappings: Map<string, string>) => {
  let result = input;
  for (const [from, to] of mappings) {
    result = result.split(from).join(to);
  }
  return result;
};

const renameHelperFile = (fileName: string) => {
  const match = COMMONJS_HELPER_REGEX.exec(fileName);
  if (!match) {
    return null;
  }
  const [, hash, mapSuffix] = match;
  const base = `${COMMONJS_HELPER_PREFIX}${hash}.js`;
  return mapSuffix ? `${base}.map` : base;
};

const createCommonjsHelperRenamer = () => {
  const rewriteSet = (values: Set<string>, mappings: Map<string, string>) => {
    return new Set(Array.from(values, (value) => mappings.get(value) ?? value));
  };

  return {
    name: "commonjs-helper-safe-names",
    apply: "build",
    generateBundle(_options: any, bundle: Record<string, any>) {
      const renameMap = new Map<string, string>();

      for (const fileName of Object.keys(bundle)) {
        const renamed = renameHelperFile(fileName);
        if (renamed) {
          renameMap.set(fileName, renamed);
        }
      }

      if (renameMap.size === 0) {
        return;
      }

      for (const [from, to] of renameMap) {
        const entry = bundle[from];
        if (!entry) continue;
        entry.fileName = to;
        bundle[to] = entry;
        delete bundle[from];
      }

      const rewriteArray = (values: string[] | undefined) => {
        if (!Array.isArray(values)) return values;
        return values.map((value) => renameMap.get(value) ?? value);
      };

      for (const output of Object.values(bundle)) {
        if (output.type === "chunk") {
          output.imports = rewriteArray(output.imports);
          output.dynamicImports = rewriteArray(output.dynamicImports);
          output.implicitlyLoadedBefore = rewriteArray(output.implicitlyLoadedBefore);

          if (output.importedBindings) {
            const next: Record<string, any> = {};
            for (const [file, bindings] of Object.entries(output.importedBindings)) {
              const target = renameMap.get(file) ?? file;
              next[target] = bindings;
            }
            output.importedBindings = next;
          }

          if (output.viteMetadata) {
            if (output.viteMetadata.importedChunks instanceof Set) {
              output.viteMetadata.importedChunks = rewriteSet(output.viteMetadata.importedChunks, renameMap);
            }
            if (output.viteMetadata.importedAssets instanceof Set) {
              output.viteMetadata.importedAssets = rewriteSet(output.viteMetadata.importedAssets, renameMap);
            }
            if (output.viteMetadata.importedCss instanceof Set) {
              output.viteMetadata.importedCss = rewriteSet(output.viteMetadata.importedCss, renameMap);
            }
          }

          if (typeof output.code === "string") {
            output.code = replaceAllMappings(output.code, renameMap);
          }
        } else if (typeof output.source === "string") {
          output.source = replaceAllMappings(output.source, renameMap);
        }
      }
    },
  };
};

const renamePublicCommonjsAssets = (files: Array<Record<string, any>>) => {
  const renameMap = new Map<string, string>();

  for (const file of files) {
    const original = file.relativeDest;
    const renamed = renameHelperFile(original);
    if (renamed) {
      renameMap.set(original, renamed);
      file.relativeDest = renamed;
    }
  }

  if (renameMap.size === 0) {
    return;
  }

  for (const file of files) {
    if (!("absoluteSrc" in file)) continue;
    const targetPath = file.absoluteSrc;
    const destination = file.relativeDest;
    if (typeof targetPath !== "string" || typeof destination !== "string") continue;
    const extension = extname(destination).toLowerCase();
    if (!TEXT_EXTENSIONS.has(extension)) {
      continue;
    }
    const source = readFileSync(targetPath, "utf8");
    const updated = replaceAllMappings(source, renameMap);
    if (updated !== source) {
      file.contents = updated;
      delete file.absoluteSrc;
    }
  }

};

const LOCALES_DIR = fileURLToPath(new URL("./_locales", import.meta.url));

const addLocalePublicAssets = (files: Array<Record<string, any>>) => {
  try {
    const stats = statSync(LOCALES_DIR);
    if (!stats.isDirectory()) {
      return;
    }
  } catch {
    return;
  }

  const stack: Array<{ absolute: string; relative: string }> = [{ absolute: LOCALES_DIR, relative: "" }];

  while (stack.length) {
    const current = stack.pop();
    if (!current) continue;

    const entries = readdirSync(current.absolute, { withFileTypes: true });
    for (const entry of entries) {
      const absolutePath = join(current.absolute, entry.name);
      const relativePath = current.relative ? `${current.relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        stack.push({ absolute: absolutePath, relative: relativePath });
      } else if (entry.isFile()) {
        files.push({
          relativeDest: `_locales/${relativePath}`,
          absoluteSrc: absolutePath,
        });
      }
    }
  }
};

const addIconPublicAssets = (files: Array<Record<string, any>>) => {
  for (const [, fileName] of ICON_FILE_NAMES) {
    const relativeDest = `icons/${fileName}`;
    if (files.some((file) => file.relativeDest === relativeDest)) {
      continue;
    }

    const absolutePath = fileURLToPath(new URL(`./src/icons/${fileName}`, import.meta.url));
    try {
      const stats = statSync(absolutePath);
      if (!stats.isFile()) {
        continue;
      }
    } catch {
      continue;
    }

    files.push({
      relativeDest,
      absoluteSrc: absolutePath,
    });
  }

  for (const fileName of EXTRA_ICON_FILES) {
    const relativeDest = `icons/${fileName}`;
    if (files.some((file) => file.relativeDest === relativeDest)) {
      continue;
    }
    const absolutePath = fileURLToPath(new URL(`./src/icons/${fileName}`, import.meta.url));
    try {
      const stats = statSync(absolutePath);
      if (!stats.isFile()) continue;
    } catch {
      continue;
    }
    files.push({
      relativeDest,
      absoluteSrc: absolutePath,
    });
  }
};

const addFlagIconAssets = (files: Array<Record<string, any>>) => {
  try {
    const stats = statSync(FLAGS_DIR);
    if (!stats.isDirectory()) {
      return;
    }
  } catch {
    return;
  }

  const entries = readdirSync(FLAGS_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const extension = extname(entry.name).toLowerCase();
    if (extension !== ".svg" && extension !== ".png") {
      continue;
    }
    const absolutePath = join(FLAGS_DIR, entry.name);
    files.push({
      relativeDest: `icons/flags/${entry.name}`,
      absoluteSrc: absolutePath,
    });
  }
};

const addVadAssets = (files: Array<Record<string, any>>) => {
  try {
    const stats = statSync(VAD_WORKLET_BUNDLE);
    if (!stats.isFile()) {
      return;
    }
  } catch {
    return;
  }

  if (!files.some((file) => file.relativeDest === "vad.worklet.bundle.min.js")) {
    files.push({
      relativeDest: "vad.worklet.bundle.min.js",
      absoluteSrc: VAD_WORKLET_BUNDLE,
    });
  }
};

const applyChunkFilePattern = (config: { build?: Record<string, any>; plugins?: any[] }) => {
  config.build ??= {};
  const buildConfig = config.build as Record<string, any>;
  buildConfig.rollupOptions ??= {};
  const rollupOptions = buildConfig.rollupOptions as Record<string, any>;

  const assignPattern = (output: any) => {
    if (!output) {
      return;
    }
    if (Array.isArray(output)) {
      for (const entry of output) {
        assignPattern(entry);
      }
      return;
    }
    if (typeof output === "object") {
      output.chunkFileNames = COMMONJS_CHUNK_PATTERN;
    }
  };

  if (rollupOptions.output == null) {
    rollupOptions.output = { chunkFileNames: COMMONJS_CHUNK_PATTERN };
  } else {
    assignPattern(rollupOptions.output);
  }

  config.plugins ??= [];
  config.plugins.push(createCommonjsHelperRenamer());
};

const formatHostPermission = (url?: string | null): string | null => {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const port = parsed.port ? `:${parsed.port}` : "";
    return `${parsed.protocol}//${parsed.hostname}${port}/*`;
  } catch (err) {
    console.error(`Invalid URL in formatHostPermission: "${url}". Error:`, err);
    return null;
  }
};

const SAFARI_SITE = "https://pi.ai/*";

const DEFAULT_HOST_PERMISSION_URLS = [
  "https://api.saypi.ai",
  "https://www.saypi.ai",
];

const hostPermissionCandidates = [
  process.env.VITE_API_SERVER_URL ?? process.env.API_SERVER_URL,
  process.env.VITE_AUTH_SERVER_URL ?? process.env.AUTH_SERVER_URL,
  ...DEFAULT_HOST_PERMISSION_URLS,
];

const HOST_PERMISSIONS = Array.from(
  new Set(
    hostPermissionCandidates
      .map((candidate) => formatHostPermission(candidate))
      .filter((value): value is string => Boolean(value)),
  ),
);

// WXT's loader (c12) supports a config factory `(env) => UserConfig`, but the
// published `defineConfig` overload only types the plain-object form. Type the
// factory's env/return explicitly and cast it through to satisfy the narrow
// overload — the cast is erased at runtime, so behavior is unchanged.
// `$schema` is a WXT-accepted IDE/JSON-schema hint and `optimizeDeps` is an
// extra key not present in this WXT version's typed `UserConfig`; widen the
// return type to permit both (values preserved verbatim) while still
// type-checking every real `UserConfig` member.
const configFactory = (
  env: ConfigEnv,
): UserConfig & { $schema?: string; optimizeDeps?: Record<string, unknown> } => {
  const browser =
    (typeof process.env.WXT_BROWSER === "string" && process.env.WXT_BROWSER.length > 0
      ? process.env.WXT_BROWSER
      : env?.browser) ?? "chrome";
  const isFirefox = browser.startsWith("firefox");
  const permissions: string[] = ["storage", "cookies", "tabs", "contextMenus", "alarms"];

  if (!isFirefox) {
    permissions.push("offscreen", "audio", "identity");
  }

  // WXT picks the first open port in 3000-3010 unless dev.server.port is set.
  // Pin it (with a matching origin baked into the extension's reload client) so a
  // manually-loaded unpacked extension reconnects to the same port across restarts.
  // WXT enforces strictPort itself; the rig guarantees the port is free first.
  const devServer = process.env.WXT_DEV_PORT
    ? {
        port: Number(process.env.WXT_DEV_PORT),
        origin: `http://localhost:${process.env.WXT_DEV_PORT}`,
      }
    : undefined;

  return {
    $schema: "https://unpkg.com/wxt/schemas/v6.json",
    dev: { server: devServer },
    webExt: {
      disabled: process.env.WXT_DISABLE_RUNNER === "true",
    },
    hooks: {
      "entrypoints:resolved": (wxt, entries) => {
        if (wxt.config.browser !== "safari") return;
        // Set the format before bundling so the worker is self-contained.
        // Leave universal dictation out of this Pi-only target altogether.
        for (const entry of [...entries]) {
          if (entry.type === "background") delete entry.options.type;
          if (entry.type === "content-script") {
            if (entry.name === "saypi") entry.options.matches = [SAFARI_SITE];
            else entries.splice(entries.indexOf(entry), 1);
          }
        }
      },
      "vite:build:extendConfig": (entrypoints: readonly Entrypoint[], config: ViteInlineConfig) => {
        applyChunkFilePattern(config);
        applyBuildStampDefine(config);
      },
      "vite:devServer:extendConfig": (config: ViteInlineConfig) => {
        applyChunkFilePattern(config);
        applyBuildStampDefine(config);
      },
      "build:publicAssets": (_wxt: any, files: any[]) => {
        addLocalePublicAssets(files);
        addIconPublicAssets(files);
        addFlagIconAssets(files);
        addVadAssets(files);
        renamePublicCommonjsAssets(files);
      },
      "build:manifestGenerated": (wxtInstance: any, manifest: any) => {
        const targetBrowser = String(wxtInstance.config.browser ?? browser);
        const isDev = String(wxtInstance.config.mode) === "development";
        const keepSegments = String(process.env.VITE_KEEP_SEGMENTS ?? process.env.KEEP_SEGMENTS ?? "").toLowerCase() === "true";

        // Add downloads permission only in dev mode when keepSegments is enabled
        if (isDev && keepSegments && Array.isArray(manifest.permissions) && !manifest.permissions.includes("downloads")) {
          manifest.permissions.push("downloads");
        }

        // The extension-owned text field prevents the host's document
        // listeners from seeing a note as it is typed, including on Cancel.
        if (targetBrowser === "chrome" || targetBrowser === "edge") {
          manifest.web_accessible_resources.push({
            resources: ["call-note.html"],
            matches: CHAT_APP_HOSTNAMES.map(host => `https://${host}/*`),
          });
        }

        if (targetBrowser === "safari") {
          manifest.permissions = ["storage", "cookies", "tabs", "alarms"];
          manifest.host_permissions = DEFAULT_HOST_PERMISSION_URLS.map(formatHostPermission);
          for (const group of manifest.web_accessible_resources) group.matches = [SAFARI_SITE];
          delete manifest.options_ui.open_in_tab;
          delete manifest.browser_specific_settings;
          // The Safari pilot has no command handling to back these.
          delete manifest.commands;
        }

        if (targetBrowser.startsWith("firefox") && Array.isArray(manifest.permissions)) {
          manifest.permissions = manifest.permissions.filter(
            (permission: string) => permission !== "offscreen" && permission !== "audio",
          );
        }
      },
    },
    root: ".",
    srcDir: ".",
    entrypointsDir: "entrypoints",
    outDir: ".output",
    optimizeDeps: {
      disabled: true,
    },
    manifest: {
      name: "__MSG_appName__",
      description: "__MSG_appDescription__",
      default_locale: "en",
      // WXT/web-ext normalizes a string author at build time, but the MV3
      // manifest type only permits `{ email: string }`. Cast to keep the string
      // value (erased at runtime, so behavior is unchanged).
      author: "Ross Cadogan" as unknown as { email: string },
      homepage_url: "https://www.saypi.ai",
      action: {
        default_title: "Say, Pi",
      },
      // Browser keyboard shortcuts, routed by src/svc/commands/router.ts. MV3
      // allows four suggested keys at most. Alt+Shift+M keeps clear of browser
      // and system shortcuts, and of Ctrl+Alt, which types characters on many
      // European keyboards. On a Mac, Option+Shift types characters and
      // Command+Shift+M is taken, so use Control. ChromeOS opens Files with
      // Alt+Shift+M. A later change may not reach people who already installed.
      commands: {
        "toggle-call": {
          suggested_key: { default: "Alt+Shift+M", mac: "MacCtrl+Shift+M", chromeos: "Alt+Shift+H" },
          description: "__MSG_commandToggleCall__",
        },
        // The same reasoning as above. No common browser or system shortcut
        // uses these keys, and the browser leaves them unassigned if taken.
        "edit-selection": {
          suggested_key: { default: "Alt+Shift+E", mac: "MacCtrl+Shift+E" },
          description: "__MSG_commandEditSelection__",
        },
        "listen": {
          suggested_key: { default: "Alt+Shift+L", mac: "MacCtrl+Shift+L" },
          description: "__MSG_commandListen__",
        },
      },
      // Register settings.html as the browser-level options page, opened as a
      // full tab (the standard pattern for rich extension configuration).
      // This lights up "Options" in the toolbar-icon context menu and the
      // chrome://extensions details card, and lets code use
      // runtime.openOptionsPage(). The toolbar click itself is handled by
      // action.onClicked in the background (no default_popup).
      options_ui: {
        page: "settings.html",
        open_in_tab: true,
      },
      permissions,
      host_permissions: HOST_PERMISSIONS,
      content_security_policy: {
        extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
      },
      icons: {
        "16": "icons/bubble-16px.png",
        "32": "icons/bubble-32px.png",
        "48": "icons/bubble-48px.png",
        "128": "icons/bubble-128px.png",
      },
      web_accessible_resources: [
        {
          resources: [
            "silero_vad*.onnx",
            "*.wasm",
            "*.mjs",
            "*.js",
            "ort-wasm*",
            "vad.worklet*.js",
            "audio/*.mp3",
            "icons/*.svg",
            "icons/*.png",
            "icons/logos/*.svg",
            "icons/logos/*.png",
            "icons/flags/*.svg",
          ],
          matches: ["<all_urls>"],
        },
      ],
      browser_specific_settings: {
        gecko: {
          id: "gecko@saypi.ai",
        },
      },
    },
    vite: () => ({
      define: {
        __BUILD_DATE__: JSON.stringify(new Date().toISOString()),
      },
      resolve: {
        alias: {
          "~": fileURLToPath(new URL("./src", import.meta.url)),
          "~/": fileURLToPath(new URL("./src", import.meta.url)),
          events: fileURLToPath(new URL("./src/utils/EventEmitterShim.js", import.meta.url)),
        },
      },
      build: {
        // Disable modulePreload to avoid injecting window-dependent polyfill code
        // into service worker bundles (service workers don't have window object)
        modulePreload: false,
        rollupOptions: {
          output: {
            chunkFileNames: COMMONJS_CHUNK_PATTERN,
            entryFileNames: "[name].[hash].js",
            assetFileNames: "assets/[name].[hash][extname]",
          },
        },
      },
      // Preact JSX via esbuild's automatic runtime. Affects only files that
      // contain JSX (i.e. .tsx); the existing .ts/.js sources are untouched.
      esbuild: {
        jsx: "automatic",
        jsxImportSource: "preact",
      },
    }),
  };
};

export default defineConfig(configFactory as unknown as UserConfig);
