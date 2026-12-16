import {
  type GaugeRelease,
  SINGLE_CREATION_HOLD_TTL_MS,
  checkPrivateProjectGauge,
  gaugePath,
} from "../billing/private-project-gauge";
import { recordAudit } from "../storage/audit";
import { isTargetDeleting } from "../storage/deletion";
import { recordGaugeCharge } from "../storage/gauge-index";
import { isAccountLinkedTo } from "../storage/github-installations";
import { claimProjectMove } from "../storage/move-claim";
import { getOrgBySlug } from "../storage/orgs";
import { deleteProjectAlias, getProjectAlias, setProjectAlias } from "../storage/project-alias";
import { projectRepoName, recordArtifactsRepoOwner } from "../storage/project-repo";
import { deleteProject, getProjectByPath, setProject } from "../storage/state";
import type { CredentialBinding, Env, ProjectEntry } from "../types";
import { bindingAllowsCreateIn, effectiveOrgAccessLevel, isDirectOwner } from "../utils/authz";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";

/** Import and sync states in which a job still holds the project's path (SI-254). */
const RUNNING_IMPORT_STATES = [
  "queued",
  "checking",
  "cloning",
  "processing",
  "syncing",
  "cancelling",
];

export interface MoveProjectInput {
  project: ProjectEntry;
  /** The target organization's slug. */
  orgSlug: string;
  actor: { userId: string; username: string };
  binding: CredentialBinding;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface MovedProject {
  project: ProjectEntry;
  from: { namespace: string; slug: string };
}

function refuse(message: string, code: string, status: number): Result<never, AppError> {
  return err(new AppError(message, code, status));
}

/**
 * Move a personal project into an organization (SI-254). The project keeps its
 * id, its Artifacts repo (its `remote` doesn't change), and everything keyed by
 * its id: changes, issues, workspaces, settings, secrets. What changes is its
 * path, `@user/slug` → `@org/slug`, and who may reach it: the org's members and
 * org-bound tokens from now on.
 *
 * Refused unless the actor owns the project directly and is an admin of the
 * org (after the org's second-factor and IP rules), the new path is free,
 * nothing is evaluating or importing, a linked GitHub repository's App
 * installation is linked to the org, and a private project fits the org's
 * private-project limit.
 *
 * Writes go in a set order: the new record, then the alias and repo index,
 * then the D1 copies of the path in one batch, and the old record last. A
 * failure before the batch is rolled back; a failure after it leaves the
 * project at the new path, and calling the move again finishes it.
 */
export async function moveProjectToOrg(
  env: Env,
  logger: Logger,
  input: MoveProjectInput,
): Promise<Result<MovedProject, AppError>> {
  const { project, actor, binding } = input;
  const from = { namespace: project.namespace, slug: project.slug };

  // Only the person who owns the project may give it away. Anyone else gets
  // the same answer as for a project they can't see.
  if (project.ownerType !== "user" || !isDirectOwner(project, binding, actor.userId)) {
    if (project.ownerType === "org" && isDirectOwner(project, binding, actor.userId)) {
      return refuse("This project already belongs to an organization", "ALREADY_IN_ORG", 409);
    }
    return refuse(`Project '${from.namespace}/${from.slug}' not found`, "NOT_FOUND", 404);
  }

  const orgResult = await getOrgBySlug(env.DB, logger, input.orgSlug);
  if (!orgResult.success) {
    return refuse(`Organization '${input.orgSlug}' not found`, "ORG_NOT_FOUND", 404);
  }
  const org = orgResult.data;
  // Admin, not just write: the move hands the project to every member.
  const level = await effectiveOrgAccessLevel(env.DB, org.id, actor.userId);
  if (level !== "admin") {
    return refuse(
      "Moving a project into this organization requires being one of its admins",
      "NOT_ORG_ADMIN",
      403,
    );
  }
  if (!bindingAllowsCreateIn(binding, { type: "org", id: org.id })) {
    return refuse(
      "This token is limited to one project or organization and cannot move projects",
      "TOKEN_CANNOT_MOVE",
      403,
    );
  }

  const to = { namespace: `@${org.slug}`, slug: project.slug };
  const taken = await getProjectByPath(env.STATE, to.namespace, to.slug, logger);
  // The same project already at the new path is a move that stopped partway
  // (the old record is deleted last): finish it rather than refuse it.
  const resuming =
    taken.success &&
    taken.data.id === project.id &&
    taken.data.ownerType === "org" &&
    taken.data.ownerId === org.id;
  if (taken.success && !resuming) {
    return refuse(`${to.namespace}/${to.slug} already holds a project`, "TARGET_TAKEN", 409);
  }
  if (!taken.success && taken.error.code !== "NOT_FOUND") return err(taken.error);
  if (await getProjectAlias(env.STATE, to.namespace, to.slug, logger)) {
    return refuse(
      `${to.namespace}/${to.slug} still sends visitors to a project that moved from there`,
      "TARGET_TAKEN",
      409,
    );
  }

  if (await isTargetDeleting(env, project, logger)) {
    return refuse("This project is being deleted", "TARGET_DELETING", 409);
  }

  const busy = await projectBusy(env.DB, project.id);
  if (!busy.success) return err(busy.error);
  if (busy.data === "evaluating") {
    return refuse(
      "A change in this project is still being evaluated; move it once the evaluation finishes",
      "CHANGE_EVALUATING",
      409,
    );
  }
  if (busy.data === "importing") {
    return refuse(
      "An import or sync of this project is still running; move it once it finishes",
      "IMPORT_RUNNING",
      409,
    );
  }

  // Webhooks and pushes for a linked GitHub repository act for the project's
  // owner. After the move that is the org, so the org needs the App installation.
  const githubOwners = await linkedGitHubOwners(env.DB, project.id);
  if (!githubOwners.success) return err(githubOwners.error);
  for (const owner of githubOwners.data) {
    const linked = await isAccountLinkedTo(env.DB, owner, { type: "org", id: org.id }, logger);
    if (!linked.success) return err(linked.error);
    if (!linked.data) {
      return refuse(
        `This project is linked to the GitHub account ${owner}. Link that account's Stratum GitHub App installation to ${org.slug} (organization settings, GitHub) before moving it, so webhooks and pushes keep working.`,
        "GITHUB_NOT_LINKED",
        409,
      );
    }
  }

  // One move at a time (SI-260): a second move of this project to another org
  // is refused while the first holds the claim.
  const claim = await claimProjectMove(env, project.id, org.id, logger);
  if (claim.status === "busy") {
    return refuse(
      "This project is already being moved into another organization",
      "MOVE_IN_PROGRESS",
      409,
    );
  }
  if (claim.status === "unavailable") {
    return refuse("The move couldn't start just now. Try again.", "MOVE_UNAVAILABLE", 503);
  }
  try {
    // A move that finished just before this one claimed would leave the
    // project already gone from its personal path: read it again under the
    // claim, so a stale copy can't put it at a second path. A move that stopped
    // partway still has its old record (deleted last) and goes on to finish.
    const current = await getProjectByPath(env.STATE, from.namespace, from.slug, logger);
    if (
      !current.success ||
      current.data.id !== project.id ||
      current.data.ownerType !== "user" ||
      current.data.ownerId !== project.ownerId
    ) {
      if (!current.success && current.error.code !== "NOT_FOUND") return err(current.error);
      return refuse("This project has already moved", "ALREADY_IN_ORG", 409);
    }
    return await admitAndWrite(env, logger, input, { org, to, from, taken, resuming });
  } finally {
    if (claim.status === "claimed") await claim.release();
  }
}

async function admitAndWrite(
  env: Env,
  logger: Logger,
  input: MoveProjectInput,
  ctx: {
    org: { id: string; slug: string };
    to: { namespace: string; slug: string };
    from: { namespace: string; slug: string };
    taken: Awaited<ReturnType<typeof getProjectByPath>>;
    resuming: boolean;
  },
): Promise<Result<MovedProject, AppError>> {
  const { project, actor } = input;
  const { org, to, from, taken, resuming } = ctx;
  let gaugeSubjectId: string | undefined;
  let release: GaugeRelease | undefined;
  // A resumed move was already counted against the org's private-project limit.
  if (project.visibility === "private" && !resuming) {
    const gauge = await checkPrivateProjectGauge(env, logger, {
      actorUserId: actor.userId,
      username: actor.username,
      owner: { id: org.id, type: "org" },
      targetNamespace: to.namespace,
      paths: [gaugePath(to.namespace, to.slug)],
      holdTtlMs: SINGLE_CREATION_HOLD_TTL_MS,
      ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
    });
    if (!gauge.admitted) return refuse(gauge.reason, "PRIVATE_LIMIT", 403);
    gaugeSubjectId = gauge.gaugeSubjectId;
    release = gauge.release;
  }

  try {
    const preserved = resuming && taken.success ? taken.data.gaugeSubjectId : undefined;
    return await writeMove(env, logger, {
      project,
      org,
      to,
      from,
      gaugeSubjectId: gaugeSubjectId ?? preserved,
      actor,
    });
  } finally {
    await release?.();
  }
}

async function writeMove(
  env: Env,
  logger: Logger,
  args: {
    project: ProjectEntry;
    org: { id: string; slug: string };
    to: { namespace: string; slug: string };
    from: { namespace: string; slug: string };
    gaugeSubjectId: string | undefined;
    actor: { userId: string };
  },
): Promise<Result<MovedProject, AppError>> {
  const { project, org, to, from, gaugeSubjectId, actor } = args;
  // Charged to the actor but stored under the org: the gauge finds it through
  // this index, as for a project created there.
  if (gaugeSubjectId !== undefined && gaugeSubjectId !== org.id) {
    const indexed = await recordGaugeCharge(env.STATE, logger, {
      subjectId: gaugeSubjectId,
      namespace: to.namespace,
      slug: to.slug,
      projectId: project.id,
    });
    if (!indexed.success) return err(indexed.error);
  }

  const { gaugeSubjectId: _old, ...rest } = project;
  const moved: ProjectEntry = {
    ...rest,
    namespace: to.namespace,
    ownerType: "org",
    ownerId: org.id,
    ...(gaugeSubjectId !== undefined ? { gaugeSubjectId } : {}),
  };
  const written = await setProject(env.STATE, moved, logger);
  if (!written.success) return err(written.error);

  const movedAt = new Date().toISOString();
  try {
    await setProjectAlias(env.STATE, from.namespace, from.slug, {
      projectId: project.id,
      movedAt,
    });
    await recordArtifactsRepoOwner(env.STATE, projectRepoName(project), project.id);
  } catch (error) {
    logger.error(
      "Moved a project but could not record its old path",
      error instanceof Error ? error : undefined,
      { projectId: project.id },
    );
    await rollBack(env.STATE, project, to, from, logger);
    return err(new AppError("Failed to record the project's old path", "STORAGE_ERROR", 500));
  }

  const display = `${to.namespace}/${to.slug}`;
  try {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE github_repo_links SET namespace = ?, slug = ? WHERE project_id = ?",
      ).bind(to.namespace, to.slug, project.id),
      env.DB.prepare("UPDATE push_mirrors SET namespace = ?, slug = ? WHERE project_id = ?").bind(
        to.namespace,
        to.slug,
        project.id,
      ),
      // Org projects claim no name in a user's namespace.
      env.DB.prepare("DELETE FROM namespace_claims WHERE namespace = ? AND slug = ?").bind(
        from.namespace,
        from.slug,
      ),
      env.DB.prepare("UPDATE changes SET project = ? WHERE project_id = ?").bind(
        display,
        project.id,
      ),
      env.DB.prepare("UPDATE issues SET project = ? WHERE project_id = ?").bind(
        display,
        project.id,
      ),
    ]);
  } catch (error) {
    logger.error(
      "Moved a project but could not update its path in the database",
      error instanceof Error ? error : undefined,
      { projectId: project.id },
    );
    await rollBack(env.STATE, project, to, from, logger);
    return err(new AppError("Failed to update the project's path", "DATABASE_ERROR", 500));
  }

  await moveKvSidecars(env.STATE, from, to, logger);

  // Past the D1 batch the database already names the new path, so the move
  // goes forward: the old record must go, or its old owner keeps reaching the
  // project through it. One retry here; a failure after that is finished by
  // calling the move again, which resumes it.
  let removed = await deleteProject(env.STATE, from.namespace, from.slug, logger);
  if (!removed.success) removed = await deleteProject(env.STATE, from.namespace, from.slug, logger);
  if (!removed.success) return err(removed.error);

  await recordAudit(env.DB, logger, {
    action: "project.moved",
    actorType: "user",
    actorId: actor.userId,
    subject: project.id,
    project: moved,
    detail: { from: `${from.namespace}/${from.slug}`, to: display, orgId: org.id },
  });
  return ok({ project: moved, from });
}

