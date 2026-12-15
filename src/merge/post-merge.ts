import { checkoutInSandbox } from "../evaluation/sandbox-checkout";
import type { EvalPolicy } from "../evaluation/types";
import { emitEvent } from "../queue/events";
import { updateChangeStatus } from "../storage/changes";
import { recordCosts, resolveBillingSubject } from "../storage/costs";
import { freshRepoToken, getCommitParent, revertToCommit } from "../storage/git-ops";
import type { Env, ProjectEntry } from "../types";
import { projectDefaultBranch } from "../types";
import type { Logger } from "../utils/logger";

const DEFAULT_POST_MERGE_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_IN_REASON = 500;

export type PostMergeStatus = "skipped" | "passed" | "failed" | "reverted";

export interface PostMergeResult {
  status: PostMergeStatus;
  reason?: string;
  revertCommit?: string;
}

/**
 * Run the policy's post-merge smoke command against the merged HEAD in a
 * sandbox. On failure, revert the merge (unless autoRevert is disabled) and
 * mark the change reverted.
 *
 * Never throws: the merge has already happened; this reports what followed.
 */
export async function runPostMergeCheck(
  env: Env,
  project: ProjectEntry,
  opts: { changeId: string; mergeCommit: string; policy: EvalPolicy },
  logger: Logger,
): Promise<PostMergeResult> {
  const merge = opts.policy.merge;
  const command = merge?.postMergeCommand;
  if (!command) return { status: "skipped" };

  if (!env.SANDBOX) {
    logger.warn("Post-merge command configured but SANDBOX binding is absent", {
      changeId: opts.changeId,
    });
    return { status: "skipped", reason: "Sandbox binding is not configured" };
  }

  // Read scope for the checkout in the sandbox: the container never gets a
  // token that can push. The write token a revert needs is minted only if one
  // is needed (SI-139). Minted fresh because no token is persisted.
  const readToken = await freshRepoToken(env.ARTIFACTS, project.remote, "read", logger);
  if (!readToken.success) {
    return { status: "skipped", reason: `Could not mint repo token: ${readToken.error.message}` };
  }
  const branch = projectDefaultBranch(project);
  const timeout = merge?.postMergeTimeoutMs ?? DEFAULT_POST_MERGE_TIMEOUT_MS;

  let failureReason: string;
  try {
    const sandbox = await env.SANDBOX.create();
    try {
      // The merge commit itself, checked out inside the sandbox (SI-139), not
      // the branch tip read into the Worker: the check judges exactly the
      // merge it may revert, even if the branch has moved since. A checkout
      // that cannot run says nothing about the merge, so it skips rather
      // than reverting.
      let checkout: Awaited<ReturnType<typeof checkoutInSandbox>>;
      try {
        checkout = await checkoutInSandbox(
          sandbox,
          { remote: project.remote, token: readToken.data, commit: opts.mergeCommit },
          { timeout },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { status: "skipped", reason: `Could not check out the merge: ${message}` };
      }
      if (checkout.exitCode !== 0) {
        const output = checkout.output.slice(0, MAX_OUTPUT_IN_REASON).trim();
        return {
          status: "skipped",
          reason: `Could not check out the merge: ${output || `exit ${checkout.exitCode}`}`,
        };
      }
      const runStartedAt = Date.now();
      const run = await sandbox.run(command, { timeout });
      // Measured before the billing-subject read, so D1 latency is not billed
      // as sandbox time.
      const sandboxMs = Date.now() - runStartedAt;
      const subject = await resolveBillingSubject(env.DB, logger, project);
      await recordCosts(
        env.DB,
        logger,
        {
          project: project.name,
          projectId: project.id,
          changeId: opts.changeId,
          ...(subject ?? {}),
          // No `waitUntil`: this runs in the merge queue consumer, with no
          // request to hang background work off, so delivery is best-effort
          // inline (PRD §8). No actor either — a queue message names no user,
          // so the check falls back to the recorded subject.
          notify: { env },
        },
        [
          { kind: "sandbox_ms", quantity: sandboxMs },
          { kind: "git_ops", quantity: 1 },
        ],
      );
      if (run.exitCode === 0) {
        logger.info("Post-merge check passed", { changeId: opts.changeId });
        return { status: "passed" };
      }
      failureReason = (run.stdout + run.stderr).slice(0, MAX_OUTPUT_IN_REASON).trim();
    } finally {
      await sandbox.destroy();
    }
  } catch (error) {
    failureReason = error instanceof Error ? error.message : String(error);
  }

  logger.warn("Post-merge check failed", { changeId: opts.changeId, reason: failureReason });

  if (merge?.autoRevert === false) {
    return { status: "failed", reason: failureReason };
  }

  // A write-scoped token for the revert, minted only now that one is needed.
  const writeToken = await freshRepoToken(env.ARTIFACTS, project.remote, "write", logger);
  if (!writeToken.success) {
    return {
      status: "failed",
      reason: `${failureReason} (auto-revert failed: could not mint repo token: ${writeToken.error.message})`,
    };
  }
  const projectToken = writeToken.data;

  // Revert to the merge commit's first parent — the pre-merge HEAD.
  const parentResult = await getCommitParent(
    project.remote,
    projectToken,
    opts.mergeCommit,
    logger,
    branch,
  );
  if (!parentResult.success) {
    return {
      status: "failed",
      reason: `${failureReason} (auto-revert failed: ${parentResult.error.message})`,
    };
  }

  const revertResult = await revertToCommit(
    project.remote,
    projectToken,
    parentResult.data,
    `Revert merge ${opts.mergeCommit.slice(0, 7)}: post-merge check failed`,
    logger,
    branch,
  );
  if (!revertResult.success) {
    return {
      status: "failed",
      reason: `${failureReason} (auto-revert failed: ${revertResult.error.message})`,
    };
  }

  const statusResult = await updateChangeStatus(env.DB, logger, opts.changeId, "reverted", {
    evalReason: `Post-merge check failed; merge reverted in ${revertResult.data.slice(0, 7)}`,
  });
  if (!statusResult.success) {
    logger.error("Failed to mark change reverted", statusResult.error, {
      changeId: opts.changeId,
    });
  }

  await emitEvent(
    env.DB,
    env.EVENTS_QUEUE ?? null,
    {
      type: "change.reverted",
      project: project.name,
      changeId: opts.changeId,
      revertCommit: revertResult.data,
    },
    { type: "system" },
    logger,
    project.id,
  );

  return { status: "reverted", reason: failureReason, revertCommit: revertResult.data };
}
