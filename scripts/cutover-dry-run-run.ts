/**
 * `npm run cutover:dry-run -- <1|2|3|4|5|6|7|rollback-5|rollback-7|log> [--plan] [--token-file PATH] [--change chg_ID]`
 *
 * Runs one step of the forge mode cutover's dry run on staging
 * (docs/developer/forge-mode-cutover.md, "Dry run on staging"): the runbook's
 * Stratum calls for the step, the GitHub and browser items printed for you to
 * do and confirm with Enter, then that step's `cutover:check` (the rollbacks'
 * `rolled-back` reads step 1's saved files from the directory you ran it in). The staging
 * project and scratch repository come from ops/cutover-staging.json. Rules
 * live in scripts/cutover-dry-run.ts. The token is read from --token-file (the
 * runbook's $STRATUM_AUTH works) or STRATUM_TOKEN, never an argument; GitHub
 * is read with your own `gh` sign-in. Each step's result is kept in
 * cutover-dry-run-results.json in the current directory.
 *
 * Exits 1 when the step fails or is stopped, 2 on bad arguments or a refused
 * target, 0 otherwise.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import { redact, SAVED_FILES, type SavedFile } from "./cutover-check";
import { RESULTS_FILE, runDryRunCommand } from "./cutover-dry-run";
import { ghRunner } from "./gh-exec";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// `npm run` runs in the package root; INIT_CWD is the directory it was started from.
const STARTED_IN = process.env.INIT_CWD ?? process.cwd();
const RESULTS = join(STARTED_IN, RESULTS_FILE);
const WORKFLOWS = ".github/workflows";

// Keep any stray error text free of an environment token too. (A token read
// from --token-file is redacted inside runDryRunCommand.)
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error: unknown) => {
    console.error(redact(String(error), process.env.STRATUM_TOKEN));
    process.exit(1);
  });
}

// Lines typed on stdin, read only once a step asks.
let input: Interface | undefined;
const typed: string[] = [];
let closed = false;
let waiting: ((line: string | null) => void) | undefined;

function openInput(): void {
  if (input) return;
  input = createInterface({ input: process.stdin, terminal: false });
  input.on("line", (line) => {
    const resolve = waiting;
    waiting = undefined;
    if (resolve) resolve(line);
    else typed.push(line);
  });
  input.on("close", () => {
    closed = true;
    const resolve = waiting;
    waiting = undefined;
    if (resolve) resolve(null);
  });
}

function prompt(question: string): Promise<string | null> {
  openInput();
  process.stdout.write(question);
  const next = typed.shift();
  if (next !== undefined) return Promise.resolve(next);
  if (closed) return Promise.resolve(null);
  return new Promise((resolve) => {
    waiting = resolve;
  });
}

const code = await runDryRunCommand(process.argv.slice(2), {
  env: process.env,
  tokenFs: {
    stat: (path) => statSync(path),
    read: (path) => readFileSync(path, "utf8"),
  },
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
  gh: ghRunner(process.env),
  fetch: (url, init) => fetch(url, init),
  prompt,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  print: (text) => console.log(text),
  error: (text) => console.error(text),
  now: () => new Date(),
  readResults: () => (existsSync(RESULTS) ? readFileSync(RESULTS, "utf8") : undefined),
  writeResults: (text) => writeFileSync(RESULTS, text, { mode: 0o600 }),
  // Step 1 saves these where its commands ran: this shell's directory.
  readSavedFile: (name: SavedFile) => {
    if (!SAVED_FILES.includes(name)) return undefined;
    const full = join(STARTED_IN, name);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  },
  savedDir: STARTED_IN,
});
input?.close();
process.exitCode = code;
