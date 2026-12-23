/**
 * `npm run cutover:check -- <preflight|step-N|rolled-back> --project @ns/slug --repo owner/name --stratum-url URL [--production] [--token-file PATH] [--change chg_ID] [--saved-dir PATH] [--window START/HOURS]`
 *
 * Runs the read-only checks the forge mode cutover runbook lists for that
 * point (docs/developer/forge-mode-cutover.md), staging first. Rules live in
 * scripts/cutover-check.ts. GitHub is read with `gh api` under your own gh
 * sign-in; Stratum with GET requests carrying the token from --token-file
 * (the runbook's $STRATUM_AUTH works) or STRATUM_TOKEN, never an argument.
 * `rolled-back` reads step 1's two saved files from --saved-dir, or else the
 * directory `npm run` was started in, and no other file there.
 *
 * Exits 1 when any check fails, 2 on bad arguments or a refused target, 0
 * otherwise.
 */
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  type CheckDeps,
  exitCodeFor,
  formatReport,
  needsToken,
  parseArgs,
  parseWindow,
  readToken,
  redact,
  resolveTarget,
  runChecks,
  SAVED_FILES,
  type SavedFile,
  USAGE,
} from "./cutover-check.ts";
import { ghRunner } from "./gh-exec.ts";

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

const gh = ghRunner(process.env);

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
if (options.window !== undefined) {
  const window = parseWindow(options.window, Date.now());
  if (!window.ok) refuse(window.message);
  deps.window = window.value;
}
if (options.point === "rolled-back") {
  // `npm run` runs in the package root; INIT_CWD is where it was started, the
  // shell step 1's commands ran in.
  const savedDir = resolve(process.env.INIT_CWD ?? process.cwd(), options.savedDir ?? ".");
  deps.savedDir = savedDir;
  deps.readSavedFile = (name: SavedFile) => {
    if (!SAVED_FILES.includes(name)) return undefined;
    // Open once and check and read through the same descriptor, so the file
    // checked is the file read.
    let fd: number;
    try {
      fd = openSync(join(savedDir, name), "r");
    } catch {
      return undefined;
    }
    try {
      return fstatSync(fd).isFile() ? readFileSync(fd, "utf8") : undefined;
    } finally {
      closeSync(fd);
    }
  };
}

const report = await runChecks(options.point, target.value, deps);
console.log(formatReport(target.value, options.point, report, token));
process.exitCode = exitCodeFor(report.results);
