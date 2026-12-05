/**
 * Decide whether a `CI - Main Branch` run may still deploy (Stratum issue #3).
 *
 * Usage: node scripts/deploy-guard.mjs <environment> <run-sha> <main-head-sha>
 *
 * Two merges landing close together used to leave production on the older
 * commit: each deploy job had its own concurrency group with
 * `cancel-in-progress: true`, runs entered a group when they reached the deploy
 * job rather than when they started, and GitHub cancels whatever is already in
 * the group, with no notion of which commit is newer. A newer commit whose
 * tests finished first was cancelled by the older one, which then deployed.
 *
 * `ci.yml` now orders runs from the moment they start (a workflow-level group),
 * which is what keeps the newest run alive. This is the second half: a run whose
 * commit is no longer `main`'s head deploys nothing, because the run for the
 * newer commit is queued behind it and will. That also covers what ordering
 * cannot: re-running an old run's jobs, which used to redeploy an old commit
 * over a newer one.
 *
 * Writes `deploy=true|false` to `$GITHUB_OUTPUT`, and, when it skips, a notice
 * and a job summary saying so — a superseded deploy must not look like an
 * ordinary success. Exits non-zero when either SHA is missing or malformed:
 * deploying without knowing where `main` is would be the old behaviour, so a
 * guard that cannot see `main` fails rather than waving the deploy through.
 */
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * @param {string | undefined} runSha The commit this run was started for.
 * @param {string | undefined} headSha `main`'s head as the remote reports it now.
 * @returns {{ deploy: true } | { deploy: false, reason: "superseded" } | { error: string }}
 */
export function deployDecision(runSha, headSha) {
  const run = (runSha ?? "").trim().toLowerCase();
  const head = (headSha ?? "").trim().toLowerCase();
  if (!FULL_SHA.test(run)) return { error: `not a full commit SHA for this run: "${run}"` };
  if (!FULL_SHA.test(head)) return { error: `could not read main's head: "${head}"` };
  if (run === head) return { deploy: true };
  return { deploy: false, reason: "superseded" };
}

/** The job summary for a skipped deploy. */
export function supersededSummary(environment, runSha, headSha) {
  return [
    `## ⏭️ ${environment} deploy skipped: superseded`,
    "",
    `This run is for \`${runSha.slice(0, 7)}\`, but \`main\` is now at \`${headSha.slice(0, 7)}\`.`,
    `The run for \`${headSha.slice(0, 7)}\` deploys ${environment} instead, so nothing was deployed here.`,
    "",
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [environment, runSha, headSha] = process.argv.slice(2);
  if (!environment) {
    console.error("usage: node scripts/deploy-guard.mjs <environment> <run-sha> <main-head-sha>");
    process.exit(2);
  }
  const decision = deployDecision(runSha, headSha);
  if ("error" in decision) {
    console.error(`::error title=Deploy guard::${decision.error}`);
    process.exit(1);
  }
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `deploy=${decision.deploy}\n`);
  if (decision.deploy) {
    console.log(`✓ ${runSha.slice(0, 7)} is main's head; deploying ${environment}`);
  } else {
    const message = `${runSha.slice(0, 7)} is no longer main's head (${headSha.slice(0, 7)} is); skipping the ${environment} deploy`;
    console.log(`::notice title=${environment} deploy superseded::${message}`);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) appendFileSync(summary, supersededSummary(environment, runSha, headSha));
  }
}
