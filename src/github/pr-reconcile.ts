/**
 * Bring promoted changes in line with their pull requests on GitHub (Stratum
 * issue #20).
 *
 * The `closed` webhook is how a promoted change learns its pull request merged.
 * It looked the change up by the project's UUID in a column that holds the
 * display name for every change opened through the API or MCP, so for those
 * changes every delivery was dropped and they stayed `promoted` for good. The
 * lookup is fixed in `getChangeByGitHubBranch`; this module covers the
 * deliveries already lost, and any lost later, by asking GitHub directly:
 *
 * - after every successful sync of a project (which backfills the stuck ones);
 * - in the background when someone views a promoted change, throttled.
 *
 * Layer mode only: a project that mirrors to GitHub merges in Stratum, and a
 * pull request closed there says nothing about its changes. Nothing here
 * throws: a failure is logged and the change is left as it was.
 */
import type { KVNamespace } from "@cloudflare/workers-types";
import { nudgeEvent } from "../queue/events";
import {
  type ChangeProjectScope,
  closeChangeForPullRequest,
  listPromotedChanges,
  type PullRequestClosedEvent,
  recordGithubPrLink,
} from "../storage/changes";
import { projectPrincipal } from "../storage/github-installations";
import { layerModeAllowed, pushMirrorMode } from "../storage/push-mirrors";
import { type Change, type Env, type ProjectEntry, projectDisplayName, type Queue } from "../types";
import type { Logger } from "../utils/logger";
import { resolveGitHubToken } from "./app-auth";
import { GitHubClient } from "./client";
import { resolveGitHubRepo } from "./sync";

/** The most promoted changes one reconcile pass asks GitHub about. */
export const RECONCILE_BATCH_LIMIT = 50;

/**
 * A change promoted more recently than this is left to its webhooks: GitHub
 * can still be opening the pull request.
 */
export const RECONCILE_MIN_AGE_MS = 2 * 60_000;

/** At most one view-triggered reconcile per change per this long (KV's floor). */
const VIEW_THROTTLE_SECONDS = 60;

export function changeProjectScope(project: ProjectEntry): ChangeProjectScope {
  return { id: project.id, displayName: projectDisplayName(project) };
}

/**
 * The change with its project's id filled in where the row has none (a change
 * opened before project ids were stored), so the event its pull request's
 * closing records is keyed to the project, as a merge in Stratum is.
 */
export function withProjectId<T extends Pick<Change, "projectId">>(
  change: T,
  project: Pick<ProjectEntry, "id">,
): T {
  return change.projectId !== undefined ? change : { ...change, projectId: project.id };
}

/** What a pull request's closing says about its change. */
export interface PullRequestClosed {
  merged: boolean;
  /** GitHub's `merged_at`, when it merged. */
  mergedAt?: string;
  /** GitHub's `merge_commit_sha`, when it merged. */
  mergeCommit?: string;
  /** The login of whoever merged it on GitHub, when GitHub says. */
  mergedBy?: string;
}

/**
 * Record that a change's pull request closed: `merged` (at GitHub's time) when
 * it merged, `rejected` otherwise. Both writes are conditional, so a replayed
 * or late event never moves a change out of `merged`.
 *
 * The write that moves the change also announces it, as a merge or rejection
 * in Stratum does (SI-283): `change.merged` with the merge commit, or
 * `change.rejected`, in the same payload shape, so the activity feed shows it
 * and linked issues close. The status and the event's outbox row are written
 * in one batch, so a failure can't leave a merged change with no event for a
 * retry to add. A write that changes nothing (a replayed webhook, or a
 * reconcile after the webhook) announces nothing, so each fires once.
 *
 * @returns the status written, or null when the change was already final.
 */
export async function applyPullRequestClosed(
  db: D1Database,
  logger: Logger,
  change: Pick<Change, "id" | "project" | "projectId" | "title">,
  closed: PullRequestClosed,
  events: Queue | null = null,
): Promise<"merged" | "rejected" | null> {
  const event: PullRequestClosedEvent = closed.merged
    ? {
        type: "change.merged",
        project: change.project,
        payload: {
          changeId: change.id,
          commit: closed.mergeCommit ?? "",
          via: "github",
          ...(closed.mergedBy !== undefined ? { githubMergedBy: closed.mergedBy } : {}),
          ...(change.title ? { title: change.title } : {}),
        },
      }
    : {
        type: "change.rejected",
        project: change.project,
        payload: { changeId: change.id, via: "github" },
      };
  if (change.projectId !== undefined) event.projectId = change.projectId;

  const result = await closeChangeForPullRequest(
    db,
    logger,
    change.id,
    {
      merged: closed.merged,
      ...(closed.mergedAt !== undefined ? { mergedAt: closed.mergedAt } : {}),
    },
    event,
  );
  if (!result.success) {
    logger.warn("Could not record a closed pull request on its change", {
      changeId: change.id,
      merged: closed.merged,
      error: result.error.message,
    });
    return null;
  }
  if (result.data.transitioned) {
    await nudgeEvent(events, result.data.eventId, event.type, logger);
    return closed.merged ? "merged" : "rejected";
  }
  if (closed.merged) {
    // Already merged (or reverted) in Stratum: still record that its pull
    // request closed.
    await recordGithubPrLink(db, logger, change.id, { githubPrState: "closed" });
  }
  return null;
}

