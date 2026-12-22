import { AppError, NotFoundError } from "../utils/errors";
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

export interface ProvenanceRecord {
  id: string;
  commitSha: string;
  project: string;
  /** Globally-unique project UUID; NULL on rows written before dual-write. */
  projectId?: string;
  workspace: string;
  changeId: string;
  agentId?: string;
  evalScore?: number;
  /** The model that authored the change, snapshotted at change creation. */
  model?: string;
  /** The prompt hash that shaped the change, snapshotted at change creation. */
  promptHash?: string;
  mergedAt: string;
}

interface ProvenanceRow {
  id: string;
  commit_sha: string;
  project: string;
  project_id: string | null;
  workspace: string;
  change_id: string;
  agent_id: string | null;
  eval_score: number | null;
  model: string | null;
  prompt_hash: string | null;
  merged_at: string;
}

function rowToRecord(row: ProvenanceRow): ProvenanceRecord {
  const record: ProvenanceRecord = {
    id: row.id,
    commitSha: row.commit_sha,
    project: row.project,
    workspace: row.workspace,
    changeId: row.change_id,
    mergedAt: row.merged_at,
  };
  if (row.project_id !== null) record.projectId = row.project_id;
  if (row.agent_id !== null) record.agentId = row.agent_id;
  if (row.eval_score !== null) record.evalScore = row.eval_score;
  if (row.model !== null) record.model = row.model;
  if (row.prompt_hash !== null) record.promptHash = row.prompt_hash;
  return record;
}

export async function recordProvenance(
  db: D1Database,
  logger: Logger,
  opts: {
    commitSha: string;
    project: string;
    projectId?: string;
    workspace: string;
    changeId: string;
    agentId?: string;
    evalScore?: number;
    model?: string;
    promptHash?: string;
  },
): Promise<Result<ProvenanceRecord, AppError>> {
  try {
    const id = newId("prv");
    const mergedAt = new Date().toISOString();

    // OR IGNORE tolerates the (change_id, commit_sha) unique index (migration 033):
    // a concurrent duplicate merge that both reach recordProvenance can't write two
    // rows for one merge commit. A legitimate re-merge after a revert produces a
    // different commit_sha, so it is NOT deduped.
    const result = await db
      .prepare(
        "INSERT OR IGNORE INTO provenance (id, commit_sha, project, project_id, workspace, change_id, agent_id, eval_score, model, prompt_hash, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        id,
        opts.commitSha,
        opts.project,
        opts.projectId ?? null,
        opts.workspace,
        opts.changeId,
        opts.agentId ?? null,
        opts.evalScore ?? null,
        opts.model ?? null,
        opts.promptHash ?? null,
        mergedAt,
      )
      .run();

    if ((result.meta?.changes ?? 0) === 0) {
      logger.info("Provenance already recorded for this merge; skipped duplicate", {
        changeId: opts.changeId,
        commitSha: opts.commitSha,
      });
    }

    const record: ProvenanceRecord = {
      id,
      commitSha: opts.commitSha,
      project: opts.project,
      workspace: opts.workspace,
      changeId: opts.changeId,
      mergedAt,
    };
    if (opts.projectId !== undefined) record.projectId = opts.projectId;
    if (opts.agentId !== undefined) record.agentId = opts.agentId;
    if (opts.evalScore !== undefined) record.evalScore = opts.evalScore;
    if (opts.model !== undefined) record.model = opts.model;
    if (opts.promptHash !== undefined) record.promptHash = opts.promptHash;

    logger.debug("Provenance recorded", {
      provenanceId: id,
      changeId: opts.changeId,
      commitSha: opts.commitSha,
    });
    return ok(record);
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to record provenance",
            "DATABASE_ERROR",
            500,
            { operation: "recordProvenance", changeId: opts.changeId, commitSha: opts.commitSha },
          );
    logger.error("Failed to record provenance", appError, {
      changeId: opts.changeId,
      commitSha: opts.commitSha,
    });
    return err(appError);
  }
}

export async function getProvenance(
  db: D1Database,
  logger: Logger,
  changeId: string,
): Promise<Result<ProvenanceRecord, NotFoundError | AppError>> {
  try {
    const row = await db
      .prepare("SELECT * FROM provenance WHERE change_id = ?")
      .bind(changeId)
      .first<ProvenanceRow>();

    if (!row) {
      const notFoundError = new NotFoundError("Provenance", changeId);
      logger.debug("Provenance not found", { changeId });
      return err(notFoundError);
    }

    logger.debug("Provenance retrieved", { changeId, provenanceId: row.id });
    return ok(rowToRecord(row));
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to get provenance",
            "DATABASE_ERROR",
            500,
            { operation: "getProvenance", changeId },
          );
    logger.error("Failed to get provenance", appError, { changeId });
    return err(appError);
  }
}

export async function listProvenance(
  db: D1Database,
  logger: Logger,
  project: string,
  limit = 50,
  opts?: { projectId?: string },
): Promise<Result<ProvenanceRecord[], AppError>> {
  try {
    // Scope by the canonical project_id when known, falling back to the free-form
    // name only for legacy rows whose project_id wasn't backfilled. Matching purely
    // on `project` would list a same-named project's provenance in ANOTHER namespace.
    const scope = opts?.projectId
      ? {
          clause: "(project_id = ? OR (project_id IS NULL AND project = ?))",
          binds: [opts.projectId, project],
        }
      : { clause: "project = ?", binds: [project] };
    const result = await db
      .prepare(`SELECT * FROM provenance WHERE ${scope.clause} ORDER BY merged_at DESC LIMIT ?`)
      .bind(...scope.binds, limit)
      .all<ProvenanceRow>();

    const records = result.results.map(rowToRecord);
    logger.debug("Provenance listed", { project, limit, count: records.length });
    return ok(records);
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to list provenance",
            "DATABASE_ERROR",
            500,
            { operation: "listProvenance", project, limit },
          );
    logger.error("Failed to list provenance", appError, { project, limit });
    return err(appError);
  }
}
