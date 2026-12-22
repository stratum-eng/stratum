/**
 * `npm run launch-bar:status`: the cost bar, with recall and precision for
 * information, in one table (SI-321, SI-413). The rules are in
 * scripts/launch-bar-status.ts.
 *
 *   npm run launch-bar:status [-- --token-file <path>] [--runs <path>]
 *
 * Environment:
 *   STRATUM_API_TOKEN   a token that can read the report's project, to read
 *                       production's cost (optional; never printed). Or give
 *                       `--token-file`, a file no one else can read.
 *   STRATUM_URL         default https://app.usestratum.dev; an override must be
 *                       https with no user name or password in it
 *   STRATUM_PROJECT     where the weekly report is posted, default
 *                       @stratum/stratum (the Worker's OPS_ALERT_PROJECT)
 *
 * Only GET requests are made, and redirects are refused, so the token goes to
 * STRATUM_URL and nowhere else. Without a token, or when the read fails, the
 * production row says unknown and why, and the eval rows still print. Runs
 * under vite-node, because it shares the Worker's own report constants.
 */
import { readFileSync, statSync } from "node:fs";
import process from "node:process";
import { LAUNCH_BAR } from "../tests/review-eval/launch-bar";
import { LAUNCH_BAR_RUNS_PATH } from "../tests/review-eval/launch-bar-record";
import {
  launchBarStatus,
  type ProductionRead,
  parseLaunchBarRuns,
  readProductionCost,
  renderLaunchBarStatus,
  tokenFromFile,
} from "./launch-bar-status";
import { stratumBase } from "./release-stratum";

function fail(message: string): never {
  console.error(`launch-bar:status: ${message}`);
  process.exit(2);
}

const args = process.argv.slice(2).filter((arg) => arg !== "--");
let tokenFile: string | undefined;
let runsPath = LAUNCH_BAR_RUNS_PATH;
for (let i = 0; i < args.length; i++) {
  const arg = args[i] as string;
  if (arg === "--token-file" || arg === "--runs") {
    const value = args[++i];
    if (value === undefined || value.startsWith("--")) fail(`${arg} needs a value`);
    if (arg === "--token-file") tokenFile = value;
    else runsPath = value;
  } else if (arg === "--token" || arg.startsWith("--token=")) {
    // The value is not echoed: it may be the token itself.
    fail("a token is never taken as an argument; set STRATUM_API_TOKEN or use --token-file");
  } else {
    fail("usage: launch-bar:status [--token-file <path>] [--runs <path>]");
  }
}

let runsText = "";
try {
  runsText = readFileSync(runsPath, "utf8");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
    fail(`could not read ${runsPath}: ${(error as Error).message}`);
  }
}

let token: string | undefined;
let production: ProductionRead;
try {
  token = tokenFile
    ? tokenFromFile(tokenFile, { stat: statSync, read: (path) => readFileSync(path, "utf8") })
    : process.env.STRATUM_API_TOKEN?.trim() || undefined;
} catch (error) {
  fail((error as Error).message);
}
if (token === undefined) {
  production = { status: "unknown", why: "no token" };
} else {
  let base: string;
  try {
    base = stratumBase(process.env.STRATUM_URL);
  } catch (error) {
    fail((error as Error).message);
  }
  production = await readProductionCost({
    base,
    token,
    project: process.env.STRATUM_PROJECT?.trim() || "@stratum/stratum",
    fetch: (url, init) => fetch(url, init),
  });
}

const status = launchBarStatus({
  runs: parseLaunchBarRuns(runsText),
  production,
  thresholds: LAUNCH_BAR,
});
console.log(renderLaunchBarStatus(status, LAUNCH_BAR));
