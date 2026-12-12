/**
 * Upload parts for a large workspace commit (SI-138 part 2).
 *
 * A `git diff --binary` over a few hundred KB, or a git bundle, is too big to
 * send comfortably in one tool call. The caller sends it in numbered parts,
 * each with the sha256 of its data, then finishes with one commit call naming
 * the upload and the number of parts. Parts sit in D1 (strongly consistent, so
 * a part written a moment ago is always there at finish) until the commit
 * lands or the upload expires an hour after its first part.
 *
 * An upload belongs to the caller, project and workspace that started it: any
 * other caller is told it does not exist, so an upload id is no oracle.
 */

import { AppError, ExternalServiceError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, fromPromise, ok } from "../utils/result";
import { sha256Hex } from "./commit-diff";

/** The most one part may hold, in UTF-8 bytes. */
export const MAX_UPLOAD_PART_BYTES = 1024 * 1024;
/** The most parts one upload may have. */
export const MAX_UPLOAD_PARTS = 64;
/** How long an upload lives after its first part. */
export const UPLOAD_TTL_MS = 60 * 60 * 1000;
/** The most unfinished uploads one caller may have at once. */
export const MAX_OPEN_UPLOADS = 4;

export type UploadKind = "diff" | "bundle";

const UPLOAD_ID = /^upl_[0-9a-f]{32}$/;
const SHA256 = /^[0-9a-fA-F]{64}$/;

export function isUploadId(value: unknown): value is string {
  return typeof value === "string" && UPLOAD_ID.test(value);
}

export interface UploadScope {
  /** `user:<id>` or `agent:<id>`. */
  owner: string;
  projectId: string;
  workspace: string;
}

export interface PartInput extends UploadScope {
  /** Null to start a new upload. */
  uploadId: string | null;
  kind: UploadKind;
  part: number;
  data: string;
  sha256: string;
  /** The most all parts together may hold, in bytes. */
  maxTotalBytes: number;
  now: Date;
}

export interface PartReceipt {
  upload: string;
  kind: UploadKind;
  received: number[];
  bytes: number;
  expiresAt: string;
}

interface UploadRow {
  part: number;
  owner: string;
  project_id: string;
  workspace: string;
  kind: string;
  sha256: string;
  bytes: number;
  created_at: string;
}

function invalid(message: string): Result<never, AppError> {
  return err(new AppError(message, "INVALID_INPUT", 422));
}

function gone(uploadId: string): Result<never, AppError> {
  return err(
    new AppError(
      `there is no upload ${uploadId} for this workspace (it may have expired an hour after its first part, or been used by a commit); start a new upload`,
      "NOT_FOUND",
      404,
    ),
  );
}

function storageError(message: string, cause: unknown): Result<never, AppError> {
  return err(new ExternalServiceError("D1", message, cause instanceof Error ? cause : undefined));
}

function expiresAt(rows: readonly UploadRow[]): number {
  const first = Math.min(...rows.map((row) => Date.parse(row.created_at)));
  return first + UPLOAD_TTL_MS;
}

/** The rows of an upload the caller may use, or a refusal. */
function ownedRows(
  rows: readonly UploadRow[],
  uploadId: string,
  scope: UploadScope,
  now: Date,
): Result<readonly UploadRow[], AppError> {
  if (rows.length === 0) return gone(uploadId);
  const first = rows[0] as UploadRow;
  if (
    first.owner !== scope.owner ||
    first.project_id !== scope.projectId ||
    first.workspace !== scope.workspace
  ) {
    return gone(uploadId);
  }
  if (now.getTime() > expiresAt(rows)) return gone(uploadId);
  return ok(rows);
}

async function readRows(db: D1Database, uploadId: string): Promise<Result<UploadRow[], AppError>> {
  const read = await fromPromise(
    db
      .prepare(
        `SELECT part, owner, project_id, workspace, kind, sha256, bytes, created_at
           FROM commit_upload_parts WHERE upload_id = ? ORDER BY part`,
      )
      .bind(uploadId)
      .all<UploadRow>(),
  );
  if (!read.success) return storageError("Failed to read the upload", read.error);
  return ok(read.data.results ?? []);
}

/**
 * Store one part, starting the upload when `uploadId` is null. Sending a part
 * again with the same sha256 is a no-op, so a retried call is safe; with a
 * different sha256 it is refused.
 */
