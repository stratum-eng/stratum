/**
 * Import Queue Processor
 * Handles GitHub import jobs from Cloudflare Queue for durable execution
 */

import { parseIssueImportMessage, processIssueImportMessage } from "../github/issue-import";
import { reconcilePromotedChanges } from "../github/pr-reconcile";
import { privateSourceAuth } from "../github/private-source";
import { importProjectSource, syncOrImportProject } from "../services/project-sync";
import { isTargetDeleting } from "../storage/deletion";
import {
  cloneRepo,
  freshRepoToken,
  type SubmoduleContentReport,
  scanForSubmoduleContent,
  submoduleUnsupportedError,
} from "../storage/git-ops";
import { getProviderFromUrl } from "../storage/git-providers";
import { recordIssueImportProgress } from "../storage/github-issue-import";
import { finalizeImportSnapshot } from "../storage/import-finalize";
import {
  deleteImportJob,
  isImportCancelled,
  isImportJobGone,
  updateImportStatus,
} from "../storage/imports";
import {
  recordImportCancelled,
  recordImportCompleted,
  recordImportFailed,
  recordImportStarted,
} from "../storage/metrics";
import { TREE_TOO_LARGE } from "../storage/native-reads";
import { scanForSubmoduleContentNative } from "../storage/native-repo-checks";
import { projectRepoName } from "../storage/project-repo";
import { pushMirrorMode } from "../storage/push-mirrors";
import { writeSnapshotFromRepo } from "../storage/repo-snapshot";
import { getProjectByPath, setProject } from "../storage/state";
import { recordSyncHistory, setSyncInProgress, settleSyncStatus } from "../storage/sync";
import { claimSync, releaseSyncClaim } from "../storage/sync-claims";
import { toSyncHistoryReason } from "../storage/sync-history-reason";
import type {
  EmailMessage,
  Env,
  GitProvider,
  ImportJobMessage,
  IssueImportJobMessage,
  Message,
  MessageBatch,
  ProjectEntry,
  SyncJobMessage,
} from "../types";
import { projectDefaultBranch } from "../types";
import { errorKind } from "../utils/error-fields";
import { escapeHtml } from "../utils/html";
import { createLogger, type Logger } from "../utils/logger";
import { DEFAULT_CLONE_DEPTH, MAX_CLONE_DEPTH } from "../utils/validation";
import { emitEvent } from "./events";

const logger = createLogger({ component: "ImportQueue" });

/**
 * Validates an import job message
 * Returns validated message or null if invalid
 */
function validateImportMessage(body: unknown): ImportJobMessage | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }

  const msg = body as Record<string, unknown>;

  // Check required fields
  if (msg.type !== "github.import") {
    return null;
  }

  if (
    typeof msg.importId !== "string" ||
    typeof msg.projectId !== "string" ||
    typeof msg.namespace !== "string" ||
    typeof msg.slug !== "string" ||
    typeof msg.githubUrl !== "string" ||
    typeof msg.branch !== "string" ||
    typeof msg.timestamp !== "string"
  ) {
    return null;
  }

  // Validate URL format (basic check)
  try {
    new URL(msg.githubUrl);
  } catch {
    return null;
  }

  // Sanitize depth: only integers in [0, MAX_CLONE_DEPTH] are honored
  // (0 = full history); anything else falls back to the default.
  const depth =
    typeof msg.depth === "number" &&
    Number.isInteger(msg.depth) &&
    msg.depth >= 0 &&
    msg.depth <= MAX_CLONE_DEPTH
      ? msg.depth
      : DEFAULT_CLONE_DEPTH;

  return {
    type: "github.import",
    importId: msg.importId,
    projectId: msg.projectId,
    namespace: msg.namespace,
    slug: msg.slug,
    githubUrl: msg.githubUrl,
    branch: msg.branch,
    depth,
    timestamp: msg.timestamp,
    ...(typeof msg.initiatedBy === "string" ? { initiatedBy: msg.initiatedBy } : {}),
  };
}

/**
 * Validates a sync job message
 * Supports both legacy github.sync and new git.sync types
 */
function validateSyncMessage(body: unknown): SyncJobMessage | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }

  const msg = body as Record<string, unknown>;

  // Support both legacy github.sync and new git.sync types
  if (msg.type !== "github.sync" && msg.type !== "git.sync") {
    return null;
  }

  if (
    typeof msg.importId !== "string" ||
    typeof msg.projectId !== "string" ||
    typeof msg.namespace !== "string" ||
    typeof msg.slug !== "string" ||
    typeof msg.branch !== "string" ||
    typeof msg.timestamp !== "string"
  ) {
    return null;
  }

  // Validate URL - use sourceUrl if available, fall back to githubUrl
  const urlToValidate = (msg.sourceUrl || msg.githubUrl) as string;
  if (typeof urlToValidate !== "string") {
    return null;
  }

  try {
    new URL(urlToValidate);
  } catch {
    return null;
  }

  return {
    type: msg.type as "github.sync" | "git.sync",
    importId: msg.importId,
    projectId: msg.projectId,
    namespace: msg.namespace,
    slug: msg.slug,
    githubUrl: (msg.githubUrl as string) || urlToValidate,
    sourceUrl: msg.sourceUrl as string | undefined,
    provider: msg.provider as GitProvider | undefined,
    branch: msg.branch,
    depth: typeof msg.depth === "number" ? msg.depth : DEFAULT_CLONE_DEPTH,
    timestamp: msg.timestamp,
    // Preserve the trigger so sync history records webhook/auto syncs correctly.
    trigger:
      msg.trigger === "webhook" || msg.trigger === "auto" || msg.trigger === "manual"
        ? msg.trigger
        : undefined,
    // Only a known reason is kept (SI-380); anything else is dropped.
    reason: toSyncHistoryReason(msg.reason),
  };
}

/**
 * What a checkpoint found: the job runs on, it was cancelled (and that is now
 * recorded), or it is gone and the message is to be dropped.
 */
type JobCheck = "run" | "cancelled" | "dropped";

/**
 * Whether the job a message runs is gone: its row was deleted (a cancel that
 * was already cleared up, or an old job swept away), or its id names a job of
 * another project path. Such a message is a late or duplicate delivery. It must
 * do no work and write nothing, not even a cancellation: a status write would
 * fail for want of the row, and the clone, import or sync would still change
 * the project (SI-370). Logged, so a dropped message is not silent.
 */
