import type { Logger } from "../utils/logger";

/**
 * Where a moved project used to live (SI-254). `project-alias:<namespace>:<slug>`
 * holds the id of the project that left that path, so links, API calls and git
 * remotes made before the move can be sent on. An alias never outranks a
 * project: whoever creates a new project at the path takes it over.
 */
export const PROJECT_ALIAS_PREFIX = "project-alias:";

export interface ProjectAlias {
  projectId: string;
  movedAt: string;
}

export function projectAliasKey(namespace: string, slug: string): string {
  return `${PROJECT_ALIAS_PREFIX}${namespace}:${slug}`;
}

/** The alias at namespace/slug, or null when there is none or it can't be read. */
export async function getProjectAlias(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  logger: Logger,
): Promise<ProjectAlias | null> {
  let raw: string | null;
  try {
    raw = await kv.get(projectAliasKey(namespace, slug));
  } catch (error) {
    logger.warn("Could not read a project alias", {
      namespace,
      slug,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ProjectAlias> | null;
    if (typeof value?.projectId === "string" && value.projectId.length > 0) {
      return { projectId: value.projectId, movedAt: String(value.movedAt ?? "") };
    }
  } catch {
    // A corrupt alias sends nobody anywhere.
  }
  return null;
}

export async function setProjectAlias(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  alias: ProjectAlias,
): Promise<void> {
  await kv.put(projectAliasKey(namespace, slug), JSON.stringify(alias));
}

export async function deleteProjectAlias(
  kv: KVNamespace,
  namespace: string,
  slug: string,
): Promise<void> {
  await kv.delete(projectAliasKey(namespace, slug));
}
