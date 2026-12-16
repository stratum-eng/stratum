/**
 * What a change gained since its last AI review (SI-36): the diff from the
 * commit the review read up to, to the workspace's new tip, read natively from
 * the workspace's own repository.
 *
 * A follow-up push only needs its new commits reviewed, with the earlier
 * findings re-checked against them. That is only sound when the new tip is the
 * old one plus commits on top: a rebase rewrites what was reviewed, and a merge
 * from the project brings in commits that are not the change's own. So the
 * delta is answered only when
 *
 * - the reviewed commit is an ancestor of the new tip.
 *
 * When the change's fork point is not at or below the reviewed commit, the
 * project's default branch was merged in since the last review (a catch-up
 * merge, routine since SI-132). The delta then leaves out every file the
 * change itself does not touch at the new tip (its blob equals the new fork
 * point's), since what changed there came from the project, and keeps the
 * files the change touches (SI-145), and any file an earlier finding names, so a
 * fix that put such a file back as the project has it is still read before the
 * finding is carried forward. A file both sides changed is reviewed
 * whole from the reviewed commit to the tip, which can show some of the
 * project's lines too; a follow-up drops minor findings on lines it did not
 * change (`dropRepeatedFindings`).
 *
 * Anything else, including a history deeper than one diff would read or a
 * native read that fails, is "not incremental": the caller reviews the whole
 * change, as it always has. There is no clone fallback here, because the whole
 * review is the fallback.
 */
import type { ArtifactsCommitMetadata, ArtifactsNamespace, ArtifactsRepo } from "../types";
import type { Logger } from "../utils/logger";
import { DIFF_MAX_HISTORY_DEPTH } from "./fork-search";
import { buildUnifiedDiff } from "./git-ops";
import {
  DiffReadBudget,
  MAX_DIFF_BLOB_READS,
  MAX_DIFF_COMMIT_READS,
  MAX_DIFF_TREE_READS,
  compareTrees,
  nativeHistory,
  readTexts,
} from "./native-diff";
import { readNatively } from "./native-reads";

export type ReviewDelta =
  | {
      kind: "delta";
      diff: string;
      /** The change's own new commits: the project's commits merged in are not counted. */
      commits: number;
      /** The project's default branch was merged in since the last review. */
      acrossMerge: boolean;
    }
  /** The new tip cannot be reviewed as a delta; `why` is for the log. */
  | { kind: "full"; why: string };

/**
 * The diff `reviewedSha..tipSha` within the workspace, or why it cannot stand
 * for a review of the change. Never throws.
 */
export async function buildReviewDelta(
  artifacts: ArtifactsNamespace | undefined,
  workspaceRemote: string,
  logger: Logger,
  args: {
    reviewedSha: string;
    tipSha: string;
    forkPointSha: string;
    /** Files the earlier findings name: kept in a delta across a merge. */
    findingPaths?: readonly string[];
  },
): Promise<ReviewDelta> {
  const { reviewedSha, tipSha } = args;
  if (artifacts === undefined) return { kind: "full", why: "no Artifacts binding" };
  if (reviewedSha === tipSha) return { kind: "full", why: "no commits since the last review" };

  const read = await readNatively("review-delta", artifacts, workspaceRemote, logger, (repo) =>
    deltaFrom(repo, args),
  );
  if (!read.success) return { kind: "full", why: read.error.message };
  return read.data;
}

