import { FILE_TOO_LARGE, readFileBytesNative } from "../storage/artifacts-reads";
import { readFileFromRepo } from "../storage/git-ops";
import type { ArtifactsNamespace } from "../types";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import { err, ok } from "../utils/result";
import { MAX_RAW_FILE_BYTES } from "./raw-file";

/**
 * A file as the file page shows it. `bytes` is the file's size where it is
 * known (a native read; a clone fallback leaves it out), so the page can tell
 * whether the raw route will serve the file.
 */
export type FileContentResult =
  | { kind: "content"; value: string }
  | { kind: "binary"; bytes?: number }
  | { kind: "oversize"; bytes?: number }
  | { kind: "not-found" };

const MAX_FILE_BYTES = 512 * 1024;

export function isValidFilePath(path: string): boolean {
  if (!path || path.length > 4096) return false;
  if (path.startsWith("/")) return false;
  if (path.includes("\0")) return false;
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === ".." || segment === ".") return false;
  }
  return true;
}

export async function getFileContent(
  remote: string,
  token: string,
  path: string,
  logger: Logger,
  branch = "main",
  /** When given, the file is read through the Artifacts read API instead of a clone. */
  artifacts?: ArtifactsNamespace,
): Promise<Result<FileContentResult, AppError>> {
  if (artifacts) {
    // Natively the size is known before the bytes are read, so a file the raw
    // route would not serve either is never read at all.
    const native = await readFileBytesNative(
      artifacts,
      remote,
      path,
      logger,
      branch,
      MAX_RAW_FILE_BYTES,
    );
    if (native.success) {
      const read = native.data;
      if (read.kind === "not-found") return ok({ kind: "not-found" });
      if (read.kind === "oversize") return ok({ kind: "oversize", bytes: read.size });
      const bytes = read.data.byteLength;
      if (read.data.includes(0)) return ok({ kind: "binary", bytes });
      if (bytes > MAX_FILE_BYTES) return ok({ kind: "oversize", bytes });
      return ok({ kind: "content", value: new TextDecoder().decode(read.data) });
    }
    // Storage refused the read as over its memory limit (a file over 32 MiB,
    // SI-68): shown as too large to display, and not cloned, since a clone
    // would have to fetch the same file.
    if (native.error.code === FILE_TOO_LARGE) return ok({ kind: "oversize" });
    // No file path: this runs on file views, whose paths the logs leave out (SI-183).
    logger.warn("Falling back to a clone to read a file", { remote, branch });
  }

  const readResult = await readFileFromRepo(remote, token, path, logger, branch);

  if (!readResult.success) {
    if (readResult.error.code === "FS_ERROR") {
      return ok({ kind: "not-found" });
    }
    return err(readResult.error);
  }

  const content = readResult.data;

  if (content.includes("\0")) {
    return ok({ kind: "binary" });
  }

  if (new TextEncoder().encode(content).length > MAX_FILE_BYTES) {
    return ok({ kind: "oversize" });
  }

  return ok({ kind: "content", value: content });
}
