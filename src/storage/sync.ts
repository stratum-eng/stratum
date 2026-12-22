/**
 * Git sync functionality for keeping imported repositories up to date
 */

import type { ProjectEntry, SyncCheckResult } from "../types";
import { projectDefaultBranch } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import type { ProviderAuthConfig } from "./git-providers";
import { detectProvider, getProvider, parseRepoUrl } from "./git-providers";
import { setProject } from "./state";
import {
  SYNC_HISTORY_REASONS,
  type SyncHistoryReason,
  toSyncHistoryReason,
} from "./sync-history-reason";

// Sync job tracking in KV (for quick lookup)
const SYNC_STATUS_PREFIX = "sync-status:";

interface SyncStatus {
  namespace: string;
  slug: string;
  lastCheckedAt: string;
  lastSyncedAt?: string;
  lastSyncedCommit?: string;
  lastSyncStatus: "success" | "failed" | "in_progress" | "idle";
  lastSyncError?: string;
  hasUpdates: boolean;
  commitsBehind?: number;
  latestCommit?: string;
  autoSyncEnabled: boolean;
  syncFrequency?: number; // Minutes between auto-syncs
  /**
   * The import job id of the sync an `in_progress` record was written for,
   * when whoever wrote it named one. Lets a job release its own claim without
   * releasing a newer sync's (SI-370).
   */
  claimedBy?: string;
}

/**
 * Get sync status key for KV storage
 */
function syncStatusKey(namespace: string, slug: string): string {
  return `${SYNC_STATUS_PREFIX}${namespace}:${slug}`;
}

/**
 * Parse sync status from KV
 */
function parseSyncStatus(raw: string | null): SyncStatus | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SyncStatus;
  } catch {
    return null;
  }
}

/**
 * Check if a project has sync capabilities (connected to a git provider)
 */
export function hasSyncCapabilities(project: ProjectEntry): boolean {
  return !!(
    (
      project.githubUrl || // Legacy field
      project.sourceUrl
    ) // New generic field
  );
}

/**
 * Get the source URL for a project (handles legacy and new fields)
 */
export function getProjectSourceUrl(project: ProjectEntry): string | undefined {
  return project.sourceUrl || project.githubUrl;
}

/**
 * Get the source provider for a project
 */
export function getProjectProvider(project: ProjectEntry): ReturnType<typeof detectProvider> {
  const url = getProjectSourceUrl(project);
  if (!url) return null;

  // Use stored provider if available
  if (project.sourceProvider) {
    return project.sourceProvider;
  }

  // Detect from URL
  return detectProvider(url);
}

/**
 * Check for updates for a project
 * Compares the stored commit SHA with the latest from the remote
 */
export async function checkForSyncUpdates(
  kv: KVNamespace,
  project: ProjectEntry,
  auth: ProviderAuthConfig | undefined,
  logger: Logger,
): Promise<Result<SyncCheckResult, AppError>> {
  const { namespace, slug } = project;
  const sourceUrl = getProjectSourceUrl(project);

  if (!sourceUrl) {
    return err(new AppError("Project has no source URL", "INVALID_STATE", 400));
  }

  const provider = getProjectProvider(project);
  if (!provider) {
    return err(new AppError("Unsupported git provider", "INVALID_STATE", 400));
  }

  const parsed = parseRepoUrl(sourceUrl);
  if (!parsed) {
    return err(new AppError("Invalid source URL", "INVALID_STATE", 400));
  }

  const { owner, repo } = parsed.info;
  const branch = projectDefaultBranch(project);
  const currentCommit = project.lastSyncedCommit;

  logger.debug("Checking for sync updates", {
    namespace,
    slug,
    provider,
    owner,
    repo,
    branch,
    currentCommit: currentCommit?.slice(0, 7),
  });

  try {
    const providerClient = getProvider(provider);
    const updateResult = await providerClient.checkForUpdates(
      owner,
      repo,
      currentCommit,
      branch,
      auth,
      logger,
    );

    // Update sync status in KV
    const status: SyncStatus = {
      namespace,
      slug,
      lastCheckedAt: new Date().toISOString(),
      lastSyncedAt: project.lastSyncedAt,
      lastSyncedCommit: currentCommit,
      lastSyncStatus: project.lastSyncStatus || "idle",
      lastSyncError: project.lastSyncError,
      hasUpdates: updateResult.hasUpdates,
      commitsBehind: updateResult.commitsBehind,
      latestCommit: updateResult.latestCommit,
      autoSyncEnabled: project.autoSyncEnabled || false,
      syncFrequency: project.syncFrequency,
    };

    await kv.put(syncStatusKey(namespace, slug), JSON.stringify(status));

    logger.info("Sync check completed", {
      namespace,
      slug,
      hasUpdates: updateResult.hasUpdates,
      commitsBehind: updateResult.commitsBehind,
    });

    return ok(updateResult);
  } catch (error) {
    logger.error("Failed to check for updates", error instanceof Error ? error : undefined, {
      namespace,
      slug,
    });
    return err(
      new AppError(
        `Failed to check for updates: ${error instanceof Error ? error.message : "Unknown error"}`,
        "SYNC_ERROR",
        500,
      ),
    );
  }
}