/** The fields reconciliation reads from GitHub's pull request, checked. */
function readPullRequest(
  data: unknown,
): (PullRequestClosed & { state: "open" | "closed"; draft?: boolean }) | null {
  if (typeof data !== "object" || data === null) return null;
  const pr = data as Record<string, unknown>;
  if (pr.state !== "open" && pr.state !== "closed") return null;
  const mergedBy = (pr.merged_by as { login?: unknown } | null | undefined)?.login;
  return {
    state: pr.state,
    merged: pr.merged === true,
    ...(typeof pr.merged_at === "string" ? { mergedAt: pr.merged_at } : {}),
    ...(typeof pr.merge_commit_sha === "string" ? { mergeCommit: pr.merge_commit_sha } : {}),
    ...(typeof mergedBy === "string" ? { mergedBy } : {}),
    ...(typeof pr.draft === "boolean" ? { draft: pr.draft } : {}),
  };
}

/**
 * Ask GitHub about one promoted change's pull request and record what changed:
 * closed (merged or not), or its draft flag.
 *
 * @returns the status written, or null when nothing changed.
 */
export async function reconcilePromotedChange(
  db: D1Database,
  logger: Logger,
  client: Pick<GitHubClient, "getPullRequest">,
  repo: { owner: string; repo: string },
  change: Change,
  events: Queue | null = null,
): Promise<"merged" | "rejected" | null> {
  if (change.status !== "promoted" || change.githubPrNumber === undefined) return null;
  try {
    const owner = change.githubOwner ?? repo.owner;
    const name = change.githubRepo ?? repo.repo;
    const fetched = await client.getPullRequest(owner, name, change.githubPrNumber);
    if (!fetched.success) {
      logger.warn("Could not read a promoted change's pull request", {
        changeId: change.id,
        prNumber: change.githubPrNumber,
        status: fetched.status,
      });
      return null;
    }
    const pr = readPullRequest(fetched.data);
    if (pr === null) {
      logger.warn("Unexpected pull request shape from GitHub", { changeId: change.id });
      return null;
    }
    if (pr.state === "closed") {
      const written = await applyPullRequestClosed(
        db,
        logger,
        change,
        {
          merged: pr.merged,
          ...(pr.mergedAt !== undefined ? { mergedAt: pr.mergedAt } : {}),
          ...(pr.mergeCommit !== undefined ? { mergeCommit: pr.mergeCommit } : {}),
          ...(pr.mergedBy !== undefined ? { mergedBy: pr.mergedBy } : {}),
        },
        events,
      );
      if (written !== null) {
        logger.info("Reconciled a promoted change with its closed pull request", {
          changeId: change.id,
          prNumber: change.githubPrNumber,
          status: written,
        });
      }
      return written;
    }
    if (pr.draft !== undefined && pr.draft !== change.githubPrDraft) {
      await recordGithubPrLink(db, logger, change.id, { githubPrDraft: pr.draft });
    }
    return null;
  } catch (error) {
    logger.warn("Reconciling a promoted change failed", {
      changeId: change.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** A GitHub client for the project's repository, or null in forge mode or without one. */
async function layerModeClient(
  env: Env,
  logger: Logger,
  project: ProjectEntry,
): Promise<{ client: GitHubClient; repo: { owner: string; repo: string } } | null> {
  const repo = resolveGitHubRepo(project);
  if (repo === null) return null;
  const mode = await pushMirrorMode(env.DB, logger, project.id);
  if (!layerModeAllowed(mode)) return null;
  const token = await resolveGitHubToken(
    env,
    { owner: repo.owner, repo: repo.repo, principal: projectPrincipal(project), project },
    logger,
  );
  if (!token.success) {
    logger.warn("No GitHub credential; skipping promoted-change reconcile", {
      projectId: project.id,
      error: token.error.message,
    });
    return null;
  }
  return { client: new GitHubClient(token.data.token, logger), repo };
}

/** Where a project's next reconcile pass starts. See {@link reconcilePromotedChanges}. */
type ReconcileCursor = { promotedAt: string; id: string };

function reconcileCursorKey(projectId: string): string {
  return `pr_reconcile_cursor:${projectId}`;
}

async function readReconcileCursor(
  kv: KVNamespace,
  logger: Logger,
  projectId: string,
): Promise<ReconcileCursor | undefined> {
  try {
    const raw = await kv.get(reconcileCursorKey(projectId));
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw) as Partial<ReconcileCursor>;
    if (typeof parsed.promotedAt !== "string" || typeof parsed.id !== "string") return undefined;
    return { promotedAt: parsed.promotedAt, id: parsed.id };
  } catch (error) {
    // A lost cursor only means this pass starts from the oldest again.
    logger.warn("Could not read the promoted-change reconcile cursor", {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/** Store where the next pass starts, or clear it so the next pass starts over. */
async function writeReconcileCursor(
  kv: KVNamespace,
  logger: Logger,
  projectId: string,
  next: ReconcileCursor | undefined,
): Promise<void> {
  try {
    if (next === undefined) await kv.delete(reconcileCursorKey(projectId));
    else await kv.put(reconcileCursorKey(projectId), JSON.stringify(next));
  } catch (error) {
    logger.warn("Could not store the promoted-change reconcile cursor", {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Reconcile up to {@link RECONCILE_BATCH_LIMIT} of a project's promoted
 * changes in promotion order, skipping ones promoted in the last
 * {@link RECONCILE_MIN_AGE_MS}.
 *
 * A project with more open pull requests than one batch holds is paged
 * through: a full batch leaves a cursor in KV after its last change, and the
 * next pass carries on from there, starting over once a pass comes back short.
 * Without it, the oldest {@link RECONCILE_BATCH_LIMIT} still-open pull requests
 * were asked about on every pass and newer ones never were (SI-49).
 *
 * @returns how many changes moved to merged or rejected.
 */
export async function reconcilePromotedChanges(
  env: Env,
  logger: Logger,
  project: ProjectEntry,
  now: Date = new Date(),
): Promise<number> {
  try {
    const cursor = await readReconcileCursor(env.STATE, logger, project.id);
    const listed = await listPromotedChanges(
      env.DB,
      logger,
      changeProjectScope(project),
      RECONCILE_BATCH_LIMIT,
      cursor,
    );
    if (!listed.success) return 0;
    const last = listed.data.at(-1);
    if (listed.data.length >= RECONCILE_BATCH_LIMIT && last !== undefined) {
      // A change with no promotion time stands at "", as the listing orders it.
      await writeReconcileCursor(env.STATE, logger, project.id, {
        promotedAt: last.promotedAt ?? "",
        id: last.id,
      });
    } else if (cursor !== undefined) {
      await writeReconcileCursor(env.STATE, logger, project.id, undefined);
    }
    if (listed.data.length === 0) return 0;
    const due = listed.data.filter((change) => isDue(change, now));
    if (due.length === 0) return 0;
    const github = await layerModeClient(env, logger, project);
    if (github === null) return 0;
    let moved = 0;
    for (const change of due) {
      const written = await reconcilePromotedChange(
        env.DB,
        logger,
        github.client,
        github.repo,
        withProjectId(change, project),
        env.EVENTS_QUEUE ?? null,
      );
      if (written !== null) moved++;
    }
    if (moved > 0) logger.info("Reconciled promoted changes", { projectId: project.id, moved });
    return moved;
  } catch (error) {
    logger.warn("Reconciling promoted changes failed", {
      projectId: project.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

function isDue(change: Change, now: Date): boolean {
  if (change.promotedAt === undefined) return true;
  const promoted = Date.parse(change.promotedAt);
  return Number.isNaN(promoted) || now.getTime() - promoted >= RECONCILE_MIN_AGE_MS;
}

/** Claims this change's view-triggered reconcile for the next minute. */
async function claimViewReconcile(kv: KVNamespace, logger: Logger, changeId: string) {
  const key = `pr_reconcile:${changeId}`;
  try {
    if ((await kv.get(key)) !== null) return false;
    await kv.put(key, "1", { expirationTtl: VIEW_THROTTLE_SECONDS });
    return true;
  } catch (error) {
    logger.warn("KV error claiming a pull request reconcile", {
      changeId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * When someone views a promoted change, check its pull request in the
 * background: at most once a minute per change, and not for one promoted in
 * the last {@link RECONCILE_MIN_AGE_MS}. The view shows what is stored; the
 * next one shows the result.
 */
export function reconcileOnView(
  env: Env,
  logger: Logger,
  project: ProjectEntry,
  change: Change,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  now: Date = new Date(),
): void {
  if (waitUntil === undefined) return;
  if (change.status !== "promoted" || change.githubPrNumber === undefined) return;
  if (!isDue(change, now)) return;
  // All of it in the background, the throttle's KV round trip included: the
  // page never waits on this.
  waitUntil(
    (async () => {
      if (!(await claimViewReconcile(env.STATE, logger, change.id))) return;
      const github = await layerModeClient(env, logger, project);
      if (github === null) return;
      await reconcilePromotedChange(
        env.DB,
        logger,
        github.client,
        github.repo,
        withProjectId(change, project),
        env.EVENTS_QUEUE ?? null,
      );
    })().catch((error: unknown) => {
      logger.warn("View-triggered pull request reconcile failed", {
        changeId: change.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }),
  );
}
