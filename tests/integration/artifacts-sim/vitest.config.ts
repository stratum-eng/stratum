/**
 * The Artifacts simulator suite (SI-412): `npm run test:artifacts-sim`.
 *
 * Kept out of the main suite: its files end in `.sim.ts`, which the root
 * config's `*.test.ts` include glob never matches, and this config includes
 * only them. Not run in CI. See README.md in this folder.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// `.href`: tsconfig types `URL` from the Workers lib, which node:url's type does not accept.
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url).href);
const repoRoot = here("../../../");

export default defineConfig({
  root: repoRoot,
  resolve: {
    alias: {
      // As in the root config: `cloudflare:workers` only exists inside workerd.
      "cloudflare:workers": here("../../helpers/cloudflare-workers-stub.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/integration/artifacts-sim/**/*.sim.ts"],
    // One simulator (workerd and its git backend) for the whole run.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