/**
 * Update project after successful sync
 * Updates the stored commit SHA and sync timestamp
 */
export async function updateProjectAfterSync(
  kv: KVNamespace,
  project: ProjectEntry,
  syncedCommit: string,
  logger: Logger,
): Promise<Result<ProjectEntry, AppError>> {
  const { namespace, slug } = project;

  logger.debug("Updating project after sync", {
    namespace,
    slug,
    commit: syncedCommit.slice(0, 7),
  });

  const updatedProject: ProjectEntry = {
    ...project,
    lastSyncedAt: new Date().toISOString(),
    lastSyncedCommit: syncedCommit,
    lastSyncStatus: "success",
    lastSyncError: undefined,
  };

  const result = await setProject(kv, updatedProject, logger);
  if (!result.success) {
    return result;
  }

  // Update sync status in KV
  const statusKey = syncStatusKey(namespace, slug);
  const existingStatus = parseSyncStatus(await kv.get(statusKey));

  const status: SyncStatus = {
    namespace,
    slug,
    lastCheckedAt: new Date().toISOString(),
    lastSyncedAt: updatedProject.lastSyncedAt,
    lastSyncedCommit: syncedCommit,
    lastSyncStatus: "success",
    hasUpdates: false,
    commitsBehind: 0,
    autoSyncEnabled: existingStatus?.autoSyncEnabled || false,
    syncFrequency: existingStatus?.syncFrequency,
  };

  await kv.put(statusKey, JSON.stringify(status));

  logger.info("Project updated after sync", {
    namespace,
    slug,
    commit: syncedCommit.slice(0, 7),
  });

  return ok(updatedProject);
}

/**
 * Update project with sync error
 * Records the error and updates sync status
 */
export async function updateProjectSyncError(
  kv: KVNamespace,
  project: ProjectEntry,
  errorMessage: string,
  logger: Logger,
): Promise<Result<ProjectEntry, AppError>> {
  const { namespace, slug } = project;

  logger.error("Sync error recorded", undefined, {
    namespace,
    slug,
    error: errorMessage,
  });

  const updatedProject: ProjectEntry = {
    ...project,
    lastSyncStatus: "failed",
    lastSyncError: errorMessage,
  };

  const result = await setProject(kv, updatedProject, logger);
  if (!result.success) {
    return result;
  }

  // Update sync status in KV
  const statusKey = syncStatusKey(namespace, slug);
  const existingStatus = parseSyncStatus(await kv.get(statusKey));

  const status: SyncStatus = {
    namespace,
    slug,
    lastCheckedAt: new Date().toISOString(),
    lastSyncedAt: existingStatus?.lastSyncedAt,
    lastSyncedCommit: existingStatus?.lastSyncedCommit,
    lastSyncStatus: "failed",
    lastSyncError: errorMessage,
    hasUpdates: existingStatus?.hasUpdates || false,
    commitsBehind: existingStatus?.commitsBehind,
    autoSyncEnabled: existingStatus?.autoSyncEnabled || false,
    syncFrequency: existingStatus?.syncFrequency,
  };

  await kv.put(statusKey, JSON.stringify(status));

  return ok(updatedProject);
}

