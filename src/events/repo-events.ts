/**
 * Artifacts repo events (SI-43): react to a push the moment it lands instead
 * of finding out on the next page view or sweep.
 *
 * Cloudflare delivers `cf.artifacts.repo.pushed` for every repo in the Worker's
 * Artifacts namespace to the `RepoEventsWorkflow` (src/workflows/repo-events.ts)
 * through a `triggers.events` entry in wrangler.toml. This module is what the
 * Workflow runs: it turns the event into one of two actions.
 *
 * - **A project's default branch moved:** rewrite the repo snapshot, which
 *   merge freshness reads as the project's head (merges never rewrote it), and
 *   request the push mirror, so a push that did not come through a Stratum
 *   merge still reaches GitHub without waiting for the five-minute sweep.
 * - **A workspace moved:** build the diff for its open change now and store
 *   it, so the change page's first view after a push is a cache hit. When the
 *   base branch's policy sets `evaluateOnPush: true` (SI-150, off by default),
 *   start an evaluation of the new revision instead, which builds and stores
 *   that same diff. A revision already evaluated, or a change already being
 *   evaluated, is left alone, so a push spends at most one evaluation.
 *
 * - **A project import finished (SI-150):** `cf.artifacts.repo.imported`
 *   finishes an import whose own call stopped waiting (it gives up after two
 *   minutes, and the import is marked failed) while Artifacts went on to
 *   finish it. An import still running is left to its job; the Workflow looks
 *   again a few minutes later.
 *
 * The event is a hint, never the truth. Delivery order and retries are not
 * documented, so an event can arrive twice, late or out of order. Nothing in
 * it is written anywhere: the repo name only picks which project or workspace
 * to look at, and that pick must match the remote Stratum itself stored for
 * it. Every action re-reads the current tips natively and is safe to repeat.
 * An event Stratum does not recognise does nothing.
 */
import { loadPolicy } from "../evaluation";
import { llmProviderCatalog } from "../evaluation/llm-providers";
import { requestPushMirror } from "../github/mirror";
import { finishImport } from "../queue/import-queue";
import { cacheEvaluatedDiff } from "../services/change-diff";
import { workspaceDiff } from "../services/change-flow";
import { dispatchEvaluationRun } from "../services/evaluation-run";
import { withArtifactsRepo } from "../storage/artifacts-reads";
import {
  claimChangeDiffRefreshFor,
  readChangeDiffCache,
  releaseChangeDiffRefresh,
} from "../storage/change-diff-cache";
import {
  beginEvaluationRun,
  newEvaluationRunId,
  TERMINAL_CHANGE_STATUSES,
} from "../storage/change-evaluation";
import { listOpenChangesForWorkspace } from "../storage/changes";
import { artifactsRepoNameFromRemote, freshRepoToken } from "../storage/git-ops";
import {
  getImportProgress,
  recoverStalledImport,
  STALLED_THRESHOLD_MS,
  updateImportProgressById,
  updateImportStatus,
} from "../storage/imports";
import { toArtifactsRef } from "../storage/native-reads";
import { artifactsRepoOwner } from "../storage/project-repo";
import { readRepoSnapshot, writeSnapshotFromRepo } from "../storage/repo-snapshot";
import { getProjectById, getProjectByPath, getWorkspace } from "../storage/state";
import {
  type Change,
  type Env,
  type ImportStatus,
  type ProjectEntry,
  projectDefaultBranch,
  projectDisplayName,
} from "../types";
import type { Logger } from "../utils/logger";

/** The fields of `cf.artifacts.repo.pushed` this module reads. */
export interface RepoPushedEvent {
  repoName: string;
  ref: string;
  after: string;
}

/** The fields of `cf.artifacts.repo.imported` this module reads (SI-150). */
export interface RepoImportedEvent {
  repoName: string;
  /** The URL Artifacts imported from. */
  sourceUrl: string;
  /** The branch Artifacts imported. */
  branch: string;
  /** When Artifacts sent the event, in milliseconds since the epoch. */
  sentAt: number;
}

/** What handling one event did, for the Workflow's log and the tests. */
export type RepoEventOutcome =
  | { kind: "ignored"; reason: string }
  /**
   * An import event: `running` means the import's own job still holds it, so
   * the Workflow looks again later; the others are how finishing it ended.
   */
  | {
      kind: "import";
      projectId: string;
      action: "running" | "completed" | "cancelled" | "failed" | "dropped";
    }
  | { kind: "project"; projectId: string; snapshot: boolean; mirror: boolean }
  | {
      kind: "workspace";
      projectId: string;
      workspace: string;
      diff: "built" | "cached" | "skipped";
      /** Set when the push started an evaluation (`evaluateOnPush`, SI-150). */
      evaluation?: "started";
    };

