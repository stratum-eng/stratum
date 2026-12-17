/**
 * `npm run eval:candidates -- --project @namespace/slug --since YYYY-MM-DD [--out DIR] [--stratum-url URL] [--token-file PATH]`
 *
 * Writes the AI review findings people marked Useful or Wrong as candidate
 * review eval cases (SI-320). Rules live in scripts/export-review-candidates.ts.
 * Stratum is read with GET requests carrying the token from --token-file or
 * STRATUM_TOKEN, never an argument; each diff comes from this checkout's git.
 * A candidate is never used by `npm run eval:review` until a person moves it
 * into tests/review-eval/cases/.
 *
 * Exits 2 on bad arguments or a refused export (nothing written), 1 when
 * Stratum could not be read, 0 otherwise. Runs under vite-node, because the
 * rules use the Worker's own modules.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import process from "node:process";
import { readToken, redact } from "./cutover-check.ts";
import {
  RefusedError,
  USAGE,
  exportCandidates,
  formatResult,
  parseArgs,
} from "./export-review-candidates.ts";

let token: string | undefined;

// Keep any stray error text free of the token too.
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error: unknown) => {
    console.error(redact(String(error), token));
    process.exit(1);
  });
}

function refuse(message: string): never {
  console.error(`eval:candidates: ${redact(message, token)}\n\n${USAGE}`);
  process.exit(2);
}

const parsed = parseArgs(process.argv.slice(2));
if (!parsed.ok) refuse(parsed.message);
const options = parsed.value;

// Candidates never go straight into the cases the eval reads.
const out = resolve(options.out);
const casesDir = resolve("tests/review-eval/cases");
if (out === casesDir || !relative(casesDir, out).startsWith("..")) {
  refuse("--out must not be tests/review-eval/cases: a person moves a candidate there");
}

const read = readToken(options.tokenFile, process.env, {
  stat: (path) => statSync(path),
  read: (path) => readFileSync(path, "utf8"),
});
if (!read.ok) refuse(read.message);
token = read.value;

const SHA = /^[0-9a-f]{40}$/;
function diff(base: string, sha: string): string | null {
  if (!SHA.test(base) || !SHA.test(sha)) return null;
  try {
    for (const commit of [base, sha]) {
      execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], { stdio: "ignore" });
    }
    return execFileSync("git", ["diff", "--no-color", "--no-ext-diff", base, sha], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

try {
  const result = await exportCandidates(options, {
    fetch: (url, init) => fetch(url, init),
    token,
    diff,
    today: new Date().toISOString().slice(0, 10),
  });
  if (result.candidates.length > 0) mkdirSync(out, { recursive: true });
  for (const { file, candidate } of result.candidates) {
    // The name is built from [a-z0-9-] only; check again before it becomes a path.
    if (!/^[a-z0-9-]{1,64}\.json$/.test(file)) refuse("refusing an unexpected file name");
    writeFileSync(join(out, file), `${JSON.stringify(candidate, null, 2)}\n`);
  }
  console.log(redact(formatResult(result, options.out), token));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof RefusedError) refuse(message);
  console.error(`eval:candidates: ${redact(message, token)}`);
  process.exitCode = 1;
}
