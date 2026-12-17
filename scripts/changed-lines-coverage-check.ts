/**
 * Runs the changed-lines coverage check (SI-311). See
 * scripts/changed-lines-coverage.ts for the rules.
 *
 *   npm run test:coverage
 *   npm run coverage:changed -- --base origin/main [--threshold 80] [--coverage coverage/coverage-final.json]
 *
 * Compares `git diff --unified=0 <base>...HEAD -- src/` with the coverage the
 * test run wrote. Exits 1 when fewer than the threshold of the changed
 * executable `src/` lines ran, 2 when it can't read its inputs, 0 otherwise.
 * In GitHub Actions the report is also written to the job's step summary.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import {
  type CoverageMap,
  DEFAULT_THRESHOLD,
  checkChangedLines,
  report,
} from "./changed-lines-coverage.ts";

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function option(name: string): string | undefined {
  const args = process.argv.slice(2);
  const at = args.indexOf(`--${name}`);
  if (at === -1) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) fail(`--${name} needs a value`);
  return value;
}

const base = option("base");
if (base === undefined) {
  fail("usage: changed-lines-coverage-check.ts --base <ref> [--threshold 80] [--coverage <file>]");
}
// A ref or commit id, never an option git would read.
if (!/^[A-Za-z0-9][A-Za-z0-9._/~^-]*$/.test(base)) fail(`not a git ref: ${base}`);

const thresholdText = option("threshold");
const threshold = thresholdText === undefined ? DEFAULT_THRESHOLD : Number(thresholdText);
if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
  fail(`--threshold must be a percentage from 0 to 100, not ${thresholdText}`);
}

const coveragePath = option("coverage") ?? "coverage/coverage-final.json";
let coverage: CoverageMap;
try {
  coverage = JSON.parse(readFileSync(coveragePath, "utf8")) as CoverageMap;
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  fail(
    `Could not read the coverage from ${coveragePath} (run npm run test:coverage first): ${reason}`,
  );
}

let diff: string;
try {
  diff = execFileSync(
    "git",
    [
      "-c",
      "core.quotePath=false",
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      `${base}...HEAD`,
      "--",
      "src/",
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  fail(`Could not diff against ${base}: ${reason}`);
}

const result = checkChangedLines(diff, coverage, threshold);
const text = report(result, threshold);
console.log(text);
const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary) appendFileSync(summary, `${text}\n`);
process.exit(result.passed ? 0 : 1);
