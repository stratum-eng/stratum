/**
 * GitHub Webhook Handler
 * Processes GitHub webhook events for bidirectional sync
 */

import { Hono } from "hono";
import { applyExternalChangesRequested } from "../storage/change-reviews";
import {
  createChange,
  getChangeByGitHubBranch,
  recordGithubPrLink,
  updateChangeStatus,
} from "../storage/changes";
import { getProjectByGitHubRepo } from "../storage/github-bridge";
import {
  deleteInstallation,
  type InstallationEventFacts,
  setInstallationSuspended,
  upsertInstallation,
} from "../storage/github-installations";
import { deleteConnectionsForGitHubUser } from "../storage/github-user-connections";
import { createImportJob, getLatestImportDepth } from "../storage/imports";
import { dismissPrReview, recordPrReview } from "../storage/pr-review-state";
import { layerModeAllowed, pushMirrorMode } from "../storage/push-mirrors";
import { getWorkspace } from "../storage/state";
import { setSyncInProgress } from "../storage/sync";
import { claimSync, releaseSyncClaim } from "../storage/sync-claims";
import { type Env, projectDefaultBranch } from "../types";
import { getWaitUntil } from "../utils/execution-ctx";
import { createLogger, type Logger } from "../utils/logger";
import { readTextWithLimit } from "../utils/request-body";
import { payloadTooLarge } from "../utils/response";
import { DEFAULT_CLONE_DEPTH } from "../utils/validation";
import { handleGitHubChecksEvent } from "./actions-checks";
import { invalidateInstallationCache } from "./app-auth";
import { handleMirrorPullRequest } from "./mirror-pulls";
import { applyPullRequestClosed, changeProjectScope, withProjectId } from "./pr-reconcile";

const app = new Hono<{ Bindings: Env }>();

/**
 * The largest webhook body this endpoint reads. GitHub caps payloads at 25 MB,
 * but nothing handled here needs near that: pull request, review, check and
 * authorization events are tens of KB. The two that grow are `push`, whose
 * commit file lists are never read here (only `ref`, `after` and the
 * repository are), and `installation` / `installation_repositories`, whose
 * repository lists run to roughly 200 bytes a repository, so 5 MB still holds
 * some 25,000 of them. A Worker holds the bytes, the decoded string and the
 * parsed object at once, so a 25 MB cap would put one request near the
 * isolate's memory limit. A push over this cap only loses its webhook-started
 * sync; the project still syncs on its next push or a manual sync.
 */
export const MAX_GITHUB_WEBHOOK_BODY_BYTES = 5 * 1024 * 1024;

/**
 * Verify GitHub webhook signature
 */
async function verifyWebhookSignature(
  payload: string,
  signature: string,
  secret: string,
): Promise<boolean> {
  // GitHub always sends `sha256=` and the hex digest. Anything else is refused
  // outright; this looks only at what the caller sent, never at the secret.
  const prefix = "sha256=";
  if (!signature.startsWith(prefix)) return false;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const sigBytes = hexToBytes(signature.slice(prefix.length));
  const expectedSig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));

  // Constant-time comparison to prevent timing attacks
  // Include length check in constant-time comparison to prevent length leak
  const sigArray = new Uint8Array(sigBytes);
  const expectedArray = new Uint8Array(expectedSig);
  const maxLength = Math.max(sigArray.length, expectedArray.length);

  let result = 0;
  for (let i = 0; i < maxLength; i++) {
    result |= (sigArray[i] ?? 0) ^ (expectedArray[i] ?? 0);
  }
  // Include length difference in comparison
  result |= sigArray.length ^ expectedArray.length;

  return result === 0;
}

function hexToBytes(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = Number.parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes.buffer;
}

/**
 * The GitHub App installation a signed event came through, if any. Events
 * from a plain repository webhook carry none; then only the operator's owner
 * binding can route them.
 */
