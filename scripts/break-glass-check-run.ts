/**
 * `npm run break-glass:check -- --project @ns/slug --repo owner/name --stratum-url URL --team SLUG [--production] [--token-file PATH]`
 *
 * Confirms each item of the break-glass runbook's "What you need before an
 * incident" (docs/runbooks/break-glass-self-hosting.md), staging first. Rules
 * live in scripts/break-glass-check.ts. Run it from the top of the clone you
 * keep for incidents. GitHub is read with `gh api` under your own gh sign-in;
 * Stratum with the token from --token-file or STRATUM_TOKEN, never an
 * argument; Cloudflare's deploy token from CLOUDFLARE_API_TOKEN, if set.
 *
 * Exits 1 when an item fails, 2 on bad arguments or a refused target, 0
 * otherwise.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import process from "node:process";
import { type GitRun, redactAll, runBreakGlassCommand } from "./break-glass-check";
import { ghRunner } from "./gh-exec";

const ENV_TOKENS = [process.env.STRATUM_TOKEN, process.env.CLOUDFLARE_API_TOKEN];

// Keep any stray error text free of the tokens too.
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error: unknown) => {
    console.error(redactAll(String(error), ENV_TOKENS));
    process.exit(1);
  });
}

const cwd = process.cwd();

/** `git` with these arguments in this directory, no shell; never throws. */
function git(args: readonly string[]): GitRun {
  try {
    const stdout = execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const failed = error as { status?: number | null; stdout?: string; stderr?: string };
    return {
      status: typeof failed.status === "number" ? failed.status : 1,
      stdout: String(failed.stdout ?? ""),
      stderr: String(failed.stderr ?? ""),
    };
  }
}

const outcome = await runBreakGlassCommand(process.argv.slice(2), {
  env: process.env,
  tokenFs: {
    stat: (path) => statSync(path),
    read: (path) => readFileSync(path, "utf8"),
  },
  deps: () => ({
    gh: ghRunner(process.env),
    fetch: (url, init) => fetch(url, init),
    git,
    exists: (path) => existsSync(path),
    readFile: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    },
    cwd,
    now: () => new Date(),
  }),
});
if (outcome.error !== undefined) console.error(outcome.error);
if (outcome.output !== "") console.log(outcome.output);
process.exitCode = outcome.code;
