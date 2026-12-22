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
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { runSetupCommand } from "./cutover-dry-run-setup";
import { ghRunner } from "./gh-exec";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const gh = ghRunner(process.env);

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