async function jobIsGone(
  env: Env,
  namespace: string,
  slug: string,
  importId: string,
): Promise<boolean> {
  if (!(await isImportJobGone(env.DB, namespace, slug, importId, logger))) {
    return false;
  }
  logger.warn("Dropping queue message: its import job is gone or is for another project", {
    importId,
    namespace,
    slug,
  });
  return true;
}

/**
 * Check the job at a phase boundary: stop if it is gone, or if it was
 * cancelled, in which case the cancellation is recorded here.
 *
 * `importId` is the job the caller runs: the check, the `cancelled` write and
 * the clean-up are all for that job, never for a newer job at the same path
 * (SI-370). Every status write in this file passes the job's id for the same
 * reason; one that is left out lands on the newest job for the path.
 */
async function checkAndHandleCancellation(
  env: Env,
  namespace: string,
  slug: string,
  importId: string,
): Promise<JobCheck> {
  if (await jobIsGone(env, namespace, slug, importId)) {
    return "dropped";
  }
  const isCancelled = await isImportCancelled(env.DB, namespace, slug, logger, importId);
  if (!isCancelled) {
    return "run";
  }
  logger.info("Import cancelled by user", { namespace, slug });
  await updateImportStatus(
    env.DB,
    namespace,
    slug,
    "cancelled",
    logger,
    "Import cancelled by user",
    importId,
  );
  await deleteImportJob(env.DB, namespace, slug, logger, importId);
  await recordImportCancelled(env.DB, namespace, slug, logger);
  return "cancelled";
}

/** Said on a completed import whose submodule scan could not run for size (SI-358). */
const TREE_TOO_LARGE_SCAN_NOTE =
  ". The submodule scan was skipped because the repository is too large for Stratum to list (over 200,000 files and folders, or over 500 folders read one by one)";

/**
 * Best-effort read of a just-imported repo's tree for submodule content
 * (#258), read natively with a clone as the fallback (SI-42). Returns `null`
 * when the guard could not run at all -- the native read failed and then the
 * read token could not be minted, the clone failed, or its tree walk failed -- so
 * the caller can distinguish "did not scan" from "scanned, found nothing".
 * Each underlying failure is already logged where it happens; what none of
 * those sites can say, and the caller does, is that the submodule guard was
 * therefore skipped for this import.
 *
 * `branch` is the branch that was actually imported, and the native read, the
 * clone and the scan must all use it: an imported repo keeps its source branch name
 * (master/trunk/...), so hard-coding `main` here would make the scan fail to
 * find its ref on exactly those projects and silently downgrade the guard to
 * "skipped" for every one of them.
 */
