/**
 * The fork-point search behind a change diff, over any source of history.
 *
 * Copied from `git-ops.ts` (`findForkPoint` and the helpers around it), with
 * one difference: the history is read through callbacks instead of from a
 * clone's object store, so the native diff (`native-diff.ts`) runs the same
 * search on commits read through the Artifacts binding. `tests/native-diff.test.ts`
 * holds the two paths to the same answers.
 *
 * TODO(follow-up): have `git-ops.ts` call {@link searchForkPoint} and delete its
 * copy. It was not done here only because this change was shipped through
 * whole-file commits, and `git-ops.ts` is 230 KB.
 */
import { AppError } from "../utils/errors";
import { type Result, err, ok } from "../utils/result";
import { type ChangeCommit, type DeepenFetch, type ForkPoint, newestFirst } from "./git-ops";

/** History each side starts with; equal to `DIFF_START_DEPTH` in `git-ops.ts`. */
export const DIFF_START_DEPTH = 16;

/** The most history either side is given; equal to `DIFF_MAX_HISTORY_DEPTH` in `git-ops.ts`. */
export const DIFF_MAX_HISTORY_DEPTH = 64;

/** The commits of one side that are present locally, nearest the tip first. */
export interface KnownHistory {
  /** Commit oid -> distance from the tip. Iterates nearest first. */
  distance: Map<string, number>;
  parents: Map<string, string[]>;
  summaries: Map<string, ChangeCommit>;
  /** True when some parent is not present locally, so a deeper fetch may reveal more. */
  truncated: boolean;
}

/**
 * The commit a workspace forked from, out of what both sides hold locally:
 * a commit on both sides that no other such commit descends from. With more
 * than one (the project was merged into the workspace along the way), the one
 * nearest the project's tip, which leaves the smallest diff.
 *
 * Within shallow history this can name an older commit than the true fork
 * point when a merge commit in the workspace reaches an old project commit by a
 * shorter path than a newer one. {@link findForkPoint} fetches more history
 * before accepting such an answer; see {@link forkPointIsSettled}.
 */
function pickForkPoint(workspace: KnownHistory, base: KnownHistory): string | null {
  const common = [...workspace.distance.keys()].filter((oid) => base.distance.has(oid));
  const superseded = new Set(
    common.flatMap((oid) => workspace.parents.get(oid) ?? base.parents.get(oid) ?? []),
  );
  const candidates = common.filter((oid) => !superseded.has(oid));
  if (candidates.length === 0) return null;
  const rank = (oid: string) => base.distance.get(oid) ?? Number.POSITIVE_INFINITY;
  return candidates.reduce((best, oid) => (rank(oid) < rank(best) ? oid : best));
}

/** How many commits in `history` are not `oid` or one of its ancestors. */
function countCommitsSince(history: KnownHistory, oid: string): number {
  const reached = new Set<string>();
  for (let frontier = [oid]; frontier.length > 0; ) {
    const next: string[] = [];
    for (const commit of frontier) {
      if (reached.has(commit) || !history.distance.has(commit)) continue;
      reached.add(commit);
      next.push(...(history.parents.get(commit) ?? []));
    }
    frontier = next;
  }
  return history.distance.size - reached.size;
}

/**
 * Whether `oid` can be accepted as the fork point on what is known so far, or
 * more history could still turn up a newer one.
 *
 * Settled when it is the project's tip, since nothing is newer. Settled too
 * when the workspace's own commits (those the fork point does not reach) form
 * a single line: a line enters the project's history at one commit, and every
 * other shared commit lies behind it. A merge among them is what makes a second
 * way in possible, at a depth not fetched yet, so that case is not settled.
 */
function forkPointIsSettled(workspace: KnownHistory, baseTip: string, oid: string): boolean {
  if (oid === baseTip) return true;
  const behind = new Set<string>();
  for (let frontier = [oid]; frontier.length > 0; ) {
    const next: string[] = [];
    for (const commit of frontier) {
      if (behind.has(commit)) continue;
      behind.add(commit);
      next.push(...(workspace.parents.get(commit) ?? []));
    }
    frontier = next;
  }
  for (const [commit, parents] of workspace.parents) {
    if (!behind.has(commit) && parents.length > 1) return false;
  }
  return true;
}

