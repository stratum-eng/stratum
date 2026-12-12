/**
 * A workspace whose work was turned down is locked (SI-142): once its newest
 * settled change is rejected and none is open, pushes, commits, updates,
 * write credentials and new changes are refused. Reads still work for
 * writers. Work picks up again in a new workspace.
 *
 * The lock is read from the changes themselves, not stored on the workspace,
 * so every way a change is rejected (a maintainer, a closed pull request)
 * locks it, and nothing has to be kept in step.
 */
import { getWorkspaceLock } from "../storage/workspace-lock";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";

export const WORKSPACE_LOCKED = "WORKSPACE_LOCKED";

export interface WorkspaceLock {
  rejectedChangeId: string;
  /** Said to the caller: why the write was refused and what to do instead. */
  message: string;
}

/** The project a lock is read for: its id and `@ns/slug`. */
export interface WorkspaceLockProject {
  id: string;
  namespace: string;
  slug: string;
}

export function workspaceLockedMessage(workspace: string, rejectedChangeId: string): string {
  return `Workspace '${workspace}' is locked: its change ${rejectedChangeId} was rejected. Start a new workspace to continue the work.`;
}

/** The lock on a workspace, or null when it may be written. */
export async function readWorkspaceLock(
  db: D1Database,
  logger: Logger,
  project: WorkspaceLockProject,
  workspace: string,
): Promise<Result<WorkspaceLock | null, AppError>> {
  const lock = await getWorkspaceLock(
    db,
    logger,
    { id: project.id, displayName: `${project.namespace}/${project.slug}` },
    workspace,
  );
  if (!lock.success) return err(lock.error);
  if (lock.data === null) return ok(null);
  return ok({
    rejectedChangeId: lock.data.rejectedChangeId,
    message: workspaceLockedMessage(workspace, lock.data.rejectedChangeId),
  });
}

/** The 409 a REST or MCP write gets on a locked workspace. */
export function workspaceLockedResponse(lock: WorkspaceLock): Response {
  return Response.json(
    { error: lock.message, code: WORKSPACE_LOCKED, rejectedChangeId: lock.rejectedChangeId },
    { status: 409 },
  );
}

/**
 * For a write route: the response that refuses a write to a locked
 * workspace, or null to go on. The lock is housekeeping on a workspace only
 * its owner and project admins can write (the authorization checks before it
 * are the security boundary), so a lock that cannot be read is logged and
 * the write goes on rather than failing every write on a storage hiccup.
 */
export async function workspaceLockRefusal(
  db: D1Database,
  logger: Logger,
  project: WorkspaceLockProject,
  workspace: string,
): Promise<Response | null> {
  const lock = await readWorkspaceLock(db, logger, project, workspace);
  if (!lock.success) return null;
  return lock.data === null ? null : workspaceLockedResponse(lock.data);
}
