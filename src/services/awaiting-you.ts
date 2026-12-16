/**
 * "Awaiting you" (SI-299): every change, across the signed-in person's
 * projects and orgs, that only a person can move and that they may move.
 *
 * Today that is an accepted change that edits GitHub workflows or the
 * merge-protection config in a project that promotes to GitHub: an agent's
 * promotion is refused (`promotionNeedsPerson` in routes/changes.ts), and the
 * change page's Promote is the way on. The change list says so per project;
 * this collects it across them, so one waiting in a project nobody opened
 * that day is still seen.
 *
 * Who sees a row is the promote route's own rule: a person (never an agent,
 * nor an OAuth grant acting as one) with write access to the project, after
 * the org's second-factor and IP-allowlist policies (`filterWritableProjects`,
 * the listing form of `canWriteProject`). Changes are read only for those
 * projects, so nothing about any other project, its name included, reaches a
 * row or the count.
 *
 * Changes waiting on the person's approval under `merge.requiredApprovals` are
 * not listed: that needs each project's merge policy read from its repository,
 * which is not a cheap cross-project read.
 */
import { githubRepoKey } from "../github/issue-import";
import { type AwaitingChangeRow, listAwaitingChanges } from "../storage/awaiting-changes";
import { listOrgsForUser } from "../storage/orgs";
import { pushMirrorMode } from "../storage/push-mirrors";
import { listProjects, listProjectsByNamespace } from "../storage/state";
import type { CredentialBinding, Env, ProjectEntry, PromotionWaitReason } from "../types";
import { getUserNamespace } from "../types";
import { filterWritableProjects } from "../utils/authz";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, ok } from "../utils/result";

/**
 * The projects the dashboard could show this caller, before the membership
 * filter decides which it does.
 *
 * A signed-in user's projects live under their own namespace (creation puts a
 * personal project at `@<username>`, and a rename moves them) or under an org
 * they are a member of (`@<org slug>`; org access requires membership). So
 * listing those namespaces finds every project the membership filter could
 * keep, without reading every project in the instance — which grows with the
 * instance, not with the caller. The filter still runs over the result, so a
 * narrower list can only hide a project, never expose one.
 *
 * Signed out, nothing can match, so nothing is read. Anything else (an agent,
 * or an org lookup that failed) falls back to the full listing.
 */
export async function listDashboardCandidates(
  env: Env,
  user: { id: string; username: string } | null,
  userId: string | undefined,
  agentOwnerId: string | undefined,
  logger: Logger,
): Promise<Result<ProjectEntry[], AppError>> {
  if (!userId && !agentOwnerId) return ok([]);
  if (!userId || !user || user.id !== userId) return listProjects(env.STATE, logger);

  const orgs = await listOrgsForUser(env.DB, logger, userId);
  if (!orgs.success) {
    logger.warn("Falling back to the full project list for the dashboard", {
      error: orgs.error.message,
    });
    return listProjects(env.STATE, logger);
  }
  const namespaces = [getUserNamespace(user.username), ...orgs.data.map((org) => `@${org.slug}`)];
  const listed = await Promise.all(
    [...new Set(namespaces)].map((ns) => listProjectsByNamespace(env.STATE, ns, logger)),
  );
  const projects: ProjectEntry[] = [];
  for (const result of listed) {
    if (!result.success) return result;
    projects.push(...result.data);
  }
  return ok(projects);
}

/** One change waiting on the person, as the page and the API show it. */
export interface AwaitingChange {
  id: string;
  /** The change's title, else its workspace name, else its id. */
  title: string;
  project: { namespace: string; slug: string; name: string };
  reason: PromotionWaitReason;
  /** Why it needs a person, in words. */
  reasonText: string;
  waitingSince: string;
  /** The change page, where Promote is. */
  href: string;
}

export interface AwaitingList {
  changes: AwaitingChange[];
  /** More changes wait than were read; the list shows the longest waiting. */
  hasMore: boolean;
}

export const AWAITING_REASON_TEXT: Record<PromotionWaitReason, string> = {
  github_workflows: "Edits GitHub workflows",
  protected_config: "Edits merge protection config",
};

/** Who may see the list: a person, never an agent or a grant acting as one. */
export interface AwaitingViewer {
  userId: string | undefined;
  agentId: string | undefined;
  agentOwnerId: string | undefined;
  binding: CredentialBinding;
}

function isPerson(viewer: AwaitingViewer): viewer is AwaitingViewer & { userId: string } {
  return (
    viewer.userId !== undefined && viewer.agentId === undefined && viewer.agentOwnerId === undefined
  );
}

const NOTHING: AwaitingList = { changes: [], hasMore: false };

/**
 * The changes waiting on `viewer` among `projects`, which the caller has
 * already narrowed to the viewer's own (owned or org member) or not: only the
 * ones the viewer may write are read. A project whose changes are promoted
 * nowhere (no GitHub repository, or it mirrors to GitHub and merges in
 * Stratum) has nothing to promote, so it is left out.
 */
export async function awaitingIn(
  env: Pick<Env, "DB">,
  logger: Logger,
  viewer: AwaitingViewer,
  projects: ProjectEntry[],
): Promise<Result<AwaitingList, AppError>> {
  if (!isPerson(viewer) || projects.length === 0) return ok(NOTHING);
  const writable = await filterWritableProjects(env.DB, projects, viewer.binding, viewer.userId);
  if (writable.length === 0) return ok(NOTHING);
  const byId = new Map(writable.map((project) => [project.id, project]));
  const read = await listAwaitingChanges(env.DB, logger, [...byId.keys()]);
  if (!read.success) return read;

  // One mirror lookup per project that has a row, not per project.
  const layer = new Map<string, boolean>();
  for (const projectId of new Set(read.data.rows.map((row) => row.projectId))) {
    const project = byId.get(projectId);
    if (project === undefined || githubRepoKey(project) === null) {
      layer.set(projectId, false);
      continue;
    }
    layer.set(projectId, (await pushMirrorMode(env.DB, logger, projectId)) !== "forge");
  }

  const changes: AwaitingChange[] = [];
  for (const row of read.data.rows) {
    const project = byId.get(row.projectId);
    if (project === undefined || layer.get(row.projectId) !== true) continue;
    changes.push(toAwaitingChange(row, project));
  }
  return ok({ changes, hasMore: read.data.hasMore });
}

function toAwaitingChange(row: AwaitingChangeRow, project: ProjectEntry): AwaitingChange {
  const title = row.title ?? (row.workspace.trim() !== "" ? row.workspace : row.id);
  return {
    id: row.id,
    title,
    project: { namespace: project.namespace, slug: project.slug, name: project.name },
    reason: row.reason,
    reasonText: AWAITING_REASON_TEXT[row.reason],
    waitingSince: row.waitingSince,
    href: `/changes/${encodeURIComponent(row.id)}`,
  };
}

/**
 * The whole list for a viewer, from nothing: their candidate projects (their
 * own namespace and their orgs'), then {@link awaitingIn}. For the page and
 * the API; the dashboard already holds its projects and calls `awaitingIn`.
 */
export async function awaitingForViewer(
  env: Env,
  logger: Logger,
  viewer: AwaitingViewer,
  user: { id: string; username: string },
): Promise<Result<AwaitingList, AppError>> {
  if (!isPerson(viewer) || user.id !== viewer.userId) return ok(NOTHING);
  const candidates = await listDashboardCandidates(env, user, viewer.userId, undefined, logger);
  if (!candidates.success) return candidates;
  return awaitingIn(env, logger, viewer, candidates.data);
}
