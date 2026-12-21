/**
 * Say on each change merged in Stratum when it reached production (SI-296).
 *
 * `ci.yml` comments "Deployed to production" on each GitHub pull request a
 * production deploy carried (`scripts/deployed-pr-comments.mjs`, SI-81). A
 * change merged in Stratum has no merged pull request, so after the forge mode
 * cutover nothing said when it went live. This check does it from the running
 * Worker instead: what production runs is the commit this build was made from,
 * so a failed deploy, which leaves the old Worker running, notes nothing.
 *
 * Every five minutes it compares that commit with the one it saw last (kept in
 * KV). When the build has moved forward, it lists the commits between the two
 * on the project's GitHub repository, finds the changes whose Stratum merge
 * landed one of them (the project's `change.merged` events, which carry the
 * merge commit), and comments once on each change still merged: "Deployed to
 * production in commit abc1234". A rollback to an older commit notes nothing,
 * and the next deploy is measured from it; the comment's prefix keeps a change
 * from being noted twice. A first run, with no earlier commit seen, only
 * records the current one.
 *
 * Off unless `DEPLOY_LAG_PROJECT` names the Stratum project linked to the
 * GitHub repository this instance is built from (the same setting as the
 * deploy-lag alert, which needs the same two facts). Changes merged on GitHub
 * in layer mode are untouched: their pull requests get `ci.yml`'s comment.
 */
import { BUILD_COMMIT } from "../generated/build-commit";
import { resolveGitHubToken } from "../github/app-auth";
import { resolveGitHubRepo } from "../github/sync";
import { addCommentUnlessPrefixed } from "../storage/change-reviews";
import { getChange } from "../storage/changes";
import { projectPrincipal } from "../storage/github-installations";
import { SYSTEM_AUTHOR_ID } from "../storage/issues";
import type { Env } from "../types";
import { NotFoundError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type DeployLagEnv, githubGet, resolveProject } from "./deploy-lag";

/** KV key holding the last production commit this check saw. */
export const DEPLOYED_NOTES_KEY = "deployed-notes:last-commit";

/** Every note starts with this, which is how a change already noted is told. */
export const DEPLOYED_NOTE_PREFIX = "Deployed to production";

/** Notes posted per tick at most; the rest are posted on the next tick. */
export const MAX_NOTES_PER_TICK = 30;

/** Commit ids per query when matching merge events: D1 binds at most 100
 * parameters a statement, and the project id takes one. */
export const SHAS_PER_QUERY = 90;

/** Commits per page of a GitHub compare (GitHub's maximum), and pages read at most. */
export const COMPARE_PER_PAGE = 100;
export const MAX_COMPARE_PAGES = 25;

const COMMIT_SHA = /^[0-9a-f]{40}$/;

export type DeployedNotesEnv = DeployLagEnv & Pick<Env, "CF_VERSION_METADATA">;

export type DeployedNotesOutcome =
  | { status: "skipped"; why: string }
  | { status: "unchanged"; commit: string }
  | { status: "recorded"; commit: string }
  | { status: "rolled-back"; commit: string; previous: string }
  | {
      /** GitHub can't compare from the stored commit (gone after a force-push,
       * say) though it can read the repository: the baseline moved to this
       * build, and that range gets no notes. */
      status: "rebased";
      commit: string;
      previous: string;
    }
  | {
      status: "noted";
      commit: string;
      previous: string;
      noted: string[];
      /** Changes not yet looked at, left for the next tick once
       * {@link MAX_NOTES_PER_TICK} notes were posted. */
      remaining: number;
    };

export interface DeployedNotesDeps {
  /** The commit this Worker was built from. Defaults to {@link BUILD_COMMIT}. */
  commit?: string | null;
  fetch?: typeof fetch;
}

interface CompareBody {
  status?: unknown;
  total_commits?: unknown;
  commits?: unknown;
}

/** The note posted on a change. */
export function deployedNote(opts: {
  commit: string;
  owner: string;
  repo: string;
  deployedAt?: string | null;
}): string {
  const commitLink = `[\`${opts.commit.slice(0, 7)}\`](https://github.com/${opts.owner}/${opts.repo}/commit/${opts.commit})`;
  const when = opts.deployedAt ? ` It went live at ${opts.deployedAt}.` : "";
  return `${DEPLOYED_NOTE_PREFIX} in commit ${commitLink}.${when}`;
}

