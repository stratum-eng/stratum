/**
 * Pushing a change's revision to a branch Stratum owns on GitHub. Shared by
 * promotion (layer mode) and by the GitHub checks of a forge-mode project
 * (SI-301); moved here from `routes/changes.ts` unchanged.
 */
import {
  cloneRepo,
  deepenClone,
  type NodeFS,
  pushBranchToRemote,
  resolveLocalTip,
} from "../storage/git-ops";
import { pushMissingToGitHub } from "../storage/github-push";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { GitHubClient } from "./client";

/**
 * How much of the workspace's history Promote clones to start with. A change is
 * usually a few commits on top of a commit GitHub already has; the push deepens
 * the clone when it is not (SI-95).
 */
export const PROMOTE_CLONE_DEPTH = 10;
/** Same budget the full clone always had (#332). */
const PROMOTE_FULL_CLONE_TIMEOUT_MS = 120_000;

/**
 * Push a change's evaluated revision to a Stratum-owned branch on GitHub:
 * `stratum/<change id>` when it is promoted, `stratum/checks/<change id>` when
 * its GitHub checks run in forge mode (SI-301).
 *
 * First the way that sends GitHub only what it lacks, from the shallow clone
 * the promotion already holds. When that cannot settle what GitHub has, or
 * GitHub refuses what it sent, the way Promote always pushed: a full-history
 * clone and isomorphic-git's force-push. The full clone is a new read of the
 * workspace, so it is held to the same evaluated revision as the first one.
 */
export async function pushChangeBranch(
  logger: Logger,
  args: {
    clone: { fs: NodeFS; dir: string };
    workspaceRemote: string;
    workspaceToken: string;
    defaultBranch: string;
    github: { token: string; owner: string; repo: string };
    branch: string;
    /** The revision that was evaluated; the full clone must still be at it. */
    expectedTip: string | undefined;
  },
): Promise<
  | { pushed: true; path: "minimal" | "full"; stats: Record<string, number | boolean> }
  | { pushed: false; error: AppError }
  | { pushed: false; staleTip: string }
> {
  const { clone, workspaceRemote, workspaceToken, defaultBranch, github, branch } = args;
  const url = `https://github.com/${github.owner}/${github.repo}.git`;
  const client = new GitHubClient(github.token, logger);
  const minimal = await pushMissingToGitHub(
    clone.fs,
    clone.dir,
    {
      url,
      remoteRef: `refs/heads/${branch}`,
      localRef: defaultBranch,
      token: github.token,
      remoteHas: (sha) => client.hasCommit(github.owner, github.repo, sha),
      deepen: deepenClone(clone.fs, workspaceToken, defaultBranch, logger),
      startDepth: PROMOTE_CLONE_DEPTH,
    },
    logger,
  );
  if (minimal.success) return { pushed: true, path: "minimal", stats: { ...minimal.data } };
  if (minimal.error.kind === "error") return { pushed: false, error: minimal.error.error };
  logger.warn("Promote is pushing from full history", {
    branch,
    why: minimal.error.kind,
    reason: minimal.error.reason,
  });

  const full = await cloneRepo(workspaceRemote, workspaceToken, logger, {
    ref: defaultBranch,
    fullHistory: true,
    noCheckout: true,
    timeoutMs: PROMOTE_FULL_CLONE_TIMEOUT_MS,
  });
  if (!full.success) return { pushed: false, error: full.error };
  if (args.expectedTip !== undefined) {
    const tip = await resolveLocalTip(full.data.fs, full.data.dir, defaultBranch);
    if (!tip.success) return { pushed: false, error: tip.error };
    if (tip.data !== args.expectedTip) {
      return { pushed: false, staleTip: tip.data };
    }
  }
  const pushed = await pushBranchToRemote(
    full.data.fs,
    full.data.dir,
    {
      url,
      remoteRef: `refs/heads/${branch}`,
      token: github.token,
      // Must match the clone ref above: the clone is singleBranch, so on a
      // non-main-default project it holds only `defaultBranch` and a push of
      // `main` fails locally before the request is even made.
      localRef: defaultBranch,
      // The Stratum-owned ref: re-promotion must move it to the current tip.
      force: true,
    },
    logger,
  );
  if (!pushed.success) return { pushed: false, error: pushed.error };
  return { pushed: true, path: "full", stats: {} };
}
