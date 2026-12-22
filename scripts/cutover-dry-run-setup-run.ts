/**
 * `npm run cutover:dry-run-setup -- --scratch-repo OWNER/NAME --staging-app-id N [--project @ns/slug] [--apply]`
 *
 * Prepares the scratch repository for the forge mode cutover's dry run on
 * staging (docs/developer/forge-mode-cutover.md, "Dry run on staging"). Plans
 * by default and writes nothing; `--apply` makes the GitHub changes with your
 * own `gh` sign-in. Rules live in scripts/cutover-dry-run-setup.ts.
 *
 * Exits 1 when a step fails, 2 on bad arguments or a refused target, 0
 * otherwise.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { type GhRun, ghEnvironment } from "./cutover-check";
import { runSetupCommand } from "./cutover-dry-run-setup";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * `gh` with these arguments and no shell, against github.com whatever
 * `GH_HOST` the shell has, `input` on stdin. Its output is kept when it exits
 * non-zero.
 */
const GH_ENV = ghEnvironment(process.env);
function gh(args: readonly string[], input?: string): GhRun {
  try {
    const stdout = execFileSync("gh", [...args], {
      encoding: "utf8",
      env: GH_ENV,
      maxBuffer: 64 * 1024 * 1024,
      input: input ?? "",
      stdio: ["pipe", "pipe", "pipe"],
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

const outcome = runSetupCommand(process.argv.slice(2), {
  gh,
  readWorkingFile: (path) => {
    const full = join(ROOT, path);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  },
});
if (outcome.error !== undefined) console.error(outcome.error);
if (outcome.output !== "") console.log(outcome.output);
process.exitCode = outcome.code;