/**
 * The changes whose Stratum merge landed one of `commits`, from the project's
 * `change.merged` events, newest merge first, each once. Matched in SQL a batch
 * of commits at a time, so no merge in the range is missed however many events
 * the project has.
 */
export async function changesMergedAt(
  db: D1Database,
  projectId: string,
  commits: ReadonlySet<string>,
): Promise<Array<{ changeId: string; commit: string }>> {
  const all = [...commits];
  const rows: Array<{ payload: string; created_at: string }> = [];
  for (let i = 0; i < all.length; i += SHAS_PER_QUERY) {
    const batch = all.slice(i, i + SHAS_PER_QUERY);
    const result = await db
      .prepare(
        // A merge on GitHub (`via: "github"`, SI-283) is left out: its pull
        // request gets ci.yml's own comment.
        `SELECT payload, created_at FROM events WHERE project_id = ? AND type = 'change.merged' AND lower(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.commit') END) IN (${batch.map(() => "?").join(", ")}) AND (CASE WHEN json_valid(payload) THEN json_extract(payload, '$.via') END) IS NOT 'github'`,
      )
      .bind(projectId, ...batch)
      .all<{ payload: string; created_at: string }>();
    rows.push(...result.results);
  }
  rows.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  const seen = new Set<string>();
  const found: Array<{ changeId: string; commit: string }> = [];
  for (const row of rows) {
    // The query matched on the payload's commit, so it is a valid JSON object.
    const { changeId, commit } = JSON.parse(row.payload) as {
      changeId?: unknown;
      commit?: unknown;
    };
    if (typeof changeId !== "string" || typeof commit !== "string") continue;
    const sha = commit.toLowerCase();
    if (!commits.has(sha) || seen.has(changeId)) continue;
    seen.add(changeId);
    found.push({ changeId, commit: sha });
  }
  return found;
}

/**
 * One tick. Never throws: a failure is logged and reported as skipped, and the
 * last commit seen is kept, so the next tick tries the same range again.
 */