async function readSubmoduleReport(
  env: Env,
  remote: string,
  branch: string,
  logger: Logger,
): Promise<SubmoduleContentReport | "too-large" | null> {
  // Every failure mode collapses to null, including a thrown one. The caller
  // treats null as "not scanned" and lets the import through with a warning, so
  // a rejected promise here has to reach that path too — without the catch it
  // would escape to the job's outer handler and fail an import for an infra
  // hiccup, which is the opposite of the best-effort contract documented at the
  // call site.
  try {
    // Native first (SI-42): a listing of the imported tip, no clone. The clone
    // below runs only when the read API fails or the remote is not an
    // Artifacts repo.
    const native = await scanForSubmoduleContentNative(env.ARTIFACTS, remote, branch, logger);
    if (native.success) return native.data;
    if (native.error.code === TREE_TOO_LARGE) {
      // Past the listing's entry cap (SI-349), with no submodule content in what
      // was listed. A clone of a tree that size would not fit in the Worker
      // either, so none is tried: the scan did not run, which the caller says.
      logger.warn("Submodule scan skipped: the imported tree is too large to list", {
        remote,
        branch,
      });
      return "too-large";
    }
    logger.warn("Falling back to a clone for the submodule scan", {
      remote,
      branch,
      code: native.error.code,
    });
    const tokenResult = await freshRepoToken(env.ARTIFACTS, remote, "read", logger);
    if (!tokenResult.success) return null;
    const cloneResult = await cloneRepo(remote, tokenResult.data, logger, { ref: branch });
    if (!cloneResult.success) return null;
    const scanResult = await scanForSubmoduleContent(cloneResult.data.fs, branch, logger);
    return scanResult.success ? scanResult.data : null;
  } catch (error) {
    logger.warn("Submodule scan threw while reading the imported tree", {
      remote,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Process a GitHub import job
 * This is the core import logic that runs within the queue consumer
 */
async function processImportJob(
  env: Env,
  message: ImportJobMessage,
  msg: Message<ImportJobMessage>,
): Promise<void> {
  const { importId, projectId, namespace, slug, githubUrl, branch, depth, initiatedBy } = message;

  // Use message timestamp for duration calculation (works across Worker isolates)
  const startedAt = new Date(message.timestamp).getTime();

  logger.info("Processing import job", { importId, namespace, slug, githubUrl });

  // A late or duplicate message for a job that is gone does nothing, not even
  // count as a start (SI-370). The checkpoints below ask again as the job runs.
  if (await jobIsGone(env, namespace, slug, importId)) {
    msg.ack();
    return;
  }

  // Record that import was started
  await recordImportStarted(env.DB, namespace, slug, logger);

  try {
    // Verify the project exists
    const projectResult = await getProjectByPath(env.STATE, namespace, slug, logger);
    if (!projectResult.success || !projectResult.data) {
      logger.error("Project not found for import", undefined, { namespace, slug });
      // Don't retry - the project should exist
      msg.ack();
      return;
    }

    const project = projectResult.data;

    // Verify project ID matches (security check)
    if (project.id !== projectId) {
      logger.error("Project ID mismatch", undefined, { expected: projectId, got: project.id });
      msg.ack();
      return;
    }

    // No-op if the owner is being erased: re-importing would re-create rows the
    // deletion cascade is removing. Ack (don't retry) so the message drains.
    if (await isTargetDeleting(env, project, logger)) {
      logger.info("Skipping import for deleting owner", { namespace, slug });
      msg.ack();
      return;
    }

    // Check cancellation before starting
    if ((await checkAndHandleCancellation(env, namespace, slug, importId)) !== "run") {
      msg.ack();
      return;
    }

    // Update status to cloning
    await updateImportStatus(
      env.DB,
      namespace,
      slug,
      "cloning",
      logger,
      "Cloning repository",
      importId,
    );

    // Check cancellation after status update
    if ((await checkAndHandleCancellation(env, namespace, slug, importId)) !== "run") {
      msg.ack();
      return;
    }

    // Perform the actual import
    // A private GitHub source (SI-226) is fetched with a narrowed App token;
    // anything else goes through Artifacts' own import, as before.
    const importResult = await importProjectSource(
      env,
      project,
      // The repo the project was created with, which may carry a suffix (SI-254).
      { artifactsRepoName: projectRepoName(project), sourceUrl: githubUrl, branch, depth },
      logger,
    );

    if (!importResult.success) {
      // Check if it was cancelled during the operation
      if ((await checkAndHandleCancellation(env, namespace, slug, importId)) !== "run") {
        msg.ack();
        return;
      }

      // Handle failure with logging, storage, and alerting
      await handleImportFailure(env, {
        importId,
        namespace,
        slug,
        githubUrl,
        branch,
        error: importResult.error,
        startedAt,
        ...(initiatedBy !== undefined ? { initiatedBy } : {}),
      });

      await updateImportStatus(
        env.DB,
        namespace,
        slug,
        "failed",
        logger,
        `Import failed: ${importResult.error.message}`,
        importId,
      );
      msg.ack();
      return;
    }

    // Check cancellation before updating project
    if ((await checkAndHandleCancellation(env, namespace, slug, importId)) !== "run") {
      msg.ack();
      return;
    }

    await finishImport(env, {
      importId,
      project,
      remote: importResult.data.remote,
      githubUrl,
      sourceUrl: msg.body.sourceUrl ?? githubUrl,
      branch,
      startedAt,
      ...(initiatedBy !== undefined ? { initiatedBy } : {}),
    });
    msg.ack();
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));

    // A job that went away while this ran has nothing left to record.
    if (await jobIsGone(env, namespace, slug, importId)) {
      msg.ack();
      return;
    }

    // Check if this was a cancellation
    const wasCancelled = await isImportCancelled(env.DB, namespace, slug, logger, importId);
    if (wasCancelled) {
      await updateImportStatus(
        env.DB,
        namespace,
        slug,
        "cancelled",
        logger,
        "Import cancelled",
        importId,
      );
      await recordImportCancelled(env.DB, namespace, slug, logger);
      await deleteImportJob(env.DB, namespace, slug, logger, importId);
    } else {
      // Handle failure with logging, storage, and alerting
      await handleImportFailure(env, {
        importId,
        namespace,
        slug,
        githubUrl,
        branch,
        error: err,
        startedAt,
        ...(initiatedBy !== undefined ? { initiatedBy } : {}),
      });

      await updateImportStatus(
        env.DB,
        namespace,
        slug,
        "failed",
        logger,
        `Import failed: ${err.message}`,
        importId,
      );
    }

    // Import status is already recorded as failed/cancelled — ack so the message
    // isn't re-delivered and doesn't bounce the status back to "cloning".
    // Users can retry via the "Retry Import" button on the project page.
    msg.ack();
  }
}

/**
 * What {@link finishImport} ended in. `dropped`: the job's row went away (or
 * names another path) part-way, so it stopped without another write (SI-370).
 */
export type FinishImportOutcome = "completed" | "cancelled" | "failed" | "dropped";

/** What {@link finishImport} needs: the import, and the repo Artifacts made for it. */
export interface FinishImportInput {
  importId: string;
  project: ProjectEntry;
  /** The Artifacts remote of the imported repo. */
  remote: string;
  githubUrl: string;
  /** The URL the import was asked for, as the `project.imported` event names it. */
  sourceUrl: string;
  branch: string;
  /** When the import started, in milliseconds since the epoch. */
  startedAt: number;
  initiatedBy?: string;
}

/**
 * Everything an import does once Artifacts holds the repo: the submodule
 * guard, the snapshot, the project entry marked `importCompleted`, the
 * terminal status, the metric and the `project.imported` event.
 *
 * Shared by the queue job, which runs it right after its own import call
 * returns, and by the `cf.artifacts.repo.imported` event (SI-150), which runs
 * it for an import whose call gave up waiting (the two-minute timeout) while
 * Artifacts went on to finish it. The caller decides that the import is its
 * to finish; every write here re-reads nothing it was not given, so a caller
 * must hold the import (the queue message, or the event's claim on the row).
 * A thrown error is the caller's to record, as the queue job's catch does.
 */
export async function finishImport(
  env: Env,
  input: FinishImportInput,
): Promise<FinishImportOutcome> {
  const { importId, project, remote, githubUrl, sourceUrl, branch, startedAt, initiatedBy } = input;
  const { namespace, slug } = project;
  // Clone finished — surface the phase transition so the progress UI moves
  // off "cloning" while the project entry and snapshot are written.
  await updateImportStatus(
    env.DB,
    namespace,
    slug,
    "processing",
    logger,
    "Repository cloned, finalizing import",
    importId,
  );

  // Fail closed on git submodules (#258). The raw import above (Artifacts
  // cloning the source directly) preserves a gitlink entry byte-for-byte, but
  // every later consumer of this repo's tree -- squash merges, the repo
  // browser, the sandbox evaluator -- goes through isomorphic-git/MemoryFS,
  // which silently drops a gitlink on checkout (see scanForSubmoduleContent's
  // doc comment). This is the last point the imported repo is still
  // disposable, so reject here rather than completing an import a later merge
  // could then silently corrupt. A failure to even run the scan does not
  // block the import -- it is the same best-effort read
  // `writeSnapshotFromRepo` performs moments later, and an infra hiccup here
  // should not be indistinguishable from a real rejection -- but it is said
  // out loud, because "did not scan" and "scanned, found nothing" are not
  // the same state and only one of them leaves the guard unenforced.
  const submoduleReport = await readSubmoduleReport(env, remote, branch, logger);
  let scanSkippedNote = "";
  // The scan is a tree walk (a full clone on fallback), a phase long enough
  // for a cancellation to land inside it -- and the rejection branch below
  // returns before the next checkpoint, so without this the user who hit
  // cancel gets told their repo was refused for submodules instead of that
  // it was cancelled. Every other phase boundary in this job checks here for
  // the same reason.
  const afterScan = await checkAndHandleCancellation(env, namespace, slug, importId);
  if (afterScan !== "run") {
    return afterScan;
  }

  if (submoduleReport === "too-large") {
    scanSkippedNote = TREE_TOO_LARGE_SCAN_NOTE;
  } else if (submoduleReport === null) {
    logger.warn(
      "Submodule guard skipped: could not read the imported tree; import proceeds unscanned",
      { namespace, slug, remote },
    );
  } else if (submoduleReport.gitlinkPaths.length > 0 || submoduleReport.hasGitmodules) {
    const error = submoduleUnsupportedError(submoduleReport);
    logger.warn("Rejecting import: repository contains unsupported submodule content", {
      namespace,
      slug,
      gitlinkPaths: submoduleReport.gitlinkPaths,
      hasGitmodules: submoduleReport.hasGitmodules,
    });
    await handleImportFailure(env, {
      importId,
      namespace,
      slug,
      githubUrl,
      branch,
      error,
      startedAt,
      // Same as every other failure path: without the initiator the user who
      // started this import is never told why it stopped.
      ...(initiatedBy !== undefined ? { initiatedBy } : {}),
    });
    await updateImportStatus(env.DB, namespace, slug, "failed", logger, error.message, importId);
    return "failed";
  }
  // Built here, persisted below. `importCompleted: true` must not reach KV
  // until every way this run can still end in a non-terminal-success state
  // has been ruled out, or a cancelled or failed import leaves behind a
  // project entry claiming it completed.
  const updatedProject: ProjectEntry = {
    ...project,
    remote,
    importCompleted: true,
  };

  // Final cancellation check before completing
  const beforeSnapshot = await checkAndHandleCancellation(env, namespace, slug, importId);
  if (beforeSnapshot !== "run") {
    return beforeSnapshot;
  }

  // Measure the import proper — the clone — before the snapshot walk below,
  // so the recorded duration keeps the meaning it had.
  const duration = Date.now() - startedAt;

  // Snapshot + file count, before the terminal status flip. See
  // finalizeImportSnapshot for why the ordering matters.
  await finalizeImportSnapshot(
    env,
    {
      remote: updatedProject.remote,
      namespace,
      slug,
      defaultBranch: projectDefaultBranch(updatedProject),
    },
    logger,
  );

  // Re-check: the snapshot walk clones the repo, so it is long enough for a
  // cancel to land inside it. Writing "completed" without re-checking would
  // silently overwrite that cancellation.
  const afterSnapshot = await checkAndHandleCancellation(env, namespace, slug, importId);
  if (afterSnapshot !== "run") {
    return afterSnapshot;
  }

  const setResult = await setProject(env.STATE, updatedProject, logger);
  if (!setResult.success) {
    const error = new Error(setResult.error.message);
    await handleImportFailure(env, {
      importId,
      namespace,
      slug,
      githubUrl,
      branch,
      error,
      startedAt,
      ...(initiatedBy !== undefined ? { initiatedBy } : {}),
    });

    await updateImportStatus(
      env.DB,
      namespace,
      slug,
      "failed",
      logger,
      `Failed to update project: ${setResult.error.message}`,
      importId,
    );
    return "failed";
  }

  // Mark import as complete
  await updateImportStatus(
    env.DB,
    namespace,
    slug,
    "completed",
    logger,
    `Import completed successfully${scanSkippedNote}`,
    importId,
  );

  await recordImportCompleted(env.DB, namespace, slug, duration, logger);

  await emitEvent(
    env.DB,
    env.EVENTS_QUEUE,
    {
      type: "project.imported",
      project: updatedProject.name,
      sourceUrl,
    },
    { type: "system" },
    logger,
    updatedProject.id,
  );

  logger.info("Import completed successfully", { importId, namespace, slug, duration });
  return "completed";
}

/**
 * Release a sync's claim when its job stops without syncing, cancelled or
 * dropped (its job is gone). Either way the claim is released only while it
 * names this job: the claim made when it was queued or when it started. A
 * claim naming another job is a newer sync's and is left alone, or an older
 * cancelled sync would let a second sync start beside the newer one (SI-370).
 * A claim that names no job was written before claims named their job: a
 * cancelled job releases it, as it always did, so it does not hold the project
 * until it lapses; a dropped job leaves it, as it cannot tell whose it is.
 */
async function abandonSync(
  env: Env,
  namespace: string,
  slug: string,
  importId: string,
  check: Exclude<JobCheck, "run">,
): Promise<void> {
  await endSync(env, namespace, slug, importId, {
    status: "abandoned",
    claimedBy: importId,
    releaseUnnamed: check === "cancelled",
  });
}

/**
 * Record how a sync ended (SI-377). The job first refreshes its D1 claim, which
 * also takes back a claim that has lapsed. If another job now holds a live
 * claim, that newer sync owns the status shown to users, so this job leaves it
 * alone. Otherwise the KV status record is written, and then this job's claim
 * is released, in one statement that leaves a newer sync's claim alone. Holding
 * a fresh claim while the status is written means no newer sync can take the
 * project, and write its own "in progress", before this sync's last word.
 * `settleSyncStatus` logs its own failures, so the release always runs. When
 * D1 cannot be asked, the status is still written, as before the claim moved
 * to D1.
 */
async function endSync(
  env: Env,
  namespace: string,
  slug: string,
  importId: string,
  outcome: Parameters<typeof settleSyncStatus>[3],
): Promise<void> {
  const claim = await claimSync(env.DB, namespace, slug, importId, logger);
  if (claim === "held") {
    logger.warn("Sync ended after a newer sync took the claim; leaving its status alone", {
      importId,
      namespace,
      slug,
    });
    return;
  }
  await settleSyncStatus(env.STATE, namespace, slug, outcome, logger);
  await releaseSyncClaim(env.DB, namespace, slug, importId, logger);
}

/**
 * Process a GitHub sync job (re-sync existing project)
 * Updates project with latest commit info after successful sync
 */
async function processSyncJob(
  env: Env,
  message: SyncJobMessage,
  msg: Message<SyncJobMessage>,
): Promise<void> {
  const { importId, projectId, namespace, slug, githubUrl, branch, depth } = message;

  // Record start time for duration tracking
  const startedAt = Date.now();

  logger.info("Processing sync job", { importId, namespace, slug, githubUrl });

  try {
    // Verify the project exists
    const projectResult = await getProjectByPath(env.STATE, namespace, slug, logger);
    if (!projectResult.success || !projectResult.data) {
      logger.error("Project not found for sync", undefined, { namespace, slug });
      msg.ack();
      return;
    }

    const project = projectResult.data;

    // Verify project ID matches (security check)
    if (project.id !== projectId) {
      logger.error("Project ID mismatch", undefined, { expected: projectId, got: project.id });
      // The claim was made by path, so it now sits on whichever project is at
      // this path. Release it: that project did not ask for this sync.
      await endSync(env, namespace, slug, importId, { status: "abandoned" });
      msg.ack();
      return;
    }

    // No-op if the owner is being erased (see processImportJob for rationale).
    if (await isTargetDeleting(env, project, logger)) {
      logger.info("Skipping sync for deleting owner", { namespace, slug });
      await endSync(env, namespace, slug, importId, { status: "abandoned" });
      msg.ack();
      return;
    }

    // Check cancellation before starting
    const startCheck = await checkAndHandleCancellation(env, namespace, slug, importId);
    if (startCheck !== "run") {
      await abandonSync(env, namespace, slug, importId, startCheck);
      msg.ack();
      return;
    }

    // Claim again now that the job is running. The claim made when it was
    // queued lapses after SYNC_IN_PROGRESS_TTL_MS, and a message can wait in
    // the queue for part of that: without this, a job that started late would
    // still be running when its claim lapsed, and the next push would start a
    // second sync beside it.
    //
    // The D1 claim decides (SI-377): it is refreshed when it is this job's, or
    // taken when it is gone or dead. A live claim of another job is left alone
    // and this job runs as it always did; it releases only its own claim when
    // it ends, so the other sync's claim stays in place. The status shown to
    // users belongs to the claim's holder, so a job without the claim leaves
    // it alone here too, as `endSync` does when the job ends.
    const claim = await claimSync(env.DB, namespace, slug, importId, logger);
    if (claim === "held") {
      logger.warn("Sync job started while another sync holds the claim", {
        importId,
        namespace,
        slug,
      });
    } else {
      await setSyncInProgress(env.STATE, namespace, slug, logger, importId);
    }

    // Forge mode (#417), checked again HERE and not only where the job was
    // queued: an admin can enable the mirror between the two, and this job
    // would then pull GitHub's commits into a project that now publishes
    // there. A mode that cannot be read is retried, never assumed.
    const mirrorMode = await pushMirrorMode(env.DB, logger, project.id);
    if (mirrorMode === "unknown") {
      logger.warn("Sync job: could not read the project's mirror state; retrying", { projectId });
      if (isLastDelivery(msg)) {
        await endSync(env, namespace, slug, importId, {
          status: "failed",
          error: "Sync gave up: the project's mirror state could not be read",
        });
      }
      msg.retry();
      return;
    }
    if (mirrorMode === "forge") {
      logger.info("Sync job dropped: the project now mirrors to GitHub", { projectId });
      await updateImportStatus(
        env.DB,
        namespace,
        slug,
        "cancelled",
        logger,
        "Sync cancelled: the project now mirrors to GitHub and no longer syncs from it",
        importId,
      );
      // Release the claim too. Left in place it would outlive the mirror: were
      // the mirror disabled again, pushes and manual syncs would stand aside
      // for this job until the claim lapsed.
      await endSync(env, namespace, slug, importId, { status: "abandoned" });
      msg.ack();
      return;
    }

    // #304: this write silently failed for every sync until migration 043 —
    // 'syncing' was missing from the status CHECK constraint, so the row kept
    // its previous status (usually 'queued') and the job read as never having
    // been picked up. A failure here must not abort a working sync, but it must
    // not be invisible either: an unwritable status label is what makes a job
    // look wedged to both the UI and the stall sweep.
    const syncingStatusResult = await updateImportStatus(
      env.DB,
      namespace,
      slug,
      "syncing",
      logger,
      "Syncing repository",
      importId,
    );
    if (!syncingStatusResult.success) {
      logger.error("Failed to record 'syncing' status; continuing with sync", undefined, {
        namespace,
        slug,
        error: syncingStatusResult.error.message,
      });
    }

    // #190: sync is an INCREMENTAL fetch into the existing Artifacts repo, never
    // a delete-and-re-import — re-importing destroyed Stratum-native commits and
    // orphaned workspace forks. Only projects with no recorded Artifacts remote
    // (initial import never completed, so no forks can exist) still take the
    // import path.
    const outcome = await syncOrImportProject(
      env.ARTIFACTS,
      {
        remote: project.remote,
        artifactsRepoName: projectRepoName(project),
        sourceUrl: githubUrl,
        branch,
        depth,
        logContext: { namespace, slug },
        privateSource: { env, project },
      },
      logger,
    );
    const syncedRemote = outcome.remote;
    const syncError = outcome.error;

    if (syncError) {
      // Check if it was cancelled during the operation
      const failCheck = await checkAndHandleCancellation(env, namespace, slug, importId);
      if (failCheck !== "run") {
        await abandonSync(env, namespace, slug, importId, failCheck);
        msg.ack();
        return;
      }

      // Handle failure with logging and metrics
      await handleImportFailure(env, {
        importId,
        namespace,
        slug,
        githubUrl,
        branch,
        error: syncError,
        startedAt,
        isSync: true,
      });
      await recordSyncHistory(
        env.DB,
        {
          namespace,
          slug,
          trigger: message.trigger ?? "manual",
          ...(message.reason !== undefined ? { reason: message.reason } : {}),
          status: "failed",
          errorMessage: syncError.message,
          durationMs: Date.now() - startedAt,
          startedAt: new Date(startedAt).toISOString(),
          completedAt: new Date().toISOString(),
        },
        logger,
      );

      // Update project sync error status
      const updatedProject: ProjectEntry = {
        ...project,
        lastSyncedAt: new Date().toISOString(),
        lastSyncStatus: "failed",
        lastSyncError: syncError.message,
      };
      await setProject(env.STATE, updatedProject, logger);
      await endSync(env, namespace, slug, importId, { status: "failed", error: syncError.message });

      await updateImportStatus(
        env.DB,
        namespace,
        slug,
        "failed",
        logger,
        `Sync failed: ${syncError.message}`,
        importId,
      );
      msg.ack();
      return;
    }

    // Get latest commit info from provider
    const provider = getProviderFromUrl(githubUrl, logger);
    let latestCommitSha: string | undefined;

    if (provider) {
      const parsed = provider.parseUrl(githubUrl);
      if (parsed) {
        const commitResult = await provider.getLatestCommit(
          parsed.owner,
          parsed.repo,
          branch,
          // Anonymous, except for a private source (SI-226).
          await privateSourceAuth(env, project, logger),
          logger,
        );
        if (commitResult.success && commitResult.data) {
          latestCommitSha = commitResult.data.sha;
        }
      }
    }

    // Update project with sync info. The remote only changes on the legacy
    // full-import fallback — incremental sync keeps the existing repo (and thus
    // the remote) stable so workspace forks stay attached.
    const updatedProject: ProjectEntry = {
      ...project,
      remote: syncedRemote,
      lastSyncedAt: new Date().toISOString(),
      lastSyncedCommit: latestCommitSha,
      lastSyncStatus: "success",
    };

    const setResult = await setProject(env.STATE, updatedProject, logger);
    if (!setResult.success) {
      logger.error("Failed to update project after sync", setResult.error, { namespace, slug });
    }
    // The sync status is where "in progress" was written when this job was
    // queued. Left alone it would say so for good, and every later push and
    // manual sync would stand aside for a sync that finished long ago.
    await endSync(env, namespace, slug, importId, {
      status: "success",
      ...(latestCommitSha !== undefined ? { commit: latestCommitSha } : {}),
    });

    // Mark sync as complete
    await updateImportStatus(
      env.DB,
      namespace,
      slug,
      "completed",
      logger,
      "Sync completed successfully",
      importId,
    );

    // Record completion with duration
    const duration = Date.now() - startedAt;
    await recordImportCompleted(env.DB, namespace, slug, duration, logger);
    await recordSyncHistory(
      env.DB,
      {
        namespace,
        slug,
        trigger: message.trigger ?? "manual",
        ...(message.reason !== undefined ? { reason: message.reason } : {}),
        status: "success",
        syncedCommit: latestCommitSha,
        durationMs: duration,
        startedAt: new Date(startedAt).toISOString(),
        completedAt: new Date().toISOString(),
      },
      logger,
    );

    // Promoted changes whose pull requests closed while their webhooks were
    // being dropped, or lost since (Stratum issue #20). Never fails the sync.
    await reconcilePromotedChanges(env, logger, updatedProject);

    // Write repo snapshot to KV so page loads skip git clones going forward
    await writeSnapshotFromRepo(
      env.STATE,
      env.ARTIFACTS,
      {
        remote: updatedProject.remote,
        namespace,
        slug,
        defaultBranch: projectDefaultBranch(updatedProject),
      },
      logger,
    );

    await emitEvent(
      env.DB,
      env.EVENTS_QUEUE,
      {
        type: "sync.completed",
        project: updatedProject.name,
        ...(latestCommitSha !== undefined ? { commit: latestCommitSha } : {}),
      },
      { type: "system" },
      logger,
      updatedProject.id,
    );

    logger.info("Sync completed successfully", {
      importId,
      namespace,
      slug,
      duration,
      latestCommitSha,
    });
    msg.ack();
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));

    // A job that went away while this ran has nothing left to record, and a
    // retry would only be dropped too, so ack, releasing the claim only if it
    // is still this job's own.
    if (await jobIsGone(env, namespace, slug, importId)) {
      await abandonSync(env, namespace, slug, importId, "dropped");
      msg.ack();
      return;
    }

    // Check if this was a cancellation
    const wasCancelled = await isImportCancelled(env.DB, namespace, slug, logger, importId);
    if (wasCancelled) {
      await updateImportStatus(
        env.DB,
        namespace,
        slug,
        "cancelled",
        logger,
        "Sync cancelled",
        importId,
      );
      await recordImportCancelled(env.DB, namespace, slug, logger);
      await deleteImportJob(env.DB, namespace, slug, logger, importId);
      await abandonSync(env, namespace, slug, importId, "cancelled");
    } else {
      // Handle failure with logging and metrics
      await handleImportFailure(env, {
        importId,
        namespace,
        slug,
        githubUrl,
        branch,
        error: err,
        startedAt,
        isSync: true,
      });
      await recordSyncHistory(
        env.DB,
        {
          namespace,
          slug,
          trigger: message.trigger ?? "manual",
          ...(message.reason !== undefined ? { reason: message.reason } : {}),
          status: "failed",
          errorMessage: err.message,
          durationMs: Date.now() - startedAt,
          startedAt: new Date(startedAt).toISOString(),
          completedAt: new Date().toISOString(),
        },
        logger,
      );

      await updateImportStatus(
        env.DB,
        namespace,
        slug,
        "failed",
        logger,
        `Sync failed: ${err.message}`,
        importId,
      );
      // While another delivery is coming the claim stays, so nothing starts a
      // second sync beside the retry. After the last one nobody is left to
      // clear it.
      if (isLastDelivery(msg)) {
        await endSync(env, namespace, slug, importId, { status: "failed", error: err.message });
      }
    }

    msg.retry();
  }
}

