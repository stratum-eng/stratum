/**
 * The diff a change page shows, read through the change-diff cache
 * (Stratum issue #19).
 *
 * Two ref advertisements, one per repository and no object data, decide what
 * a view costs:
 *
 * - **Hit at the project's tip**: the cached diff is served as it is.
 * - **Hit behind the project's tip**: served at once, marked `cache-behind`,
 *   and one claimed background refresh recomputes it. Usually only `behindBy`
 *   is out of date, but the fork point can move too: when the project gains
 *   commits the workspace already has, or its branch is force-pushed. The page
 *   says the diff may be out of date rather than present it as current, and
 *   says it is being refreshed only when this view started the refresh.
 * - **Hit, project tip unreadable**: served marked `cache-unverified`, since
 *   nothing shows whether the project has moved; the page says so.
 * - **Miss** (never evaluated at this tip, evicted, or too large to cache):
 *   computed inline as before, and stored.
 *
 * Evaluation writes the entry from the diff it already computes
 * ({@link cacheEvaluatedDiff}), so the first view after an evaluation is a hit.
 */
import type { KVNamespace } from "@cloudflare/workers-types";
import {
  type ChangeDiffEntry,
  claimChangeDiffRefresh,
  readChangeDiffCache,
  writeChangeDiffCache,
} from "../storage/change-diff-cache";
import {
  type ChangeCommit,
  freshRepoToken,
  type getDiffBetweenRepos,
  readAdvertisedRefs,
} from "../storage/git-ops";
import { getDiffBetweenReposPreferNative } from "../storage/native-diff";
import { type Env, type ProjectEntry, projectDefaultBranch } from "../types";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import { err, ok } from "../utils/result";

/** What the change page renders from a diff. */
export interface ChangeDiffView {
  diff: string;
  commits: ChangeCommit[];
  behindBy: number;
  /** Where the workspace forked from the project: the diff starts here. */
  forkPoint: string;
  /** How this view was produced: anything but `cache` and `computed` may be out of date. */
  source: "cache" | "cache-behind" | "cache-unverified" | "computed";
  /** This view started a background refresh, so a reload soon shows the current diff. */
  refreshing: boolean;
}

/** The git operations the loader uses; replaced in tests. */
export interface ChangeDiffDeps {
  mintToken: typeof freshRepoToken;
  readRefs: typeof readAdvertisedRefs;
  computeDiff: typeof getDiffBetweenRepos;
}

type DiffData = ChangeDiffEntry;

function viewOf(
  entry: DiffData,
  source: ChangeDiffView["source"],
  refreshing = false,
): ChangeDiffView {
  return {
    diff: entry.diff,
    commits: entry.commits,
    behindBy: entry.behindBy,
    forkPoint: entry.mergeBaseOid,
    source,
    refreshing,
  };
}

function entryOf(data: {
  diff: string;
  workspaceOid: string;
  baseOid: string;
  mergeBaseOid: string;
  behindBy: number;
  commits: ChangeCommit[];
}): ChangeDiffEntry {
  return {
    diff: data.diff,
    workspaceOid: data.workspaceOid,
    baseOid: data.baseOid,
    mergeBaseOid: data.mergeBaseOid,
    behindBy: data.behindBy,
    commits: data.commits,
  };
}

/**
 * Store a diff evaluation just computed, so the page's first view of this
 * revision is a hit. Same function, branch and repositories as the page's own
 * computation, so the two can never disagree. Never fails the evaluation.
 */
export async function cacheEvaluatedDiff(
  kv: KVNamespace,
  logger: Logger,
  project: Pick<ProjectEntry, "id" | "sourceDefaultBranch" | "githubDefaultBranch">,
  data: Parameters<typeof entryOf>[0],
): Promise<void> {
  await writeChangeDiffCache(kv, project.id, projectDefaultBranch(project), entryOf(data), logger);
}

