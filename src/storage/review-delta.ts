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
 * - the reviewed commit is an ancestor of the new tip, and
 * - the change's fork point is an ancestor of (or is) the reviewed commit, so
 *   the project's commits did not enter the change between the two reviews.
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
import { withNativeRepo } from "./native-reads";

export type ReviewDelta =
  | { kind: "delta"; diff: string; commits: number }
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
  args: { reviewedSha: string; tipSha: string; forkPointSha: string },
): Promise<ReviewDelta> {
  const { reviewedSha, tipSha } = args;
  if (artifacts === undefined) return { kind: "full", why: "no Artifacts binding" };
  if (reviewedSha === tipSha) return { kind: "full", why: "no commits since the last review" };

  const read = await withNativeRepo(artifacts, workspaceRemote, logger, (repo) =>
    deltaFrom(repo, args),
  );
  if (!read.success) return { kind: "full", why: read.error.message };
  return read.data;
}

async function deltaFrom(
  repo: ArtifactsRepo,
  args: { reviewedSha: string; tipSha: string; forkPointSha: string },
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

  // The fork point must sit at or below the reviewed commit. Walked through the
  // parents already read; a fork point the window does not reach is not proof.
  if (!reaches(history.parents, reviewedSha, forkPointSha)) {
    return {
      kind: "full",
      why: "the project's commits entered the change since the last review",
    };
  }

  const [tip, reviewed] = [known.get(tipSha), known.get(reviewedSha)];
  if (!tip || !reviewed) return { kind: "full", why: "a reviewed commit could not be read" };

  const compared = await compareTrees(
    repo,
    repo,
    tip.treeHash,
    reviewed.treeHash,
    new DiffReadBudget(MAX_DIFF_TREE_READS, "tree"),
    { modeChanges: true },
  );
  // The full diff refuses submodules; a delta must not slip one past it.
  if (compared.gitlinkPaths.length > 0 || compared.hasGitmodules) {
    return { kind: "full", why: "the change uses git submodules" };
  }
  // Counted before any blob is read: a count that is not exact would put a
  // wrong number in the reason, and the whole review is then the honest answer.
  const commits = countBetween(history.parents, tipSha, reviewedSha);
  if (commits === null) {
    return { kind: "full", why: "the new commits reach past the history read" };
  }
  const blobs = new DiffReadBudget(MAX_DIFF_BLOB_READS, "blob");
  const [before, after] = await Promise.all([
    readTexts(repo, compared.base, blobs),
    readTexts(repo, compared.workspace, blobs),
  ]);
  const diff = buildUnifiedDiff(before, after, {
    base: new Map(compared.base.map(([path, , mode]) => [path, mode])),
    workspace: new Map(compared.workspace.map(([path, , mode]) => [path, mode])),
  });
  return { kind: "delta", diff, commits };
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
 * Commits reachable from `tip` that `reviewed` does not reach: the new ones.
 * Null when that walk meets a commit whose parents were not read, since the
 * count would then be short.
 */
function countBetween(
  parents: ReadonlyMap<string, string[]>,
  tip: string,
  reviewed: string,
): number | null {
  const old = new Set<string>();
  const stack = [reviewed];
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