export async function noteDeployedChanges(
  env: DeployedNotesEnv,
  logger: Logger,
  deps: DeployedNotesDeps = {},
): Promise<DeployedNotesOutcome> {
  const projectPath = env.DEPLOY_LAG_PROJECT?.trim();
  if (!projectPath) return { status: "skipped", why: "DEPLOY_LAG_PROJECT is not set" };
  const commit = (deps.commit === undefined ? BUILD_COMMIT : deps.commit)?.toLowerCase() ?? null;
  if (!commit || !COMMIT_SHA.test(commit)) {
    return { status: "skipped", why: "this build does not know its commit" };
  }

  try {
    const stored = (await env.STATE.get(DEPLOYED_NOTES_KEY))?.toLowerCase() ?? null;
    if (stored === commit) return { status: "unchanged", commit };
    if (!stored || !COMMIT_SHA.test(stored)) {
      // Nothing to measure from: the deploys before this one are not ours to note.
      await env.STATE.put(DEPLOYED_NOTES_KEY, commit);
      return { status: "recorded", commit };
    }

    const project = await resolveProject(env, projectPath, logger);
    if (!project) return { status: "skipped", why: `${projectPath} was not found` };
    const repo = resolveGitHubRepo(project);
    if (!repo) return { status: "skipped", why: `${projectPath} is not linked to GitHub` };
    const token = await resolveGitHubToken(
      env,
      { owner: repo.owner, repo: repo.repo, principal: projectPrincipal(project) },
      logger,
    );
    if (!token.success) {
      return { status: "skipped", why: `no GitHub credential: ${token.error.message}` };
    }

    const comparePath = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/compare/${stored}...${commit}?per_page=${COMPARE_PER_PAGE}`;
    const doFetch = deps.fetch ?? fetch;
    const shas = new Set<string>();
    let listed = 0;
    for (let page = 1; page <= MAX_COMPARE_PAGES; page++) {
      const compared = await githubGet(doFetch, token.data.token, `${comparePath}&page=${page}`);
      if (!compared.ok) {
        const why = `GitHub compare answered ${compared.status}`;
        if (page === 1 && (compared.status === 404 || compared.status === 422)) {
          // Either the stored commit is gone (a force-push, a history
          // rewrite) or the credential lost the repository: both answer 404.
          // Only a readable repository says it is the commit, and only then
          // does the baseline move, or every later tick would fail the same
          // way and no change would ever be noted again.
          const repoRead = await githubGet(
            doFetch,
            token.data.token,
            `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`,
          );
          if (repoRead.ok) {
            logger.warn("Deployed-change notes moved past a range GitHub can't compare", {
              previous: stored,
              commit,
              status: compared.status,
            });
            await env.STATE.put(DEPLOYED_NOTES_KEY, commit);
            return { status: "rebased", commit, previous: stored };
          }
        }
        logger.warn("Deployed-change notes could not compare; retrying next tick", {
          previous: stored,
          commit,
          status: compared.status,
        });
        return { status: "skipped", why };
      }
      const body = compared.body as CompareBody;
      if (body.status !== "ahead" && body.status !== "diverged") {
        // Behind (a rollback) or identical: nothing new reached production.
        await env.STATE.put(DEPLOYED_NOTES_KEY, commit);
        return { status: "rolled-back", commit, previous: stored };
      }
      const entries = Array.isArray(body.commits) ? body.commits : [];
      for (const entry of entries) {
        const sha = (entry as { sha?: unknown } | null)?.sha;
        if (typeof sha === "string") shas.add(sha.toLowerCase());
      }
      listed += entries.length;
      const total = typeof body.total_commits === "number" ? body.total_commits : listed;
      if (entries.length === 0 || listed >= total) break;
      if (page === MAX_COMPARE_PAGES) {
        // Thousands of commits in one deploy: note what was read and say so.
        // Merges past this point get no note; that is accepted (SI-315), as no
        // deploy here carries anything like this many commits.
        logger.warn("Deployed-change notes read only part of a long range", {
          previous: stored,
          commit,
          listed,
          total,
        });
      }
    }

    const projectId = project.id;
    const merged = await changesMergedAt(env.DB, projectId, shas);
    const note = deployedNote({
      commit,
      owner: repo.owner,
      repo: repo.repo,
      deployedAt: env.CF_VERSION_METADATA?.timestamp || null,
    });
    const noted: string[] = [];
    let remaining = 0;
    for (const [index, { changeId }] of merged.entries()) {
      // Changes already noted or reverted cost a read, not a slot: only new
      // notes count toward the cap, so a long range is worked through.
      if (noted.length >= MAX_NOTES_PER_TICK) {
        remaining = merged.length - index;
        break;
      }
      const change = await getChange(env.DB, logger, changeId);
      if (!change.success) {
        // A change deleted since is skipped; any other failure keeps the old
        // commit so the next tick reads the range again (SI-315).
        if (change.error instanceof NotFoundError) continue;
        throw change.error;
      }
      // A change reverted after its merge is not what production runs.
      if (change.data.status !== "merged") continue;
      if (change.data.projectId && change.data.projectId !== projectId) continue;
      // One statement checks for an earlier note and adds this one, so two
      // overlapping ticks cannot both note the same change.
      const added = await addCommentUnlessPrefixed(env.DB, logger, {
        changeId,
        authorType: "agent",
        authorId: SYSTEM_AUTHOR_ID,
        body: note,
        prefix: DEPLOYED_NOTE_PREFIX,
      });
      if (!added.success) throw added.error;
      if (!added.data) continue;
      noted.push(changeId);
    }

    // Moved on only once every change in the range is noted, so a tick that
    // stops early, or fails part way, picks the same range up next time.
    if (remaining === 0) await env.STATE.put(DEPLOYED_NOTES_KEY, commit);
    logger.info("Noted deployed changes", {
      commit,
      previous: stored,
      noted: noted.length,
      remaining,
    });
    return { status: "noted", commit, previous: stored, noted, remaining };
  } catch (error) {
    logger.warn("Deployed-change notes could not run", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: "skipped", why: "the check failed" };
  }
}
