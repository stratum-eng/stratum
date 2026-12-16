import type { ProjectEntry } from "../types";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import { getProject, getProjectById } from "./state";

/** What a change row says about its project: its stored name and, on newer rows, its id. */
export interface ChangeProjectRef {
  project: string;
  projectId?: string | null;
}

/**
 * The project a change belongs to (SI-254). A change's `project` holds whichever
 * form its writer used (`@ns/slug`, `ns/slug`, a bare name, or the id), so a
 * name can stop pointing at the change's project once projects can move. The id
 * can't, so a row that has one is resolved by it: the name is read first, since
 * it is one key away and nearly always right, and is kept only when it carries
 * the same id. A row with no id (written before ids were recorded) resolves by
 * name, as it always has.
 */
export async function projectForChange(
  kv: KVNamespace,
  change: ChangeProjectRef,
  logger: Logger,
): Promise<Result<ProjectEntry, AppError>> {
  const byName = await getProject(kv, change.project, logger);
  if (!change.projectId) return byName;
  if (byName.success && byName.data.id === change.projectId) return byName;
  return getProjectById(kv, change.projectId, logger);
}
