/**
 * `npm run cutover:dry-run-prepare -- --scratch-repo OWNER/NAME --project @namespace/slug --staging-app-id N [--plan] [--token-file PATH]`
 *
 * Prepares the forge mode cutover's dry run on staging in one command
 * (docs/developer/forge-mode-cutover.md, "Dry run on staging"): the scratch
 * repository with a copy of production's main, the staging App on it, the
 * setup's rulesets and policy entries, the staging import, and the names in
 * ops/cutover-staging.local.json. Rules live in
 * scripts/cutover-dry-run-prepare.ts. GitHub is written with your own `gh`
 * sign-in; the Stratum token is read from --token-file (the runbook's
 * $STRATUM_AUTH works) or STRATUM_TOKEN, never an argument.
 *
 * Exits 1 when a step fails or is stopped, 2 on bad arguments or a refused
 * target, 0 otherwise.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ghEnvironment, redact } from "./cutover-check";
import { LOCAL_CONFIG_PATH } from "./cutover-dry-run";
import { runPrepareCommand } from "./cutover-dry-run-prepare";
import { ghRunner } from "./gh-exec";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOWS = ".github/workflows";
const TEMP_PREFIX = join(tmpdir(), "cutover-dry-run-prepare-");

for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error: unknown) => {
    console.error(redact(String(error), process.env.STRATUM_TOKEN));
    process.exit(1);
  });
}

// git gets gh's github.com pin, never asks on the terminal, and never sees the
// Stratum token: it signs in through gh auth git-credential only.
const gitEnv: Record<string, string | undefined> = {
  ...Object.fromEntries(
    Object.entries(ghEnvironment(process.env)).filter(([name]) => name !== "STRATUM_TOKEN"),
  ),
  GIT_TERMINAL_PROMPT: "0",
};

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

const code = await runPrepareCommand(process.argv.slice(2), {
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
  writeLocalConfig: (text) => writeFileSync(join(ROOT, LOCAL_CONFIG_PATH), text, { mode: 0o644 }),
  gh: ghRunner(process.env),
  git: (args) => {
    const result = spawnSync("git", [...args], {
      encoding: "utf8",
      env: gitEnv,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? String(result.error ?? ""),
    };
  },
  makeTempDir: () => mkdtempSync(TEMP_PREFIX),
  removeTempDir: (dir) => {
    // Only a directory this run made.
    if (dir.startsWith(TEMP_PREFIX)) rmSync(dir, { recursive: true, force: true });
  },
  fetch: (url, init) => fetch(url, init),
  prompt,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  print: (text) => console.log(text),
  error: (text) => console.error(text),
});
input?.close();
process.exitCode = code;
