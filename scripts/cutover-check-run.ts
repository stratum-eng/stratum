/**
 * `npm run cutover:check -- <preflight|step-N> --project @ns/slug --repo owner/name --stratum-url URL [--production] [--token-file PATH] [--change chg_ID]`
 *
 * Runs the read-only checks the forge mode cutover runbook lists for that
 * point (docs/developer/forge-mode-cutover.md), staging first. Rules live in
 * scripts/cutover-check.ts. GitHub is read with `gh api` under your own gh
 * sign-in; Stratum with GET requests carrying the token from --token-file
 * (the runbook's $STRATUM_AUTH works) or STRATUM_TOKEN, never an argument.
 *
 * Exits 1 when any check fails, 2 on bad arguments or a refused target, 0
 * otherwise.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  type CheckDeps,
  type GhRun,
  USAGE,
  exitCodeFor,
  formatReport,
  ghEnvironment,
  needsToken,
  parseArgs,
  readToken,
  redact,
  resolveTarget,
  runChecks,
} from "./cutover-check.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let token: string | undefined;

// Keep any stray error text free of the token too.
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error: unknown) => {
    console.error(redact(String(error), token));
    process.exit(1);
  });
}

function refuse(message: string): never {
  console.error(`cutover:check: ${message}\n\n${USAGE}`);
  process.exit(2);
}

const parsed = parseArgs(process.argv.slice(2));
if (!parsed.ok) refuse(parsed.message);
const options = parsed.value;
const target = resolveTarget(options);
if (!target.ok) refuse(target.message);

if (needsToken(options.point)) {
  const read = readToken(options.tokenFile, process.env, {
    stat: (path) => statSync(path),
    read: (path) => readFileSync(path, "utf8"),
  });
  if (!read.ok) refuse(read.message);
  token = read.value;
}

/**
 * `gh` with these arguments and no shell, against github.com whatever
 * `GH_HOST` the shell has. Its output is kept when it exits non-zero.
 */
const GH_ENV = ghEnvironment(process.env);
function gh(args: readonly string[]): GhRun {
  try {
    const stdout = execFileSync("gh", [...args], {
      encoding: "utf8",
      env: GH_ENV,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, stderr: "" };
  } catch (error) {
    const failed = error as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    return {
      stdout: String(failed.stdout ?? ""),
      stderr: String(failed.stderr ?? failed.message ?? ""),
    };
  }
}

const WORKFLOWS = ".github/workflows";
const deps: CheckDeps = {
  gh,
  fetch: (url, init) => fetch(url, init),
  readWorkingFile: (path) => {
    const full = join(ROOT, path);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  },
  listWorkflowFiles: () => {
    const dir = join(ROOT, WORKFLOWS);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((file) => /\.ya?ml$/.test(file))
      .sort()
      .map((file) => `${WORKFLOWS}/${file}`);
  },
};
if (token !== undefined) deps.token = token;
if (options.changeId !== undefined) deps.changeId = options.changeId;

const report = await runChecks(options.point, target.value, deps);
console.log(formatReport(target.value, options.point, report, token));
process.exitCode = exitCodeFor(report.results);
