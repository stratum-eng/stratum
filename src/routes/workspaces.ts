import { type Context, Hono } from "hono";
import { flags, projectFlagScope } from "../flags";
import { type EventActor, emitEvent } from "../queue/events";
import { dispatchEvaluationRun } from "../services/evaluation-run";
import { ARTIFACTS_FILE_LIMIT_BYTES, formatFileBytes } from "../services/import-size-check";
import {
  credentialMintRefused,
  mintFactorsOf,
  orgBlockingCredentialMint,
} from "../services/org-second-factor";
import { workspaceLockRefusal } from "../services/workspace-lock";
import { recordAudit } from "../storage/audit";
import { beginEvaluationRun, newEvaluationRunId } from "../storage/change-evaluation";
import { listOpenChangesForWorkspace } from "../storage/changes";
import {
  applyBundle,
  decodeBundleBase64,
  isBundleError,
  type ParsedBundle,
  parseBundle,
  scanPack,
} from "../storage/commit-bundle";
import {
  checkDiffBase,
  diffPathProblem,
  type FileDiff,
  parseGitDiff,
  sha256Hex,
  stageCommitDiff,
} from "../storage/commit-diff";
import { applyCommitEdits, applyCommitModes, applyCommitPatches } from "../storage/commit-edits";
import { commitLanded } from "../storage/commit-landed";
import {
  deleteUpload,
  isUploadId,
  MAX_UPLOAD_PART_BYTES,
  putUploadPart,
  takeUpload,
} from "../storage/commit-uploads";
import { isTargetDeleting } from "../storage/deletion";
import {
  artifactsRepoNameFromRemote,
  cloneRepo,
  commitAndPush,
  deleteStagedTrees,
  freshRepoToken,
  MAX_FILE_BYTES,
  type NodeFS,
  pushWorkspaceBranch,
  stagedTreeKey,
  stagedTreeShaKey,
  stageWorkspaceTree,
  updateWorkspaceFromProject,
  withDiffBuildSlot,
} from "../storage/git-ops";
import { writeIndexFromTree } from "../storage/index-from-tree";
import { projectRepoName } from "../storage/project-repo";
import { artifactsRepoExists, artifactsRepoSeen, forkArtifactsRepo } from "../storage/rpc-dispose";
import {
  type FencedProject,
  forgetHotIndexTree,
  stagedTreeOwnerGone,
} from "../storage/staged-tree-fence";
import {
  deleteWorkspace,
  getProjectById,
  getProjectByPath,
  getWorkspace,
  listWorkspaces,
  setWorkspace,
} from "../storage/state";
import { clearWorkspaceDeleting, markWorkspaceDeleting } from "../storage/workspace-deletions";
import {
  DEFAULT_WORKSPACE_GIT_TTL_MINUTES,
  MAX_WORKSPACE_GIT_TTL_MINUTES,
  MIN_WORKSPACE_GIT_TTL_MINUTES,
  type MintingCredential,
  mintWorkspaceGitCredential,
} from "../storage/workspace-git-credentials";
import { workspaceEntryKey } from "../storage/workspace-key";
import type { Env, ProjectEntry, WorkspaceEntry } from "../types";
import { projectDefaultBranch } from "../types";
import {
  canWriteProject,
  canWriteWorkspace,
  credentialBindingFrom,
  readOnlyMemberRefusal,
  refuseProjectAccess,
} from "../utils/authz";
import { commitPathProblem, isStringArray } from "../utils/commit-paths";
import { durableObjectNamespace } from "../utils/durable-objects";
import { AppError } from "../utils/errors";
import { getWaitUntil } from "../utils/execution-ctx";
import { createLogger } from "../utils/logger";
import { readJsonWithLimit } from "../utils/request-body";
import {
  appError,
  badRequest,
  created,
  internalError,
  notFound,
  ok,
  unauthorized,
} from "../utils/response";
import { err, fromPromise } from "../utils/result";
import { isStringRecord, isValidSlug, isValidUuid } from "../utils/validation";

declare module "hono" {
  interface ContextVariableMap {
    /**
     * This request's id on the workspace routes (SI-372): on every log line,
     * in the `X-Request-Id` header of every answer, and in the body of a 5xx,
     * so a caller can quote it and an operator can find the failure's log.
     */
    requestId?: string;
  }
}

const app = new Hono<{ Bindings: Env }>();

/** The request's id, minted by the middleware below (or here, if it has not run). */
function requestIdOf(c: Context<{ Bindings: Env }>): string {
  const existing = c.get("requestId");
  if (existing) return existing;
  const minted = crypto.randomUUID();
  c.set("requestId", minted);
  return minted;
}

/**
 * The body of a 5xx answer with the request id added, or null to leave it as
 * it is: only a JSON object is changed, and one that already names an id keeps
 * its own. The message itself is never touched.
 */
async function bodyWithRequestId(res: Response, requestId: string): Promise<string | null> {
  if (res.status < 500 || res.body === null) return null;
  if (!(res.headers.get("Content-Type") ?? "").includes("application/json")) return null;
  const text = await res.clone().text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if ("requestId" in parsed) return null;
  return JSON.stringify({ ...parsed, requestId });
}

// Every answer from these routes carries the request id the route logged
// with, and a 5xx carries it in its body too (SI-372). A 500's message stays
// the fixed "Internal error"; the id is the only thing a caller can give an
// operator to find what went wrong, and it says nothing about the failure.
app.use("*", async (c, next) => {
  const requestId = requestIdOf(c);
  await next();
  const res = c.res;
  const body = await bodyWithRequestId(res, requestId);
  if (body !== null) {
    const headers = new Headers(res.headers);
    headers.delete("Content-Length");
    // Cleared first so Hono does not copy the old answer's headers back over
    // the new one's.
    c.res = undefined;
    c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
  }
  c.header("X-Request-Id", requestId);
});

// Commit payload bounds — the commit clones into an in-isolate MemoryFS.
const MAX_COMMIT_FILES = 2000;
const MAX_COMMIT_BYTES = 25 * 1024 * 1024;
// Pre-parse read ceiling: comfortably above the 25 MiB post-parse aggregate
// (JSON framing — quoting, escaping, keys — inflates the wire size above the
// raw file bytes) while still well short of the ~128 MB isolate budget once
// the parsed object graph is accounted for.
const MAX_COMMIT_BODY_BYTES = 32 * 1024 * 1024;
// The create-workspace body is just an optional name string.
const MAX_CREATE_WORKSPACE_BODY_BYTES = 1024 * 1024;

