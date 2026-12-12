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
 *   it, so the change page's first view after a push is a cache hit.
 *
 * The event is a hint, never the truth. Delivery order and retries are not
 * documented, so an event can arrive twice, late or out of order. Nothing in
 * it is written anywhere: the repo name only picks which project or workspace
 * to look at, and that pick must match the remote Stratum itself stored for
 * it. Every action re-reads the current tips natively and is safe to repeat.
 * An event Stratum does not recognise does nothing.
 */
import { requestPushMirror } from "../github/mirror";
import { cacheEvaluatedDiff } from "../services/change-diff";
import { workspaceDiff } from "../services/change-flow";
import { withArtifactsRepo } from "../storage/artifacts-reads";
import { claimChangeDiffRefresh, readChangeDiffCache } from "../storage/change-diff-cache";
import { listOpenChangesForWorkspace } from "../storage/changes";
import { artifactsRepoNameFromRemote } from "../storage/git-ops";
import { readRepoSnapshot, writeSnapshotFromRepo } from "../storage/repo-snapshot";
import { getProjectById, getProjectByPath, getWorkspace } from "../storage/state";
import { type Env, type ProjectEntry, projectDefaultBranch, projectDisplayName } from "../types";
import type { Logger } from "../utils/logger";

/** The fields of `cf.artifacts.repo.pushed` this module reads. */
export interface RepoPushedEvent {
  repoName: string;
  ref: string;
  after: string;
}

/** What handling one event did, for the Workflow's log and the tests. */
export type RepoEventOutcome =
  | { kind: "ignored"; reason: string }
  | { kind: "project"; projectId: string; snapshot: boolean; mirror: boolean }
  | {
      kind: "workspace";
      projectId: string;
      workspace: string;
      diff: "built" | "cached" | "skipped";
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

/** The project whose Artifacts repo is `repoName`, if Stratum stored one. */
async function projectForRepo(
  env: Pick<Env, "STATE">,
  repoName: string,
  logger: Logger,
): Promise<ProjectEntry | null> {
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
  const log = await withArtifactsRepo(env.ARTIFACTS, remote, logger, (repo) =>
    repo.log({ ref: branch, limit: 1 }),
  );
  return log.success ? (log.data[0]?.hash ?? null) : null;
}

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
  let snapshot = await deps.writeSnapshotFromRepo(env.STATE, env.ARTIFACTS, target, logger, {
    cloneFallback: false,
  });
  // Two pushes close together run two instances with no ordering between
  // them, and KV has no compare-and-swap: the instance that read the older tip
  // can finish last and store the older snapshot. So each instance checks
  // after its own write that the stored head is the live tip, and writes once
  // more if not. The instance that finishes last always runs this check, so
  // the snapshot ends on the newest tip it could read.
  if (snapshot !== null) {
    const stored = await readRepoSnapshot(env.STATE, project, logger);
    const storedHead = stored.success ? stored.data?.commits[0]?.sha : undefined;
    const live = await deps.readLiveTip(env, project.remote, branch, logger);
    if (storedHead && live && storedHead !== live) {
      logger.info("Snapshot behind the live tip after a push; writing it again", {
        projectId: project.id,
        storedHead,
        live,
      });
      snapshot = await deps.writeSnapshotFromRepo(env.STATE, env.ARTIFACTS, target, logger, {
        cloneFallback: false,
      });
    }
  }
  // A no-op for a project with no push mirror: one UPDATE that matches nothing.
  await deps.requestPushMirror(env, logger, project.id, "repo push event");
  return { kind: "project", projectId: project.id, snapshot: snapshot !== null, mirror: true };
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
    if (!(await claimChangeDiffRefresh(env.STATE, project.id, branch, event.after, logger))) {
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
      return { kind: "workspace", projectId, workspace: repoName, diff: "skipped" };
    }
    await deps.cacheEvaluatedDiff(env.STATE, logger, project, diff.data);
    return { kind: "workspace", projectId, workspace: repoName, diff: "built" };
  }
  return { kind: "ignored", reason: "no project or open change uses this repo" };
}

/** Handle one `cf.artifacts.repo.pushed` message. Safe to run more than once. */
export async function handleRepoEvent(
  env: Env,
  message: unknown,
  deps: RepoEventDeps,
  logger: Logger,
): Promise<RepoEventOutcome> {
  const event = parseRepoPushedEvent(message);
  if (!event) return { kind: "ignored", reason: "not a pushed event this handler reads" };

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
  };
}