/** Repo names Stratum creates: project `<ns>__<slug>`, or a workspace name. */
const REPO_NAME = /^[\w-]{1,200}$/;
const SHA = /^[0-9a-f]{40}$/;
/** Git refs are short; anything longer is not one Stratum acts on. */
const MAX_REF_LENGTH = 1024;

/**
 * The fields of a pushed event, or null when the message is not one, or is
 * not shaped the way the documented schema says (version 1).
 */
export function parseRepoPushedEvent(message: unknown): RepoPushedEvent | null {
  if (typeof message !== "object" || message === null) return null;
  const event = message as {
    type?: unknown;
    source?: { type?: unknown; repoName?: unknown };
    payload?: { ref?: unknown; after?: unknown };
  };
  if (event.type !== "cf.artifacts.repo.pushed") return null;
  const repoName = event.source?.repoName;
  const ref = event.payload?.ref;
  const after = event.payload?.after;
  if (typeof repoName !== "string" || !REPO_NAME.test(repoName)) return null;
  if (typeof ref !== "string" || !ref.startsWith("refs/") || ref.length > MAX_REF_LENGTH) {
    return null;
  }
  if (typeof after !== "string" || !SHA.test(after)) return null;
  return { repoName, ref, after };
}

/** Branch names Stratum imports: git's own rules are looser, but never this long. */
const MAX_BRANCH_LENGTH = 255;
/** Longest source URL worth comparing; Stratum's own limit is lower. */
const MAX_SOURCE_URL_LENGTH = 2048;

/**
 * The fields of an imported event, or null when the message is not one, or is
 * not shaped the way the documented schema says (version 1). The source URL,
 * branch and timestamp are required: they are what ties the event to one
 * import, so an event without them finishes nothing.
 */
export function parseRepoImportedEvent(message: unknown): RepoImportedEvent | null {
  if (typeof message !== "object" || message === null) return null;
  const event = message as {
    type?: unknown;
    source?: { repoName?: unknown };
    payload?: { sourceUrl?: unknown; branch?: unknown };
    metadata?: { eventTimestamp?: unknown };
  };
  if (event.type !== "cf.artifacts.repo.imported") return null;
  const repoName = event.source?.repoName;
  if (typeof repoName !== "string" || !REPO_NAME.test(repoName)) return null;
  const sourceUrl = event.payload?.sourceUrl;
  if (typeof sourceUrl !== "string" || sourceUrl.length > MAX_SOURCE_URL_LENGTH) return null;
  const branch = event.payload?.branch;
  if (typeof branch !== "string" || branch.length === 0 || branch.length > MAX_BRANCH_LENGTH) {
    return null;
  }
  const sent = event.metadata?.eventTimestamp;
  const sentAt = typeof sent === "string" ? Date.parse(sent) : Number.NaN;
  if (!Number.isFinite(sentAt)) return null;
  return { repoName, sourceUrl, branch, sentAt };
}

/**
 * A source URL reduced to what names the repository: lower-case host, no
 * credentials, query, fragment, trailing slash or `.git`. Null for anything
 * that is not an http(s) URL.
 */
export function comparableSourceUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const path = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
  return `${parsed.host.toLowerCase()}${path}`;
}

/** The project whose Artifacts repo is `repoName`, if Stratum stored one. */
export async function projectForRepo(
  env: Pick<Env, "STATE">,
  repoName: string,
  logger: Logger,
): Promise<ProjectEntry | null> {
  // A moved project keeps its repo under its old path's name (SI-254): the
  // index says which project owns it. Like the path guess below, it counts only
  // when that project's stored remote IS this repo.
  const ownerId = await artifactsRepoOwner(env.STATE, repoName).catch(() => null);
  if (ownerId) {
    const owner = await getProjectById(env.STATE, ownerId, logger);
    if (owner.success && artifactsRepoNameFromRemote(owner.data.remote) === repoName) {
      return owner.data;
    }
  }
  const split = repoName.indexOf("__");
  if (split <= 0 || split + 2 >= repoName.length) return null;
  const namespace = repoName.slice(0, split);
  const slug = repoName.slice(split + 2);
  // The repo name drops the `@` a user namespace carries, so both forms map
  // to it. Only the one whose stored remote IS this repo counts.
  for (const candidate of [`@${namespace}`, namespace]) {
    const found = await getProjectByPath(env.STATE, candidate, slug, logger);
    if (found.success && artifactsRepoNameFromRemote(found.data.remote) === repoName) {
      return found.data;
    }
  }
  return null;
}