export async function putUploadPart(
  db: D1Database,
  input: PartInput,
): Promise<Result<PartReceipt, AppError>> {
  const { part, data } = input;
  if (input.kind !== "diff" && input.kind !== "bundle") {
    return invalid('kind must be "diff" or "bundle"');
  }
  if (!Number.isInteger(part) || part < 1 || part > MAX_UPLOAD_PARTS) {
    return invalid(`part must be a whole number from 1 to ${MAX_UPLOAD_PARTS}`);
  }
  if (!SHA256.test(input.sha256)) {
    return invalid("sha256 must be 64 hex digits, the sha256 of this part's data as sent");
  }
  const bytes = new TextEncoder().encode(data).byteLength;
  if (bytes === 0) return invalid(`part ${part} is empty`);
  if (bytes > MAX_UPLOAD_PART_BYTES) {
    return invalid(
      `part ${part} is ${bytes} bytes, over the ${MAX_UPLOAD_PART_BYTES}-byte limit for one part; split it smaller`,
    );
  }
  if ((await sha256Hex(data)) !== input.sha256.toLowerCase()) {
    return invalid(
      `part ${part} arrived changed in transit: its sha256 does not match the one sent. Send that part again exactly as split`,
    );
  }

  let uploadId = input.uploadId;
  let rows: readonly UploadRow[] = [];
  if (uploadId === null) {
    // Bound what one caller can park here: a few uploads, each capped.
    const cutoff = new Date(input.now.getTime() - UPLOAD_TTL_MS).toISOString();
    const open = await fromPromise(
      db
        .prepare(
          `SELECT COUNT(DISTINCT upload_id) AS n FROM commit_upload_parts
             WHERE owner = ? AND created_at >= ?`,
        )
        .bind(input.owner, cutoff)
        .first<{ n: number }>(),
    );
    if (!open.success) return storageError("Failed to count open uploads", open.error);
    if ((open.data?.n ?? 0) >= MAX_OPEN_UPLOADS) {
      return invalid(
        `you have ${MAX_OPEN_UPLOADS} unfinished uploads, the most at once; finish one with stratum_commit, or wait for them to expire an hour after their first part`,
      );
    }
    uploadId = `upl_${crypto.randomUUID().replace(/-/g, "")}`;
  } else {
    if (!isUploadId(uploadId)) return invalid("upload must be an id an earlier part returned");
    const read = await readRows(db, uploadId);
    if (!read.success) return read;
    const owned = ownedRows(read.data, uploadId, input, input.now);
    if (!owned.success) return owned;
    rows = owned.data;
    const kind = (rows[0] as UploadRow).kind;
    if (kind !== input.kind) {
      return invalid(`upload ${uploadId} is a ${kind} upload; this part says ${input.kind}`);
    }
    const same = rows.find((row) => row.part === part);
    if (same) {
      if (same.sha256 !== input.sha256.toLowerCase()) {
        return invalid(
          `part ${part} of upload ${uploadId} already arrived with a different sha256; send the parts of one split, or start a new upload`,
        );
      }
      return ok(receipt(uploadId, input.kind, rows));
    }
    if (rows.length >= MAX_UPLOAD_PARTS) {
      return invalid(`upload ${uploadId} already has ${MAX_UPLOAD_PARTS} parts, the most allowed`);
    }
  }
  const total = rows.reduce((sum, row) => sum + row.bytes, 0) + bytes;
  if (total > input.maxTotalBytes) {
    return invalid(
      `upload ${uploadId} would hold ${total} bytes, over the ${input.maxTotalBytes}-byte limit for one commit`,
    );
  }

  // The insert itself checks the limits, so parts sent at the same time can't
  // carry an upload past its byte or part cap, or a caller past the open-upload
  // cap: D1 runs one statement at a time, and this is one statement.
  const createdAt = input.now.toISOString();
  const cutoff = new Date(input.now.getTime() - UPLOAD_TTL_MS).toISOString();
  const write = await fromPromise(
    db
      .prepare(
        `INSERT OR IGNORE INTO commit_upload_parts
           (upload_id, part, owner, project_id, workspace, kind, sha256, bytes, data, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE (SELECT COALESCE(SUM(bytes), 0) FROM commit_upload_parts WHERE upload_id = ?) + ? <= ?
            AND (SELECT COUNT(*) FROM commit_upload_parts WHERE upload_id = ?) < ?
            AND (EXISTS (SELECT 1 FROM commit_upload_parts WHERE upload_id = ?)
                 OR (SELECT COUNT(DISTINCT upload_id) FROM commit_upload_parts
                       WHERE owner = ? AND created_at >= ?) < ?)`,
      )
      // Anonymous placeholders only: the Node floor's SQLite shim can't bind
      // numbered ones, so values used twice are bound twice.
      .bind(
        uploadId,
        part,
        input.owner,
        input.projectId,
        input.workspace,
        input.kind,
        input.sha256.toLowerCase(),
        bytes,
        data,
        createdAt,
        uploadId,
        bytes,
        input.maxTotalBytes,
        uploadId,
        MAX_UPLOAD_PARTS,
        uploadId,
        input.owner,
        cutoff,
        MAX_OPEN_UPLOADS,
      )
      .run(),
  );
  if (!write.success) return storageError("Failed to store the upload part", write.error);

  // Read back: a concurrent call may have stored the same part number first,
  // or filled the upload while this one was checking.
  const after = await readRows(db, uploadId);
  if (!after.success) return after;
  const stored = after.data.find((row) => row.part === part);
  if (!stored) {
    if (after.data.length === 0) {
      return invalid(
        `you have ${MAX_OPEN_UPLOADS} unfinished uploads, the most at once; finish one with stratum_commit, or wait for them to expire an hour after their first part`,
      );
    }
    if (after.data.length >= MAX_UPLOAD_PARTS) {
      return invalid(`upload ${uploadId} already has ${MAX_UPLOAD_PARTS} parts, the most allowed`);
    }
    const held = after.data.reduce((sum, row) => sum + row.bytes, 0) + bytes;
    return invalid(
      `upload ${uploadId} would hold ${held} bytes, over the ${input.maxTotalBytes}-byte limit for one commit`,
    );
  }
  if (stored.sha256 !== input.sha256.toLowerCase()) {
    return invalid(
      `part ${part} of upload ${uploadId} already arrived with a different sha256; send the parts of one split, or start a new upload`,
    );
  }
  return ok(receipt(uploadId, input.kind, after.data));
}

