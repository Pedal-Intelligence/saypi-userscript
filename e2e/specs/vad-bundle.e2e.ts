import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../fixtures/extension";

// A working mic cannot detect a second, unused runtime. Inspect the built
// scripts, including hashed chunks, without relying on minified symbol names.
test("the microphone bundles only the CPU WASM runtime", () => {
  const root = join(import.meta.dirname, "../../.output/chrome-mv3-dev");
  const wasm: string[] = [];
  const jsep: string[] = [];
  for (const file of readdirSync(root, { recursive: true })) {
    if (!file.endsWith(".js")) continue;
    const script = readFileSync(join(root, file));
    if (script.includes("ort-wasm-simd-threaded.mjs")) wasm.push(file);
    if (script.includes("ort-wasm-simd-threaded.jsep.mjs")) jsep.push(file);
  }
  expect(wasm, "no bundled CPU runtime found").not.toHaveLength(0);
  expect(jsep, "scripts bundling the unused WebGPU runtime").toEqual([]);
});
