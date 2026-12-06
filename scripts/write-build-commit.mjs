/**
 * Stamp the commit being deployed into the Worker bundle (SI-81).
 *
 * Usage: node scripts/write-build-commit.mjs
 *
 * `wrangler deploy` runs this as its custom build (`[build]` in wrangler.toml)
 * before bundling. It reads the commit from `STRATUM_BUILD_COMMIT`, else from
 * `GITHUB_SHA` (set on every GitHub Actions job), and rewrites
 * `src/generated/build-commit.ts` so the Worker can report what it is running
 * (`GET /api/health`, `stratum_whoami`). With neither set, as in a local
 * `wrangler dev`, it writes `null`: a file a previous build stamped is reset, so
 * a later build never reports a commit it was not built from, and a committed
 * file, already `null`, is left as it is.
 *
 * It writes only when the contents would change: `wrangler dev` re-runs a custom
 * build whenever `src/` changes, and an unconditional write would trigger
 * another build.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const FULL_SHA = /^[0-9a-f]{40}$/;
const TARGET = fileURLToPath(new URL("../src/generated/build-commit.ts", import.meta.url));

/**
 * The commit to stamp, from the environment, or null when there is none.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
export function buildCommit(env) {
  const raw = (env.STRATUM_BUILD_COMMIT || env.GITHUB_SHA || "").trim().toLowerCase();
  return FULL_SHA.test(raw) ? raw : null;
}

/**
 * Replace the `BUILD_COMMIT` value in the generated module's source.
 *
 * @param {string} source The current contents of `build-commit.ts`.
 * @param {string | null} commit A full commit SHA, or null for none.
 * @returns {string}
 */
export function stampSource(source, commit) {
  const line = /^export const BUILD_COMMIT: string \| null = .*;$/m;
  if (!line.test(source)) {
    throw new Error("build-commit.ts no longer declares BUILD_COMMIT on one line");
  }
  const value = commit === null ? "null" : `"${commit}"`;
  return source.replace(line, `export const BUILD_COMMIT: string | null = ${value};`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const raw = process.env.STRATUM_BUILD_COMMIT || process.env.GITHUB_SHA;
  const commit = buildCommit(process.env);
  if (commit === null && raw) {
    console.warn(`write-build-commit: ignoring "${raw}", not a full commit SHA`);
  }
  const source = readFileSync(TARGET, "utf8");
  const stamped = stampSource(source, commit);
  if (stamped !== source) writeFileSync(TARGET, stamped);
  console.log(`write-build-commit: building ${commit ?? "an unknown commit"}`);
}