/**
 * Queue consumer handler for import jobs
 * This is called by the Cloudflare Queue system
 */
export async function handleImportQueue(
  batch: MessageBatch<ImportJobMessage | SyncJobMessage | IssueImportJobMessage>,
  env: Env,
): Promise<void> {
  logger.info("Processing import queue batch", {
    queue: batch.queue,
    messageCount: batch.messages.length,
  });

  for (const msg of batch.messages) {
    const body = msg.body;

    // Try to validate as import message
    const importMessage = validateImportMessage(body);
    if (importMessage) {
      await processImportJob(env, importMessage, msg as Message<ImportJobMessage>);
      continue;
    }

    const issueImportMessage = parseIssueImportMessage(body);
    if (issueImportMessage) {
      await processIssueImportJob(env, issueImportMessage, msg);
      continue;
    }

    // Try to validate as sync message
    const syncMessage = validateSyncMessage(body);
    if (syncMessage) {
      await processSyncJob(env, syncMessage, msg as Message<SyncJobMessage>);
      continue;
    }

    // Unknown message type - ack to prevent retries
    logger.error("Invalid message format in import queue", undefined, {
      body: JSON.stringify(body).slice(0, 200), // Log first 200 chars only
    });
    msg.ack();
  }
}

/**
 * How many times the import queue delivers one message: the first delivery plus
 * `max_retries = 3` for `stratum-imports` in `wrangler.toml`. A self-hoster who
 * raises that only delays the moment a failing sync's claim is released; the
 * claim's own time limit still applies.
 */