function eventInstallationId(payload: { installation?: { id?: unknown } }): number | undefined {
  const id = payload.installation?.id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/**
 * Handle push event from GitHub.
 * Enqueues a sync job when a push lands on the project's default branch.
 * Follows the same pattern as projects.ts sync endpoint for queue usage.
 */
async function handlePush(
  env: Env,
  payload: {
    repository: { owner: { login: string }; name: string };
    ref: string;
    after: string;
    pusher: { email: string };
    installation?: { id?: unknown };
  },
  logger: Logger,
): Promise<void> {
  const owner = payload.repository.owner.login;
  const repo = payload.repository.name;
  const branch = payload.ref.replace("refs/heads/", "");
  const commitSha = payload.after;

  logger.info("Processing GitHub push event", { owner, repo, branch, commitSha });

  const projectResult = await getProjectByGitHubRepo(
    env,
    owner,
    repo,
    eventInstallationId(payload),
    logger,
  );
  if (!projectResult.success) {
    logger.debug("No authorized Stratum project for repo", { owner, repo });
    return;
  }

  const project = projectResult.data;

  // Forge mode (#417): a project that mirrors TO this repository does not sync
  // FROM it. Its own mirror pushes arrive here as push events, and so would a
  // commit someone made directly on GitHub — which is divergence for the
  // mirror to report, not history for a webhook to pull in unreviewed.
  const mode = await pushMirrorMode(env.DB, logger, project.id);
  if (!layerModeAllowed(mode)) {
    // `unknown` is skipped too: a sync started on a failed lookup could pull
    // GitHub's commits into a project that mirrors there.
    logger[mode === "unknown" ? "warn" : "debug"](
      "Skipping webhook-triggered sync: the project mirrors to this repo, or that could not be read",
      { projectId: project.id, mode },
    );
    return;
  }

  // Resolve once, up front: the guard and the queued job must agree on which
  // branch is "default". Comparing against the raw sourceDefaultBranch while
  // queueing projectDefaultBranch(project) meant a project whose branch comes
  // from githubDefaultBranch — an import that never set sourceDefaultBranch —
  // had every push to its real default rejected here, so webhook-triggered
  // sync never ran for it.
  const sourceBranch = projectDefaultBranch(project);

  if (branch !== sourceBranch) {
    logger.debug("Push to non-default branch, skipping sync", {
      branch,
      defaultBranch: sourceBranch,
    });
    return;
  }

  if (!env.IMPORT_QUEUE) {
    logger.warn("IMPORT_QUEUE not configured — webhook sync trigger skipped", {
      projectId: project.id,
      namespace: project.namespace,
      slug: project.slug,
    });
    return;
  }

  // De-duplicate: take the project's sync claim for this sync's job, or skip
  // if another sync holds a live one. One D1 statement checks and takes, so two
  // pushes arriving together can't both queue a sync (SI-377). D1 that can't be
  // asked lets the sync go ahead: a doubled sync is idempotent.
  const importId = crypto.randomUUID();
  const claim = await claimSync(env.DB, project.namespace, project.slug, importId, logger);
  if (claim === "held") {
    logger.info("Sync already in progress, skipping webhook-triggered sync", {
      projectId: project.id,
    });
    return;
  }
  const sourceUrl = project.sourceUrl ?? project.remote;
  // The depth the project was actually imported at, replacing a hardcoded 10.
  // Read before the enqueue (and before the job below is created, which would
  // otherwise become the "most recent" job this reads back).
  //
  // Reaches the FALLBACK FULL IMPORT only — the branch `syncOrImportProject`
  // takes for a project with no parseable Artifacts remote. The incremental
  // fetch every established project takes ignores this and uses its own
  // SYNC_FETCH_DEPTH window. Still worth carrying: the fallback re-imports the
  // whole project, so a wrong depth there is exactly where it is costly.
  const syncDepth =
    (await getLatestImportDepth(env.DB, project.namespace, project.slug, logger)) ??
    DEFAULT_CLONE_DEPTH;

  // Enqueue FIRST — only write state flags after a successful send(). A send
  // that fails gives the claim back, or the project would wait for it to lapse.
  const { queueSyncJob } = await import("../queue/import-queue");
  try {
    await queueSyncJob(env.IMPORT_QUEUE, {
      importId,
      projectId: project.id,
      namespace: project.namespace,
      slug: project.slug,
      githubUrl: sourceUrl,
      branch: sourceBranch,
      depth: syncDepth,
      trigger: "webhook",
    });
  } catch (error) {
    await releaseSyncClaim(env.DB, project.namespace, project.slug, importId, logger);
    throw error;
  }

  // State flags written only after successful enqueue.
  // Named for this sync's job, so the job can tell this claim from a newer one.
  await setSyncInProgress(env.STATE, project.namespace, project.slug, logger, importId);
  await createImportJob(
    env.DB,
    {
      id: importId,
      projectId: project.id,
      namespace: project.namespace,
      slug: project.slug,
      sourceUrl,
      branch: sourceBranch,
      depth: syncDepth,
    },
    logger,
  );

  logger.info("Sync job enqueued from GitHub push webhook", {
    projectId: project.id,
    importId,
    commitSha,
  });
}

/**
 * Whether a pull request event is about the pull request this change opened.
 * The change is found by branch name, and a branch name can carry more than one
 * pull request: an earlier one that was closed, or one someone opened by hand
 * from `stratum/<change id>`. Once the change knows its pull request's number,
 * an event for any other number is not about it (SI-67). A change with no
 * stored number has nothing to compare, so it keeps taking the event.
 *
 * That includes `opened` and `synchronize`, which write the link (SI-98).
 * Anyone who can read the repository can open a pull request from a branch in
 * it, so on a public repository any GitHub account could otherwise open one
 * from the change's branch and re-point the change at it, after which this
 * guard would follow THEIR pull request's close, draft and review events.
 * Stratum's own promotion never needs the webhook to move the number: it
 * records the pull request it opened or reused itself, and a re-promotion
 * after the old one closed records the new number the same way.
 *
 * A mismatch is a normal delivery, not a failure: it is logged at debug level
 * and the caller returns without recording an error.
 */
function eventIsForChangesPullRequest(
  change: { id: string; githubPrNumber?: number },
  eventPrNumber: number,
  logger: Logger,
  event: string,
): boolean {
  if (change.githubPrNumber === undefined || change.githubPrNumber === eventPrNumber) {
    return true;
  }
  logger.debug("Pull request event is for another pull request on the change's branch; ignored", {
    changeId: change.id,
    event,
    eventPrNumber,
    changePrNumber: change.githubPrNumber,
  });
  return false;
}

/**
 * Handle pull request event from GitHub.
 * Maps PR open/close/merge to Stratum Change records.
 * Exported for testing.
 */
export async function handlePullRequest(
  env: Env,
  payload: {
    action: string;
    number: number;
    pull_request: {
      title: string;
      body: string;
      state: string;
      merged?: boolean;
      /** When it merged, by GitHub's clock. */
      merged_at?: unknown;
      /** The commit the merge made on the base branch. */
      merge_commit_sha?: unknown;
      /** Who merged it. */
      merged_by?: { login?: unknown } | null;
      draft?: boolean;
      html_url: string;
      head: { ref: string; sha: string; repo?: { full_name?: unknown } | null };
      base: { ref: string };
      user: { login: string };
    };
    repository: { owner: { login: string }; name: string };
    installation?: { id?: unknown };
  },
  logger: Logger,
): Promise<void> {
  const owner = payload.repository.owner.login;
  const repo = payload.repository.name;
  const prNumber = payload.number;
  const action = payload.action;
  const pr = payload.pull_request;

  logger.info("Processing GitHub PR event", { owner, repo, prNumber, action });

  // This handler matches a pull request to a change by BRANCH NAME, which is
  // sound only for a branch in the repository itself: Stratum pushed it there
  // when it promoted the change. A pull request from a fork names its own
  // branch, so a stranger who calls theirs the same as a workspace could
  // otherwise re-point that change's pull request link, or close it by closing
  // their own pull request (#420). GitHub sends `head.repo` on every event —
  // null when the fork has been deleted — so when it is present and is not
  // this repository, the event is not about anything Stratum promoted.
  const headRepo = pr.head.repo;
  if (headRepo !== undefined) {
    const headFullName = headRepo?.full_name;
    if (
      typeof headFullName !== "string" ||
      headFullName.toLowerCase() !== `${owner}/${repo}`.toLowerCase()
    ) {
      logger.debug("Pull request head is not in the base repository; ignored", {
        owner,
        repo,
        prNumber,
      });
      return;
    }
  }

  const projectResult = await getProjectByGitHubRepo(
    env,
    owner,
    repo,
    eventInstallationId(payload),
    logger,
  );
  if (!projectResult.success) {
    logger.debug("No authorized Stratum project for repo", { owner, repo });
    return;
  }

  const project = projectResult.data;

  // Forge mode (#417). These handlers belong to layer mode, where a change is
  // promoted to a pull request and GitHub's verdict on it comes back here. A
  // project that mirrors to this repository merges in Stratum: a pull request
  // closed as merged on GitHub must not mark a Stratum change `merged` that
  // never merged into the project. A PR promoted before the mirror was turned
  // on is the case that reaches this.
  const mode = await pushMirrorMode(env.DB, logger, project.id);
  if (!layerModeAllowed(mode)) {
    logger[mode === "unknown" ? "warn" : "debug"](
      "Ignoring a pull request event: the project mirrors to this repo, or that could not be read",
      { projectId: project.id, mode, prNumber, action },
    );
    return;
  }

  if (action === "opened" || action === "synchronize") {
    const existing = await getChangeByGitHubBranch(
      env.DB,
      logger,
      changeProjectScope(project),
      pr.head.ref,
    );

    if (existing) {
      // Only the change's own pull request may move its link (SI-98).
      if (!eventIsForChangesPullRequest(existing, prNumber, logger, action)) return;
      // Idempotent update of head SHA. Link-only: re-writing the status read
      // above would be held back if a run began since, dropping the link.
      await recordGithubPrLink(env.DB, logger, existing.id, {
        githubHeadSha: pr.head.sha,
        githubPrNumber: prNumber,
        githubPrUrl: pr.html_url,
        githubOwner: owner,
        githubRepo: repo,
        githubBranch: pr.head.ref,
      });
      logger.info("Updated head SHA on existing Change", { changeId: existing.id });
    } else {
      // Only create a Change if there's a matching workspace — never create phantom records
      const workspaceResult = await getWorkspace(env.STATE, project.id, pr.head.ref, logger);
      if (!workspaceResult.success) {
        logger.debug("No matching workspace for PR branch — skipping", {
          branch: pr.head.ref,
          projectId: project.id,
        });
        return;
      }

      // Record the change author so the merge gate can exclude their own
      // approval (SA-2). The acting identity is not in the webhook payload —
      // GitHub names the PR author, who need not be a Stratum user — but the
      // workspace this PR tracks was created in Stratum by someone, and
      // WorkspaceEntry.createdByUserId is the same "user, or an agent's owner"
      // principal the API path records. Without it these changes carry a NULL
      // author, no approval is excluded, and the self-approval bypass this
      // guard exists to close stays open on every webhook-created change.
      const workspaceAuthor = workspaceResult.data.createdByUserId;
      const createResult = await createChange(env.DB, logger, {
        project: project.id,
        projectId: project.id,
        workspace: pr.head.ref,
        ...(workspaceAuthor !== undefined ? { createdByUserId: workspaceAuthor } : {}),
      });
      if (!createResult.success) {
        logger.error("Failed to create Change from PR webhook", createResult.error, { prNumber });
        return;
      }

      await updateChangeStatus(env.DB, logger, createResult.data.id, "open", {
        githubHeadSha: pr.head.sha,
        githubPrNumber: prNumber,
        githubPrUrl: pr.html_url,
        githubOwner: owner,
        githubRepo: repo,
        githubBranch: pr.head.ref,
      });
      logger.info("Created Change from PR webhook", { changeId: createResult.data.id, prNumber });
    }
    return;
  }

  // Someone marked the pull request ready, or put it back in draft, on GitHub.
  // Only the flag moves: the change page uses it to decide whether to offer
  // "Mark ready for review".
  if (action === "ready_for_review" || action === "converted_to_draft") {
    const existing = await getChangeByGitHubBranch(
      env.DB,
      logger,
      changeProjectScope(project),
      pr.head.ref,
    );
    if (!existing) return;
    if (!eventIsForChangesPullRequest(existing, prNumber, logger, action)) return;
    await recordGithubPrLink(env.DB, logger, existing.id, {
      githubPrDraft: action === "converted_to_draft",
    });
    logger.info("Updated pull request draft state on Change", { changeId: existing.id, action });
    return;
  }

  if (action === "closed") {
    const existing = await getChangeByGitHubBranch(
      env.DB,
      logger,
      changeProjectScope(project),
      pr.head.ref,
    );
    if (!existing) {
      logger.debug("No Change found for closed PR branch", { branch: pr.head.ref });
      return;
    }
    if (!eventIsForChangesPullRequest(existing, prNumber, logger, action)) return;

    const mergedAt = pr.merged_at;
    const mergeCommit = pr.merge_commit_sha;
    const mergedBy = pr.merged_by?.login;
    const written = await applyPullRequestClosed(
      env.DB,
      logger,
      withProjectId(existing, project),
      {
        merged: pr.merged === true,
        ...(typeof mergedAt === "string" ? { mergedAt } : {}),
        ...(typeof mergeCommit === "string" ? { mergeCommit } : {}),
        ...(typeof mergedBy === "string" ? { mergedBy } : {}),
      },
      env.EVENTS_QUEUE ?? null,
    );
    logger.info("Updated Change status from PR close", {
      changeId: existing.id,
      newStatus: written,
      merged: pr.merged,
    });
    return;
  }

  logger.debug("Unhandled PR action", { action, prNumber });
}

/**
 * Handle pull request review event from GitHub.
 * Maps review states to Stratum Change statuses.
 * Exported for testing.
 */
export async function handlePullRequestReview(
  env: Env,
  payload: {
    action: string;
    pull_request: {
      number: number;
      head: { ref: string; repo?: { full_name?: unknown } | null };
    };
    review: {
      state: string;
      user: { login: string };
      id?: unknown;
      submitted_at?: unknown;
      commit_id?: unknown;
    };
    repository: { owner: { login: string }; name: string };
    installation?: { id?: unknown };
  },
  logger: Logger,
): Promise<void> {
  const owner = payload.repository.owner.login;
  const repo = payload.repository.name;
  const prNumber = payload.pull_request.number;
  const reviewState = payload.review.state;
  const reviewer = payload.review.user.login;
  const headRef = payload.pull_request.head.ref;

  logger.info("Processing GitHub PR review", { owner, repo, prNumber, reviewState, reviewer });

  // A comment-only review neither approves nor asks for changes. A dismissed
  // one goes on, only to clear what the changes list shows (SI-243).
  if (reviewState === "commented") {
    logger.debug("No status change for review state", { reviewState });
    return;
  }

  // The same rule as `handlePullRequest`, for the same reason: the change is
  // found by branch name, and only a branch in this repository is one Stratum
  // pushed. A review of a fork's pull request must not mark someone else's
  // change as needing changes because the fork's branch shares its name.
  const headRepo = payload.pull_request.head.repo;
  if (headRepo !== undefined) {
    const headFullName = headRepo?.full_name;
    if (
      typeof headFullName !== "string" ||
      headFullName.toLowerCase() !== `${owner}/${repo}`.toLowerCase()
    ) {
      logger.debug("Reviewed pull request's head is not in the base repository; ignored", {
        owner,
        repo,
        prNumber,
      });
      return;
    }
  }

  const projectResult = await getProjectByGitHubRepo(
    env,
    owner,
    repo,
    eventInstallationId(payload),
    logger,
  );
  if (!projectResult.success) {
    logger.debug("No authorized Stratum project for repo", { owner, repo });
    return;
  }

  const project = projectResult.data;
  // Same rule as `handlePullRequest`: a review on GitHub says nothing about a
  // change in a project that merges in Stratum and mirrors there.
  const mode = await pushMirrorMode(env.DB, logger, project.id);
  if (!layerModeAllowed(mode)) {
    logger[mode === "unknown" ? "warn" : "debug"](
      "Ignoring a pull request review: the project mirrors to this repo, or that could not be read",
      { projectId: project.id, mode, prNumber },
    );
    return;
  }
  const existing = await getChangeByGitHubBranch(
    env.DB,
    logger,
    changeProjectScope(project),
    headRef,
  );
  if (!existing) {
    logger.debug("No Change found for reviewed PR branch", { branch: headRef });
    return;
  }
  if (!eventIsForChangesPullRequest(existing, prNumber, logger, "review")) return;

  // What the changes list shows for the pull request (SI-243): display only,
  // never read by the merge gate or the status below. A failed write only
  // leaves the list behind, so it is logged and the status still follows.
  const keepForList = (write: Promise<unknown>) =>
    write.catch((error: unknown) =>
      logger.warn("Could not record the GitHub review for the changes list", {
        changeId: existing.id,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  const submittedAt =
    typeof payload.review.submitted_at === "string"
      ? payload.review.submitted_at
      : new Date().toISOString();
  const reviewId =
    typeof payload.review.id === "number" && Number.isSafeInteger(payload.review.id)
      ? { reviewId: payload.review.id }
      : {};
  if (reviewState === "dismissed" || payload.action === "dismissed") {
    await keepForList(dismissPrReview(env.STATE, existing.id, { submittedAt, ...reviewId }));
    logger.debug("GitHub review dismissed", { changeId: existing.id });
    return;
  }
  if (reviewState === "approved" || reviewState === "changes_requested") {
    await keepForList(
      recordPrReview(env.STATE, existing.id, {
        state: reviewState,
        reviewer,
        submittedAt,
        ...(typeof payload.review.commit_id === "string"
          ? { commitSha: payload.review.commit_id }
          : {}),
        ...reviewId,
      }),
    );
  }

  // A GitHub "approved" review must NOT move a Change into a mergeable state.
  // The reviewer is an arbitrary GitHub identity with no mapping to an authorized
  // Stratum human, so honoring it would let a GitHub review satisfy the
  // human-only approval invariant (approvals are recorded as change_reviews rows
  // attributed to verified Stratum users, never inferred from GitHub). Approval
  // is informational here; only the restrictive "changes_requested" signal —
  // which can block but never enable a merge — updates status.
  if (reviewState !== "changes_requested") {
    logger.debug("GitHub review does not change Stratum status", { reviewState });
    return;
  }

  const marked = await updateChangeStatus(env.DB, logger, existing.id, "needs_changes");
  if (!marked.success && marked.error.code === "EVALUATION_PENDING") {
    // A pending run owns the status. Flag the change instead, so the run's
    // verdict lands on needs_changes rather than dropping this signal.
    const held = await applyExternalChangesRequested(env.DB, logger, existing.id);
    // Throw rather than return: the route records a thrown delivery with
    // trackWebhookFailure, so a lost signal is visible to monitoring instead
    // of acknowledged as handled.
    if (!held.success) throw held.error;
    logger.info("GitHub changes-requested review held for the pending evaluation", {
      changeId: existing.id,
      status: held.data,
    });
    return;
  }
  if (!marked.success) {
    logger.warn("GitHub changes-requested review not applied", {
      changeId: existing.id,
      code: marked.error.code,
    });
    return;
  }
  logger.info("Marked Change needs_changes from GitHub changes-requested review", {
    changeId: existing.id,
    reviewState,
  });
}

/**
 * Track webhook failure for monitoring
 */
async function trackWebhookFailure(
  kv: KVNamespace,
  eventType: string,
  deliveryId: string,
  error: string,
): Promise<void> {
  const key = `webhook_failure:${Date.now()}:${deliveryId}`;
  await kv.put(
    key,
    JSON.stringify({ eventType, deliveryId, error, timestamp: Date.now() }),
    { expirationTtl: 604800 }, // 7 day retention
  );

  // Also increment failure counter for this event type
  const counterKey = `webhook_failures:${eventType}:${new Date().toISOString().slice(0, 10)}`; // Daily counter
  const current = Number.parseInt((await kv.get(counterKey)) ?? "0", 10);
  await kv.put(counterKey, String(current + 1), { expirationTtl: 604800 });
}

interface InstallationRepo {
  full_name?: unknown;
}

function repoFullNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((repo: InstallationRepo) => repo?.full_name)
    .filter((name): name is string => typeof name === "string");
}

/** Narrows the parts of an installation event payload this handler trusts. */
function installationFacts(
  eventType: string,
  data: Record<string, unknown>,
): InstallationEventFacts | null {
  const installation = data.installation as
    | { id?: unknown; account?: { login?: unknown; id?: unknown; type?: unknown } }
    | undefined;
  const id = installation?.id;
  const account = installation?.account;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) return null;
  if (
    typeof account?.login !== "string" ||
    typeof account.id !== "number" ||
    typeof account.type !== "string"
  ) {
    return null;
  }
  const sender = data.sender as { id?: unknown } | undefined;
  // Only the event that created the installation names its installer; any
  // later sender is just whoever changed it. The installer is kept for the
  // audit trail only — it decides nothing about who may link (#442).
  const installer =
    eventType === "installation" && data.action === "created" && typeof sender?.id === "number"
      ? String(sender.id)
      : undefined;
  return {
    installationId: id,
    accountLogin: account.login,
    accountId: String(account.id),
    accountType: account.type,
    ...(installer !== undefined ? { installerGithubId: installer } : {}),
  };
}

/**
 * Keeps the installation record (migration 059) and the KV caches in step with
 * `installation` / `installation_repositories` events. These arrive through the
 * HMAC-verified endpoint, which is what makes the record trustworthy as a
 * description of the installation: which account it is on is what a link is
 * later checked against, with GitHub, for the person asking (#442).
 *
 * Every action also invalidates KV: a stale positive or negative entry is
 * wrong either way, and a re-lookup is one cheap API call.
 */
export async function handleInstallationChange(
  env: Pick<Env, "STATE" | "DB">,
  eventType: string,
  data: Record<string, unknown>,
  logger: Logger,
): Promise<void> {
  const facts = installationFacts(eventType, data);
  const action = data.action;

  // Invalidate the KV caches FIRST, independent of the D1 write below: a
  // failed write must not leave a removed repo's cached installation id in
  // place, still steering calls to an installation that lost access to it.
  const repos = [
    ...repoFullNames(data.repositories),
    ...repoFullNames(data.repositories_added),
    ...repoFullNames(data.repositories_removed),
  ];
  // A failed invalidation must not skip the D1 write either: the installation
  // record is what the link flow reads, and GitHub does not redeliver after
  // our 200. Apply the write, then rethrow so the router records the failure.
  let invalidationFailure: { error: unknown } | undefined;
  try {
    await invalidateInstallationCache(env.STATE, {
      repoFullNames: repos,
      ...(facts ? { installationId: facts.installationId } : {}),
    });
  } catch (error) {
    invalidationFailure = { error };
  }

  if (facts) {
    const write =
      eventType === "installation" && action === "deleted"
        ? await deleteInstallation(env.DB, facts.installationId, logger)
        : await upsertInstallation(env.DB, facts, logger);
    if (!write.success) throw write.error;

    if (eventType === "installation" && (action === "suspend" || action === "unsuspend")) {
      const suspended = await setInstallationSuspended(
        env.DB,
        facts.installationId,
        action === "suspend",
        logger,
      );
      if (!suspended.success) throw suspended.error;
    }
  } else {
    logger.warn("Installation event without a usable installation/account", {
      eventType,
      action,
    });
  }
  if (invalidationFailure) throw invalidationFailure.error;

  logger.info("Processed GitHub App installation event", {
    eventType,
    action,
    installationId: facts?.installationId,
    account: facts?.accountLogin,
    repoCount: repos.length,
  });
}

// POST /api/webhooks/github - Main webhook endpoint
app.post("/", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  const signature = c.req.header("x-hub-signature-256");
  const eventType = c.req.header("x-github-event");
  const deliveryId = c.req.header("x-github-delivery");

  if (!signature || !eventType || !deliveryId) {
    logger.warn("Missing required GitHub webhook headers");
    return c.json({ error: "Missing required headers" }, 400);
  }

  // Get webhook secret from environment
  const webhookSecret = c.env.GITHUB_WEBHOOK_SECRET;
  if (!webhookSecret) {
    logger.error("GitHub webhook secret not configured");
    return c.json({ error: "Webhook not configured" }, 501);
  }

  // Read the raw payload for signature verification under a byte cap, before
  // any HMAC or JSON parse runs on it: anyone can POST here, and an unbounded
  // read would buffer whatever they send. A declared Content-Length over the
  // cap is refused without reading; the cap is also enforced while reading,
  // since Content-Length can be absent or wrong.
  const read = await readTextWithLimit(c, MAX_GITHUB_WEBHOOK_BODY_BYTES, logger);
  if (read.tooLarge) {
    logger.warn("GitHub webhook body over the size limit", { deliveryId, eventType });
    return payloadTooLarge(`request body too large (max ${MAX_GITHUB_WEBHOOK_BODY_BYTES} bytes)`);
  }
  const payload = read.text;

  // Verify signature
  const isValid = await verifyWebhookSignature(payload, signature, webhookSecret);
  if (!isValid) {
    logger.warn("Invalid webhook signature", { deliveryId, eventType });
    return c.json({ error: "Invalid signature" }, 401);
  }

  logger.info("Received valid GitHub webhook", { eventType, deliveryId });

  // Parse before the delivery is claimed below: a body that is not JSON will
  // never process, and must not use up its delivery id.
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(payload);
  } catch {
    logger.warn("Invalid JSON payload");
    return c.json({ error: "Invalid JSON" }, 400);
  }

  // Check for duplicate delivery (idempotency)
  const deliveryKey = `webhook_delivery:${deliveryId}`;
  const existingDelivery = await c.env.STATE.get(deliveryKey);
  if (existingDelivery) {
    logger.info("Duplicate webhook delivery detected, skipping", { deliveryId });
    return c.json({ received: true, duplicate: true });
  }

  // Claim the delivery before processing, so a copy that arrives while this
  // one is still running is skipped. The claim is released below if the
  // processing throws (SI-314).
  await c.env.STATE.put(deliveryKey, Date.now().toString(), { expirationTtl: 86400 }); // 24 hour retention

  // Process based on event type
  try {
    switch (eventType) {
      case "push":
        await handlePush(
          c.env,
          data as {
            repository: { owner: { login: string }; name: string };
            ref: string;
            after: string;
            pusher: { email: string };
          },
          logger,
        );
        break;

      case "pull_request":
        // A repository that is a project's push mirror is handled by the
        // mirror path and by nothing else (#420): pull requests there come
        // from strangers, and the layer-mode handler below trusts things a
        // stranger chooses.
        if (
          (await handleMirrorPullRequest(c.env, data, logger, {
            waitUntil: getWaitUntil(c),
          })) === "handled"
        ) {
          break;
        }
        await handlePullRequest(
          c.env,
          data as {
            action: string;
            number: number;
            pull_request: {
              title: string;
              body: string;
              state: string;
              merged?: boolean;
              html_url: string;
              head: { ref: string; sha: string };
              base: { ref: string };
              user: { login: string };
            };
            repository: { owner: { login: string }; name: string };
          },
          logger,
        );
        break;

      // GitHub Actions results for a forge-mode change's checks (SI-301). A
      // trigger only: what counts is read back from GitHub's API.
      case "check_run":
      case "workflow_run":
        await handleGitHubChecksEvent(c.env, eventType, data, logger);
        break;

      case "pull_request_review":
        await handlePullRequestReview(
          c.env,
          data as {
            action: string;
            pull_request: { number: number; head: { ref: string } };
            review: { state: string; user: { login: string } };
            repository: { owner: { login: string }; name: string };
          },
          logger,
        );
        break;

      case "ping":
        logger.info("GitHub webhook ping received");
        break;

      // Sent to every GitHub App without subscribing. The installation-id cache
      // in app-auth lives a day, so these are what keep it honest when the app is
      // installed, removed, suspended, or has its repository selection changed.
      case "installation":
      case "installation_repositories":
        await handleInstallationChange(c.env, eventType, data, logger);
        break;

      // Also sent without subscribing: a person revoked their authorization
      // of the app in their GitHub settings. Their stored token is dead, so
      // the connection that held it goes, and their next promotion is opened
      // as the app instead of failing its way there.
      case "github_app_authorization": {
        const sender = data.sender;
        const senderId =
          typeof sender === "object" && sender !== null
            ? (sender as { id?: unknown }).id
            : undefined;
        if (data.action === "revoked" && typeof senderId === "number") {
          const removed = await deleteConnectionsForGitHubUser(c.env.DB, String(senderId), logger);
          if (removed.success && removed.data > 0) {
            logger.info("GitHub authorization revoked; connection removed", {
              connections: removed.data,
            });
          }
        }
        break;
      }

      default:
        logger.debug("Unhandled GitHub event type", { eventType });
    }

    // Return 200 quickly - processing is async
    return c.json({ received: true });
  } catch (error) {
    // Log error with full context
    logger.error("Error processing webhook", error instanceof Error ? error : undefined, {
      eventType,
      deliveryId,
    });

    // Release the claim, so a redelivery of this delivery (GitHub keeps its
    // X-GitHub-Delivery id when one is redelivered) runs again instead of
    // being skipped as a duplicate for a day. Safe because what throws here
    // can run twice: the pull request, review, installation, checks and
    // mirror handlers read state before they write, and their writes are
    // upserts or status moves; a push throws before its enqueue, or after it,
    // where a second sync job only fetches the same commits again. A failed
    // release leaves today's behaviour: the redelivery is skipped.
    try {
      await c.env.STATE.delete(deliveryKey);
    } catch (releaseError) {
      logger.warn("Could not release a failed webhook delivery for redelivery", {
        deliveryId,
        error: releaseError instanceof Error ? releaseError.message : String(releaseError),
      });
    }

    // Track webhook failure for monitoring
    await trackWebhookFailure(
      c.env.STATE,
      eventType,
      deliveryId,
      error instanceof Error ? error.message : "Unknown error",
    );

    // Still return 200 to prevent GitHub from retrying
    return c.json({ received: true, error: "Processing error logged" });
  }
});

export { app as githubWebhookRouter };
