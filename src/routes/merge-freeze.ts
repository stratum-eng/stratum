/**
 * A project's merge freeze (SI-293):
 *
 *   GET /api/projects/:namespace/:slug/merge-freeze — whether merges are frozen
 *   PUT /api/projects/:namespace/:slug/merge-freeze — freeze or lift (JSON)
 *   POST the same path — the same, for the settings page's form and for
 *        clients that prefer it
 *
 * Body: `{ "frozen": true, "reason": "Cutover to forge mode" }` or
 * `{ "frozen": false }`. `reason` is optional, at most 200 characters.
 *
 * While frozen, every merge into the project is refused with `409 MERGE_FROZEN`
 * (`src/routes/changes.ts`), forced or not, for people and agents alike.
 *
 * Who may do what:
 *
 * - **Reading** is for anyone who can write to the project, agents included,
 *   so an agent whose merge was refused can see why and since when.
 * - **Freezing and lifting** are for project admins (the owner, or an owner or
 *   admin of the org that owns it), through the same check as the mirror and
 *   resync routes, which also applies the org's second-factor policy and IP
 *   allowlist. Agents carry no `userId` and are refused. So is an OAuth grant,
 *   even one acting as an admin, as on the resync route: the freeze is what
 *   holds merges still while a person runs a cutover or a rollback, and an
 *   editor that could lift it could merge in the middle of one. This route is
 *   not mounted in the MCP dispatcher either.
 *
 * Both flips are audited (`project.merge_frozen`, `project.merge_unfrozen`) in
 * the same batch as the write.
 */
import { Hono } from "hono";
import {
  MERGE_FREEZE_REASON_MAX,
  type MergeFreezeView,
  freezeMerges,
  getMergeFreeze,
  normalizeFreezeReason,
  toMergeFreezeView,
  unfreezeMerges,
} from "../storage/merge-freezes";
import { getProjectByPath } from "../storage/state";
import type { Env, ProjectEntry } from "../types";
import {
  canReadProject,
  canWriteProject,
  credentialBindingFrom,
  refuseProjectAccess,
} from "../utils/authz";
import { readFormWithLimit, readJsonWithLimit } from "../utils/request-body";
import { badRequest, internalError, notFound, ok, unauthorized } from "../utils/response";
import { requireAdmin, routeLogger, wantsJson } from "./mirror";

const app = new Hono<{ Bindings: Env }>();

/** Two small fields, even URL-encoded in a script where each character takes nine bytes. */
const MAX_MERGE_FREEZE_BODY_BYTES = 8192;

/**
 * Outcomes the settings page knows how to describe. A form round trip carries
 * one of these codes and nothing else, never the reason itself.
 */
export const MERGE_FREEZE_NOTICES = {
  frozen: "Merges are frozen. Nothing merges into this project until the freeze is lifted.",
  lifted: "The freeze is lifted. Changes can merge again.",
  "too-long": `The reason can be at most ${MERGE_FREEZE_REASON_MAX} characters. Nothing was changed.`,
  failed: "The freeze could not be changed just now. Nothing was changed; try again.",
  changed:
    "Someone froze merges again while you were lifting the freeze. The newer freeze stands; lift it again if you mean to.",
} as const;

export type MergeFreezeNoticeCode = keyof typeof MERGE_FREEZE_NOTICES;

/** The settings-page sentence for a notice code from the query string, if it is one. */
export function mergeFreezeNotice(code: string | undefined): string | undefined {
  return code !== undefined && Object.hasOwn(MERGE_FREEZE_NOTICES, code)
    ? MERGE_FREEZE_NOTICES[code as MergeFreezeNoticeCode]
    : undefined;
}

function settingsUrl(project: ProjectEntry, code: MergeFreezeNoticeCode): string {
  return `/${project.namespace}/${project.slug}/settings?merges=${code}#merge-freeze`;
}

app.get("/:namespace/:slug/merge-freeze", async (c) => {
  const logger = routeLogger(c);
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  if (!userId && !agentOwnerId) {
    return unauthorized("Only authenticated users and agents can read a merge freeze");
  }
  const namespace = c.req.param("namespace");
  const slug = c.req.param("slug");
  const projectResult = await getProjectByPath(c.env.STATE, namespace, slug, logger);
  if (!projectResult.success) {
    if (projectResult.error.code === "NOT_FOUND") {
      return notFound("Project", `${namespace}/${slug}`);
    }
    return internalError(projectResult.error.message);
  }
  const project = projectResult.data;
  const binding = credentialBindingFrom(c);
  if (!(await canWriteProject(c.env.DB, project, binding, userId, agentOwnerId))) {
    // A reader learns they lack write access (they can see the project
    // anyway); anyone else gets the same 404 as a missing project.
    const hidden = () => notFound("Project", `${project.namespace}/${project.slug}`);
    return (await canReadProject(c.env.DB, project, binding, userId, agentOwnerId))
      ? refuseProjectAccess(binding, project, hidden)
      : hidden();
  }
  const freeze = await getMergeFreeze(c.env.DB, logger, project.id);
  if (!freeze.success) return internalError("Failed to read the merge freeze");
  return ok(await toMergeFreezeView(c.env.DB, logger, freeze.data));
});