const SYNC_MAX_DELIVERIES = 4;

/** Whether the queue will not deliver this message again after a retry. */
function isLastDelivery(msg: { attempts?: number }): boolean {
  return (msg.attempts ?? 1) >= SYNC_MAX_DELIVERIES;
}

/** Delivery attempts after which an issue-import page that keeps throwing fails its run. */
const ISSUE_IMPORT_MAX_ATTEMPTS = 3;

/**
 * Run one page of a GitHub issue import (#421). Failures the job can describe
 * are written to the run by the job itself; this only decides what happens to
 * the message when the job could not even record its outcome (or threw):
 * retry, and after the last attempt mark the run failed so it does not sit
 * "running" until the staleness window expires.
 */
async function processIssueImportJob(
  env: Env,
  message: IssueImportJobMessage,
  msg: Message<unknown>,
): Promise<void> {
  const jobLogger = logger.child({ runId: message.runId, page: message.page });
  try {
    const result = await processIssueImportMessage(env, message, jobLogger);
    if (result.success) {
      msg.ack();
      return;
    }
    jobLogger.error("Issue import page could not record its outcome", result.error);
  } catch (error) {
    jobLogger.error("Issue import page threw", error instanceof Error ? error : undefined);
  }
  if (msg.attempts >= ISSUE_IMPORT_MAX_ATTEMPTS) {
    await recordIssueImportProgress(env.DB, jobLogger, message.runId, {
      status: "failed",
      message: "The import stopped after repeated internal errors",
    });
    msg.ack();
    return;
  }
  msg.retry();
}

