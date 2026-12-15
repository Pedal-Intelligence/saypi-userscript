# Voice Activity Detection (VAD)

This directory holds SayPi's voice activity detection: the Silero VAD model, run in the
browser by ONNX Runtime (WebAssembly) through `@ricky0123/vad-web`.

## What ships

| File | Size | What it is |
|---|---|---|
| `silero_vad_v6.onnx` | 2.3 MB | Silero VAD v6, the speech-detection model (committed in `public/`) |
| `ort-wasm-simd-threaded.wasm` | 14 MB | ONNX Runtime's WebAssembly engine (copied from `node_modules` at build time) |
| `ort-wasm-simd-threaded.mjs` | 24 KB | Its JavaScript glue, loaded with `import()` (copied likewise) |
| `vad.worklet.bundle.min.js` | 2 KB | vad-web's audio worklet (added by `wxt.config.ts`) |

All of them are served from the extension root (WXT copies `public/` there). They can't come
from a CDN: MV3 forbids remote code, and the host page's CSP would block it anyway.
`copy-onnx-files.js` copies the two ORT files, and fails the build if either is missing.

### Why one WASM file (it used to be four)

Up to onnxruntime-web 1.18 the package shipped four WASM builds (plain, SIMD, threaded,
SIMD+threaded, about 37 MB together) and picked one at runtime. From 1.19 on, ORT ships a
single `ort-wasm-simd-threaded.wasm` for the CPU backend, which runs single-threaded when
`env.wasm.numThreads = 1`. We always set that, because MV3's CSP forbids the blob-backed worker
that threading needs. It requires WebAssembly SIMD, which every browser we support has
(Chrome/Edge 91+, Firefox 89+). The other `ort-wasm-simd-threaded.*` variants in the package
(asyncify, JSEP/WebGPU, JSPI) are for backends we don't use and are not copied.

### Keeping the second runtime out of the bundle

The microphone uses the CPU runtime. The CommonJS entry point in vad-web
0.0.31 also imports its offline detector, which pulls a second copy of ONNX
Runtime with WebGPU support into every content script. `micStreamLifecycle.ts`
imports the real-time module directly. Type-only imports can use the package
root. When upgrading vad-web, check that the direct path still exports the same
`MicVAD` constructor. Run the Chromium bundle check and the Firefox microphone
smoke test to verify both loading paths.

## The model, and how it's fed

Every preset runs **Silero v6** (`VADConfigs.ts`). v6 has the same inputs as v5 (512-sample
frames at 16 kHz, a `[2,1,128]` state tensor), and each frame must be prefixed with the last 64
samples of the previous one. vad-web 0.0.24 skipped that context window, so until #655 we ran
v5 on degraded input. Fixing it and moving to v6, at unchanged thresholds, took clipped short
words from 8% to 0% and noise/music false-accepts from 41% to 15% on our benchmark corpus. See
`bench/vad/README.md` for the numbers and how to reproduce them.

## Architecture

- `OffscreenVADClient.ts` — Chrome/Edge: talks to the VAD running in the offscreen document
  (`src/offscreen/vad_handler.ts`), which escapes the host page's CSP.
- `OnscreenVADClient.ts` — Firefox and other browsers without offscreen documents: runs the VAD
  in the content script itself.
- `VADClientInterface.ts` — the interface both implement.
- `micStreamLifecycle.ts` — both clients open the mic and the AudioContext themselves, build
  the audio graph at initialize (one start→pause), and hold the mic open across pause/resume.
  That is vad-web 0.0.24's contract. 0.0.27+ would reopen the mic every assistant turn and
  defer graph setup (and its failures) to the first start.
- `ortRuntime.ts` — the `ortConfig` both clients use: single-threaded, no proxy worker.
- `VADConfigs.ts` — presets and `selectVADPreset`. `segmentAdmission.ts` — the #420 gate.

### Microphone levels for Focus and the call ribbon

Pi Focus and the call buttons on Pi, ChatGPT and Claude share one meter. During
speech and interruptions the button subscribes only in normal view. Both use
`focusLevel.ts` while visible with motion enabled.
Speech confidence often stays near 1 through an entire sentence. To follow the changes
in loudness, the meter reads roughly every third existing VAD frame and computes a
normalized RMS level. It opens no new stream and retains no samples.

Firefox delivers the number directly. On Chrome and Edge, only the tab that owns the
active microphone can request levels. Its `VAD_SET_FOCUS_LEVEL` request enables up to
32 scalar updates via `VAD_FRAME_PROCESSED`, renewed after 24 receipts. This bounds
work if the tab closes without unsubscribing. Pause, takeover or unsubscribe stops
the meter. Speech admission and the existing debounced probability events are independent.

### Firefox specifics (in-page VAD)

- **Audio processor:** vad-web's AudioWorklet can't run from a Firefox content script
  (`addModule` aborts, and frames arrive as cross-realm ArrayBuffers). The in-page client
  therefore asks for `processorType: "ScriptProcessor"` on Firefox, which is what vad-web 0.0.24
  silently fell back to there all along.
- **Model bytes:** `RequestInterceptor.js` copies the fetched model into a same-realm
  ArrayBuffer so ORT's `instanceof` check passes. Its file list must name the model we load.
- **Asset paths must be right on their own:** ORT loads its `.mjs` glue with `import()`, which
  RequestInterceptor's fetch rewrite can't redirect.

`npm run test:e2e:firefox` starts the in-page VAD in a real headless Firefox with a fake mic, so
a regression in any of these fails CI.

## Dependencies

- `@ricky0123/vad-web` — the MicVAD wrapper, frame processor and Silero model wrappers.
- `onnxruntime-web` — pinned to the version vad-web resolves, so npm keeps a single copy.
