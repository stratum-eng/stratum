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
import { addComment, listComments } from "../storage/change-reviews";
import { getChange } from "../storage/changes";
import { projectPrincipal } from "../storage/github-installations";
import { SYSTEM_AUTHOR_ID } from "../storage/issues";
import type { Env } from "../types";
import type { Logger } from "../utils/logger";
import { type DeployLagEnv, githubGet, resolveProject } from "./deploy-lag";

/** KV key holding the last production commit this check saw. */
export const DEPLOYED_NOTES_KEY = "deployed-notes:last-commit";

/** Every note starts with this, which is how a change already noted is told. */
export const DEPLOYED_NOTE_PREFIX = "Deployed to production";

/** Notes posted per tick at most; the rest are posted on the next tick. */
export const MAX_NOTES_PER_TICK = 30;

/** How many `change.merged` events are read back: more than 90 days of merges
 * (the events' retention) for any project this is meant for. */
export const MERGED_EVENTS_LIMIT = 1000;

const COMMIT_SHA = /^[0-9a-f]{40}$/;

export type DeployedNotesEnv = DeployLagEnv & Pick<Env, "CF_VERSION_METADATA">;

export type DeployedNotesOutcome =
  | { status: "skipped"; why: string }
  | { status: "unchanged"; commit: string }
  | { status: "recorded"; commit: string }
  | { status: "rolled-back"; commit: string; previous: string }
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
 * `change.merged` events, newest merge first, each once.
 */
export async function changesMergedAt(
  db: D1Database,
  projectId: string,
  commits: ReadonlySet<string>,
): Promise<Array<{ changeId: string; commit: string }>> {
  const result = await db
    .prepare(
      "SELECT payload FROM events WHERE project_id = ? AND type = 'change.merged' ORDER BY created_at DESC LIMIT ?",
    )
    .bind(projectId, MERGED_EVENTS_LIMIT)
    .all<{ payload: string }>();
  const seen = new Set<string>();
  const found: Array<{ changeId: string; commit: string }> = [];
  for (const row of result.results) {
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload);
    } catch {
      continue;
    }
    if (payload === null || typeof payload !== "object") continue;
    const { changeId, commit } = payload as { changeId?: unknown; commit?: unknown };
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

    const compared = await githubGet(
      deps.fetch ?? fetch,
      token.data.token,
      `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/compare/${stored}...${commit}?per_page=250`,
    );
    if (!compared.ok) {
      return { status: "skipped", why: `GitHub compare answered ${compared.status}` };
    }
    const body = compared.body as CompareBody;
    if (body.status !== "ahead" && body.status !== "diverged") {
      // Behind (a rollback) or identical: nothing new reached production.
      await env.STATE.put(DEPLOYED_NOTES_KEY, commit);
      return { status: "rolled-back", commit, previous: stored };
    }
    const shas = new Set<string>();
    for (const entry of Array.isArray(body.commits) ? body.commits : []) {
      const sha = (entry as { sha?: unknown } | null)?.sha;
      if (typeof sha === "string") shas.add(sha.toLowerCase());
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
      // A change reverted after its merge is not what production runs.
      if (!change.success || change.data.status !== "merged") continue;
      if (change.data.projectId && change.data.projectId !== projectId) continue;
      const comments = await listComments(env.DB, logger, changeId);
      if (!comments.success) throw comments.error;
      const already = comments.data.some(
        (c) => c.authorId === SYSTEM_AUTHOR_ID && c.body.startsWith(DEPLOYED_NOTE_PREFIX),
      );
      if (already) continue;
      const added = await addComment(env.DB, logger, {
        changeId,
        authorType: "agent",
        authorId: SYSTEM_AUTHOR_ID,
        body: note,
      });
      if (!added.success) throw added.error;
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
