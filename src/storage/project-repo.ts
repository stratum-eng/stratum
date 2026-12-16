import { type ProjectEntry, getArtifactsRepoName } from "../types";
import type { Logger } from "../utils/logger";
import { artifactsRepoNameFromRemote } from "./artifacts-remote";
import { getProjectById } from "./state";

/**
 * The Artifacts repo that holds a project's code (SI-254). It is the one the
 * project's stored `remote` names, which is what every git operation already
 * talks to. Artifacts can't rename a repo, so once a project can move to
 * another namespace its path and its repo name stop matching; reading the
 * name from `remote` keeps every caller on the right repo. A project with no
 * Artifacts remote (none should exist) falls back to the name its path gives.
 */
export function projectRepoName(project: ProjectEntry): string {
  return (
    artifactsRepoNameFromRemote(project.remote) ??
    getArtifactsRepoName(project.namespace, project.slug)
  );
}

/**
 * Index from an Artifacts repo name to the id of the project that owns it
 * (SI-254). A moved project keeps its repo, whose name then no longer spells the
 * project's path, so repo events find the project through this entry. Written
 * when a project moves; projects that never moved need none.
 */
export function artifactsRepoIndexKey(repoName: string): string {
  return `artifacts-repo:${repoName}`;
}

/** Record that `repoName` belongs to the project with this id. */
export async function recordArtifactsRepoOwner(
  kv: KVNamespace,
  repoName: string,
  projectId: string,
): Promise<void> {
  await kv.put(artifactsRepoIndexKey(repoName), projectId);
}

/** The id of the project recorded as owning `repoName`, if any. */
export async function artifactsRepoOwner(
  kv: KVNamespace,
  repoName: string,
): Promise<string | null> {
  const value = await kv.get(artifactsRepoIndexKey(repoName));
  return value && value.length > 0 ? value : null;
}

/**
 * The Artifacts repo name for a project being created at namespace/slug
 * (SI-254). Normally the name the path gives. When a project moved away from
 * this path it took that repo with it, and creation treats an existing repo as
 * an orphan to delete and recreate, so the new project gets a name of its own
 * instead: the path's name and a short random suffix. Only a repo the index
 * says a live project still uses is avoided; any other leftover keeps today's
 * delete-and-recreate.
 */
export async function repoNameForNewProject(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  logger: Logger,
): Promise<string> {
  const base = getArtifactsRepoName(namespace, slug);
  if (!(await repoInUse(kv, base, logger))) return base;
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = `${base}__${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
    if (!(await repoInUse(kv, candidate, logger))) return candidate;
  }
  throw new Error(`Could not find a free repository name for ${namespace}/${slug}`);
}

/** Whether the index says a project that still exists keeps its code in `repoName`. */
async function repoInUse(kv: KVNamespace, repoName: string, logger: Logger): Promise<boolean> {
  let ownerId: string | null;
  try {
    ownerId = await artifactsRepoOwner(kv, repoName);
  } catch {
    // Can't tell: treat the name as taken, so nothing that may be in use is deleted.
    return true;
  }
  if (!ownerId) return false;
  const owner = await getProjectById(kv, ownerId, logger);
  if (!owner.success) return owner.error.code !== "NOT_FOUND";
  return artifactsRepoNameFromRemote(owner.data.remote) === repoName;
}