/**
 * The projects with an unfinished change from a workspace named `repoName`.
 * A workspace's repo is named for the workspace alone, so its project comes
 * from the change that was opened from it. Every match is returned (no
 * limit): stale rows for a same-named workspace in other projects must not
 * crowd out the one whose stored remote is this repo. The caller stops at the
 * first project whose workspace remote matches, newest change first.
 */
async function projectsWithOpenChangeFrom(
  db: D1Database,
  repoName: string,
): Promise<{ projectId: string; displayName: string }[]> {
  const rows = await db
    .prepare(
      `SELECT project_id, project FROM changes WHERE workspace = ? AND project_id IS NOT NULL AND status NOT IN ('merged', 'rejected', 'reverted', 'external') GROUP BY project_id, project ORDER BY MAX(created_at) DESC`,
    )
    .bind(repoName)
    .all<{ project_id: string; project: string }>();
  return rows.results.map((row) => ({ projectId: row.project_id, displayName: row.project }));
}

/**
 * The project with id `projectId`, found by the `@ns/slug` the change row
 * names (one KV read) and checked against the id, before falling back to the
 * full scan `getProjectById` does.
 */
export async function projectByIdAndName(
  env: Pick<Env, "STATE">,
  projectId: string,
  displayName: string,
  logger: Logger,
): Promise<ProjectEntry | null> {
  const slash = displayName.lastIndexOf("/");
  if (slash > 0 && slash < displayName.length - 1) {
    const byPath = await getProjectByPath(
      env.STATE,
      displayName.slice(0, slash),
      displayName.slice(slash + 1),
      logger,
    );
    if (byPath.success && byPath.data.id === projectId) return byPath.data;
  }
  const byId = await getProjectById(env.STATE, projectId, logger);
  return byId.success ? byId.data : null;
}

/** Everything a handler reaches for, so tests can replace any of it. */
export interface RepoEventDeps {
  workspaceDiff: typeof workspaceDiff;
  cacheEvaluatedDiff: typeof cacheEvaluatedDiff;
  writeSnapshotFromRepo: typeof writeSnapshotFromRepo;
  requestPushMirror: typeof requestPushMirror;
  readLiveTip: typeof readLiveTip;
  finishImport: typeof finishImport;
  evaluateOnPushEnabled: typeof evaluateOnPushEnabled;
  startPushEvaluation: typeof startPushEvaluation;
}

/**
 * Whether the project's base branch policy sets `evaluateOnPush: true`. Read
 * from the base branch, never the change, so a change cannot turn it on for
 * itself. A policy that cannot be read, or is invalid, counts as off.
 */
export async function evaluateOnPushEnabled(
  env: Env,
  project: ProjectEntry,
  logger: Logger,
): Promise<boolean> {
  const token = await freshRepoToken(env.ARTIFACTS, project.remote, "read", logger);
  if (!token.success) return false;
  try {
    const policy = await loadPolicy(
      project.remote,
      token.data,
      logger,
      projectDefaultBranch(project),
      llmProviderCatalog(env, logger),
      { artifacts: env.ARTIFACTS },
    );
    return policy.configError === undefined && policy.evaluateOnPush === true;
  } catch {
    return false;
  }
}

/**
 * Start an evaluation of a change on behalf of the person who opened it, the
 * same way the evaluate route does with a queue bound. False when the change
 * could not take one (it finished in the meantime).
 */
export async function startPushEvaluation(
  env: Env,
  logger: Logger,
  changeId: string,
  requestedBy: string,
): Promise<boolean> {
  const runId = newEvaluationRunId();
  const begun = await beginEvaluationRun(env.DB, logger, { changeId, runId, requestedBy });
  if (!begun.success || !begun.data.started) return false;
  await dispatchEvaluationRun(env, logger, { changeId, runId });
  logger.info("Evaluation started by a workspace push", { changeId, runId });
  return true;
}

/**
 * Start an evaluation for a push when the project asked for it
 * (`evaluateOnPush`). Cheap checks come first, so a project that leaves it off
 * pays one policy read per push to a workspace with an open change, and
 * nothing more. It skips, and spends nothing, when:
 * - no evaluation queue is bound (an inline run would hold this step);
 * - the change is finished, not imported, or already being evaluated;
 * - the pushed revision is the one already evaluated;
 * - the event is stale: the workspace's branch has moved past it, so a later
 *   event covers the newer revision.
 */
