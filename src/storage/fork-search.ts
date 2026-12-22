/**
 * The fork-point search behind a change diff, over any source of history: a
 * clone's object store (`getDiffBetweenRepos` in `git-ops.ts`) or commits read
 * through the Artifacts binding (`native-diff.ts`). Both run this one search,
 * so they find the same fork point.
 */
import { AppError } from "../utils/errors";
import { err, ok, type Result } from "../utils/result";
import type { ChangeCommit, DeepenFetch, ForkPoint } from "./git-ops";

/**
 * History each side of a change diff is cloned with. The usual change is a few
 * commits on top of a project tip that is current or a few commits old, and
 * this finds where it forked without a second fetch. Measured on an 830-file
 * repository with the workspace three commits behind, the whole diff peaked at
 * 49 to 79 MB over seven runs, against 61 to 63 MB with tip-only clones.
 * Starting the project at its tip and fetching the rest when needed was worse:
 * 86 MB in the one run measured.
 */
export const DIFF_START_DEPTH = 16;

/**
 * The most history either side of a change diff is given while looking for the
 * commit the workspace forked from. This runs in a Worker holding two clones:
 * measured on an 830-file repository, a clone with no checked-out files keeps
 * 6 MB at depth 1, 18 MB at depth 50 and 28 MB at depth 100. A merge needs the
 * same commit inside `DEFAULT_SHALLOW_DEPTH` (`git-ops.ts`), so a workspace further
 * behind than this could not be merged as it stands either.
 */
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
 * Order commits so that each comes before every commit it descends from.
 *
 * {@link readKnownHistory} lists commits by distance from the tip, and through
 * a merge commit that can put a commit ahead of one built on top of it: the
 * short side of the merge is reached first. A reader takes the last entry for
 * the change's first commit, so the order has to follow ancestry.
 *
 * The guarantee is ancestry order and a deterministic result: each step takes
 * the earliest-listed commit whose descendants are all placed, so the same
 * input always gives the same output. It does not keep the input order of
 * every pair of unrelated commits, which no order can do: placing a parent
 * late can let an unrelated commit listed after it go first.
 */
export function newestFirst(
  commits: ChangeCommit[],
  parents: ReadonlyMap<string, string[]>,
): ChangeCommit[] {
  const listed = new Set(commits.map((commit) => commit.oid));
  const waitingOn = new Map<string, number>(commits.map((commit) => [commit.oid, 0]));
  for (const commit of commits) {
    for (const parent of parents.get(commit.oid) ?? []) {
      if (listed.has(parent)) waitingOn.set(parent, (waitingOn.get(parent) ?? 0) + 1);
    }
  }
  const ordered: ChangeCommit[] = [];
  const remaining = [...commits];
  while (remaining.length > 0) {
    const index = remaining.findIndex((commit) => waitingOn.get(commit.oid) === 0);
    // Commits cannot form a cycle, so one is always ready; the fallback keeps
    // a malformed history from looping forever.
    const [commit] = remaining.splice(index === -1 ? 0 : index, 1);
    if (commit === undefined) break;
    ordered.push(commit);
    for (const parent of parents.get(commit.oid) ?? []) {
      if (listed.has(parent)) waitingOn.set(parent, (waitingOn.get(parent) ?? 1) - 1);
    }
  }
  return ordered;
}

/**
 * The commit a workspace forked from, out of what both sides hold locally:
 * a commit on both sides that no other such commit descends from. With more
 * than one (the project was merged into the workspace along the way), the one
 * nearest the project's tip, which leaves the smallest diff.
 *
 * Within shallow history this can name an older commit than the true fork
 * point when a merge commit in the workspace reaches an old project commit by a
 * shorter path than a newer one. {@link searchForkPoint} fetches more history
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
 * search behind `findForkPoint` in `git-ops.ts` and the native diff.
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

  while (true) {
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
 * first), from both sides' history and the fork point found in it.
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