/**
 * Undo a move that failed before the database named the new path: drop the
 * record at the new path and the alias, and write the original record back so
 * its id index points at the old path again. Best effort; what it can't undo
 * is finished by calling the move again, which resumes it.
 */
async function rollBack(
  kv: KVNamespace,
  original: ProjectEntry,
  to: { namespace: string; slug: string },
  from: { namespace: string; slug: string },
  logger: Logger,
): Promise<void> {
  try {
    await deleteProject(kv, to.namespace, to.slug, logger);
    await setProject(kv, original, logger);
    await deleteProjectAlias(kv, from.namespace, from.slug);
  } catch (error) {
    logger.error(
      "Could not roll back a failed project move",
      error instanceof Error ? error : undefined,
      { projectId: original.id },
    );
  }
}

/** What still runs against the project: an evaluation, or an import or sync. */
async function projectBusy(
  db: D1Database,
  projectId: string,
): Promise<Result<"evaluating" | "importing" | null, AppError>> {
  try {
    const evaluating = await db
      .prepare(
        "SELECT 1 AS busy FROM changes WHERE project_id = ? AND status = 'evaluating' LIMIT 1",
      )
      .bind(projectId)
      .first<{ busy: number }>();
    if (evaluating) return ok("evaluating");
    const placeholders = RUNNING_IMPORT_STATES.map(() => "?").join(", ");
    const importing = await db
      .prepare(
        `SELECT 1 AS busy FROM import_jobs WHERE project_id = ? AND status IN (${placeholders}) LIMIT 1`,
      )
      .bind(projectId, ...RUNNING_IMPORT_STATES)
      .first<{ busy: number }>();
    return ok(importing ? "importing" : null);
  } catch (error) {
    return err(
      new AppError(
        error instanceof Error ? error.message : "Failed to check the project's running work",
        "DATABASE_ERROR",
        500,
      ),
    );
  }
}

