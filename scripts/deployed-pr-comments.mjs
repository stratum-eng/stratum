/**
 * Say on each pull request when it reached production (SI-81).
 *
 * Run by `ci.yml`'s production deploy, through actions/github-script, once the
 * deploy and its health check have passed:
 *
 *   const { commentOnDeployedPrs } = await import(`${process.env.GITHUB_WORKSPACE}/scripts/deployed-pr-comments.mjs`);
 *   await commentOnDeployedPrs({ github, context, core });
 *
 * The deploy guard (`scripts/deploy-guard.mjs`) skips a merged commit's own
 * deploy when a newer one is queued, so a pull request's own CI run is no
 * record of when it went live. This finds the commit production ran before this
 * deploy (the newest earlier successful `production` deployment), lists every
 * commit between it and this one, and comments once on each pull request merged
 * to `main` by those commits: "Deployed to production in run N (commit abc1234)".
 *
 * Best effort: a failure here is a warning, never a failed deploy. A pull
 * request that already carries the marker comment is skipped, so a re-run posts
 * nothing twice.
 */

export const MARKER = "<!-- stratum-deployed-production -->";

/** More than this many pull requests in one deploy is a backlog, not news. */
export const MAX_PRS = 30;

/**
 * The commit production ran before this deploy: the newest deployment of
 * another commit whose statuses include a success.
 *
 * @param {Array<{ sha: string, succeeded: boolean }>} deployments Newest first.
 * @param {string} currentSha The commit this run deployed.
 * @returns {string | null}
 */
export function previousDeploySha(deployments, currentSha) {
  for (const deployment of deployments) {
    if (deployment.sha !== currentSha && deployment.succeeded) return deployment.sha;
  }
  return null;
}

/**
 * The pull requests to comment on, from each commit's associated pull
 * requests: merged into `main`, each once, in the order first seen, capped.
 *
 * @param {Array<Array<{ number: number, merged_at: string | null, base: { ref: string } }>>} perCommit
 * @returns {number[]}
 */
export function mergedPrNumbers(perCommit) {
  const seen = new Set();
  for (const pulls of perCommit) {
    for (const pull of pulls) {
      if (pull.merged_at && pull.base?.ref === "main") seen.add(pull.number);
    }
  }
  return [...seen].slice(0, MAX_PRS);
}

/**
 * @param {{ runNumber: number, runUrl: string, sha: string }} args
 * @returns {string}
 */
export function commentBody({ runNumber, runUrl, sha }) {
  return `${MARKER}\nDeployed to production in [run ${runNumber}](${runUrl}) (commit \`${sha.slice(0, 7)}\`).`;
}

/**
 * @param {{ github: any, context: any, core: any }} args The github-script globals.
 */
export async function commentOnDeployedPrs({ github, context, core }) {
  const { owner, repo } = context.repo;
  const sha = context.sha;
  try {
    const { data: deployments } = await github.rest.repos.listDeployments({
      owner,
      repo,
      environment: "production",
      per_page: 20,
    });
    const checked = [];
    for (const deployment of deployments) {
      if (deployment.sha === sha) continue;
      const { data: statuses } = await github.rest.repos.listDeploymentStatuses({
        owner,
        repo,
        deployment_id: deployment.id,
        per_page: 20,
      });
      const succeeded = statuses.some((status) => status.state === "success");
      checked.push({ sha: deployment.sha, succeeded });
      if (succeeded) break;
    }
    const previous = previousDeploySha(checked, sha);
    if (previous === null) {
      core.notice("No earlier successful production deployment found; no pull requests commented on.");
      return;
    }

    const { data: comparison } = await github.rest.repos.compareCommits({
      owner,
      repo,
      base: previous,
      head: sha,
    });
    const perCommit = [];
    for (const commit of comparison.commits) {
      const { data: pulls } = await github.rest.repos.listPullRequestsAssociatedWithCommit({
        owner,
        repo,
        commit_sha: commit.sha,
      });
      perCommit.push(pulls);
    }
    const numbers = mergedPrNumbers(perCommit);
    const runUrl = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`;
    const body = commentBody({ runNumber: context.runNumber, runUrl, sha });

    for (const number of numbers) {
      const { data: comments } = await github.rest.issues.listComments({
        owner,
        repo,
        issue_number: number,
        per_page: 100,
      });
      if (comments.some((comment) => comment.body?.includes(MARKER))) continue;
      await github.rest.issues.createComment({ owner, repo, issue_number: number, body });
    }
    core.info(
      `Commented on ${numbers.length} pull request(s) deployed since ${previous.slice(0, 7)}.`,
    );
  } catch (error) {
    core.warning(
      `Could not comment on deployed pull requests: ${error instanceof Error ? error.message : error}`,
    );
  }
}