/**
 * Send an import job to the queue
 */
export async function queueImportJob(
  queue: Queue<ImportJobMessage> | undefined,
  params: Omit<ImportJobMessage, "type" | "timestamp" | "depth"> & { depth?: number },
): Promise<void> {
  if (!queue) {
    throw new Error("IMPORT_QUEUE not configured");
  }

  const message: ImportJobMessage = {
    type: "github.import",
    importId: params.importId,
    projectId: params.projectId,
    namespace: params.namespace,
    slug: params.slug,
    githubUrl: params.githubUrl,
    branch: params.branch,
    depth: params.depth ?? DEFAULT_CLONE_DEPTH,
    timestamp: new Date().toISOString(),
    ...(params.initiatedBy !== undefined ? { initiatedBy: params.initiatedBy } : {}),
  };

  await queue.send(message);
  logger.info("Import job queued", {
    importId: params.importId,
    namespace: params.namespace,
    slug: params.slug,
  });
}

/**
 * Send a sync job to the queue
 * Supports both GitHub and generic git providers
 */
export async function queueSyncJob(
  queue: Queue<SyncJobMessage> | undefined,
  params: Omit<SyncJobMessage, "type" | "timestamp"> & { depth?: number },
): Promise<void> {
  if (!queue) {
    throw new Error("IMPORT_QUEUE not configured");
  }

  // Use generic git.sync type for new syncs, github.sync for backward compatibility
  const isGeneric = params.provider && params.provider !== "github";

  const message: SyncJobMessage = {
    type: isGeneric ? "git.sync" : "github.sync",
    importId: params.importId,
    projectId: params.projectId,
    namespace: params.namespace,
    slug: params.slug,
    githubUrl: params.githubUrl,
    sourceUrl: params.sourceUrl,
    provider: params.provider,
    branch: params.branch,
    depth: params.depth ?? DEFAULT_CLONE_DEPTH,
    timestamp: new Date().toISOString(),
    trigger: params.trigger,
    ...(params.reason !== undefined ? { reason: params.reason } : {}),
  };

  await (queue as Queue<SyncJobMessage | ImportJobMessage>).send(message);
  logger.info("Sync job queued", {
    importId: params.importId,
    namespace: params.namespace,
    slug: params.slug,
    provider: params.provider || "github",
  });
}