/** The GitHub accounts whose repositories this project is linked or mirrored to. */
async function linkedGitHubOwners(
  db: D1Database,
  projectId: string,
): Promise<Result<string[], AppError>> {
  try {
    const links = await db
      .prepare("SELECT owner FROM github_repo_links WHERE project_id = ?")
      .bind(projectId)
      .all<{ owner: string }>();
    const mirrors = await db
      .prepare("SELECT repo_owner AS owner FROM push_mirrors WHERE project_id = ?")
      .bind(projectId)
      .all<{ owner: string }>();
    const owners = new Map<string, string>();
    for (const row of [...links.results, ...mirrors.results]) {
      owners.set(row.owner.toLowerCase(), row.owner);
    }
    return ok([...owners.values()]);
  } catch (error) {
    return err(
      new AppError(
        error instanceof Error ? error.message : "Failed to read the project's GitHub links",
        "DATABASE_ERROR",
        500,
      ),
    );
  }
}

/**
 * KV entries kept under the project's path rather than its id: the sync status
 * moves with it, and the repo snapshot (a cache) is dropped to be rebuilt.
 * Best effort: both are rebuilt by the next sync or read.
 */
async function moveKvSidecars(
  kv: KVNamespace,
  from: { namespace: string; slug: string },
  to: { namespace: string; slug: string },
  logger: Logger,
): Promise<void> {
  try {
    const statusKey = (ns: string, slug: string) => `sync-status:${ns}:${slug}`;
    const status = await kv.get(statusKey(from.namespace, from.slug));
    if (status !== null) {
      await kv.put(statusKey(to.namespace, to.slug), status);
      await kv.delete(statusKey(from.namespace, from.slug));
    }
    await kv.delete(
      `repo_snapshot:${encodeURIComponent(from.namespace)}:${encodeURIComponent(from.slug)}`,
    );
  } catch (error) {
    logger.warn("Could not move a moved project's cached sync state", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
