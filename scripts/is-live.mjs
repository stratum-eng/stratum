/**
 * Is a commit live on staging and production? (SI-81)
 *
 * Usage: npm run is-live -- <commit> [staging|production]
 *
 * Reads the commit each deployment was built from (`deployed.commit` in
 * `GET /api/health/simple`) and checks, with `git merge-base --is-ancestor`,
 * whether the given commit is that one or behind it. With no environment named
 * it checks both. A deployed commit the local clone does not have is fetched
 * from `origin` first.
 *
 * The deploy guard (`scripts/deploy-guard.mjs`) skips a merged commit's own
 * deploy when a newer one is queued, so "did my PR's run deploy?" is the wrong
 * question: this asks the deployment itself.
 *
 * Exits 0 when the commit is live everywhere asked, 1 when it is not live
 * somewhere, and 2 when that cannot be told (an unreachable deployment, one
 * that does not report its commit, or a commit git does not know).
 *
 * URLs default to the hosted instance; set `STRATUM_PRODUCTION_URL` or
 * `STRATUM_STAGING_URL` for another.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const DEFAULT_URLS = {
  production: "https://app.usestratum.dev",
  staging: "https://stratum-staging.jlmx.workers.dev",
};

const SHA = /^[0-9a-f]{7,40}$/;

/**
 * The deployed build out of a `/api/health/simple` body, or null when the body
 * does not report a commit.
 *
 * @param {unknown} body
 * @returns {{ commit: string, versionId: string | null, deployedAt: string | null } | null}
 */
export function deployedFromHealth(body) {
  const deployed = /** @type {{ deployed?: Record<string, unknown> } | null} */ (body)?.deployed;
  const commit = deployed?.commit;
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) return null;
  return {
    commit,
    versionId: typeof deployed?.versionId === "string" ? deployed.versionId : null,
    deployedAt: typeof deployed?.deployedAt === "string" ? deployed.deployedAt : null,
  };
}

/**
 * One line for one environment.
 *
 * @param {string} env
 * @param {{ live: boolean, deployed: { commit: string, deployedAt: string | null } } | { error: string }} result
 * @returns {string}
 */
export function describeResult(env, result) {
  if ("error" in result) return `${env}: unknown, ${result.error}`;
  const at = result.deployed.deployedAt ? `, deployed ${result.deployed.deployedAt}` : "";
  return `${env}: ${result.live ? "yes" : "no"} (running ${result.deployed.commit.slice(0, 12)}${at})`;
}

/**
 * The exit status for a set of results: 2 if any is unknown, else 1 if any is
 * not live, else 0.
 *
 * @param {Array<{ live: boolean } | { error: string }>} results
 * @returns {0 | 1 | 2}
 */
export function exitStatus(results) {
  if (results.some((r) => "error" in r)) return 2;
  if (results.some((r) => !r.live)) return 1;
  return 0;
}

/** @param {string[]} args */
function git(args) {
  return execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
}

/** @param {string} commit */
function haveCommit(commit) {
  try {
    git(["cat-file", "-e", `${commit}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} commit Full SHA of the commit asked about.
 * @param {string} env
 * @param {string} baseUrl
 */
async function check(commit, env, baseUrl) {
  let body;
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/api/health/simple`);
    if (!response.ok) return { error: `${baseUrl} answered HTTP ${response.status}` };
    body = await response.json();
  } catch (error) {
    return { error: `could not reach ${baseUrl}: ${error instanceof Error ? error.message : error}` };
  }
  const deployed = deployedFromHealth(body);
  if (deployed === null) return { error: `${baseUrl} does not report the commit it runs` };
  if (!haveCommit(deployed.commit)) {
    try {
      git(["fetch", "--quiet", "origin", deployed.commit]);
    } catch {
      return { error: `could not fetch the deployed commit ${deployed.commit} from origin` };
    }
  }
  try {
    git(["merge-base", "--is-ancestor", commit, deployed.commit]);
    return { live: true, deployed };
  } catch (error) {
    // Exit 1 is git's "not an ancestor"; anything else is a failure to tell.
    const status = /** @type {{ status?: number }} */ (error).status;
    if (status === 1) return { live: false, deployed };
    return { error: `git could not compare ${commit} with ${deployed.commit}` };
  }
}

/**
 * The command line, returning the exit status rather than calling
 * `process.exit`, which could cut off output still buffered for a pipe.
 *
 * @param {string[]} args
 * @returns {Promise<0 | 1 | 2>}
 */
async function main(args) {
  const [ref, only] = args;
  if (!ref || (only !== undefined && only !== "staging" && only !== "production")) {
    console.error("usage: npm run is-live -- <commit> [staging|production]");
    return 2;
  }
  let commit;
  try {
    commit = git(["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    if (SHA.test(ref)) {
      try {
        git(["fetch", "--quiet", "origin"]);
        commit = git(["rev-parse", "--verify", `${ref}^{commit}`]);
      } catch {
        // Falls through to the error below.
      }
    }
  }
  if (!commit) {
    console.error(`is-live: git does not know the commit "${ref}"`);
    return 2;
  }
  const envs = only ? [only] : ["staging", "production"];
  const results = [];
  for (const env of envs) {
    const url =
      env === "production"
        ? (process.env.STRATUM_PRODUCTION_URL ?? DEFAULT_URLS.production)
        : (process.env.STRATUM_STAGING_URL ?? DEFAULT_URLS.staging);
    const result = await check(commit, env, url);
    console.log(describeResult(env, result));
    results.push(result);
  }
  return exitStatus(results);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