app.on(["PUT", "POST"], "/:namespace/:slug/merge-freeze", async (c) => {
  const logger = routeLogger(c);

  // Before the project is looked up, as on the resync route: see the header.
  if (c.get("oauthGrantId") !== undefined) {
    logger.warn("Merge freeze change refused: OAuth grant", { userId: c.get("userId") });
    return c.json(
      {
        error:
          "Freezing or lifting merges needs a signed-in session or a personal API token; an OAuth grant cannot do it",
        code: "ADMIN_REQUIRES_DIRECT_CREDENTIAL",
      },
      403,
    );
  }

  const access = await requireAdmin(c, logger, "freeze or lift merges");
  if ("response" in access) return access.response;
  const { project, userId } = access;
  const json = wantsJson(c);

  let frozen: boolean;
  let reasonInput: unknown;
  if (json) {
    const parsed = await readJsonWithLimit<unknown>(c, MAX_MERGE_FREEZE_BODY_BYTES, logger).catch(
      () => null,
    );
    if (parsed instanceof Response) return parsed;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return badRequest('Send a JSON object: { "frozen": true | false, "reason"?: string }');
    }
    const body = parsed as { frozen?: unknown; reason?: unknown };
    if (typeof body.frozen !== "boolean") return badRequest("frozen must be true or false");
    frozen = body.frozen;
    reasonInput = body.reason;
  } else {
    const form = await readFormWithLimit(c, MAX_MERGE_FREEZE_BODY_BYTES, logger);
    if (form instanceof Response) return form;
    // The settings page sends one of two buttons' values; anything else is not
    // a request this route understands, and freezing is not a safe guess.
    const value = form.get("frozen");
    if (value !== "true" && value !== "false") return badRequest("frozen must be true or false");
    frozen = value === "true";
    reasonInput = form.get("reason") ?? undefined;
  }

  const back = (code: MergeFreezeNoticeCode) => c.redirect(settingsUrl(project, code), 302);

  let reason: string | null = null;
  if (frozen && reasonInput !== undefined && reasonInput !== null) {
    if (typeof reasonInput !== "string") return badRequest("reason must be a string");
    reason = normalizeFreezeReason(reasonInput);
    if (reason !== null && reason.length > MERGE_FREEZE_REASON_MAX) {
      return json
        ? badRequest(`reason must be at most ${MERGE_FREEZE_REASON_MAX} characters`)
        : back("too-long");
    }
  } else if (!frozen && reasonInput !== undefined && reasonInput !== null && reasonInput !== "") {
    // A reason belongs to a freeze. Ignoring one sent with a lift would let a
    // client believe it was recorded.
    if (json) return badRequest("reason is only accepted with frozen: true");
  }

  const current = await getMergeFreeze(c.env.DB, logger, project.id);
  if (!current.success)
    return json ? internalError("Failed to read the merge freeze") : back("failed");

  if (frozen) {
    const saved = await freezeMerges(c.env.DB, logger, {
      project,
      reason,
      userId,
      wasFrozen: current.data !== null,
    });
    if (!saved.success) return json ? internalError("Failed to freeze merges") : back("failed");
    logger.info("Merges frozen", { projectId: project.id, wasFrozen: current.data !== null });
    if (!json) return back("frozen");
    return ok(await toMergeFreezeView(c.env.DB, logger, saved.data));
  }

  const lifted = await unfreezeMerges(c.env.DB, logger, {
    project,
    userId,
    current: current.data,
  });
  if (!lifted.success)
    return json ? internalError("Failed to lift the merge freeze") : back("failed");
  if (lifted.data === "changed") {
    // Someone froze merges again after this request read the freeze: that
    // newer freeze stands. Say so rather than report a lift that didn't happen.
    if (!json) return back("changed");
    return c.json(
      {
        error:
          "The freeze changed while it was being lifted. Read it again, then lift it if you still mean to.",
        code: "MERGE_FREEZE_CHANGED",
      },
      409,
    );
  }
  if (current.data !== null) logger.info("Merge freeze lifted", { projectId: project.id });
  if (!json) return back("lifted");
  const view: MergeFreezeView = await toMergeFreezeView(c.env.DB, logger, null);
  return ok(view);
});

export { app as mergeFreezeRouter };