/**
 * Store failed import details in the database
 */
async function storeFailedImport(
  env: Env,
  params: {
    importId?: string;
    namespace: string;
    slug: string;
    errorType: string;
    errorMessage: string;
    errorDetails?: Record<string, unknown>;
    stackTrace?: string;
    sourceUrl?: string;
    branch?: string;
  },
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO failed_imports (
          import_id, namespace, slug, error_type, error_message,
          error_details, stack_trace, source_url, branch, notified
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        params.importId ?? null,
        params.namespace,
        params.slug,
        params.errorType,
        params.errorMessage,
        params.errorDetails ? JSON.stringify(params.errorDetails) : null,
        params.stackTrace ?? null,
        params.sourceUrl ?? null,
        params.branch ?? null,
        false,
      )
      .run();

    logger.info("Failed import stored", {
      importId: params.importId,
      namespace: params.namespace,
      slug: params.slug,
      errorType: params.errorType,
    });
  } catch (error) {
    logger.error(
      "Failed to store failed import record",
      error instanceof Error ? error : undefined,
    );
  }
}

/**
 * Send failure notification email.
 *
 * Recipients: the user who triggered the import (when known), plus an admin
 * copy (ADMIN_EMAIL, falling back to EMAIL_FROM_ADDRESS) — kept deliberately so
 * operators still see import failures across all users.
 */