async function deltaFrom(
  repo: ArtifactsRepo,
  args: {
    reviewedSha: string;
    tipSha: string;
    forkPointSha: string;
    findingPaths?: readonly string[];
  },
): Promise<ReviewDelta> {
  const { reviewedSha, tipSha, forkPointSha } = args;
  const known = new Map<string, ArtifactsCommitMetadata | null>();
  const budget = new DiffReadBudget(MAX_DIFF_COMMIT_READS, "commit");
  // The same window a change diff searches for its fork point: a change whose
  // reviewed commit lies further back than that could not have been diffed.
  const history = await nativeHistory(repo, tipSha, DIFF_MAX_HISTORY_DEPTH, known, budget).read();

  const since = history.distance.get(reviewedSha);
  if (since === undefined) {
    return {
      kind: "full",
      why: history.truncated
        ? "the reviewed commit is beyond the history read"
        : "the reviewed commit is not an ancestor of the new tip",
    };
  }

  // The fork point at or below the reviewed commit means no catch-up merge
  // since. Walked through the parents already read; a walk that runs into a
  // commit whose parents were not read proves nothing either way, so the
  // whole change is reviewed rather than filtered as if `main` had been
  // merged in (SI-153).
  const belowReviewed = reachesAmongRead(history.parents, reviewedSha, forkPointSha);
  if (belowReviewed === null) {
    return {
      kind: "full",
      why: "the fork point is beyond the history read from the reviewed commit",
    };
  }
  const acrossMerge = !belowReviewed;
  // Across a merge, the new fork point must be one of the commits read: it is
  // what tells the change's own files from the project's.
  if (acrossMerge && !reaches(history.parents, tipSha, forkPointSha)) {
    return { kind: "full", why: "the new fork point is beyond the history read" };
  }

  const [tip, reviewed] = [known.get(tipSha), known.get(reviewedSha)];
  if (!tip || !reviewed) return { kind: "full", why: "a reviewed commit could not be read" };
  const forkPoint = acrossMerge ? known.get(forkPointSha) : undefined;
  if (acrossMerge && !forkPoint) return { kind: "full", why: "the fork point could not be read" };

  const trees = new DiffReadBudget(MAX_DIFF_TREE_READS, "tree");
  const compared = await compareTrees(repo, repo, tip.treeHash, reviewed.treeHash, trees, {
    modeChanges: true,
  });
  // The full diff refuses submodules; a delta must not slip one past it.
  if (compared.gitlinkPaths.length > 0 || compared.hasGitmodules) {
    return { kind: "full", why: "the change uses git submodules" };
  }
  // Counted before any blob is read: a count that is not exact would put a
  // wrong number in the reason, and the whole review is then the honest answer.
  // Across a merge, commits the new fork point reaches are the project's.
  const commits = countBetween(
    history.parents,
    tipSha,
    acrossMerge ? [reviewedSha, forkPointSha] : [reviewedSha],
  );
  if (commits === null) {
    return { kind: "full", why: "the new commits reach past the history read" };
  }

  let base = compared.base;
  let workspace = compared.workspace;
  if (forkPoint) {
    // The files the change touches at the new tip: anything else that moved
    // since the last review came in with the project's commits.
    const own = await compareTrees(repo, repo, tip.treeHash, forkPoint.treeHash, trees, {
      modeChanges: true,
    });
    const touched = new Set([
      ...[...own.base, ...own.workspace].map(([path]) => path),
      ...(args.findingPaths ?? []),
    ]);
    base = base.filter(([path]) => touched.has(path));
    workspace = workspace.filter(([path]) => touched.has(path));
  }

  const blobs = new DiffReadBudget(MAX_DIFF_BLOB_READS, "blob");
  const [before, after] = await Promise.all([
    readTexts(repo, base, blobs),
    readTexts(repo, workspace, blobs),
  ]);
  const diff = buildUnifiedDiff(before, after, {
    base: new Map(base.map(([path, , mode]) => [path, mode])),
    workspace: new Map(workspace.map(([path, , mode]) => [path, mode])),
  });
  return { kind: "delta", diff, commits, acrossMerge };
}

/**
 * Whether `target` is `from` or one of its ancestors, judged only from the
 * commits read: true when found, false when every ancestor was read and none
 * is `target`, null when the walk met a commit whose parents were not read.
 */
function reachesAmongRead(
  parents: ReadonlyMap<string, string[]>,
  from: string,
  target: string,
): boolean | null {
  const seen = new Set<string>();
  const stack = [from];
  let incomplete = false;
  while (stack.length > 0) {
    const oid = stack.pop() as string;
    if (oid === target) return true;
    if (seen.has(oid)) continue;
    seen.add(oid);
    const above = parents.get(oid);
    if (above === undefined) {
      incomplete = true;
      continue;
    }
    stack.push(...above);
  }
  return incomplete ? null : false;
}

/** Whether `target` is `from` or one of its ancestors, among the commits read. */
function reaches(parents: ReadonlyMap<string, string[]>, from: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const oid = stack.pop() as string;
    if (oid === target) return true;
    if (seen.has(oid)) continue;
    seen.add(oid);
    stack.push(...(parents.get(oid) ?? []));
  }
  return false;
}

/**
 * Commits reachable from `tip` that none of `seen` reaches: the new ones.
 * Null when that walk meets a commit whose parents were not read, since the
 * count would then be short.
 */
function countBetween(
  parents: ReadonlyMap<string, string[]>,
  tip: string,
  seen: readonly string[],
): number | null {
  const old = new Set<string>();
  const stack = [...seen];
  while (stack.length > 0) {
    const oid = stack.pop() as string;
    if (old.has(oid)) continue;
    old.add(oid);
    stack.push(...(parents.get(oid) ?? []));
  }
  const fresh = new Set<string>();
  const walk = [tip];
  while (walk.length > 0) {
    const oid = walk.pop() as string;
    if (old.has(oid) || fresh.has(oid)) continue;
    const above = parents.get(oid);
    if (above === undefined) return null;
    fresh.add(oid);
    walk.push(...above);
  }
  return fresh.size;
}