async function maybeEvaluateOnPush(
  env: Env,
  project: ProjectEntry,
  change: Change,
  workspaceRemote: string,
  event: RepoPushedEvent,
  deps: RepoEventDeps,
  logger: Logger,
): Promise<boolean> {
  if (!env.EVALUATION_QUEUE) return false;
  if (
    change.status === "evaluating" ||
    change.status === "external" ||
    TERMINAL_CHANGE_STATUSES.includes(change.status)
  ) {
    return false;
  }
  if (change.evaluatedSha === event.after) return false;
  const branch = projectDefaultBranch(project);
  if (event.ref !== `refs/heads/${branch}`) return false;
  if (!change.createdByUserId) return false;
  if (!(await deps.evaluateOnPushEnabled(env, project, logger))) return false;
  const live = await deps.readLiveTip(env, workspaceRemote, branch, logger);
  if (live !== event.after) return false;
  return deps.startPushEvaluation(env, logger, change.id, change.createdByUserId);
}

/**
 * The commit `branch` points at right now, read natively (never a clone), or
 * null when it cannot be read.
 */
export async function readLiveTip(
  env: Pick<Env, "ARTIFACTS">,
  remote: string,
  branch: string,
  logger: Logger,
): Promise<string | null> {
  const log = await withArtifactsRepo(env.ARTIFACTS, remote, logger, async (repo) =>
    repo.log({ ref: await toArtifactsRef(repo, branch), limit: 1 }),
  );
  return log.success ? (log.data[0]?.hash ?? null) : null;
}

/** Writes of the project snapshot one push event makes at most (SI-152). */
const MAX_SNAPSHOT_WRITES = 3;

async function onProjectPushed(
  env: Env,
  project: ProjectEntry,
  event: RepoPushedEvent,
  deps: RepoEventDeps,
  logger: Logger,
): Promise<RepoEventOutcome> {
  const branch = projectDefaultBranch(project);
  if (event.ref !== `refs/heads/${branch}`) {
    return { kind: "ignored", reason: "not the project's default branch" };
  }
  // A project mid-import is the import's to finish; its snapshot is written
  // when the import completes.
  if (project.importCompleted === false) {
    return { kind: "ignored", reason: "project import still running" };
  }
  const target = {
    remote: project.remote,
    namespace: project.namespace,
    slug: project.slug,
    defaultBranch: branch,
  };
  // Two pushes close together run two instances with no ordering between
  // them, and KV has no compare-and-swap: the instance that read the older tip
  // can finish last and store the older snapshot. So each instance checks
  // after every write of its own that the stored head is the live tip, and
  // writes again if not, a bounded number of times (SI-152): one rewrite
  // could itself land after a newer instance's check. A KV write that failed
  // (KV takes one write a second per key) shows up the same way and is
  // retried by the same loop.
  let snapshot: Awaited<ReturnType<typeof deps.writeSnapshotFromRepo>> = null;
  for (let attempt = 1; attempt <= MAX_SNAPSHOT_WRITES; attempt++) {
    snapshot = await deps.writeSnapshotFromRepo(env.STATE, env.ARTIFACTS, target, logger, {
      cloneFallback: false,
    });
    if (snapshot === null) break;
    const stored = await readRepoSnapshot(env.STATE, project, logger);
    const storedHead = stored.success ? stored.data?.commits[0]?.sha : undefined;
    const live = await deps.readLiveTip(env, project.remote, branch, logger);
    if (!live || storedHead === live) break;
    if (attempt === MAX_SNAPSHOT_WRITES) {
      logger.warn("Snapshot still behind the live tip after a push; the next sync heals it", {
        projectId: project.id,
        storedHead,
        live,
      });
      break;
    }
    logger.info("Snapshot behind the live tip after a push; writing it again", {
      projectId: project.id,
      storedHead,
      live,
      attempt,
    });
  }
  // A no-op for a project with no push mirror: one UPDATE that matches nothing.
  await deps.requestPushMirror(env, logger, project.id, "repo push event");
  return {
    kind: "project",
    projectId: project.id,
    snapshot: snapshot?.persisted === true,
    mirror: true,
  };
}