/**
 * How long a sync may claim to be running before the claim is ignored.
 *
 * "In progress" is written when a sync is queued and cleared when its job
 * reports back. A job that never reports back (it was cancelled, its project's
 * owner was being erased, or the Worker running it was killed) would otherwise
 * leave the flag set for good, and the flag is what makes a pushed commit and a
 * manual sync both stand aside: one lost job stopped a project following its
 * source until someone edited KV by hand. Longer than a queue consumer may run
 * (15 minutes), and the job claims again when it starts, so time spent waiting
 * in the queue does not count against a sync that is really running.
 *
 * The claim that decides is now the D1 row in src/storage/sync-claims.ts
 * (SI-377), which lapses after this same time; the `in_progress` state here is
 * what is shown to users.
 */
export const SYNC_IN_PROGRESS_TTL_MS = 30 * 60 * 1000;

/**
 * Is a sync of this project running now, as far as its status record can say?
 * The record is for display; whether a new sync may start is decided by
 * `claimSync` in src/storage/sync-claims.ts (SI-377).
 *
 * @param status - The project's sync status, if it has one
 * @param nowMs - The current time; a parameter so tests can move it
 * @returns True only for an in-progress record written within the TTL
 */
export function isSyncInProgress(
  status: Pick<SyncStatus, "lastSyncStatus" | "lastCheckedAt"> | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (status?.lastSyncStatus !== "in_progress") return false;
  const claimedAt = Date.parse(status.lastCheckedAt ?? "");
  // No readable time means no way to tell a live claim from a dead one. Treat
  // it as dead: a doubled sync is idempotent, a project that never syncs again
  // is not.
  if (Number.isNaN(claimedAt)) return false;
  return nowMs - claimedAt < SYNC_IN_PROGRESS_TTL_MS;
}

/**
 * Records how a queued sync ended in the project's sync status, which is where
 * "in progress" was written when it started. The job also updates the project
 * entry; without this the two disagree, and the stale "in progress" here is the
 * one the next sync consults.
 *
 * Best effort: a failed write is logged, and {@link isSyncInProgress} lets the
 * claim lapse by itself.
 *
 * @param kv - STATE namespace
 * @param namespace - Project namespace
 * @param slug - Project slug
 * @param outcome - Success with the commit synced to, when known; the failure;
 *   or `abandoned` for a job dropped before it synced anything
 * @param logger - Logger
 */
