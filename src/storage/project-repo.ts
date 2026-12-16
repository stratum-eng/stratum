import { type ProjectEntry, getArtifactsRepoName } from "../types";
import { artifactsRepoNameFromRemote } from "./artifacts-remote";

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
