// @vitest-environment node
import { runInNewContext } from "node:vm";
import { resolve } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";

// Only classic output triggers Rollup's document-based import.meta shim.
// Bundle the actual worker dependencies without loading any environment files.
it("can read settings and initialize logging without a document in a classic worker", async () => {
  const bundle = await build({
    configFile: false, envDir: false, logLevel: "silent", publicDir: false,
    define: {
      "import.meta.env.VITE_API_SERVER_URL": JSON.stringify("https://api.example.invalid"),
      "import.meta.env.VITE_DEBUG_LOGS": JSON.stringify("true"),
    },
    build: {
      write: false,
      lib: { entry: "worker-probe", name: "probe", formats: ["iife"] },
      minify: false,
    },
    plugins: [{
      name: "worker-probe",
      resolveId: id => id === resolve("worker-probe") ? id : null,
      load: id => id === resolve("worker-probe")
        ? `export { config } from ${JSON.stringify(resolve("src/ConfigModule.js"))};
           export { logger } from ${JSON.stringify(resolve("src/LoggingModule.js"))};`
        : null,
    }],
  });
  const result = Array.isArray(bundle) ? bundle[0] : bundle;
  if (!("output" in result) || result.output[0].type !== "chunk") throw Error("Missing worker probe");
  const probe = runInNewContext(result.output[0].code + "\nprobe", { URL });
  expect(probe.config.apiServerUrl).toBe("https://api.example.invalid");
  expect(probe.logger.debugMode).toBe(true);
});
