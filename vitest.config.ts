import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      // wrangler bundles `.woff2` imports as ArrayBuffers (the `[[rules]]`
      // entry in wrangler.toml); load them the same way under test (SI-191).
      name: "woff2-as-arraybuffer",
      enforce: "pre",
      load(id) {
        if (!id.endsWith(".woff2")) return null;
        const base64 = readFileSync(id).toString("base64");
        return `export default Uint8Array.from(atob(${JSON.stringify(base64)}), (c) => c.charCodeAt(0)).buffer;`;
      },
    },
  ],
  resolve: {
    alias: {
      // The `cloudflare:workers` virtual module only exists inside workerd.
      "cloudflare:workers": fileURLToPath(
        new URL("./tests/helpers/cloudflare-workers-stub.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/index.ts"],
      // Ratchet floor: set just below the current baseline so CI blocks
      // regressions without breaking on run-to-run noise. Raise these as
      // coverage improves; never lower them to make a red build pass.
      // Measured Dec 22, 2026 (full suite, SI-369): statements 91.04,
      // branches 84.12, functions 95.24, lines 93.19. Each floor is the
      // measured value rounded down, minus 0.5.
      thresholds: {
        statements: 90.5,
        branches: 83.5,
        functions: 94.5,
        lines: 92.5,
      },
    },
  },
});