/**
 * Load the diff for a change whose workspace is at `workspaceRemote`.
 *
 * @param args.waitUntil - Where a background refresh is scheduled. Without it a
 *   stale entry is still served, and its `behindBy` waits for the next view
 *   that has one (or the next evaluation).
 */
export async function loadChangeDiff(
  env: Pick<Env, "STATE" | "ARTIFACTS">,
  logger: Logger,
  args: {
    project: ProjectEntry;
    workspaceRemote: string;
    waitUntil?: (promise: Promise<unknown>) => void;
    /**
     * False to serve only what is cached: a miss answers null and a stale hit
     * starts no refresh. For a change being evaluated, whose evaluation is
     * building this same diff: two builds at once can exhaust the isolate.
     */
    compute?: boolean;
  },
  // Built per call, not at import: suites that mock git-ops partially must
  // still be able to import this module.
  deps: ChangeDiffDeps = {
    mintToken: freshRepoToken,
    readRefs: readAdvertisedRefs,
    computeDiff: (...args) => getDiffBetweenReposPreferNative(env.ARTIFACTS, ...args),
  },
): Promise<Result<ChangeDiffView | null, AppError>> {
  const { project, workspaceRemote, waitUntil } = args;
  const mayCompute = args.compute !== false;
  const branch = projectDefaultBranch(project);

  const [projectToken, workspaceToken] = await Promise.all([
    deps.mintToken(env.ARTIFACTS, project.remote, "read", logger),
    deps.mintToken(env.ARTIFACTS, workspaceRemote, "read", logger),
  ]);
  if (!projectToken.success) return err(projectToken.error);
  if (!workspaceToken.success) return err(workspaceToken.error);

  const compute = async (): Promise<Result<ChangeDiffEntry, AppError>> => {
    const result = await deps.computeDiff(
      project.remote,
      projectToken.data,
      workspaceRemote,
      workspaceToken.data,
      logger,
      branch,
    );
    if (!result.success) return err(result.error);
    const entry = entryOf(result.data);
    await writeChangeDiffCache(env.STATE, project.id, branch, entry, logger);
    return ok(entry);
  };

  // The tips decide hit or miss. A failed advertisement is not fatal: it only
  // means this view cannot use the cache (workspace) or cannot tell whether an
  // entry is behind (project).
  const [projectRefs, workspaceRefs] = await Promise.all([
    deps.readRefs(project.remote, projectToken.data, logger),
    deps.readRefs(workspaceRemote, workspaceToken.data, logger),
  ]);
  const workspaceTip = workspaceRefs.success ? workspaceRefs.data.branches[branch] : undefined;
  const projectTip = projectRefs.success ? projectRefs.data.branches[branch] : undefined;

  if (workspaceTip !== undefined) {
    const cached = await readChangeDiffCache(env.STATE, project.id, branch, workspaceTip, logger);
    if (cached !== null) {
      if (projectTip === undefined) return ok(viewOf(cached, "cache-unverified"));
      if (cached.baseOid === projectTip) return ok(viewOf(cached, "cache"));
      // The project has moved on: `behindBy` is stale, and the fork point may be
      // (a force-push, or project commits the workspace already has). Served
      // marked as such, never as current.
      const refreshing =
        mayCompute &&
        waitUntil !== undefined &&
        (await claimChangeDiffRefresh(env.STATE, project.id, branch, workspaceTip, logger));
      if (refreshing) {
        waitUntil(
          compute().then((refreshed) => {
            if (!refreshed.success) {
              logger.warn("Background change diff refresh failed", {
                workspaceTip,
                error: refreshed.error.message,
              });
            }
          }),
        );
      }
      return ok(viewOf(cached, "cache-behind", refreshing));
    }
  }

  if (!mayCompute) return ok(null);
  const computed = await compute();
  if (!computed.success) return err(computed.error);
  return ok(viewOf(computed.data, "computed"));
}