export async function settleSyncStatus(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  outcome:
    | { status: "success"; commit?: string }
    | { status: "failed"; error: string }
    // The job was dropped without syncing: cancelled, or the project stopped
    // following its source. Nothing ran, so nothing is recorded but the release.
    // With `claimedBy`, a claim written for another job (a newer sync's) is
    // always left alone (SI-370). A claim that names no job (one written before
    // claims named their job) is released only with `releaseUnnamed`: a
    // cancelled job releases it as it always did, a dropped one leaves it to
    // lapse.
    | { status: "abandoned"; claimedBy?: string; releaseUnnamed?: boolean },
  logger: Logger,
): Promise<void> {
  try {
    const statusKey = syncStatusKey(namespace, slug);
    const existing = parseSyncStatus(await kv.get(statusKey));
    const now = new Date().toISOString();
    const succeeded = outcome.status === "success";
    if (outcome.status === "abandoned") {
      // Only release a claim that is there: an abandoned job has no result to
      // put over whatever the last real sync recorded.
      if (existing?.lastSyncStatus !== "in_progress") return;
      if (outcome.claimedBy !== undefined && existing.claimedBy !== outcome.claimedBy) {
        const unnamed = existing.claimedBy === undefined;
        if (!(unnamed && outcome.releaseUnnamed)) return;
      }
      const { claimedBy: _released, ...rest } = existing;
      await kv.put(
        statusKey,
        JSON.stringify({ ...rest, lastCheckedAt: now, lastSyncStatus: "idle" }),
      );
      return;
    }
    const status: SyncStatus = {
      namespace,
      slug,
      lastCheckedAt: now,
      lastSyncedAt: succeeded ? now : existing?.lastSyncedAt,
      lastSyncedCommit: succeeded
        ? (outcome.commit ?? existing?.lastSyncedCommit)
        : existing?.lastSyncedCommit,
      lastSyncStatus: outcome.status,
      ...(succeeded ? {} : { lastSyncError: outcome.error }),
      hasUpdates: succeeded ? false : existing?.hasUpdates || false,
      commitsBehind: succeeded ? 0 : existing?.commitsBehind,
      autoSyncEnabled: existing?.autoSyncEnabled || false,
      syncFrequency: existing?.syncFrequency,
    };
    await kv.put(statusKey, JSON.stringify(status));
  } catch (error) {
    logger.warn("Could not record how a sync ended; its in-progress flag will lapse", {
      namespace,
      slug,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Set sync in progress status
 * Marks the project as currently syncing. `claimedBy` names the import job the
 * claim is for, so that job can later release it as its own (SI-370).
 */
export async function setSyncInProgress(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  logger: Logger,
  claimedBy?: string,
): Promise<Result<void, AppError>> {
  logger.debug("Setting sync in progress", { namespace, slug });

  try {
    const statusKey = syncStatusKey(namespace, slug);
    const existingStatus = parseSyncStatus(await kv.get(statusKey));

    const status: SyncStatus = {
      namespace,
      slug,
      lastCheckedAt: new Date().toISOString(),
      lastSyncedAt: existingStatus?.lastSyncedAt,
      lastSyncedCommit: existingStatus?.lastSyncedCommit,
      lastSyncStatus: "in_progress",
      hasUpdates: existingStatus?.hasUpdates || false,
      commitsBehind: existingStatus?.commitsBehind,
      autoSyncEnabled: existingStatus?.autoSyncEnabled || false,
      syncFrequency: existingStatus?.syncFrequency,
      ...(claimedBy !== undefined ? { claimedBy } : {}),
    };

    await kv.put(statusKey, JSON.stringify(status));
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to set sync in progress", error instanceof Error ? error : undefined);
    return err(new AppError("Failed to set sync status", "STORAGE_ERROR", 500));
  }
}

/**
 * Get sync status for a project
 */
export async function getSyncStatus(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  logger: Logger,
): Promise<Result<SyncStatus | null, AppError>> {
  try {
    const statusKey = syncStatusKey(namespace, slug);
    const raw = await kv.get(statusKey);
    const status = parseSyncStatus(raw);
    return ok(status);
  } catch (error) {
    logger.error("Failed to get sync status", error instanceof Error ? error : undefined);
    return err(new AppError("Failed to get sync status", "STORAGE_ERROR", 500));
  }
}

/**
 * Toggle auto-sync for a project
 */
export async function setAutoSyncEnabled(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  enabled: boolean,
  logger: Logger,
): Promise<Result<void, AppError>> {
  return setSyncSettings(kv, namespace, slug, { autoSyncEnabled: enabled }, logger);
}

/**
 * Persist sync settings (autoSyncEnabled + syncFrequency) atomically.
 * Reads the existing sync-status blob, merges the provided fields, and writes back.
 * Initialises a fresh blob if none exists yet.
 */
export async function setSyncSettings(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  settings: { autoSyncEnabled?: boolean; syncFrequency?: number },
  logger: Logger,
): Promise<Result<void, AppError>> {
  try {
    const statusKey = syncStatusKey(namespace, slug);
    const existingStatus = parseSyncStatus(await kv.get(statusKey));

    const status: SyncStatus = {
      namespace,
      slug,
      lastCheckedAt: existingStatus?.lastCheckedAt ?? new Date().toISOString(),
      lastSyncedAt: existingStatus?.lastSyncedAt,
      lastSyncedCommit: existingStatus?.lastSyncedCommit,
      lastSyncStatus: existingStatus?.lastSyncStatus ?? "idle",
      hasUpdates: existingStatus?.hasUpdates ?? false,
      commitsBehind: existingStatus?.commitsBehind,
      latestCommit: existingStatus?.latestCommit,
      autoSyncEnabled: settings.autoSyncEnabled ?? existingStatus?.autoSyncEnabled ?? false,
      syncFrequency: settings.syncFrequency ?? existingStatus?.syncFrequency,
    };

    await kv.put(statusKey, JSON.stringify(status));

    logger.info("Sync settings updated", { namespace, slug, ...settings });
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to set sync settings", error instanceof Error ? error : undefined);
    return err(new AppError("Failed to set sync settings", "STORAGE_ERROR", 500));
  }
}

// ---------------------------------------------------------------------------
// Sync history (D1)
// ---------------------------------------------------------------------------

export { SYNC_HISTORY_REASONS, type SyncHistoryReason, toSyncHistoryReason };

export interface SyncHistoryEntry {
  namespace: string;
  slug: string;
  trigger: "manual" | "webhook" | "auto";
  /** Why an automatic sync ran, e.g. "missed webhook" (SI-380). */
  reason?: SyncHistoryReason;
  status: "success" | "failed" | "skipped";
  commitsSynced?: number;
  syncedCommit?: string;
  errorMessage?: string;
  durationMs?: number;
  startedAt: string;
  completedAt?: string;
}

export interface SyncHistoryRow extends SyncHistoryEntry {
  id: number;
}

/**
 * Insert one sync history row. Never throws — a D1 failure must not
 * propagate to the caller (queue jobs must complete regardless).
 */
export async function recordSyncHistory(
  db: D1Database,
  entry: SyncHistoryEntry,
  logger: Logger,
): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO sync_history
           (namespace, slug, trigger, status, commits_synced, synced_commit,
            error_message, duration_ms, started_at, completed_at, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        entry.namespace,
        entry.slug,
        entry.trigger,
        entry.status,
        entry.commitsSynced ?? 0,
        entry.syncedCommit ?? null,
        entry.errorMessage ?? null,
        entry.durationMs ?? null,
        entry.startedAt,
        entry.completedAt ?? null,
        toSyncHistoryReason(entry.reason) ?? null,
      )
      .run();
  } catch (error) {
    logger.error("Failed to record sync history", error instanceof Error ? error : undefined, {
      namespace: entry.namespace,
      slug: entry.slug,
    });
  }
}

/**
 * Return paginated sync history for a project, newest first.
 * Returns an empty array if the table doesn't exist yet (safe deployment ordering).
 */
export async function getSyncHistory(
  db: D1Database,
  namespace: string,
  slug: string,
  limit: number,
  offset: number,
  logger: Logger,
): Promise<SyncHistoryRow[]> {
  const safeLimit = Math.min(Math.max(1, limit), 200);
  const safeOffset = Math.max(0, offset);
  try {
    const result = await db
      .prepare(
        `SELECT id, namespace, slug, trigger, status, commits_synced, synced_commit,
                error_message, duration_ms, started_at, completed_at, reason
         FROM sync_history
         WHERE namespace = ? AND slug = ?
         ORDER BY started_at DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(namespace, slug, safeLimit, safeOffset)
      .all<{
        id: number;
        namespace: string;
        slug: string;
        trigger: "manual" | "webhook" | "auto";
        status: "success" | "failed" | "skipped";
        commits_synced: number;
        synced_commit: string | null;
        error_message: string | null;
        duration_ms: number | null;
        started_at: string;
        completed_at: string | null;
        reason?: string | null;
      }>();
    return (result.results ?? []).map((row) => {
      const reason = toSyncHistoryReason(row.reason);
      return {
        id: row.id,
        namespace: row.namespace,
        slug: row.slug,
        trigger: row.trigger,
        ...(reason !== undefined ? { reason } : {}),
        status: row.status,
        commitsSynced: row.commits_synced,
        syncedCommit: row.synced_commit ?? undefined,
        errorMessage: row.error_message ?? undefined,
        durationMs: row.duration_ms ?? undefined,
        startedAt: row.started_at,
        completedAt: row.completed_at ?? undefined,
      };
    });
  } catch (error) {
    // Table may not exist yet if Worker was deployed before the migration ran.
    logger.warn("Failed to get sync history (table may not exist yet)", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * List all projects with auto-sync enabled
 * Useful for cron jobs that check for updates
 */
export async function listAutoSyncProjects(
  kv: KVNamespace,
  logger: Logger,
): Promise<Result<Array<{ namespace: string; slug: string }>, AppError>> {
  try {
    const result = await kv.list({ prefix: SYNC_STATUS_PREFIX });
    const projects: Array<{ namespace: string; slug: string }> = [];

    for (const key of result.keys) {
      const raw = await kv.get(key.name);
      const status = parseSyncStatus(raw);
      if (status?.autoSyncEnabled) {
        projects.push({
          namespace: status.namespace,
          slug: status.slug,
        });
      }
    }

    return ok(projects);
  } catch (error) {
    logger.error("Failed to list auto-sync projects", error instanceof Error ? error : undefined);
    return err(new AppError("Failed to list auto-sync projects", "STORAGE_ERROR", 500));
  }
}

// Re-export types
export type { SyncStatus };