function receipt(uploadId: string, kind: UploadKind, rows: readonly UploadRow[]): PartReceipt {
  return {
    upload: uploadId,
    kind,
    received: rows.map((row) => row.part),
    bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    expiresAt: new Date(expiresAt(rows)).toISOString(),
  };
}

export interface TakenUpload {
  kind: UploadKind;
  /** The parts' data joined in part order. */
  text: string;
}

/**
 * Join an upload's parts for a commit. Every part from 1 to `parts` must be
 * there and nothing past it: a missing or extra part is refused by number.
 * The upload stays until {@link deleteUpload}, so a refused commit can be
 * retried with the same parts.
 */
export async function takeUpload(
  db: D1Database,
  input: UploadScope & { uploadId: string; parts: number; now: Date },
): Promise<Result<TakenUpload, AppError>> {
  const { uploadId, parts } = input;
  if (!isUploadId(uploadId)) return invalid("upload must be an id an earlier part returned");
  if (!Number.isInteger(parts) || parts < 1 || parts > MAX_UPLOAD_PARTS) {
    return invalid(`parts must be a whole number from 1 to ${MAX_UPLOAD_PARTS}`);
  }
  const read = await readRows(db, uploadId);
  if (!read.success) return read;
  const owned = ownedRows(read.data, uploadId, input, input.now);
  if (!owned.success) return owned;
  const rows = owned.data;
  const have = new Set(rows.map((row) => row.part));
  const missing: number[] = [];
  for (let n = 1; n <= parts; n++) if (!have.has(n)) missing.push(n);
  if (missing.length > 0) {
    return invalid(
      `upload ${uploadId} is missing part${missing.length > 1 ? "s" : ""} ${missing.join(", ")} of ${parts}; send ${missing.length > 1 ? "them" : "it"}, then finish again`,
    );
  }
  const extra = rows.filter((row) => row.part > parts).map((row) => row.part);
  if (extra.length > 0) {
    return invalid(
      `upload ${uploadId} has part${extra.length > 1 ? "s" : ""} ${extra.join(", ")}, past the ${parts} parts this commit names; give the right count`,
    );
  }

  // One part per read, so no single result holds the whole upload.
  const texts: string[] = [];
  for (let n = 1; n <= parts; n++) {
    const data = await fromPromise(
      db
        .prepare("SELECT data FROM commit_upload_parts WHERE upload_id = ? AND part = ?")
        .bind(uploadId, n)
        .first<{ data: string }>(),
    );
    if (!data.success) return storageError("Failed to read the upload's parts", data.error);
    if (!data.data) return gone(uploadId);
    texts.push(data.data.data);
  }
  const kind = (rows[0] as UploadRow).kind as UploadKind;
  return ok({ kind, text: texts.join("") });
}

/** Delete an upload once its commit has landed. Best-effort. */
export async function deleteUpload(
  db: D1Database,
  uploadId: string,
  logger: Logger,
): Promise<void> {
  const res = await fromPromise(
    db.prepare("DELETE FROM commit_upload_parts WHERE upload_id = ?").bind(uploadId).run(),
  );
  if (!res.success) logger.warn("Failed to delete a finished upload", { uploadId });
}

/** Delete parts of uploads past their hour. Run hourly. */
export async function purgeExpiredUploads(
  db: D1Database,
  logger: Logger,
  now: Date = new Date(),
): Promise<{ deleted: number }> {
  const cutoff = new Date(now.getTime() - UPLOAD_TTL_MS).toISOString();
  const res = await fromPromise(
    db
      .prepare(
        `DELETE FROM commit_upload_parts WHERE upload_id IN
           (SELECT upload_id FROM commit_upload_parts GROUP BY upload_id HAVING MIN(created_at) < ?)`,
      )
      .bind(cutoff)
      .run(),
  );
  if (!res.success) {
    logger.error("Failed to purge expired commit uploads", res.error);
    return { deleted: 0 };
  }
  return { deleted: res.data.meta?.changes ?? 0 };
}