async function onWorkspacePushed(
  env: Env,
  repoName: string,
  event: RepoPushedEvent,
  deps: RepoEventDeps,
  logger: Logger,
): Promise<RepoEventOutcome> {
  for (const { projectId, displayName } of await projectsWithOpenChangeFrom(env.DB, repoName)) {
    const workspace = await getWorkspace(env.STATE, projectId, repoName, logger);
    if (!workspace.success || artifactsRepoNameFromRemote(workspace.data.remote) !== repoName) {
      continue;
    }
    const project = await projectByIdAndName(env, projectId, displayName, logger);
    if (!project) continue;

    const scope = { id: project.id, displayName: projectDisplayName(project) };
    const open = await listOpenChangesForWorkspace(env.DB, logger, scope, repoName, 1);
    const change = open.success ? open.data[0] : undefined;
    if (!change) continue;
    if (
      await maybeEvaluateOnPush(env, project, change, workspace.data.remote, event, deps, logger)
    ) {
      return {
        kind: "workspace",
        projectId,
        workspace: repoName,
        diff: "skipped",
        evaluation: "started",
      };
    }
    // An evaluation builds and stores this same diff itself.
    if (change.status === "evaluating") {
      return { kind: "workspace", projectId, workspace: repoName, diff: "skipped" };
    }

    const branch = projectDefaultBranch(project);
    // `after` is only a dedupe hint: a later push, or the page, rebuilds from
    // whatever the tips are then.
    if (await readChangeDiffCache(env.STATE, project.id, branch, event.after, logger)) {
      return { kind: "workspace", projectId, workspace: repoName, diff: "cached" };
    }
    const claim = await claimChangeDiffRefreshFor(
      env.STATE,
      project.id,
      branch,
      event.after,
      logger,
    );
    if (!claim) {
      return { kind: "workspace", projectId, workspace: repoName, diff: "skipped" };
    }
    const diff = await deps.workspaceDiff(env, logger, {
      project,
      workspaceRemote: workspace.data.remote,
    });
    if (!diff.success) {
      // Not retried here: the page computes it on view, as it did before.
      logger.warn("Could not build a workspace diff on push", {
        projectId,
        workspace: repoName,
        code: diff.error.code,
      });
      await releaseChangeDiffRefresh(env.STATE, claim, logger);
      return { kind: "workspace", projectId, workspace: repoName, diff: "skipped" };
    }
    await deps.cacheEvaluatedDiff(env.STATE, logger, project, diff.data);
    // The page shares this claim; give it back now the diff is cached (SI-152).
    await releaseChangeDiffRefresh(env.STATE, claim, logger);
    return { kind: "workspace", projectId, workspace: repoName, diff: "built" };
  }
  return { kind: "ignored", reason: "no project or open change uses this repo" };
}

/** Statuses in which an import's own job still holds it. */
const IMPORT_RUNNING: readonly ImportStatus[] = [
  "queued",
  "cloning",
  "processing",
  "checking",
  "cancelling",
];

/** The kind the latest failure record for an import gave it, if any. */
async function importFailureKind(db: D1Database, importId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT error_type FROM failed_imports WHERE import_id = ? ORDER BY id DESC LIMIT 1")
    .bind(importId)
    .first<{ error_type: string }>();
  return row?.error_type ?? null;
}

/**
 * Finish an import Artifacts says is done (SI-150). Only an import that ended
 * as `failed` is taken over, since the job that marked it so has stopped: one
 * still running is its job's to finish, and one that completed or was
 * cancelled is settled. A failure after the repo was imported (the submodule
 * guard) is not taken over either, since nothing about it has changed.
 *
 * The event only picks the project. Its repo must be the remote Stratum
 * stored, the import row must be the newest and older than the event, the
 * branch and source must match what was asked for, and the repo's branch must
 * be readable now. Those checks come before anything is written, so a stale
 * or mismatched event changes nothing. The row is then claimed by its version,
 * so two deliveries of one event finish it once, and read again after the
 * claim: if a newer import started in between, the claim is handed back.
 */