// POST /projects/:namespace/:slug/workspaces - Create a workspace
app.post("/:namespace/:slug/workspaces", async (c) => {
  const logger = createLogger({
    requestId: requestIdOf(c),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentId = c.get("agentId");
  const agentOwnerId = c.get("agentOwnerId");
  if (!userId && !agentId) return unauthorized("Authentication required");

  const { namespace, slug } = c.req.param();

  const projectResult = await getProjectByPath(c.env.STATE, namespace, slug, logger);
  if (!projectResult.success) {
    if (projectResult.error.code === "NOT_FOUND") {
      return notFound("Project", `${namespace}/${slug}`);
    }
    // S5 (#130): storage failures stay generic — echoing the storage error
    // (which can carry KV keys/ids) would let a caller distinguish states the
    // truth table deliberately collapses.
    logger.error("Failed to get project", projectResult.error);
    return internalError("Internal error");
  }
  const project = projectResult.data;

  if (!(await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId)))
    return (
      (await readOnlyMemberRefusal(
        c.env.DB,
        project,
        credentialBindingFrom(c),
        userId,
        agentOwnerId,
      )) ??
      refuseProjectAccess(credentialBindingFrom(c), project, () =>
        notFound("Project", `${namespace}/${slug}`),
      )
    );

  // Refuse creating a workspace/fork while the project is being deleted — a new
  // fork the cascade never captured leaks as an orphan and wedges the job.
  if (await isTargetDeleting(c.env, project, logger)) {
    return c.json({ error: "Project is being deleted", code: "TARGET_DELETING" }, 409);
  }

  const body = await readJsonWithLimit<{ name?: unknown }>(
    c,
    MAX_CREATE_WORKSPACE_BODY_BYTES,
    logger,
  ).catch(() => ({ name: undefined }));
  if (body instanceof Response) return body;
  const workspaceName = isValidSlug(body.name) ? body.name : `ws-${Date.now()}`;

  // A workspace's storage repo is named after the workspace alone, and that
  // namespace is shared by every project (SI-312). A name already used here,
  // or by any other project's workspace, is refused with a 409 rather than
  // failing the fork with a 500. The message never says which project holds
  // the name.
  const nameTaken = () =>
    c.json(
      {
        error: `The workspace name "${workspaceName}" is already in use. Pick another name, or leave the name out to get a generated one.`,
        code: "WORKSPACE_NAME_TAKEN",
      },
      409,
    );
  const existing = await getWorkspace(c.env.STATE, project.id, workspaceName, logger);
  if (existing.success) return nameTaken();

  // The repo the project's remote names, which outlives a move (SI-254).
  const artifactsRepoName = projectRepoName(project);
  let forked: { remote: string };
  try {
    forked = await forkArtifactsRepo(c.env.ARTIFACTS, artifactsRepoName, workspaceName);
  } catch (error) {
    if (await artifactsRepoSeen(c.env.ARTIFACTS, workspaceName)) return nameTaken();
    logger.error("Failed to fork workspace", error instanceof Error ? error : undefined, {
      workspaceName,
      projectId: project.id,
    });
    return c.json(
      { error: "Could not create the workspace's repository. Try again.", code: "ARTIFACTS_ERROR" },
      502,
    );
  }

  const setResult = await setWorkspace(
    c.env.STATE,
    project.id, // Use project ID as namespace
    {
      name: workspaceName,
      remote: forked.remote,
      parent: project.id, // Store project ID instead of name
      createdAt: new Date().toISOString(),
      branchName: workspaceName, // Artifacts fork name IS the branch ref
      // Record the owning principal so write-authz can restrict push/commit to
      // the creator (or a project admin). For an agent, the effective owner is
      // its owning user; the agent id is kept as provenance only.
      createdByUserId: userId ?? agentOwnerId,
      ...(agentId !== undefined ? { createdByAgentId: agentId } : {}),
    },
    logger,
  );

  if (!setResult.success) {
    logger.error("Failed to set workspace", setResult.error);
    // No record means nothing would ever find or delete the fork just made, so
    // it goes now (SI-372). Best effort: the 500 stands either way.
    await deleteOrphanedFork(c, logger, {
      projectId: project.id,
      workspaceName,
      remote: forked.remote,
    });
    return internalError("Internal error");
  }

  logger.info("Workspace created", { workspaceName, namespace, slug, projectId: project.id });

  const actor: EventActor = agentId
    ? { type: "agent", id: agentId }
    : { type: "user", ...(userId !== undefined ? { id: userId } : {}) };
  await emitEvent(
    c.env.DB,
    c.env.EVENTS_QUEUE,
    // Canonical `namespace/slug` (the route's own params), matching the other
    // producer in services/change-flow.ts — not the mutable display name.
    { type: "workspace.created", project: `${namespace}/${slug}`, workspace: workspaceName },
    actor,
    logger,
    project.id,
  );

  return created({
    workspace: workspaceName,
    remote: forked.remote,
    namespace,
    slug,
    path: `/${namespace}/${slug}/workspaces/${workspaceName}`,
  });
});

/**
 * Delete the Artifacts fork a create made when its workspace record could not
 * be written (SI-372). The repo is named from the fork's remote, as the
 * workspace delete names it, or else by the name it was just forked as. A
 * record that landed after all (a write that failed after it went through)
 * keeps its fork. A failure is logged, never thrown: the caller's 500 is
 * already the answer.
 */
async function deleteOrphanedFork(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  args: { projectId: string; workspaceName: string; remote: string },
): Promise<void> {
  const { projectId, workspaceName, remote } = args;
  const recorded = await getWorkspace(c.env.STATE, projectId, workspaceName, logger);
  if (recorded.success && recorded.data.remote === remote) {
    logger.warn("The workspace record landed despite the failed write; its fork stays", {
      workspaceName,
    });
    return;
  }
  const repoName = artifactsRepoNameFromRemote(remote) ?? workspaceName;
  try {
    await c.env.ARTIFACTS.delete(repoName);
    logger.info("Deleted the fork of a workspace that could not be recorded", { workspaceName });
  } catch (error) {
    if (repositoryAlreadyGone(error)) return;
    logger.error(
      "Failed to delete the fork of a workspace that could not be recorded",
      error instanceof Error ? error : undefined,
      { workspaceName, repoName },
    );
  }
}

// GET /projects/:namespace/:slug/workspaces - List workspaces
app.get("/:namespace/:slug/workspaces", async (c) => {
  const logger = createLogger({
    requestId: requestIdOf(c),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const { namespace, slug } = c.req.param();

  const projectResult = await getProjectByPath(c.env.STATE, namespace, slug, logger);
  if (!projectResult.success) {
    if (projectResult.error.code === "NOT_FOUND") {
      return notFound("Project", `${namespace}/${slug}`);
    }
    // S5 (#130): this route collapses UNAUTHORIZED to the same 404 (below), so
    // a distinct 500 here would re-open exactly the gap that collapse closes.
    logger.error("Failed to get project", projectResult.error);
    return notFound("Project", `${namespace}/${slug}`);
  }
  const project = projectResult.data;

  // Workspaces are in-progress forks: work nobody has proposed yet, and
  // scratch or rejected attempts that stay behind. Even on a public project
  // they are listed only to the people who can write to it, as the
  // workspaces' git remotes are (routes/git-http.ts). A reader is answered as
  // for a project they cannot see, so the list says nothing either way.
  if (!(await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId)))
    return notFound("Project", `${project.namespace}/${project.slug}`);

  const workspacesResult = await listWorkspaces(c.env.STATE, project.id, logger);
  if (!workspacesResult.success) {
    logger.error("Failed to list workspaces", workspacesResult.error);
    return internalError("Internal error");
  }

  logger.info("Workspaces listed", {
    namespace,
    slug,
    projectId: project.id,
    count: workspacesResult.data.length,
  });
  return ok({
    namespace,
    slug,
    path: `/${namespace}/${slug}`,
    workspaces: workspacesResult.data.map(({ name, createdAt }) => ({
      name,
      createdAt,
      path: `/${namespace}/${slug}/workspaces/${name}`,
    })),
  });
});

/**
 * The minting credential, read off the auth context, or null when the caller
 * authenticated in a way that cannot mint one.
 *
 * A browser session is refused. Its revocation is "sign out", and nothing a
 * child could check on each use records which session minted it, so a
 * session-minted credential would outlive the sign-out. Everything else here
 * can be re-checked per use (see storage/workspace-git-credentials.ts).
 */
function mintingCredential(c: {
  get: (key: "apiTokenId" | "oauthGrantId" | "agentId" | "authVia" | "userId") => unknown;
}): MintingCredential | null {
  if (c.get("authVia") !== "token") return null;
  const grantId = c.get("oauthGrantId");
  if (typeof grantId === "string") return { kind: "oauth_grant", id: grantId };
  const tokenId = c.get("apiTokenId");
  if (typeof tokenId === "string") return { kind: "api_token", id: tokenId };
  const agentId = c.get("agentId");
  if (typeof agentId === "string") return { kind: "agent", id: agentId };
  if (typeof c.get("userId") === "string") return { kind: "legacy_token" };
  return null;
}

// The body is one optional integer.
const MAX_REMOTE_CREDENTIAL_BODY_BYTES = 1024;

// POST /workspaces/:namespace/:slug/workspaces/:name/remote-credential (#408)
//
// Mints a short-lived credential that works ONLY for git-upload-pack and
// git-receive-pack on this one workspace. Called by the MCP tool
// `stratum_workspace_remote`. The response is the only place the secret
// appears; it is never logged, and the audit row records only its id.
app.post("/:namespace/:slug/workspaces/:name/remote-credential", async (c) => {
  const logger = createLogger({
    requestId: requestIdOf(c),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentId = c.get("agentId");
  const agentOwnerId = c.get("agentOwnerId");
  const ownerId = userId ?? agentOwnerId;
  if (!ownerId) return unauthorized("Authentication required");

  // The middleware already refuses a read-only credential on a POST, before
  // routing (and, over MCP, on the dispatched sub-request). Repeated here
  // because a read-only grant minting a PUSH credential would be an
  // escalation, and that should not rest on one check.
  if (c.get("tokenScope") === "read") {
    return c.json(
      {
        error: "A read-only credential cannot mint a push credential",
        code: "TOKEN_SCOPE_INSUFFICIENT",
      },
      403,
    );
  }

  const minter = mintingCredential(c);
  if (minter === null) {
    return c.json(
      {
        error:
          "A browser session cannot mint a workspace remote credential. Call this with an API token, an agent token or an MCP grant.",
        code: "TOKEN_REQUIRED",
      },
      403,
    );
  }

  const { namespace, slug, name: workspaceName } = c.req.param();
  if (!isValidSlug(workspaceName)) return badRequest("invalid workspace name");

  // An empty or unparseable body means "the default lifetime".
  const body = await readJsonWithLimit<{ expiresInMinutes?: unknown } | null>(
    c,
    MAX_REMOTE_CREDENTIAL_BODY_BYTES,
    logger,
  ).catch(() => null);
  if (body instanceof Response) return body;
  const requested = body !== null && typeof body === "object" ? body.expiresInMinutes : undefined;
  const ttl = requested ?? DEFAULT_WORKSPACE_GIT_TTL_MINUTES;
  if (
    typeof ttl !== "number" ||
    !Number.isInteger(ttl) ||
    ttl < MIN_WORKSPACE_GIT_TTL_MINUTES ||
    ttl > MAX_WORKSPACE_GIT_TTL_MINUTES
  ) {
    return badRequest(
      `expiresInMinutes must be an integer between ${MIN_WORKSPACE_GIT_TTL_MINUTES} and ${MAX_WORKSPACE_GIT_TTL_MINUTES}`,
    );
  }

  const projectResult = await getProjectByPath(c.env.STATE, namespace, slug, logger);
  if (!projectResult.success) {
    if (projectResult.error.code !== "NOT_FOUND") {
      logger.error("Failed to get project", projectResult.error);
    }
    return notFound("Project", `${namespace}/${slug}`);
  }
  const project = projectResult.data;
  const binding = credentialBindingFrom(c);

  // A 404, not the 403 `refuseProjectAccess` gives a reader: like the commit
  // route, every refusal here reads as "no such workspace", so the endpoint
  // never confirms that a private project exists.
  if (!(await canWriteProject(c.env.DB, project, binding, userId, agentOwnerId))) {
    return notFound("Project", `${namespace}/${slug}`);
  }

  const workspaceResult = await getWorkspace(c.env.STATE, project.id, workspaceName, logger);
  if (!workspaceResult.success) {
    if (workspaceResult.error.code !== "NOT_FOUND") {
      logger.error("Failed to get workspace", workspaceResult.error);
    }
    return notFound("Workspace", workspaceName);
  }
  const workspace = workspaceResult.data;

  // Exactly the rule a push over git applies, so the credential is never
  // minted for a workspace it could not push to. Same 404 as a missing
  // workspace, as on the commit route, so ownership is not revealed.
  if (!(await canWriteWorkspace(c.env.DB, project, workspace, binding, userId, agentOwnerId))) {
    return notFound("Workspace", workspaceName);
  }
  // A locked workspace takes no pushes, so no push credential is minted for it.
  const locked = await workspaceLockRefusal(c.env.DB, logger, project, workspaceName);
  if (locked) return locked;

  // The org second-factor rule at mint (#428). The credential reaches one
  // project, so only the org that owns it can refuse.
  const blockingOrg = orgBlockingCredentialMint(
    c,
    project.ownerType === "org" ? { reachesOrgId: project.ownerId } : {},
  );
  if (blockingOrg) return credentialMintRefused(c, blockingOrg, { bindable: false });

  if (await isTargetDeleting(c.env, project, logger)) {
    return c.json({ error: "Project is being deleted", code: "TARGET_DELETING" }, 409);
  }

  const projectRef = `${project.namespace}/${project.slug}`;
  const minted = await mintWorkspaceGitCredential(c.env.DB, logger, {
    userId: ownerId,
    minter,
    projectId: project.id,
    projectRef,
    workspaceName: workspace.name,
    workspaceCreatedAt: workspace.createdAt,
    ttlMinutes: ttl,
    mintFactors: mintFactorsOf(c),
  });
  if (!minted.success) return appError(minted.error);

  await recordAudit(c.env.DB, logger, {
    action: "workspace_remote.credential_minted",
    actorType: agentId !== undefined ? "agent" : "user",
    actorId: agentId ?? ownerId,
    subject: minted.data.id,
    project,
    detail: {
      workspace: workspace.name,
      expiresAt: minted.data.expiresAt,
      mintedBy: minter.kind,
      ...(c.get("oauthClientId") !== undefined ? { oauthClientId: c.get("oauthClientId") } : {}),
    },
  });

  const origin = new URL(c.req.url).origin;
  return c.json(
    {
      remote: `${origin}/${project.namespace}/${project.slug}/workspaces/${workspace.name}.git`,
      username: "stratum",
      token: minted.data.plaintext,
      expiresAt: minted.data.expiresAt,
      credentialId: minted.data.id,
      project: projectRef,
      workspace: workspace.name,
      allows: ["git-upload-pack", "git-receive-pack"],
      // The refs a workspace push may update (utils/git-protocol.ts
      // `checkWorkspacePushPolicy`), besides tags.
      branches: [
        ...new Set([projectDefaultBranch(project), workspace.branchName ?? workspace.name]),
      ],
    },
    201,
    { "Cache-Control": "no-store" },
  );
});

/** Open changes on one workspace a single update evaluates again, at most. */
const MAX_UPDATE_REEVALUATIONS = 5;

/** What an update did to one open change on the workspace (SI-132). */
interface UpdateEvaluation {
  changeId: string;
  /**
   * `evaluating`: a fresh run was started. `failed`: the run started but ran
   * inline and could not finish, so the change records the failure. `skipped`:
   * no run could be started.
   */
  status: "evaluating" | "failed" | "skipped";
  runId?: string;
  /** The change was promoted: its pull request keeps the old revision until it is promoted again. */
  wasPromoted?: boolean;
  reason?: string;
}

/**
 * Start a fresh evaluation run for each open change on a workspace, from its
 * current head: the run a push and `stratum_evaluate_change` would start.
 * `onlyBehind` keeps only the changes not yet evaluated against that project
 * tip (their recorded base is another commit) and not already evaluating, so
 * an update that finds the workspace up to date still finishes what an earlier
 * update could not (a lost listing, a push that timed out after it landed, a
 * failed dispatch). It never re-runs the gates of a change already evaluated
 * against the current tip, so an update is no way to re-evaluate at will.
 *
 * `listed: false` means the open changes could not be read at all, and the
 * caller should say so rather than report that there was nothing to evaluate.
 */
async function reevaluateOpenChanges(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  args: {
    project: { id: string; namespace: string; slug: string };
    workspace: string;
    requestedBy: string;
    onlyBehind?: string;
  },
): Promise<{ listed: boolean; evaluations: UpdateEvaluation[] }> {
  const open = await listOpenChangesForWorkspace(
    c.env.DB,
    logger,
    {
      id: args.project.id,
      displayName: `${args.project.namespace}/${args.project.slug}`,
    },
    args.workspace,
    MAX_UPDATE_REEVALUATIONS,
  );
  if (!open.success) {
    logger.error("Could not list the workspace's open changes for an update", open.error);
    return { listed: false, evaluations: [] };
  }
  const tip = args.onlyBehind;
  const changes =
    tip === undefined
      ? open.data
      : open.data.filter((change) => change.status !== "evaluating" && change.baseSha !== tip);
  const evaluations: UpdateEvaluation[] = [];
  const waitUntil = getWaitUntil(c);
  for (const change of changes) {
    const runId = newEvaluationRunId();
    const begun = await beginEvaluationRun(c.env.DB, logger, {
      changeId: change.id,
      runId,
      requestedBy: args.requestedBy,
    });
    if (!begun.success || !begun.data.started) {
      evaluations.push({
        changeId: change.id,
        status: "skipped",
        reason: begun.success
          ? "The change was closed before it could be evaluated again."
          : "The evaluation could not be started; call stratum_update_workspace again to retry it.",
      });
      continue;
    }
    const wasPromoted = change.status === "promoted" ? { wasPromoted: true } : {};
    const dispatch = dispatchEvaluationRun(
      c.env,
      logger,
      { changeId: change.id, runId },
      { requestOrigin: new URL(c.req.url).origin, ...(waitUntil ? { waitUntil } : {}) },
    );
    // With a queue the send is quick. Without one the run executes inline,
    // which can take minutes: let it finish after the answer when it can.
    if (!c.env.EVALUATION_QUEUE && waitUntil) {
      waitUntil(dispatch);
      evaluations.push({ changeId: change.id, status: "evaluating", runId, ...wasPromoted });
      continue;
    }
    const outcome = await dispatch;
    if (outcome.mode === "inline" && !outcome.result.success) {
      // Failed closed by the dispatcher: the change carries the reason.
      evaluations.push({
        changeId: change.id,
        status: "failed",
        runId,
        ...wasPromoted,
        reason: "The evaluation could not finish; the change records why.",
      });
      continue;
    }
    evaluations.push({ changeId: change.id, status: "evaluating", runId, ...wasPromoted });
  }
  return { listed: true, evaluations };
}

// POST /api/workspaces/:namespace/:slug/workspaces/:name/update - Bring a
// workspace up to date with its project's default branch (SI-132).
//
// Merges the project's current default-branch tip, read here from the
// project's own repository, into the workspace as a merge commit (or a
// fast-forward when the workspace has no commits of its own), pushes it, and
// evaluates every open change on the workspace again, as a push followed by
// `stratum_evaluate_change` would. On a conflict nothing is written and the
// answer names the clashing paths.
//
// Takes no body: the only thing an update can bring in is the project's own
// default branch at its tip, so there is no ref, commit id or path for a
// caller to supply.
app.post("/:namespace/:slug/workspaces/:name/update", async (c) => {
  const logger = createLogger({
    requestId: requestIdOf(c),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentId = c.get("agentId");
  const agentOwnerId = c.get("agentOwnerId");
  const ownerId = userId ?? agentOwnerId;
  if (!ownerId) return unauthorized("Authentication required");

  // The middleware refuses a read-only credential on a POST already; repeated
  // because an update writes to the workspace and starts evaluations.
  if (c.get("tokenScope") === "read") {
    return c.json(
      {
        error: "A read-only credential cannot update a workspace",
        code: "TOKEN_SCOPE_INSUFFICIENT",
      },
      403,
    );
  }

  const { namespace, slug, name: workspaceName } = c.req.param();
  if (!isValidSlug(workspaceName)) return badRequest("invalid workspace name");

  const projectResult = await getProjectByPath(c.env.STATE, namespace, slug, logger);
  if (!projectResult.success) {
    if (projectResult.error.code !== "NOT_FOUND") {
      logger.error("Failed to get project", projectResult.error);
    }
    return notFound("Project", `${namespace}/${slug}`);
  }
  const project = projectResult.data;
  const binding = credentialBindingFrom(c);

  // Every refusal reads as "not found", as on the commit and remote-credential
  // routes, so the endpoint never confirms a private project or a workspace.
  if (!(await canWriteProject(c.env.DB, project, binding, userId, agentOwnerId))) {
    return notFound("Project", `${namespace}/${slug}`);
  }
  const workspaceResult = await getWorkspace(c.env.STATE, project.id, workspaceName, logger);
  if (!workspaceResult.success) {
    if (workspaceResult.error.code !== "NOT_FOUND") {
      logger.error("Failed to get workspace", workspaceResult.error);
    }
    return notFound("Workspace", workspaceName);
  }
  const workspace = workspaceResult.data;
  // The rule a push to the workspace applies: its creator or a project admin.
  if (!(await canWriteWorkspace(c.env.DB, project, workspace, binding, userId, agentOwnerId))) {
    return notFound("Workspace", workspaceName);
  }
  const locked = await workspaceLockRefusal(c.env.DB, logger, project, workspaceName);
  if (locked) return locked;

  if (await isTargetDeleting(c.env, project, logger)) {
    return c.json({ error: "Project is being deleted", code: "TARGET_DELETING" }, 409);
  }

  const [workspaceToken, projectToken] = await Promise.all([
    freshRepoToken(c.env.ARTIFACTS, workspace.remote, "write", logger),
    freshRepoToken(c.env.ARTIFACTS, project.remote, "read", logger),
  ]);
  if (!workspaceToken.success) {
    logger.error("Failed to mint workspace token", workspaceToken.error);
    return internalError(workspaceToken.error.message);
  }
  if (!projectToken.success) {
    logger.error("Failed to mint project token", projectToken.error);
    return internalError(projectToken.error.message);
  }

  const branch = projectDefaultBranch(project);
  // The merge clones the workspace into this isolate, as a diff build does, so
  // it takes the same one-at-a-time slot rather than stacking clones.
  const updated = await withDiffBuildSlot(
    logger,
    () =>
      updateWorkspaceFromProject(
        {
          workspaceRemote: workspace.remote,
          workspaceToken: workspaceToken.data,
          projectRemote: project.remote,
          projectToken: projectToken.data,
          branch,
          message: `Merge ${branch} into workspace ${workspace.name}`,
        },
        logger,
      ),
    () =>
      err(
        new AppError(
          "Stratum is busy building another diff; try the update again in 30 seconds.",
          "DIFF_BUILD_BUSY",
          503,
        ),
      ),
  );
  if (!updated.success) {
    if (updated.error.code === "DIFF_BUILD_BUSY") {
      return c.json({ error: updated.error.message, code: updated.error.code }, 503, {
        "Retry-After": "30",
      });
    }
    if (updated.error.code === "WORKSPACE_MOVED") {
      // The code leads the message too: an MCP client passes on only the text.
      return c.json(
        { error: `WORKSPACE_MOVED: ${updated.error.message}`, code: updated.error.code },
        409,
      );
    }
    logger.error("Workspace update failed", updated.error, { workspaceName });
    return internalError(updated.error.message);
  }
  const result = updated.data;
  const actor = {
    actorType: agentId !== undefined ? ("agent" as const) : ("user" as const),
    actorId: agentId ?? ownerId,
  };

  if (result.status === "conflict") {
    await recordAudit(c.env.DB, logger, {
      action: "workspace.updated",
      ...actor,
      subject: workspace.name,
      project,
      detail: {
        workspace: workspace.name,
        outcome: "conflict",
        head: result.head,
        projectTip: result.projectTip,
        conflicts: result.conflicts.slice(0, 50),
      },
    });
    const named =
      result.conflicts.length > 0
        ? `These files clash: ${result.conflicts.join(", ")}.`
        : "Git could not name the clashing files (a clash it cannot describe file by file, or histories with no common ancestor).";
    return c.json(
      {
        error: `WORKSPACE_UPDATE_CONFLICT: the workspace could not be merged with ${branch} automatically, so nothing was changed. ${named} Make each clashing file in the workspace match ${branch} with stratum_commit, update again, then re-apply your edits to those files in a new commit.`,
        code: "WORKSPACE_UPDATE_CONFLICT",
        reasons: result.conflicts,
        conflicts: result.conflicts,
        head: result.head,
        projectTip: result.projectTip,
      },
      409,
    );
  }

  if (result.status === "up-to-date") {
    // Nothing merged, but an earlier update may have moved the head without
    // starting its evaluations: start them now for any change not yet
    // evaluated against this project tip.
    const caughtUp = await reevaluateOpenChanges(c, logger, {
      project,
      workspace: workspace.name,
      requestedBy: ownerId,
      onlyBehind: result.projectTip,
    });
    return ok({
      workspace: workspace.name,
      branch,
      status: "up_to_date",
      head: result.head,
      projectTip: result.projectTip,
      evaluations: caughtUp.evaluations,
      ...(caughtUp.listed ? {} : { evaluationsIncomplete: true }),
    });
  }

  // Evaluate every open change on the workspace again (at most
  // MAX_UPDATE_REEVALUATIONS, newest first), from the new head. A promoted
  // change goes back to `evaluating`; promotion waits for its verdict, and an
  // accepted verdict is promoted again onto the same pull request. Approvals
  // given for the old base are dismissed by the run, since the diff changed.
  const reevaluated = await reevaluateOpenChanges(c, logger, {
    project,
    workspace: workspace.name,
    requestedBy: ownerId,
  });
  const evaluations = reevaluated.evaluations;

  await recordAudit(c.env.DB, logger, {
    action: "workspace.updated",
    ...actor,
    subject: workspace.name,
    project,
    detail: {
      workspace: workspace.name,
      outcome: result.status,
      previousHead: result.previousHead,
      head: result.head,
      projectTip: result.projectTip,
      reevaluated: evaluations.filter((e) => e.status === "evaluating").map((e) => e.changeId),
    },
  });

  return ok({
    workspace: workspace.name,
    branch,
    status: result.status === "merged" ? "merged" : "fast_forwarded",
    previousHead: result.previousHead,
    head: result.head,
    projectTip: result.projectTip,
    ...(result.landed !== undefined ? { landed: result.landed } : {}),
    evaluations,
    // The open changes could not be read, so none was evaluated. Updating
    // again finds the workspace up to date and starts them then.
    ...(reevaluated.listed ? {} : { evaluationsIncomplete: true }),
  });
});

/**
 * Stage a new workspace commit's tree to R2 and the per-repo Durable Object
 * for the fetch-free merge path (ADR 004). Best-effort: a staging failure
 * must not fail the commit.
 */
async function stageCommittedTree(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  // Callers hand in the project entry, whose namespace and slug scope the flag.
  project: FencedProject & { namespace?: string; slug?: string },
  workspace: { name: string; createdAt: string },
  fs: NodeFS,
  dir: string,
  commit: string,
): Promise<void> {
  const workspaceName = workspace.name;
  // Stage the tip tree to R2 for the fetch-free merge path (ADR 004). Best-effort:
  // a staging failure must not fail the commit — the merge falls back to the cold
  // path when no staged tree is present.
  if (
    c.env.REPO_OBJECTS &&
    (await flags.getBoolean(c.env, "repo-do-enabled", projectFlagScope(project)))
  ) {
    const stageResult = await stageWorkspaceTree(
      c.env.REPO_OBJECTS,
      stagedTreeKey(project.id, workspaceName),
      fs,
      dir,
      commit,
      logger,
    );
    if (!stageResult.success) {
      logger.warn("Failed to stage workspace tree to R2; merge will use cold path", {
        workspaceName,
      });
    } else {
      // #124: also store the tree under an immutable sha-keyed copy. The
      // latest-tip key above is overwritten by every commit; the merge path
      // reads the sha-keyed copy for the change's pinned workspace_head_sha, so
      // a re-push between evaluation and merge cannot change what gets merged.
      // Best-effort like the rest of staging: on failure the merge falls back
      // to the git-based pinned path.
      const shaKey = stagedTreeShaKey(project.id, workspaceName, commit);
      await c.env.REPO_OBJECTS.put(shaKey, stageResult.data.value).catch((error) => {
        logger.warn("Failed to write sha-keyed staged tree; merge will use pinned git path", {
          workspaceName,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      const repoDo = durableObjectNamespace(c.env, "REPO_DO");
      if (repoDo) {
        // Also seed the per-repo DO's local hot index so the batch-merge path reads
        // staged trees from SQLite (microseconds) instead of R2 (~30ms/change).
        const stub = repoDo.get(repoDo.idFromName(project.id)) as unknown as {
          stageTree(workspace: string, value: ArrayBuffer): Promise<void>;
        };
        await stub
          .stageTree(workspaceName, stageResult.data.value.buffer as ArrayBuffer)
          .catch((error) => {
            logger.warn("Failed to seed DO hot index; batch merge will skip this change", {
              workspaceName,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
      // SI-197: a delete of this workspace or project that started while this
      // commit was in flight may have swept the bucket and the hot index before
      // the writes above. Look for its mark now, after all of them; if it is
      // there, take them back. A failed look counts as a delete: the trees only
      // speed up a merge.
      const gone = await stagedTreeOwnerGone(
        c.env.DB,
        project,
        workspaceEntryKey(project.id, workspaceName),
        workspace.createdAt,
      ).catch(() => true);
      if (gone) {
        await c.env.REPO_OBJECTS.delete([stagedTreeKey(project.id, workspaceName), shaKey]).catch(
          (error) => {
            logger.warn("Failed to remove staged trees written during a delete", {
              workspaceName,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        );
        await forgetHotIndexTree(c.env, project.id, workspaceName).catch((error) => {
          logger.warn("Failed to remove a hot-index tree written during a delete", {
            workspaceName,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        logger.info("Took back staged trees written while the workspace was being deleted", {
          workspaceName,
        });
      }
    }
  }
}

/** Who owns an upload: the agent when an agent token is calling, else the user. */
function commitOwner(userId: string | undefined, agentId: string | undefined): string {
  return agentId ? `agent:${agentId}` : `user:${userId}`;
}

async function sha256OfBytes(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Check a whole diff's text before any git work: its sha256 when given, that it
 * parses, the file cap and every path rule. Answers the diffs, or the refusal.
 */
async function readDiffText(
  text: string,
  sha256: string | undefined,
): Promise<FileDiff[] | Response> {
  if (sha256 !== undefined && (await sha256Hex(text)) !== sha256.toLowerCase()) {
    return badRequest(
      "the diff arrived changed in transit: its sha256 does not match the one sent. Send the diff exactly as git printed it, and hash that same text",
    );
  }
  let diffs: FileDiff[];
  try {
    diffs = parseGitDiff(text, MAX_COMMIT_FILES);
  } catch (error) {
    return badRequest(
      `the diff could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (diffs.length > MAX_COMMIT_FILES) {
    return badRequest(`too many files in one commit (max ${MAX_COMMIT_FILES})`);
  }
  const diffProblem = diffPathProblem(diffs);
  if (diffProblem) return badRequest(diffProblem);
  return diffs;
}

/**
 * The words `cloneRepo`, `commitAndPush` and `pushWorkspaceBranch` give when
 * the workspace's remote failed the clone or the push (storage/git-ops.ts): an
 * Artifacts outage or a timeout, never the request.
 */
const REMOTE_GIT_FAILURES = new Set([
  "Git error: Failed to clone repository",
  "Git error: Failed to push to remote",
]);

/**
 * A commit's clone or push that the workspace's repository failed, answered as
 * a 502 with the same plain message (SI-372). A 400 told an agent its request
 * was wrong, so it never retried an outage; this one it can retry as it is.
 */
function remoteGitFailure(c: Context<{ Bindings: Env }>, error: AppError): Response {
  return c.json({ error: error.message, code: "ARTIFACTS_ERROR" }, 502);
}

/**
 * The answer to a failed commit-and-push: a 502 when the remote failed the
 * push (SI-372), and the 400 it always was for the rest, which come from what
 * was sent (a path that could not be written or staged, a file over the limit).
 */
function commitPushFailure(c: Context<{ Bindings: Env }>, error: AppError): Response {
  if (error.code === "EXTERNAL_SERVICE_ERROR" && REMOTE_GIT_FAILURES.has(error.message)) {
    return remoteGitFailure(c, error);
  }
  return badRequest(error.message);
}

/**
 * The rest of a commit that sent a git bundle (SI-138 part 2), once the clone
 * is in hand: land it fast-forward only, push, and answer with what landed.
 */
async function commitBundle(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  input: {
    fs: NodeFS;
    dir: string;
    bundle: ParsedBundle;
    checksum: string;
    ref?: string;
    project: FencedProject;
    workspace: { name: string; remote: string; createdAt: string };
    workspaceName: string;
    workspaceToken: string;
    workspaceBranch: string;
  },
): Promise<Response> {
  const { fs, dir, workspaceName } = input;
  const applied = await applyBundle(
    fs,
    dir,
    {
      bundle: input.bundle,
      checksum: input.checksum,
      branch: input.workspaceBranch,
      ...(input.ref !== undefined ? { ref: input.ref } : {}),
    },
    logger,
  );
  if (!applied.success) {
    logger.warn("Commit bundle refused", { workspaceName, reason: applied.error.message });
    if (applied.error.code === "INVALID_INPUT") return badRequest(applied.error.message);
    // The workspace moved while the bundle was checked: the caller's to retry.
    if (applied.error.statusCode === 409) return appError(applied.error);
    return internalError(applied.error.message);
  }
  const { tip, head, changed } = applied.data;
  const pushed = await pushWorkspaceBranch(
    fs,
    dir,
    input.workspace.remote,
    input.workspaceToken,
    input.workspaceBranch,
    logger,
  );
  if (!pushed.success) {
    logger.error("Failed to push a bundle", pushed.error);
    return commitPushFailure(c, pushed.error);
  }
  await stageCommittedTree(c, logger, input.project, input.workspace, fs, dir, tip);
  const landed = await commitLanded(fs, dir, tip, logger, changed, head);
  logger.info("Bundle committed", { workspaceName, commit: tip, commits: applied.data.commits });
  return ok({
    workspace: workspaceName,
    commit: tip,
    filesChanged: [],
    deleted: [],
    renamed: {},
    patched: [],
    modes: {},
    bundle: applied.data,
    ...(landed.success ? { landed: landed.data } : {}),
  });
}

/** The most a commit-parts request body may hold: one part, JSON-escaped. */
const MAX_PART_BODY_BYTES = MAX_UPLOAD_PART_BYTES * 6 + 64 * 1024;

// POST /workspaces/:workspaceName/commit-parts - Send one part of a large diff
// or a git bundle (SI-138 part 2). Finish with POST /:name/commit and `upload`.
app.post("/:name/commit-parts", async (c) => {
  const logger = createLogger({
    requestId: requestIdOf(c),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });
  const userId = c.get("userId");
  const agentId = c.get("agentId");
  if (!userId && !agentId) return unauthorized("Authentication required");
  const { name: workspaceName } = c.req.param();
  if (!isValidSlug(workspaceName)) return badRequest("invalid workspace name");

  const body = await readJsonWithLimit<{
    projectId?: unknown;
    upload?: unknown;
    kind?: unknown;
    part?: unknown;
    data?: unknown;
    sha256?: unknown;
  }>(c, MAX_PART_BODY_BYTES, logger);
  if (body instanceof Response) return body;
  if (!isValidUuid(body.projectId)) return badRequest("projectId must be a UUID");
  if (body.upload !== undefined && !isUploadId(body.upload)) {
    return badRequest("upload must be the id the first part's answer gave; leave it out to start");
  }
  if (body.kind !== "diff" && body.kind !== "bundle") {
    return badRequest(
      'kind must be "diff" (git diff --binary text) or "bundle" (base64 of a git bundle)',
    );
  }
  if (typeof body.part !== "number") return badRequest("part must be the part's number, from 1");
  if (typeof body.data !== "string") return badRequest("data must be the part's text");
  if (typeof body.sha256 !== "string")
    return badRequest("sha256 must be the sha256 of this part's data");

  const authorized = await authorizeCommit(c, logger, body.projectId, workspaceName);
  if (authorized instanceof Response) return authorized;

  const stored = await putUploadPart(c.env.DB, {
    uploadId: body.upload ?? null,
    owner: commitOwner(userId, agentId),
    projectId: authorized.project.id,
    workspace: workspaceName,
    kind: body.kind,
    part: body.part,
    data: body.data,
    sha256: body.sha256,
    maxTotalBytes:
      body.kind === "bundle" ? Math.ceil((MAX_COMMIT_BYTES * 4) / 3) + 4 : MAX_COMMIT_BYTES,
    now: new Date(),
  });
  if (!stored.success) {
    if (stored.error.code === "NOT_FOUND") {
      return c.json({ error: stored.error.message, code: "NOT_FOUND" }, 404);
    }
    if (stored.error.code === "INVALID_INPUT") return badRequest(stored.error.message);
    logger.error("Failed to store a commit part", stored.error);
    return internalError(stored.error.message);
  }
  return ok(stored.data);
});

/**
 * The rest of a commit that sent a whole `git diff` (SI-138), once the clone
 * is in hand: refuse a stale base, apply the diff to the index, commit, push,
 * and answer with what landed.
 */
async function commitDiff(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  input: {
    fs: NodeFS;
    dir: string;
    diffs: FileDiff[];
    base: string;
    message: string;
    project: FencedProject;
    workspace: { name: string; remote: string; createdAt: string };
    workspaceName: string;
    workspaceToken: string;
    workspaceBranch: string;
  },
): Promise<Response> {
  const { fs, dir, diffs, workspaceName } = input;
  const baseResult = await checkDiffBase(fs, dir, input.base, logger);
  if (!baseResult.success) {
    if (baseResult.error.code === "STALE_BASE") {
      return c.json({ error: baseResult.error.message, code: "STALE_BASE" }, 409);
    }
    if (baseResult.error.code === "INVALID_INPUT") return badRequest(baseResult.error.message);
    return internalError(baseResult.error.message);
  }
  const staged = await stageCommitDiff(fs, dir, diffs, logger);
  if (!staged.success) {
    logger.warn("Commit diff refused", { workspaceName, reason: staged.error.message });
    if (staged.error.code === "INVALID_INPUT") return badRequest(staged.error.message);
    return internalError(staged.error.message);
  }
  const commitResult = await commitAndPush(
    fs,
    dir,
    input.workspace.remote,
    input.workspaceToken,
    {},
    input.message,
    logger,
    undefined,
    input.workspaceBranch,
  );
  if (!commitResult.success) {
    logger.error("Failed to commit and push a diff", commitResult.error);
    return commitPushFailure(c, commitResult.error);
  }
  await stageCommittedTree(c, logger, input.project, input.workspace, fs, dir, commitResult.data);
  const summary = staged.data;
  const landed = await commitLanded(fs, dir, commitResult.data, logger, [
    ...summary.added,
    ...summary.modified,
    ...summary.deleted,
    ...Object.keys(summary.renamed),
    ...Object.values(summary.renamed),
    ...Object.keys(summary.modes),
  ]);
  logger.info("Diff committed", {
    workspaceName,
    commit: commitResult.data,
    files: diffs.length,
  });
  return ok({
    workspace: workspaceName,
    commit: commitResult.data,
    filesChanged: [...summary.added, ...summary.modified],
    deleted: summary.deleted,
    renamed: summary.renamed,
    patched: [],
    modes: summary.modes,
    diff: summary,
    ...(landed.success ? { landed: landed.data } : {}),
  });
}

/**
 * Resolve and authorize a commit's workspace: the workspace by name, its
 * project from the workspace's own parent id, project write and workspace
 * write for the caller, and no lock. Every refusal reads as a missing
 * workspace, so a caller without access learns nothing.
 */
async function authorizeCommit(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  projectId: string,
  workspaceName: string,
) {
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const workspaceResult = await getWorkspace(c.env.STATE, projectId, workspaceName, logger);
  if (!workspaceResult.success) {
    if (workspaceResult.error.code === "NOT_FOUND") {
      return notFound("Workspace", workspaceName);
    }
    // S5 (#130): a corrupt/unreadable entry answers with the SAME 404 as a
    // missing one. A distinct 500 was itself the oracle: authorization needs
    // the workspace's parent id, so a read that fails cannot be authorized at
    // all — every caller reaching here is unauthenticated for this resource,
    // and telling them "exists but broken" versus "does not exist" confirms
    // existence. The failure is not lost, it moves to the log where only
    // operators see it.
    logger.error("Failed to get workspace", workspaceResult.error);
    return notFound("Workspace", workspaceName);
  }
  const workspace = workspaceResult.data;

  // Authorization: resolve the project from the workspace's authoritative parent
  // id (never trust the body's projectId for authz beyond the KV lookup key), and
  // require BOTH project-level write and workspace-level write (creator or admin).
  // Any failure collapses to the same 404 as a missing workspace so an
  // unauthorized caller cannot distinguish "denied" from "does not exist".
  const projectResult = await getProjectById(c.env.STATE, workspace.parent, logger);
  if (!projectResult.success) {
    if (projectResult.error.code === "NOT_FOUND") return notFound("Workspace", workspaceName);
    // Same 404-on-unreadable rule as the workspace read above: this block's own
    // contract is that every failure is indistinguishable from "does not exist".
    logger.error("Failed to resolve project for commit authz", projectResult.error);
    return notFound("Workspace", workspaceName);
  }
  const project = projectResult.data;

  const canWriteProj = await canWriteProject(
    c.env.DB,
    project,
    credentialBindingFrom(c),
    userId,
    agentOwnerId,
  );
  const canWriteWs = await canWriteWorkspace(
    c.env.DB,
    project,
    workspace,
    credentialBindingFrom(c),
    userId,
    agentOwnerId,
  );
  if (!canWriteProj || !canWriteWs) {
    logger.warn("Commit denied — insufficient workspace write access", {
      workspaceName,
      projectId: project.id,
    });
    // A member who can read the project but not change it is told how to get
    // write access (SI-281); they can already see the project and its changes.
    if (!canWriteProj) {
      const readOnly = await readOnlyMemberRefusal(
        c.env.DB,
        project,
        credentialBindingFrom(c),
        userId,
        agentOwnerId,
      );
      if (readOnly) return readOnly;
    }
    return notFound("Workspace", workspaceName);
  }
  const locked = await workspaceLockRefusal(c.env.DB, logger, project, workspaceName);
  if (locked) return locked;
  return { workspace, project };
}

// POST /workspaces/:workspaceName/commit - Commit changes
// Note: Workspaces are still identified by name since they're scoped by project
app.post("/:name/commit", async (c) => {
  const logger = createLogger({
    requestId: requestIdOf(c),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentId = c.get("agentId");
  if (!userId && !agentId) return unauthorized("Authentication required");

  const { name: workspaceName } = c.req.param();

  // S7 (#130): validate identifier shapes BEFORE they are interpolated into
  // KV keys. Workspace names are slugs by construction; project ids are
  // crypto.randomUUID() values — anything else (a ':', a path, an empty
  // string) is a key-injection probe and is rejected outright.
  //
  // Deliberately ahead of the body read: rejecting a malformed name costs
  // nothing, while reading the body — even bounded — spends the request's
  // budget on a caller already known to be probing.
  if (!isValidSlug(workspaceName)) return badRequest("invalid workspace name");

  const body = await readJsonWithLimit<{
    files?: unknown;
    delete?: unknown;
    rename?: unknown;
    patch?: unknown;
    mode?: unknown;
    diff?: unknown;
    base?: unknown;
    sha256?: unknown;
    upload?: unknown;
    parts?: unknown;
    ref?: unknown;
    message?: unknown;
    projectId?: unknown;
  }>(c, MAX_COMMIT_BODY_BYTES, logger);
  if (body instanceof Response) return body;
  // SI-110: `delete` (paths), `rename` (old path → new path), `patch`
  // (path → unified diff) and `mode` (path → "100644" or "100755") sit beside
  // `files` and land in the same commit.
  // `files` stays required unless one of them is given, so an old client's
  // request reads exactly as before.
  if (body.delete !== undefined && !isStringArray(body.delete))
    return badRequest("delete must be an array of string paths");
  if (body.rename !== undefined && !isStringRecord(body.rename))
    return badRequest("rename must be an object of old string paths to new string paths");
  if (body.patch !== undefined && !isStringRecord(body.patch))
    return badRequest("patch must be an object of string paths to unified diffs");
  if (body.mode !== undefined && !isStringRecord(body.mode))
    return badRequest('mode must be an object of string paths to "100644" or "100755"');
  const deletes: string[] = body.delete ?? [];
  const renames: Record<string, string> = body.rename ?? {};
  const patches: Record<string, string> = body.patch ?? {};
  const modes: Record<string, string> = body.mode ?? {};
  const hasEdits =
    deletes.length > 0 ||
    Object.keys(renames).length > 0 ||
    Object.keys(patches).length > 0 ||
    Object.keys(modes).length > 0;
  // SI-138: `diff` is a whole `git diff --binary <base>` output, sent alone.
  const diffGiven = body.diff !== undefined;
  // SI-138 part 2: `upload` finishes an upload sent with commit-parts: a large
  // diff, or a git bundle. The message is checked once the kind is known.
  const uploadGiven = body.upload !== undefined;
  if (body.files === undefined && (hasEdits || diffGiven || uploadGiven)) body.files = {};
  if (!isStringRecord(body.files))
    return badRequest("files must be an object of string paths to string contents");
  const files = body.files;
  if (uploadGiven && body.message === undefined) body.message = "";
  if (typeof body.message !== "string" || (!uploadGiven && !body.message.trim()))
    return badRequest("message is required");
  if (!isValidUuid(body.projectId)) return badRequest("projectId must be a UUID");

  let diffs: FileDiff[] | null = null;
  let diffBase = "";
  let uploadId: string | null = null;
  let uploadParts = 0;
  if (uploadGiven) {
    if (diffGiven || Object.keys(files).length > 0 || hasEdits) {
      return badRequest(
        "send upload alone: put every change in the uploaded diff or bundle rather than also in diff, files, patch, delete, rename or mode",
      );
    }
    if (!isUploadId(body.upload)) {
      return badRequest("upload must be the id the first commit-parts call returned");
    }
    if (typeof body.parts !== "number" || !Number.isInteger(body.parts) || body.parts < 1) {
      return badRequest("parts is required with upload: how many parts were sent");
    }
    if (typeof body.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(body.sha256)) {
      return badRequest(
        "sha256 is required with upload: the sha256 of the whole diff text, or of the bundle file",
      );
    }
    if (
      body.base !== undefined &&
      (typeof body.base !== "string" || !/^[0-9a-fA-F]{7,40}$/.test(body.base))
    ) {
      return badRequest("base must be a commit id (or tree id), 7 to 40 hex digits");
    }
    if (
      body.ref !== undefined &&
      (typeof body.ref !== "string" || !body.ref || body.ref.length > 255)
    ) {
      return badRequest("ref must be the name of one ref in the bundle");
    }
    uploadId = body.upload;
    uploadParts = body.parts;
  }
  if (diffGiven) {
    if (typeof body.diff !== "string" || body.diff.length === 0) {
      return badRequest("diff must be the text of `git diff --binary <base>`");
    }
    if (Object.keys(files).length > 0 || hasEdits) {
      return badRequest(
        "send diff alone: put every change in the diff rather than also in files, patch, delete, rename or mode",
      );
    }
    if (typeof body.base !== "string" || !/^[0-9a-fA-F]{7,40}$/.test(body.base)) {
      return badRequest(
        "base is required with diff: the commit id (or tree id) the diff was made against, 7 to 40 hex digits",
      );
    }
    diffBase = body.base;
    if (
      body.sha256 !== undefined &&
      (typeof body.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(body.sha256))
    ) {
      return badRequest("sha256 must be 64 hex digits, as sha256sum prints it");
    }
    const diffBytes =
      new TextEncoder().encode(body.diff).byteLength +
      new TextEncoder().encode(body.message).byteLength;
    if (diffBytes > MAX_COMMIT_BYTES) {
      return badRequest(
        `commit payload too large (max ${MAX_COMMIT_BYTES} bytes); push over the workspace's git remote instead`,
      );
    }
    const read = await readDiffText(
      body.diff,
      typeof body.sha256 === "string" ? body.sha256 : undefined,
    );
    if (read instanceof Response) return read;
    diffs = read;
  }

  // Bound the payload: the commit clones the repo into a ~128MB isolate, so an
  // unbounded file map is a memory/CPU DoS lever. Deletes, renames, patches
  // and modes count against the same cap: each is one more path to touch.
  const fileCount =
    Object.keys(files).length +
    deletes.length +
    Object.keys(renames).length +
    Object.keys(patches).length +
    Object.keys(modes).length;
  if (fileCount > MAX_COMMIT_FILES) {
    return badRequest(`too many files in one commit (max ${MAX_COMMIT_FILES})`);
  }
  // Every path rule (traversal, `.git`, a path named twice) before any git
  // work, so a malformed request costs no token mint and no clone.
  const pathProblem = commitPathProblem({
    files,
    delete: deletes,
    rename: renames,
    patch: patches,
    mode: modes,
  });
  if (pathProblem) return badRequest(pathProblem);
  // The message and the path keys are part of the payload the isolate holds, so
  // they count against the budget too — 2000 keys of a megabyte each is 2 GB
  // that an aggregate over VALUES alone would not see.
  let totalBytes = new TextEncoder().encode(body.message).byteLength;
  // Check the seed BEFORE iterating. The aggregate guard below only runs once
  // per file, so `{ files: {} }` with an oversized message skipped it entirely
  // and reached the token mint and the clone — the exact work this block exists
  // to avoid, reachable by any authenticated caller.
  if (totalBytes > MAX_COMMIT_BYTES) {
    return badRequest(`commit payload too large (max ${MAX_COMMIT_BYTES} bytes)`);
  }
  for (const [path, contents] of Object.entries(files)) {
    // S7 (#130): traversal-shaped paths were refused above by
    // commitPathProblem, before any git work.
    // UTF-8 bytes, not UTF-16 code units: the cap is advertised in bytes and
    // commitAndPush measures per-file size the same way. `.length` undercounts
    // every multibyte character — a CJK payload is 3 bytes per unit counted as
    // one — so string length would let a commit past three times the limit.
    const fileBytes = new TextEncoder().encode(contents).byteLength;
    // Surface commitAndPush's PER-FILE cap here too. Only the aggregate was
    // checked, so a single 20 MiB file passed this loop, minted a token and
    // cloned the repo, and was refused afterwards — the expensive work this
    // block exists to avoid.
    if (fileBytes > MAX_FILE_BYTES) {
      return badRequest(
        `file ${path} is ${formatFileBytes(fileBytes)}, over the ${formatFileBytes(MAX_FILE_BYTES)} per-file limit for a commit through the API; push it over the workspace's git remote instead, which takes files up to ${formatFileBytes(ARTIFACTS_FILE_LIMIT_BYTES)}`,
      );
    }
    totalBytes += fileBytes + new TextEncoder().encode(path).byteLength;
    if (totalBytes > MAX_COMMIT_BYTES) {
      return badRequest(`commit payload too large (max ${MAX_COMMIT_BYTES} bytes)`);
    }
  }
  for (const path of [
    ...deletes,
    ...Object.keys(renames),
    ...Object.values(renames),
    ...Object.entries(modes).flat(),
  ]) {
    totalBytes += new TextEncoder().encode(path).byteLength;
    if (totalBytes > MAX_COMMIT_BYTES) {
      return badRequest(`commit payload too large (max ${MAX_COMMIT_BYTES} bytes)`);
    }
  }
  // A patch is held in the isolate like a file's contents, so it counts the
  // same way, per file and in the aggregate.
  for (const [path, patchText] of Object.entries(patches)) {
    const patchBytes = new TextEncoder().encode(patchText).byteLength;
    if (patchBytes > MAX_FILE_BYTES) {
      return badRequest(
        `the patch for ${path} is ${formatFileBytes(patchBytes)}, over the ${formatFileBytes(MAX_FILE_BYTES)} per-file limit for a commit through the API`,
      );
    }
    totalBytes += patchBytes + new TextEncoder().encode(path).byteLength;
    if (totalBytes > MAX_COMMIT_BYTES) {
      return badRequest(`commit payload too large (max ${MAX_COMMIT_BYTES} bytes)`);
    }
  }

  // A commit has to change something. Refused here, before any git work, as
  // the MCP tool does, rather than spending a token mint and a clone on an
  // empty commit.
  if (Object.keys(files).length === 0 && !hasEdits && diffs === null && !uploadGiven) {
    return badRequest(
      "give at least one of 'files', 'patch', 'delete', 'rename' or 'mode' with something in it",
    );
  }

  const authorized = await authorizeCommit(c, logger, body.projectId, workspaceName);
  if (authorized instanceof Response) return authorized;
  const { workspace, project } = authorized;

  // SI-138 part 2: join the upload's parts and check them before any git work.
  let bundleInput: { bundle: ParsedBundle; checksum: string } | null = null;
  if (uploadId !== null) {
    const taken = await takeUpload(c.env.DB, {
      owner: commitOwner(userId, agentId),
      projectId: project.id,
      workspace: workspaceName,
      uploadId,
      parts: uploadParts,
      now: new Date(),
    });
    if (!taken.success) {
      if (taken.error.code === "NOT_FOUND") {
        return c.json({ error: taken.error.message, code: "NOT_FOUND" }, 404);
      }
      if (taken.error.code === "INVALID_INPUT") return badRequest(taken.error.message);
      logger.error("Failed to read a commit upload", taken.error);
      return internalError(taken.error.message);
    }
    const expectedSha = (body.sha256 as string).toLowerCase();
    if (taken.data.kind === "diff") {
      if (!body.message.trim()) return badRequest("message is required");
      if (typeof body.base !== "string") {
        return badRequest(
          "base is required with a diff upload: the commit id (or tree id) the diff was made against, 7 to 40 hex digits",
        );
      }
      diffBase = body.base;
      const read = await readDiffText(taken.data.text, expectedSha);
      if (read instanceof Response) return read;
      diffs = read;
    } else {
      let bytes: Uint8Array;
      try {
        bytes = decodeBundleBase64(taken.data.text);
      } catch (error) {
        return badRequest(error instanceof Error ? error.message : String(error));
      }
      if (bytes.byteLength > MAX_COMMIT_BYTES) {
        return badRequest(`the bundle is over the ${MAX_COMMIT_BYTES}-byte limit for one commit`);
      }
      if ((await sha256OfBytes(bytes)) !== expectedSha) {
        return badRequest(
          "the bundle arrived changed in transit: its sha256 does not match the one sent. Hash the bundle file (sha256sum <file>), and send its base64 exactly as split",
        );
      }
      try {
        const bundle = parseBundle(bytes);
        const { checksum } = await scanPack(bundle.pack);
        bundleInput = { bundle, checksum };
      } catch (error) {
        if (isBundleError(error))
          return badRequest(`the bundle could not be read: ${error.message}`);
        throw error;
      }
    }
  }

  // Committing clones then pushes to the workspace fork. Mint a fresh write token.
  const tokenResult = await freshRepoToken(c.env.ARTIFACTS, workspace.remote, "write", logger);
  if (!tokenResult.success) {
    logger.error("Failed to mint workspace token", tokenResult.error);
    return internalError(tokenResult.error.message);
  }
  const workspaceToken = tokenResult.data;

  // A workspace fork copies the project's default branch under the same name, so
  // commits must target that ref ("main" for native repos, master/trunk/… for imports).
  const workspaceBranch = projectDefaultBranch(project);
  // A bundle or a whole diff never reads the working tree (SI-45): a bundle
  // lands as objects and a ref, and a diff is applied to the index, which is
  // written from the head's tree below. Checking every file out would hold
  // each one in the isolate a second time. Files, patches, deletes and
  // renames still work on a checked-out copy.
  const objectsOnly = bundleInput !== null || diffs !== null;
  const cloneResult = await cloneRepo(workspace.remote, workspaceToken, logger, {
    ref: workspaceBranch,
    ...(objectsOnly ? { noCheckout: true } : {}),
  });
  if (!cloneResult.success) {
    logger.error("Failed to clone repo", cloneResult.error);
    return remoteGitFailure(c, cloneResult.error);
  }

  const { fs, dir } = cloneResult.data;
  if (diffs !== null) {
    const indexed = await fromPromise(writeIndexFromTree(fs, dir));
    if (!indexed.success) {
      logger.error("Failed to write the index for a diff", indexed.error);
      return internalError("Failed to read the workspace head");
    }
  }
  // Protected configuration (.stratum/, .github/) is enforced on the change,
  // not the commit: the evaluation flags it from the change's diff and
  // promotion then needs approval or a signed-in person, however the commits
  // landed. A diff commit is held to that exactly as files, patch, delete and
  // rename are, so it needs no check of its own here.
  if (bundleInput !== null) {
    const landed = await commitBundle(c, logger, {
      fs,
      dir,
      ...bundleInput,
      ...(typeof body.ref === "string" ? { ref: body.ref } : {}),
      project,
      workspace,
      workspaceName,
      workspaceToken,
      workspaceBranch,
    });
    if (landed.status === 200 && uploadId !== null) await deleteUpload(c.env.DB, uploadId, logger);
    return landed;
  }
  if (diffs !== null) {
    const landed = await commitDiff(c, logger, {
      fs,
      dir,
      diffs,
      base: diffBase,
      message: body.message,
      project,
      workspace,
      workspaceName,
      workspaceToken,
      workspaceBranch,
    });
    if (landed.status === 200 && uploadId !== null) await deleteUpload(c.env.DB, uploadId, logger);
    return landed;
  }
  // SI-110: resolve patches against the files as the workspace has them, before
  // anything in the clone changes. Each becomes a full-content write.
  const patchResult = await applyCommitPatches(fs, dir, patches, logger);
  if (!patchResult.success) {
    logger.warn("Commit patches refused", { workspaceName, reason: patchResult.error.message });
    return badRequest(patchResult.error.message);
  }
  const writes = { ...files, ...patchResult.data };
  // Stage the deletes and renames next; commitAndPush then commits them
  // together with the writes.
  const editResult = await applyCommitEdits(
    fs,
    dir,
    files,
    { delete: deletes, rename: renames },
    logger,
  );
  if (!editResult.success) {
    logger.warn("Commit edits refused", { workspaceName, reason: editResult.error.message });
    return badRequest(editResult.error.message);
  }
  // Modes last: a rename target exists in the index only once the edits ran.
  const modeResult = await applyCommitModes(fs, dir, writes, modes, logger);
  if (!modeResult.success) {
    logger.warn("Commit modes refused", { workspaceName, reason: modeResult.error.message });
    return badRequest(modeResult.error.message);
  }
  const commitResult = await commitAndPush(
    fs,
    dir,
    workspace.remote,
    workspaceToken,
    writes,
    body.message,
    logger,
    undefined,
    workspaceBranch,
  );
  if (!commitResult.success) {
    logger.error("Failed to commit and push", commitResult.error);
    return commitPushFailure(c, commitResult.error);
  }

  await stageCommittedTree(c, logger, project, workspace, fs, dir, commitResult.data);

  // SI-110: answer with what the commit actually changed, read back from the
  // commit, so a caller can check it against what it meant to send. The
  // commit has landed either way, so a failed read-back only leaves it out.
  const landed = await commitLanded(fs, dir, commitResult.data, logger, [
    ...Object.keys(writes),
    ...Object.values(renames),
    ...Object.keys(modes),
  ]);

  logger.info("Changes committed", {
    workspaceName,
    commit: commitResult.data,
    deleted: deletes.length,
    renamed: Object.keys(renames).length,
    patched: Object.keys(patches).length,
    modes: Object.keys(modes).length,
  });
  return ok({
    workspace: workspaceName,
    commit: commitResult.data,
    filesChanged: Object.keys(files),
    deleted: deletes,
    renamed: renames,
    patched: Object.keys(patches),
    modes,
    ...(landed.success ? { landed: landed.data } : {}),
  });
});

app.post("/:name/merge", (c) => {
  return c.json(
    {
      error:
        "This endpoint is deprecated. Use POST /api/projects/:namespace/:slug/changes instead.",
    },
    410,
  );
});

/**
 * A repository delete that failed only because the repository is already gone
 * (the outcome we wanted). Same test as the nightly sweep and account deletion.
 */
function repositoryAlreadyGone(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not[ _-]?found|404|does not exist|no such/i.test(message);
}

type OpenChangeCheck =
  { kind: "none" } | { kind: "open"; changeId: string } | { kind: "unreadable" };

async function openChangeOn(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  project: ProjectEntry,
  workspaceName: string,
): Promise<OpenChangeCheck> {
  const open = await listOpenChangesForWorkspace(
    c.env.DB,
    logger,
    { id: project.id, displayName: `${project.namespace}/${project.slug}` },
    workspaceName,
    1,
  );
  if (!open.success) return { kind: "unreadable" };
  const first = open.data[0];
  return first ? { kind: "open", changeId: first.id } : { kind: "none" };
}

function openChangeRefusal(workspaceName: string, changeId: string): Response {
  // The code leads the message too: an MCP client passes on only the text.
  return new Response(
    JSON.stringify({
      error: `WORKSPACE_HAS_OPEN_CHANGE: workspace '${workspaceName}' still has an open change (${changeId}). Merge or reject it first, then delete the workspace.`,
      code: "WORKSPACE_HAS_OPEN_CHANGE",
      changeId,
    }),
    { status: 409, headers: { "Content-Type": "application/json" } },
  );
}

function openChangeUnreadable(): Response {
  return new Response(
    JSON.stringify({
      error:
        "WORKSPACE_DELETE_UNAVAILABLE: Stratum could not check the workspace for open changes, so nothing was deleted. Try again in a minute.",
      code: "WORKSPACE_DELETE_UNAVAILABLE",
    }),
    { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "60" } },
  );
}

/**
 * Delete a workspace the caller has already been authorized to write (SI-154).
 *
 * Refused while any change from the workspace is still open (not merged,
 * rejected or reverted): its pull request and evaluations read from the
 * workspace's repository. The order follows the nightly sweep (SI-146): the
 * entry goes first, since a change is opened by reading it, then the check
 * runs again, so a change opened in between puts the entry back. A
 * repository delete that fails for any reason but "already gone" also puts
 * the entry back, so no repository is left without a record to find it by.
 */
async function removeWorkspace(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  project: ProjectEntry,
  workspace: WorkspaceEntry,
): Promise<Response> {
  const workspaceName = workspace.name;
  /**
   * Put the entry back after a delete that stopped partway. Answers with the
   * refusal the caller meant to give, or, when the entry could not be put
   * back, with a 500 that says so: the repository is still there, but the
   * workspace no longer lists until an operator restores its record.
   */
  // This delete's mark in D1 (SI-147), set once it is written.
  let attemptId: string | undefined;
  const restoreThen = async (why: string, refusal: Response): Promise<Response> => {
    const put = await setWorkspace(c.env.STATE, project.id, workspace, logger);
    if (attemptId) await clearWorkspaceDeleting(c.env.DB, attemptId);
    if (put.success) return refusal;
    logger.error("Could not put a workspace entry back after a stopped delete", put.error, {
      workspaceName,
      projectId: project.id,
      remote: workspace.remote,
      why,
    });
    return c.json(
      {
        error: `WORKSPACE_DELETE_INCOMPLETE: the delete of workspace '${workspaceName}' stopped (${why}) and its record could not be put back. Its repository was kept; ask an operator to restore the workspace.`,
        code: "WORKSPACE_DELETE_INCOMPLETE",
      },
      500,
    );
  };

  const before = await openChangeOn(c, logger, project, workspaceName);
  if (before.kind === "unreadable") return openChangeUnreadable();
  if (before.kind === "open") return openChangeRefusal(workspaceName, before.changeId);

  // Marked in D1 before the entry goes (SI-147): a change being opened looks
  // for this mark after writing its row, so it sees this delete even where the
  // entry's removal hasn't reached its location yet.
  try {
    attemptId = await markWorkspaceDeleting(
      c.env.DB,
      workspaceEntryKey(project.id, workspaceName),
      workspace.createdAt,
    );
  } catch (error) {
    logger.error(
      "Could not mark a workspace for deletion",
      error instanceof Error ? error : undefined,
      { workspaceName, projectId: project.id },
    );
    return openChangeUnreadable();
  }

  const removed = await deleteWorkspace(c.env.STATE, project.id, workspaceName, logger);
  if (!removed.success) {
    logger.error("Failed to delete workspace", removed.error);
    await clearWorkspaceDeleting(c.env.DB, attemptId);
    return internalError("Internal error");
  }

  const after = await openChangeOn(c, logger, project, workspaceName);
  if (after.kind !== "none") {
    return after.kind === "open"
      ? restoreThen(
          "a change was opened during the delete",
          openChangeRefusal(workspaceName, after.changeId),
        )
      : restoreThen("the open-change check failed", openChangeUnreadable());
  }

  // Delete the Artifacts fork by its remote-derived repo name (the workspace name
  // is NOT the Artifacts repo id). If the remote isn't a recognizable Artifacts
  // host, skip the delete rather than blindly deleting a bare name.
  const artifactsRepoName = artifactsRepoNameFromRemote(workspace.remote);
  if (artifactsRepoName) {
    try {
      await c.env.ARTIFACTS.delete(artifactsRepoName);
    } catch (error) {
      // A failure can still have deleted the repository (a timeout after the
      // delete went through), so look before putting the entry back: an entry
      // whose repository is gone is not kept.
      if (
        !repositoryAlreadyGone(error) &&
        (await artifactsRepoExists(c.env.ARTIFACTS, artifactsRepoName))
      ) {
        logger.warn(`[workspaces] Failed to delete Artifacts repo "${artifactsRepoName}"`, {
          error: error instanceof Error ? error.message : String(error),
        });
        return restoreThen(
          "the repository could not be deleted",
          new Response(
            JSON.stringify({
              error:
                "WORKSPACE_DELETE_UNAVAILABLE: Stratum could not delete the workspace's repository, so the workspace was kept. Try again in a minute.",
              code: "WORKSPACE_DELETE_UNAVAILABLE",
            }),
            { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "60" } },
          ),
        );
      }
    }
  } else {
    logger.warn("[workspaces] Skipping Artifacts delete — remote is not an Artifacts host", {
      workspaceName,
      remote: workspace.remote,
    });
  }

  // The workspace's staged trees (SI-186). Best-effort: they only speed up a
  // merge, and nothing can merge from a deleted workspace.
  if (c.env.REPO_OBJECTS) {
    await deleteStagedTrees(c.env.REPO_OBJECTS, project.id, workspaceName).catch((error) => {
      logger.warn("Failed to delete a deleted workspace's staged trees", {
        workspaceName,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  await forgetHotIndexTree(c.env, project.id, workspaceName).catch((error) => {
    logger.warn("Failed to delete a deleted workspace's hot-index tree", {
      workspaceName,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  const agentId = c.get("agentId");
  // The delete has happened by now and cannot be taken back, so a failed audit
  // write does not turn it into an error. It is logged with everything the row
  // would hold, and the answer says the row is missing.
  const audited = await recordAudit(c.env.DB, logger, {
    action: "workspace.deleted",
    actorType: agentId !== undefined ? "agent" : "user",
    actorId: agentId ?? c.get("userId") ?? c.get("agentOwnerId"),
    subject: workspaceName,
    project,
    detail: {
      workspace: workspaceName,
      createdAt: workspace.createdAt,
      repositoryDeleted: artifactsRepoName !== null,
      ...(c.get("oauthClientId") !== undefined ? { oauthClientId: c.get("oauthClientId") } : {}),
    },
  });

  if (!audited.success) {
    logger.error("Workspace deleted without its audit row", audited.error, {
      workspaceName,
      projectId: project.id,
      actorType: agentId !== undefined ? "agent" : "user",
      actorId: agentId ?? c.get("userId") ?? c.get("agentOwnerId"),
      createdAt: workspace.createdAt,
    });
  }

  logger.info("Workspace deleted", { workspaceName, projectId: project.id });
  return ok({
    deleted: true,
    workspace: workspaceName,
    ...(audited.success ? {} : { auditRecorded: false }),
  });
}

// DELETE /workspaces/:namespace/:slug/workspaces/:name (SI-154)
//
// The route behind the MCP tool `stratum_delete_workspace`. Same write rule as
// a commit or a push: project write and workspace write (its creator or a
// project admin). Idempotent for a writer of the project: a workspace that is
// already gone answers 200 with `deleted: false`. Anyone else gets the same 404
// for a missing workspace as for one they may not touch.
app.delete("/:namespace/:slug/workspaces/:name", async (c) => {
  const logger = createLogger({
    requestId: requestIdOf(c),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  if (!userId && !agentOwnerId) return unauthorized("Authentication required");

  // The middleware already refuses a read-only credential on a DELETE; repeated
  // because a delete should not rest on one check.
  if (c.get("tokenScope") === "read") {
    return c.json(
      {
        error: "A read-only credential cannot delete a workspace",
        code: "TOKEN_SCOPE_INSUFFICIENT",
      },
      403,
    );
  }

  const { namespace, slug, name: workspaceName } = c.req.param();
  if (!isValidSlug(workspaceName)) return badRequest("invalid workspace name");

  const projectResult = await getProjectByPath(c.env.STATE, namespace, slug, logger);
  if (!projectResult.success) {
    if (projectResult.error.code !== "NOT_FOUND") {
      logger.error("Failed to get project", projectResult.error);
    }
    return notFound("Project", `${namespace}/${slug}`);
  }
  const project = projectResult.data;
  const binding = credentialBindingFrom(c);

  // A 404, as on the commit and remote-credential routes, so the endpoint never
  // confirms that a private project exists.
  if (!(await canWriteProject(c.env.DB, project, binding, userId, agentOwnerId))) {
    return notFound("Project", `${namespace}/${slug}`);
  }

  const workspaceResult = await getWorkspace(c.env.STATE, project.id, workspaceName, logger);
  if (!workspaceResult.success) {
    if (workspaceResult.error.code === "NOT_FOUND") {
      // Already gone. A writer of the project can list its workspaces anyway,
      // so saying so reveals nothing, and a retry after a lost answer succeeds.
      return ok({ deleted: false, alreadyDeleted: true, workspace: workspaceName });
    }
    logger.error("Failed to get workspace", workspaceResult.error);
    return internalError("Internal error");
  }
  const workspace = workspaceResult.data;

  if (!(await canWriteWorkspace(c.env.DB, project, workspace, binding, userId, agentOwnerId))) {
    logger.warn("Delete denied — insufficient workspace write access", {
      workspaceName,
      projectId: project.id,
    });
    return notFound("Workspace", workspaceName);
  }

  if (await isTargetDeleting(c.env, project, logger)) {
    return c.json({ error: "Project is being deleted", code: "TARGET_DELETING" }, 409);
  }

  return removeWorkspace(c, logger, project, workspace);
});

// DELETE /workspaces/:name - Delete a workspace
app.delete("/:name", async (c) => {
  const logger = createLogger({
    requestId: requestIdOf(c),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentId = c.get("agentId");
  const agentOwnerId = c.get("agentOwnerId");
  if (!userId && !agentId) return unauthorized("Authentication required");

  const { name: workspaceName } = c.req.param();

  // S7 (#130): same identifier-shape validation as the commit route, before
  // the values reach a KV key.
  if (!isValidSlug(workspaceName)) return badRequest("invalid workspace name");

  const projectId = c.req.query("projectId");
  if (!projectId) {
    return badRequest("projectId query parameter is required");
  }
  if (!isValidUuid(projectId)) return badRequest("projectId must be a UUID");

  const workspaceResult = await getWorkspace(c.env.STATE, projectId, workspaceName, logger);
  if (!workspaceResult.success) {
    if (workspaceResult.error.code === "NOT_FOUND") {
      return notFound("Workspace", workspaceName);
    }
    // S5 (#130): same 404-on-unreadable rule as the commit route.
    logger.error("Failed to get workspace", workspaceResult.error);
    return notFound("Workspace", workspaceName);
  }
  const workspace = workspaceResult.data;

  // Authorization: same rule as commit — resolve the project from the workspace's
  // authoritative parent id and require project-write AND workspace-write (creator
  // or admin). Failures collapse to a 404 (no leak of existence/ownership).
  const projectResult = await getProjectById(c.env.STATE, workspace.parent, logger);
  if (!projectResult.success) {
    if (projectResult.error.code === "NOT_FOUND") return notFound("Workspace", workspaceName);
    // Same 404-on-unreadable rule as the commit route.
    logger.error("Failed to resolve project for delete authz", projectResult.error);
    return notFound("Workspace", workspaceName);
  }
  const project = projectResult.data;

  const canWriteProj = await canWriteProject(
    c.env.DB,
    project,
    credentialBindingFrom(c),
    userId,
    agentOwnerId,
  );
  const canWriteWs = await canWriteWorkspace(
    c.env.DB,
    project,
    workspace,
    credentialBindingFrom(c),
    userId,
    agentOwnerId,
  );
  if (!canWriteProj || !canWriteWs) {
    logger.warn("Delete denied — insufficient workspace write access", {
      workspaceName,
      projectId: project.id,
    });
    return notFound("Workspace", workspaceName);
  }

  return removeWorkspace(c, logger, project, workspace);
});

export { app as workspacesRouter };