/**
 * Find the commit a workspace forked from, reading more history on whichever
 * side still has some until the two meet or {@link maxDepth} is reached. The
 * same search as `findForkPoint` in `git-ops.ts`.
 */
export async function searchForkPoint(args: {
  readHistory: { workspace: () => Promise<KnownHistory>; base: () => Promise<KnownHistory> };
  baseTip: string;
  /** Depth each side holds. */
  depth: { workspace: number; base: number };
  maxDepth: number;
  deepen: { workspace: DeepenFetch; base: DeepenFetch };
  branch: string;
}): Promise<Result<ForkPoint, AppError>> {
  const { readHistory, baseTip, maxDepth, deepen, branch } = args;
  const depth = {
    workspace: Math.max(1, args.depth.workspace),
    base: Math.max(1, args.depth.base),
  };

  for (;;) {
    const [workspace, base] = await Promise.all([readHistory.workspace(), readHistory.base()]);
    const oid = pickForkPoint(workspace, base);
    if (oid !== null && forkPointIsSettled(workspace, baseTip, oid)) {
      return ok({ kind: "found", oid });
    }
    if (!workspace.truncated && !base.truncated) {
      // Everything there is has been read: the answer in hand is the answer.
      return ok(oid !== null ? { kind: "found", oid } : { kind: "unrelated" });
    }

    // Bring the shallower side level first, then grow both.
    const deepest = Math.max(depth.workspace, depth.base);
    const targets = [deepest, Math.min(deepest * 4, maxDepth)];
    let grew = false;
    for (const target of targets) {
      for (const side of ["workspace", "base"] as const) {
        const truncated = side === "workspace" ? workspace.truncated : base.truncated;
        if (!truncated || depth[side] >= target) continue;
        const fetched = await deepen[side](target - depth[side]);
        if (!fetched.success) return err(fetched.error);
        depth[side] = target;
        grew = true;
      }
      if (grew) break;
    }
    if (!grew && oid !== null) {
      // Nothing more can be fetched within the cap. The commit in hand is
      // shared, and at worst older than the true fork point: the diff then
      // repeats changes the project already has, and leaves none of the
      // workspace's own out.
      return ok({ kind: "found", oid });
    }
    if (!grew) {
      return err(
        new AppError(
          `Could not find where this workspace forked from ${branch} within the last ${maxDepth} commits. Bring the workspace up to date with ${branch}, then evaluate again. If the history of ${branch} was replaced after the workspace was forked, fork a new workspace and re-apply the change there.`,
          "FORK_POINT_NOT_FOUND",
          409,
        ),
      );
    }
  }
}

/**
 * How far behind the project a workspace is, and the commits it adds (newest
 * first). As `buildDiffBetweenRepos` in `git-ops.ts` works them out.
 */
export function summarizeFork(
  workspaceHistory: KnownHistory,
  baseHistory: KnownHistory,
  forkPoint: ForkPoint,
  mergeBaseOid: string,
): { behindBy: number; commits: ChangeCommit[] } {
  if (forkPoint.kind !== "found") return { behindBy: 0, commits: [] };
  const behindBy = countCommitsSince(baseHistory, mergeBaseOid);
  // What the workspace holds that the fork point does not reach. Not "what the
  // project's clone lacks": the workspace's window can run further back past
  // the fork point than the project's does.
  const beforeFork = new Set<string>();
  for (let frontier = [mergeBaseOid]; frontier.length > 0; ) {
    const next: string[] = [];
    for (const oid of frontier) {
      if (beforeFork.has(oid)) continue;
      beforeFork.add(oid);
      next.push(...(workspaceHistory.parents.get(oid) ?? []));
    }
    frontier = next;
  }
  const commits = newestFirst(
    [...workspaceHistory.summaries.values()].filter((commit) => !beforeFork.has(commit.oid)),
    workspaceHistory.parents,
  );
  return { behindBy, commits };
}