async function onProjectImported(
  env: Env,
  project: ProjectEntry,
  event: RepoImportedEvent,
  deps: RepoEventDeps,
  logger: Logger,
): Promise<RepoEventOutcome> {
  if (project.importCompleted !== false) {
    return { kind: "ignored", reason: "project import already finished" };
  }
  const { namespace, slug } = project;
  const newest = async () => {
    const progress = await getImportProgress(env.DB, namespace, slug, logger);
    return progress.success ? progress.data : null;
  };
  let job = await newest();
  if (!job) return { kind: "ignored", reason: "no import job for this project" };
  if (job.projectId !== project.id) {
    return { kind: "ignored", reason: "import job belongs to another project" };
  }
  const startedAt = Date.parse(job.startedAt);
  if (!Number.isFinite(startedAt) || event.sentAt < startedAt) {
    return { kind: "ignored", reason: "event is not newer than the import job" };
  }
  if (event.branch !== job.branch) {
    return { kind: "ignored", reason: "event names another branch" };
  }
  const sent = comparableSourceUrl(event.sourceUrl);
  if (sent === null || sent !== comparableSourceUrl(job.sourceUrl)) {
    return { kind: "ignored", reason: "event names another source" };
  }
  if (IMPORT_RUNNING.includes(job.status)) {
    // A job that died without a word stays `cloning`; the import page marks
    // it failed after the stall threshold, and so does this, now that the
    // event is known to be about this import, so it can be finished.
    const recovered = await recoverStalledImport(
      env.DB,
      namespace,
      slug,
      STALLED_THRESHOLD_MS,
      logger,
    );
    if (!recovered.success || !recovered.data) {
      return { kind: "import", projectId: project.id, action: "running" };
    }
    const before = job.id;
    job = await newest();
    if (job?.id !== before) {
      return { kind: "ignored", reason: "import job changed while reading it" };
    }
  }
  if (job.status !== "failed") {
    return { kind: "ignored", reason: `import is ${job.status}` };
  }
  if ((await importFailureKind(env.DB, job.id)) === "UNSUPPORTED_CONTENT") {
    return { kind: "ignored", reason: "import was refused after the repo was imported" };
  }
  if ((await deps.readLiveTip(env, project.remote, job.branch, logger)) === null) {
    return { kind: "ignored", reason: "imported branch is not readable" };
  }

  const claim = await updateImportProgressById(
    env.DB,
    job.id,
    job.version,
    { status: "processing" },
    logger,
  );
  if (!claim.success || !claim.data.updated) {
    return { kind: "ignored", reason: "import job changed while finishing it" };
  }
  // A retry can start a newer import between the read above and the claim.
  // Finishing the older one then would mark the project done over it, so the
  // claim is handed back and the newer import is left to its own job.
  const after = await newest();
  if (after?.id !== job.id) {
    await updateImportProgressById(
      env.DB,
      job.id,
      claim.data.job.version,
      { status: "failed" },
      logger,
    );
    return { kind: "ignored", reason: "a newer import started while finishing this one" };
  }
  logger.info("Finishing an import Artifacts completed after its job stopped waiting", {
    projectId: project.id,
    importId: job.id,
  });
  try {
    const action = await deps.finishImport(env, {
      importId: job.id,
      project,
      remote: project.remote,
      githubUrl: job.sourceUrl,
      sourceUrl: job.sourceUrl,
      branch: job.branch,
      startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
    });
    return { kind: "import", projectId: project.id, action };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("Finishing an import from its event failed", undefined, {
      projectId: project.id,
      importId: job.id,
      error: message,
    });
    await updateImportStatus(
      env.DB,
      namespace,
      slug,
      "failed",
      logger,
      `Import failed: ${message}`,
      // The job this event claimed, not whichever is newest by now (SI-370).
      job.id,
    );
    return { kind: "import", projectId: project.id, action: "failed" };
  }
}

/** Handle one Artifacts repo event. Safe to run more than once. */
export async function handleRepoEvent(
  env: Env,
  message: unknown,
  deps: RepoEventDeps,
  logger: Logger,
): Promise<RepoEventOutcome> {
  const imported = parseRepoImportedEvent(message);
  if (imported) {
    const project = await projectForRepo(env, imported.repoName, logger);
    if (!project) return { kind: "ignored", reason: "no project uses this repo" };
    return onProjectImported(env, project, imported, deps, logger);
  }
  const event = parseRepoPushedEvent(message);
  if (!event) return { kind: "ignored", reason: "not an event this handler reads" };

  const project = await projectForRepo(env, event.repoName, logger);
  if (project) return onProjectPushed(env, project, event, deps, logger);
  return onWorkspacePushed(env, event.repoName, event, deps, logger);
}

/**
 * The production implementations of {@link RepoEventDeps}. A function, not a
 * module-level object, so importing this module (the Worker entry does) reads
 * none of these bindings until an event is handled.
 */
export function repoEventDeps(): RepoEventDeps {
  return {
    workspaceDiff,
    cacheEvaluatedDiff,
    writeSnapshotFromRepo,
    requestPushMirror,
    readLiveTip,
    finishImport,
    evaluateOnPushEnabled,
    startPushEvaluation,
  };
}