async function sendFailureNotification(
  env: Env,
  params: {
    namespace: string;
    slug: string;
    errorType: string;
    errorMessage: string;
    /** Email address of the user who triggered the import, when known. */
    initiatorEmail?: string;
  },
  logger: Logger,
): Promise<void> {
  if (!env.EMAIL) {
    logger.debug("Email binding not available, skipping notification");
    return;
  }

  const recipients = new Set<string>();
  if (params.initiatorEmail) {
    recipients.add(params.initiatorEmail);
  }
  const adminAddress = env.ADMIN_EMAIL ?? env.EMAIL_FROM_ADDRESS;
  if (adminAddress) {
    recipients.add(adminAddress);
  }

  if (recipients.size === 0) {
    logger.debug("No notification recipients configured, skipping notification");
    return;
  }

  const fromAddress = env.EMAIL_FROM_ADDRESS ?? "alerts@stratum.dev";
  const projectPath = `${params.namespace}/${params.slug}`;

  // Escape all dynamic content for HTML
  const safeProjectPath = escapeHtml(projectPath);
  const safeErrorType = escapeHtml(params.errorType);
  const safeErrorMessage = escapeHtml(params.errorMessage);

  const message: Omit<EmailMessage, "to"> = {
    from: { email: fromAddress, name: "Stratum Alerts" },
    subject: `[Stratum] Import Failed: ${projectPath}`,
    text: `Import failed for ${projectPath}\n\nError Type: ${params.errorType}\nError: ${params.errorMessage}\n\nTime: ${new Date().toISOString()}`,
    html: `
      <h2>Import Failed</h2>
      <p><strong>Project:</strong> ${safeProjectPath}</p>
      <p><strong>Error Type:</strong> ${safeErrorType}</p>
      <p><strong>Error:</strong> ${safeErrorMessage}</p>
      <p><strong>Time:</strong> ${new Date().toISOString()}</p>
      <hr>
      <p><em>This is an automated alert from Stratum.</em></p>
    `,
  };

  for (const toAddress of recipients) {
    // The admin address is operator configuration, but the initiator's is a
    // user's own email — logging it copies PII into log storage. The type is
    // all the log needs to tell the two deliveries apart.
    const recipientType = toAddress === adminAddress ? "admin" : "initiator";
    try {
      await env.EMAIL.send({ ...message, to: toAddress });
      logger.info("Failure notification sent", {
        recipientType,
        namespace: params.namespace,
        slug: params.slug,
      });
    } catch (error) {
      // Name and code only: the mail binding's message can quote the address.
      logger.error("Failed to send failure notification", undefined, {
        recipientType,
        namespace: params.namespace,
        slug: params.slug,
        ...errorKind(error),
      });
    }
  }
}
/**
 * Reduce an import failure to a stable, coarse error type.
 *
 * The failures arrive as free-form messages from GitHub, Artifacts and git, so
 * the raw text is useless for grouping. This tag is what the stored import
 * record and the failure notification key off, which is why every new terminal
 * failure mode (submodule rejection included) needs a branch here rather than
 * falling into `UNKNOWN_ERROR` and becoming invisible in aggregate.
 */
function classifyError(error: Error): string {
  const message = error.message.toLowerCase();

  if (message.includes("network") || message.includes("fetch") || message.includes("connection")) {
    return "NETWORK_ERROR";
  }
  if (message.includes("timeout") || message.includes("timed out")) {
    return "TIMEOUT";
  }
  if (
    message.includes("authentication") ||
    message.includes("unauthorized") ||
    message.includes("403")
  ) {
    return "AUTH_ERROR";
  }
  if (message.includes("not found") || message.includes("404")) {
    return "NOT_FOUND";
  }
  if (message.includes("rate limit") || message.includes("429")) {
    return "RATE_LIMITED";
  }
  if (message.includes("submodule")) {
    return "UNSUPPORTED_CONTENT";
  }
  if (message.includes("disk") || message.includes("quota") || message.includes("space")) {
    return "STORAGE_ERROR";
  }
  if (message.includes("git") || message.includes("clone") || message.includes("repository")) {
    return "GIT_ERROR";
  }
  if (message.includes("cancel")) {
    return "CANCELLED";
  }

  return "UNKNOWN_ERROR";
}

/**
 * The single place a terminal import failure is turned into everything the
 * outside world sees: the log line, the metric, the stored failure record, and
 * the email to the person who started it.
 *
 * Every failing path funnels through here so a new failure mode cannot ship
 * with only some of those effects — most easily by forgetting `initiatedBy`,
 * which leaves the user who triggered the import waiting on a notification
 * that only ever reached the instance admin.
 */
async function handleImportFailure(
  env: Env,
  params: {
    importId: string;
    namespace: string;
    slug: string;
    githubUrl: string;
    branch: string;
    error: Error;
    startedAt: number;
    isSync?: boolean;
    /** User id of the account that triggered the import, for notification routing. */
    initiatedBy?: string;
  },
): Promise<void> {
  const {
    importId,
    namespace,
    slug,
    githubUrl,
    branch,
    error,
    startedAt,
    isSync = false,
    initiatedBy,
  } = params;

  const errorType = classifyError(error);
  const duration = Date.now() - startedAt;
  const operation = isSync ? "sync" : "import";

  // Log detailed error
  logger.error(`${operation} failed for ${namespace}/${slug}`, error, {
    importId,
    namespace,
    slug,
    errorType,
    duration,
    githubUrl,
    branch,
  });

  // Record metric
  await recordImportFailed(env.DB, namespace, slug, errorType, logger);

  // Store failed import details
  await storeFailedImport(env, {
    importId,
    namespace,
    slug,
    errorType,
    errorMessage: error.message,
    errorDetails: {
      githubUrl,
      branch,
      duration,
      attempts: 1, // Could be tracked from queue message
    },
    stackTrace: error.stack,
    sourceUrl: githubUrl,
    branch,
  });

  // Send notification (if not a cancellation)
  if (errorType !== "CANCELLED") {
    // Resolve the triggering user's email so the notification reaches the
    // person who started the import — not only the instance admin.
    let initiatorEmail: string | undefined;
    if (initiatedBy) {
      try {
        const { getUser } = await import("../storage/users");
        const userResult = await getUser(env.DB, initiatedBy, logger);
        if (userResult.success) {
          initiatorEmail = userResult.data.email;
        } else {
          logger.warn("Could not resolve import initiator for failure notification", {
            initiatedBy,
            namespace,
            slug,
          });
        }
      } catch (lookupError) {
        logger.warn("Initiator lookup failed for failure notification", {
          initiatedBy,
          error: lookupError instanceof Error ? lookupError.message : String(lookupError),
        });
      }
    }

    await sendFailureNotification(
      env,
      {
        namespace,
        slug,
        errorMessage: error.message,
        errorType,
        ...(initiatorEmail !== undefined ? { initiatorEmail } : {}),
      },
      logger,
    );
  }
}
