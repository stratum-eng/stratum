import { type Context, Hono } from "hono";
import { recordAudit } from "../storage/audit";
import { readOrgUsage } from "../storage/org-usage";
import {
  addOrgMember,
  createOrg,
  getOrgBySlug,
  getOrgMemberRole,
  isOrgMember,
  listOrgsForUser,
  type Org,
  removeOrgMember,
  setOrgMemberRole,
} from "../storage/orgs";
import { usernameNamespaceTaken } from "../storage/project-namespace";
import {
  addOrgTeamMember,
  createTeam,
  deleteTeam,
  getTeam,
  listTeams,
  removeTeamMember,
} from "../storage/teams";
import { getUser, getUserByUsername } from "../storage/users";
import type { Env } from "../types";
import { type CreateOrgFormError, createOrgPage } from "../ui/pages/settings";
import { AppError } from "../utils/errors";
import { createLogger, type Logger } from "../utils/logger";
import { readFormWithLimit, readJsonWithLimit } from "../utils/request-body";
import { badRequest, created, notFound, ok } from "../utils/response";
import { isValidUsername } from "../utils/username-validation";
import { isValidSlug } from "../utils/validation";
import { holdsOrgAdmin, orgStanding, refuseOrgNonAdmin } from "./org-admin-access";

const app = new Hono<{ Bindings: Env }>();

// Org/team management bodies are a handful of short strings.
const MAX_ORG_BODY_BYTES = 1024 * 1024;
const MAX_ORG_MEMBER_BODY_BYTES = 1024 * 1024;
const MAX_TEAM_BODY_BYTES = 1024 * 1024;
const MAX_TEAM_MEMBER_BODY_BYTES = 1024 * 1024;

/** The create-organization form (SI-269) posts a slug and a display name. */
const MAX_ORG_FORM_BODY_BYTES = 8 * 1024;

/** Why `createOrgForUser` did not create the organization. */
export type CreateOrgRefusal =
  | "name_required"
  | "invalid_slug"
  | "user_namespace"
  | "slug_taken"
  | "create_failed"
  | "member_failed";

export type CreateOrgOutcome = { ok: true; org: Org } | { ok: false; reason: CreateOrgRefusal };

/**
 * Create an organization owned by `userId`, who becomes its first admin, and
 * audit it. The one path for `POST /api/orgs` and the Settings form (SI-269),
 * so the slug rules, the namespace checks and the audit row cannot drift
 * apart. Who may call it, and how the answer is said, is the caller's.
 */
export async function createOrgForUser(
  env: Pick<Env, "DB" | "STATE">,
  logger: Logger,
  userId: string,
  input: { name?: unknown; slug?: unknown },
): Promise<CreateOrgOutcome> {
  const { name, slug } = input;
  if (typeof name !== "string" || !name.trim()) return { ok: false, reason: "name_required" };
  if (!isValidSlug(slug)) return { ok: false, reason: "invalid_slug" };

  // Org projects live under the @slug namespace; a slug that matches an
  // existing username would collide with that user's namespace.
  const existingUser = await getUserByUsername(env.DB, slug, logger);
  if (existingUser.success) return { ok: false, reason: "user_namespace" };
  // The same `@name` space can still hold another account's projects or a live
  // claim after that account moved off the name; an org landing there would
  // own a namespace full of someone else's work.
  const namespaceTaken = await usernameNamespaceTaken(env, slug, logger);
  if (!namespaceTaken.success) {
    logger.error("Could not check the org slug's namespace", namespaceTaken.error);
    return { ok: false, reason: "create_failed" };
  }
  if (namespaceTaken.data) return { ok: false, reason: "slug_taken" };

  const orgResult = await createOrg(env.DB, logger, userId, name, slug);
  if (!orgResult.success) {
    // 409 from createOrg: a user took the name between the checks above and
    // the INSERT. A UNIQUE failure: another org did.
    const lost =
      (orgResult.error instanceof AppError && orgResult.error.statusCode === 409) ||
      /UNIQUE|constraint/i.test(orgResult.error.message);
    if (lost) return { ok: false, reason: "slug_taken" };
    logger.error("Failed to create org", orgResult.error, { name, slug });
    return { ok: false, reason: "create_failed" };
  }
  const org = orgResult.data;

  const memberResult = await addOrgMember(env.DB, logger, org.id, userId, "admin");
  if (!memberResult.success) {
    logger.error("Failed to add org member", memberResult.error, { orgId: org.id, userId });
    return { ok: false, reason: "member_failed" };
  }

  await recordAudit(env.DB, logger, {
    action: "org.created",
    actorType: "user",
    actorId: userId,
    subject: org.id,
    orgId: org.id,
    detail: { slug: org.slug, name: org.name },
  });

  logger.info("Org created successfully", { orgId: org.id, slug: org.slug });
  return { ok: true, org };
}

/** The API's answer for each refusal, unchanged from before SI-269. */
const API_REFUSALS: Record<CreateOrgRefusal, { status: 400 | 500; error: string }> = {
  name_required: { status: 400, error: "name is required" },
  invalid_slug: { status: 400, error: "slug must be a 1-64 char alphanumeric slug" },
  user_namespace: { status: 400, error: "slug is already taken by a user namespace" },
  slug_taken: { status: 400, error: "slug is already taken" },
  create_failed: { status: 500, error: "Failed to create organization" },
  member_failed: { status: 500, error: "Failed to add organization member" },
};

/** The Settings form's answer for each refusal, in words for a person. */
const FORM_REFUSALS: Record<CreateOrgRefusal, CreateOrgFormError> = {
  name_required: { field: "name", message: "Enter a display name." },
  invalid_slug: {
    field: "slug",
    message: "Use 1 to 64 letters, numbers, hyphens or underscores, with no spaces.",
  },
  user_namespace: {
    field: "slug",
    message: "That slug is someone's username, so it can't be an organization. Choose another.",
  },
  slug_taken: { field: "slug", message: "That slug is already taken. Choose another." },
  create_failed: { message: "The organization could not be created. Try again." },
  member_failed: {
    message:
      "The organization was created, but adding you as its admin failed. Ask your Stratum administrator to add you.",
  },
};

/** A form post from a page, as opposed to the API's JSON body. */
function isFormPost(c: Context<{ Bindings: Env }>): boolean {
  const type = (c.req.header("Content-Type") ?? "").toLowerCase();
  return (
    type.startsWith("application/x-www-form-urlencoded") || type.startsWith("multipart/form-data")
  );
}

/**
 * The Settings page's "Create an organization" form (SI-269): the same
 * creation as the API, for a person signed in with a browser session. An API
 * token, agent token or OAuth grant is refused here; those callers send JSON.
 * The global `csrfMiddleware` has already checked Origin on this session POST.
 * Success goes to the new org's members page, where inviting people is the
 * next step. A refusal re-renders the form with the reason under the field and
 * what was typed kept.
 */
async function createOrgFromForm(c: Context<{ Bindings: Env }>): Promise<Response> {
  const userId = c.get("userId");
  const logger = createLogger({ path: c.req.path, method: c.req.method, userId });
  // A token of any kind (API, agent, OAuth grant) is refused before anything
  // else, with or without a user behind it: this form is a person's.
  if (c.get("authVia") === "token") {
    logger.warn("Org creation form rejected - not a session caller", {});
    return c.json(
      {
        error:
          "Creating an organization from this form needs a signed-in browser session. With a token, send JSON to POST /api/orgs.",
      },
      403,
    );
  }
  if (!userId || c.get("authVia") !== "session") return c.json({ error: "Unauthorized" }, 401);

  const form = await readFormWithLimit(c, MAX_ORG_FORM_BODY_BYTES, logger);
  if (form instanceof Response) return form;
  const values = {
    name: (form.get("name") ?? "").trim(),
    slug: (form.get("slug") ?? "").trim(),
  };

  const outcome = await createOrgForUser(c.env, logger, userId, values);
  if (outcome.ok) {
    // Built from the stored slug, which passed `isValidSlug` ([\w-] only), so
    // it cannot point anywhere but this org's own page.
    return c.redirect(`/orgs/${encodeURIComponent(outcome.org.slug)}/members`, 303);
  }

  const user = await getUser(c.env.DB, userId, logger);
  if (!user.success) {
    logger.error("Could not load the user to re-render the org form", user.error);
    return c.json({ error: "Failed to create organization" }, 500);
  }
  const error = FORM_REFUSALS[outcome.reason];
  return c.html(
    createOrgPage({
      user: {
        id: user.data.id,
        email: user.data.email,
        username: user.data.username,
        ...(user.data.displayName ? { displayName: user.data.displayName } : {}),
      },
      values,
      error,
    }),
    API_REFUSALS[outcome.reason].status,
  );
}

app.post("/", async (c) => {
  if (isFormPost(c)) return createOrgFromForm(c);

  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const logger = createLogger({
    path: c.req.path,
    userId,
  });

  const body = await readJsonWithLimit<{ name?: unknown; slug?: unknown }>(
    c,
    MAX_ORG_BODY_BYTES,
    logger,
    { requireObject: true },
  );
  if (body instanceof Response) return body;

  const outcome = await createOrgForUser(c.env, logger, userId, body);
  if (!outcome.ok) {
    const refusal = API_REFUSALS[outcome.reason];
    return refusal.status === 400
      ? badRequest(refusal.error)
      : c.json({ error: refusal.error }, 500);
  }
  return created({ org: outcome.org });
});

app.get("/", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const logger = createLogger({
    path: c.req.path,
    userId,
  });

  const result = await listOrgsForUser(c.env.DB, logger, userId);
  if (!result.success) {
    logger.error("Failed to list orgs", result.error, { userId });
    return c.json({ error: "Failed to list organizations" }, 500);
  }

  logger.debug("Orgs listed", { count: result.data.length });
  // This path has no org in it, so the IP allowlist middleware does not guard
  // it: a member outside an org's networks must not read those networks here.
  const orgs = result.data.map(({ ipAllowlist: _ipAllowlist, ...org }) => org);
  return ok({ orgs });
});

app.get("/:slug", async (c) => {
  const { slug } = c.req.param();
  const logger = createLogger({
    path: c.req.path,
    slug,
  });

  const result = await getOrgBySlug(c.env.DB, logger, slug);
  if (!result.success) {
    logger.warn("Org not found", { slug });
    return notFound("Org", slug);
  }
  const org = result.data;

  // Org records are visible to members only — a non-member (or anonymous
  // caller) gets the same 404 as a missing org, so org existence and the owner
  // id aren't disclosed cross-tenant.
  const callerId = c.get("userId") ?? c.get("agentOwnerId");
  const memberResult = callerId
    ? await isOrgMember(c.env.DB, logger, org.id, callerId)
    : { success: true as const, data: false };
  if (!memberResult.success || !memberResult.data) {
    // Fail closed on either a genuine non-member or a membership-lookup error
    // (the error itself is logged inside isOrgMember).
    logger.debug("Org read denied (non-member or lookup failure)", { slug, orgId: org.id });
    return notFound("Org", slug);
  }

  // The IP allowlist is the org's security configuration: admins manage it,
  // and a plain member has no use for the list of networks it trusts. The
  // list route strips it for everyone for the same reason.
  const adminResult = await holdsOrgAdmin(c.env.DB, logger, org, callerId as string);
  if (!adminResult.success || !adminResult.data) {
    const { ipAllowlist: _ipAllowlist, ...memberView } = org;
    logger.debug("Org retrieved (member view)", { slug, orgId: org.id });
    return ok({ org: memberView });
  }

  logger.debug("Org retrieved", { slug, orgId: org.id });
  return ok({ org });
});

app.post("/:slug/members", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const { slug } = c.req.param();
  const logger = createLogger({
    path: c.req.path,
    userId,
    slug,
  });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) {
    logger.warn("Org not found for member addition", { slug });
    return notFound("Org", slug);
  }
  const org = orgResult.data;

  // Members who aren't admins get 403; anyone else the missing-org 404.
  const standing = await orgStanding(c.env.DB, logger, org, userId);
  if (standing !== "admin") {
    logger.warn("User not authorized to add org member", { orgId: org.id, userId });
    return refuseOrgNonAdmin(standing, slug);
  }

  const body = await readJsonWithLimit<{ userId?: unknown; username?: unknown; role?: unknown }>(
    c,
    MAX_ORG_MEMBER_BODY_BYTES,
    logger,
    { requireObject: true },
  );
  if (body instanceof Response) return body;
  const byId = body.userId !== undefined;
  const byName = body.username !== undefined;
  if (byId === byName) {
    return badRequest("Give exactly one of userId or username");
  }
  let target: string;
  let username: string | undefined;
  if (byId) {
    if (typeof body.userId !== "string" || !body.userId.trim()) {
      return badRequest("userId must be a non-empty string");
    }
    target = body.userId;
  } else {
    const found = await userByUsername(c, logger, body.username);
    if (found instanceof Response) return found;
    target = found.id;
    username = found.username;
  }

  const role = body.role === "admin" ? "admin" : "member";

  // addOrgMember is an upsert, so the same request is an add, a role change,
  // or a no-op depending on the prior row; the audit says which (#255).
  const priorRole = await getOrgMemberRole(c.env.DB, logger, org.id, target);

  // Demoting an existing admin goes through the same guard as PATCH, so this
  // route can't leave the org with no admin either (SI-247).
  if (priorRole.success && priorRole.data === "admin" && role === "member") {
    return changeRole(c, logger, { orgId: org.id, actorId: userId, target, role });
  }

  const addResult = await addOrgMember(c.env.DB, logger, org.id, target, role);
  if (!addResult.success) {
    logger.error("Failed to add org member", addResult.error, {
      orgId: org.id,
      userId: target,
    });
    return c.json({ error: "Failed to add organization member" }, 500);
  }

  const previousRole = priorRole.success ? priorRole.data : "unknown";
  if (previousRole !== role) {
    await recordAudit(c.env.DB, logger, {
      action: previousRole === null ? "org.member.added" : "org.member.role_changed",
      actorType: "user",
      actorId: userId,
      subject: org.id,
      orgId: org.id,
      detail:
        previousRole === null ? { userId: target, role } : { userId: target, role, previousRole },
    });
  }

  logger.info("Org member added", { orgId: org.id, userId: target, role });
  return ok({
    added: true,
    orgId: org.id,
    userId: target,
    ...(username !== undefined ? { username } : {}),
    role,
  });
});

/** Said when no account has the username asked for (SI-240). */
export const NO_SUCH_USERNAME_MESSAGE = "No Stratum account with that username";

/**
 * A username as people write it, `@sam` or `sam`, in the form usernames are
 * stored in: no leading `@`, trimmed, lowercase. Null when it can't be a
 * username at all.
 */
export function normalizeUsernameInput(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/^@/, "").toLowerCase();
  return isValidUsername(name) ? name : null;
}

/**
 * Resolve a username to its account (SI-240), or the response to send: 400
 * for something that can't be a username, 404 for one no account has. The
 * lookup is by username only, so the answer says nothing about any email.
 */
async function userByUsername(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  value: unknown,
): Promise<{ id: string; username: string } | Response> {
  const name = normalizeUsernameInput(value);
  if (name === null) return badRequest("username must be a Stratum username, like @sam");
  const found = await getUserByUsername(c.env.DB, name, logger);
  if (!found.success) {
    return c.json({ error: NO_SUCH_USERNAME_MESSAGE, code: "USER_NOT_FOUND" }, 404);
  }
  return { id: found.data.id, username: found.data.username };
}

/** Said when a change would leave the org with no admin. */
export const LAST_ADMIN_MESSAGE =
  "An organization needs at least one admin. Make someone else an admin first.";

/** Said when another admin tries to make the org's owner a member. */
export const OWNER_DEMOTION_MESSAGE = "Only the organization's owner can change their own role.";

/** Said when a team add names someone who is not in the team's org. */
export const NOT_ORG_MEMBER_MESSAGE =
  "Only members of the organization can join its teams. Add them to the organization first.";

/** Said when someone tries to remove the org's owner from it. */
export const OWNER_REMOVAL_MESSAGE = "The organization's owner cannot be removed.";

/**
 * Change a member's role through the last-admin guard, audit a real change,
 * and answer: 200 with the role, 404 for someone not in the org, 409 for the
 * org's last admin, and 409 when another admin tries to make the owner a
 * member.
 */
async function changeRole(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  input: { orgId: string; actorId: string; target: string; role: "member" | "admin" },
): Promise<Response> {
  let outcome: Awaited<ReturnType<typeof setOrgMemberRole>>;
  try {
    outcome = await setOrgMemberRole(
      c.env.DB,
      input.orgId,
      input.target,
      input.role,
      input.actorId,
    );
  } catch (error) {
    logger.error(
      "Failed to change an org member's role",
      error instanceof Error ? error : undefined,
      {
        orgId: input.orgId,
        userId: input.target,
      },
    );
    return c.json({ error: "Failed to change the member's role" }, 500);
  }
  if (outcome === "not_member") return notFound("Member", input.target);
  if (outcome === "last_admin") {
    return c.json({ error: LAST_ADMIN_MESSAGE, code: "LAST_ORG_ADMIN" }, 409);
  }
  if (outcome === "owner") {
    return c.json({ error: OWNER_DEMOTION_MESSAGE, code: "OWNER_CANNOT_BE_DEMOTED" }, 409);
  }
  if (outcome === "changed") {
    await recordAudit(c.env.DB, logger, {
      action: "org.member.role_changed",
      actorType: "user",
      actorId: input.actorId,
      subject: input.orgId,
      orgId: input.orgId,
      detail: {
        userId: input.target,
        role: input.role,
        previousRole: input.role === "admin" ? "member" : "admin",
      },
    });
  }
  return ok({
    orgId: input.orgId,
    userId: input.target,
    role: input.role,
    changed: outcome === "changed",
  });
}

app.patch("/:slug/members/:uid", async (c) => {
  const userId = c.get("userId");
  // Who runs an org is the admin's own call, not an agent's.
  if (!userId || c.get("agentOwnerId") !== undefined) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const { slug, uid } = c.req.param();
  const logger = createLogger({ path: c.req.path, userId, slug, targetUserId: uid });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) return notFound("Org", slug);
  const org = orgResult.data;

  // Members who aren't admins get 403; anyone else the missing-org 404.
  const standing = await orgStanding(c.env.DB, logger, org, userId);
  if (standing !== "admin") {
    logger.warn("User not authorized to change an org member's role", { orgId: org.id });
    return refuseOrgNonAdmin(standing, slug);
  }

  const body = await readJsonWithLimit<{ role?: unknown }>(c, MAX_ORG_MEMBER_BODY_BYTES, logger, {
    requireObject: true,
  });
  if (body instanceof Response) return body;
  if (body.role !== "member" && body.role !== "admin") {
    return badRequest('role must be "member" or "admin"');
  }
  return changeRole(c, logger, { orgId: org.id, actorId: userId, target: uid, role: body.role });
});

app.delete("/:slug/members/:uid", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const { slug, uid } = c.req.param();
  const logger = createLogger({
    path: c.req.path,
    userId,
    slug,
    targetUserId: uid,
  });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) {
    logger.warn("Org not found for member removal", { slug });
    return notFound("Org", slug);
  }
  return removeMember(c, logger, { org: orgResult.data, actorId: userId, target: uid });
});

// Remove a member by username, `sam` or `@sam` (SI-240). The caller has to be
// in the org before the name is looked up, so a stranger learns nothing here.
app.delete("/:slug/members/by-username/:username", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const { slug, username } = c.req.param();
  const logger = createLogger({ path: c.req.path, userId, slug });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) return notFound("Org", slug);
  const org = orgResult.data;

  const memberResult = await isOrgMember(c.env.DB, logger, org.id, userId);
  if (!memberResult.success || !memberResult.data) return notFound("Org", slug);

  const found = await userByUsername(c, logger, username);
  if (found instanceof Response) return found;
  return removeMember(c, logger, { org, actorId: userId, target: found.id });
});

/**
 * Remove `target` from the org: the caller themselves (leaving), or anyone
 * when the caller is an org admin. Audited when it removed someone. The
 * invites `target` sent for this org and that are still unused are withdrawn
 * with the removal, each audited in the same batch (SI-274), and their places
 * on the org's teams go with it, and so do their API tokens bound to the org
 * (SI-428), whose ids the removal's audit entry lists. The owner is never removed (409
 * OWNER_CANNOT_LEAVE for themselves, OWNER_CANNOT_BE_REMOVED for anyone
 * else), and neither is the org's last admin (409 LAST_ORG_ADMIN).
 */
async function removeMember(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
  input: { org: Org; actorId: string; target: string },
): Promise<Response> {
  const { org, actorId: userId, target: uid } = input;

  // A member may always remove THEMSELVES. Membership is granted by the org
  // without the member's consent, so leaving must never depend on the org —
  // including on its second-factor policy (#256), which this route is exempt
  // from for exactly this case. The owner cannot leave: ownership lives on the
  // org row and would outlive the membership.
  const isSelf = uid === userId;
  if (isSelf && org.ownerId === userId) {
    return c.json(
      { error: "The org owner cannot leave the organization", code: "OWNER_CANNOT_LEAVE" },
      409,
    );
  }
  if (isSelf) {
    // A non-member "leaving" must not get a success, and must not learn the
    // org exists: answered like every other non-member org request (404). A
    // lookup failure fails closed the same way.
    const memberResult = await isOrgMember(c.env.DB, logger, org.id, userId);
    if (!memberResult.success || !memberResult.data) {
      logger.debug("Self-removal by a non-member", { orgId: org.id });
      return notFound("Org", org.slug);
    }
  } else {
    // Members who aren't admins get 403; anyone else the missing-org 404.
    const standing = await orgStanding(c.env.DB, logger, org, userId);
    if (standing !== "admin") {
      logger.warn("User not authorized to remove org member", { orgId: org.id, userId });
      return refuseOrgNonAdmin(standing, org.slug);
    }
    // Checked after the admin check, so only an admin learns the answer.
    if (uid === org.ownerId) {
      return c.json({ error: OWNER_REMOVAL_MESSAGE, code: "OWNER_CANNOT_BE_REMOVED" }, 409);
    }
  }

  const priorRole = await getOrgMemberRole(c.env.DB, logger, org.id, uid);
  // The invites they sent for this org are withdrawn in the same batch as the
  // removal, each with its audit row, like an admin's own withdrawal (SI-274).
  const removeResult = await removeOrgMember(c.env.DB, logger, org.id, uid, {
    actorType: "user",
    actorId: userId,
    detail: { via: "member_removed", invitedBy: uid },
  });
  if (!removeResult.success) {
    logger.error("Failed to remove org member", removeResult.error, { orgId: org.id, userId: uid });
    return c.json({ error: "Failed to remove organization member" }, 500);
  }
  const { outcome } = removeResult.data;
  if (outcome === "owner") {
    return c.json({ error: OWNER_REMOVAL_MESSAGE, code: "OWNER_CANNOT_BE_REMOVED" }, 409);
  }
  if (outcome === "last_admin") {
    return c.json({ error: LAST_ADMIN_MESSAGE, code: "LAST_ORG_ADMIN" }, 409);
  }

  const { revokedTokenIds } = removeResult.data;
  if (outcome === "removed") {
    // The entry names the org-bound tokens the removal revoked (SI-428).
    await recordAudit(c.env.DB, logger, {
      action: "org.member.removed",
      actorType: "user",
      actorId: userId,
      subject: org.id,
      orgId: org.id,
      detail: {
        userId: uid,
        previousRole: priorRole.success ? priorRole.data : "unknown",
        revokedTokenIds,
      },
    });
  } else {
    // A DELETE for someone who was not a member removed no one, so it has no
    // removal entry. Tokens they still held bound to the org (from before
    // removals revoked them) were revoked all the same: each gets its own
    // token entry.
    for (const tokenId of revokedTokenIds) {
      await recordAudit(c.env.DB, logger, {
        action: "token.revoked",
        actorType: "user",
        actorId: userId,
        subject: tokenId,
        orgId: org.id,
        detail: { userId: uid, via: "org_member_removed" },
      });
    }
  }

  logger.info("Org member removed", {
    orgId: org.id,
    userId: uid,
    outcome,
    withdrawnInvites: removeResult.data.withdrawnInvites.length,
    revokedTokens: revokedTokenIds.length,
  });
  return ok({ removed: true, orgId: org.id, userId: uid });
}

app.post("/:slug/teams", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const { slug } = c.req.param();
  const logger = createLogger({
    path: c.req.path,
    userId,
    slug,
  });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) {
    logger.warn("Org not found for team creation", { slug });
    return notFound("Org", slug);
  }
  const org = orgResult.data;

  // Members who aren't admins get 403; anyone else the missing-org 404.
  const standing = await orgStanding(c.env.DB, logger, org, userId);
  if (standing !== "admin") {
    logger.warn("User not authorized to create team", { orgId: org.id, userId });
    return refuseOrgNonAdmin(standing, slug);
  }

  const body = await readJsonWithLimit<{
    name?: unknown;
    slug?: unknown;
    permissions?: unknown;
  }>(c, MAX_TEAM_BODY_BYTES, logger, { requireObject: true });
  if (body instanceof Response) return body;
  if (typeof body.name !== "string" || !body.name.trim()) {
    return badRequest("name is required");
  }
  if (!isValidSlug(body.slug)) {
    return badRequest("slug must be a 1-64 char alphanumeric slug");
  }

  const validPerms = ["read", "write", "admin"] as const;
  const permissions =
    typeof body.permissions === "string" &&
    (validPerms as readonly string[]).includes(body.permissions)
      ? (body.permissions as "read" | "write" | "admin")
      : "read";

  const teamResult = await createTeam(c.env.DB, logger, org.id, body.name, body.slug, permissions);
  if (!teamResult.success) {
    logger.error("Failed to create team", teamResult.error, { orgId: org.id, slug: body.slug });
    return c.json({ error: "Failed to create team" }, 500);
  }

  await recordAudit(c.env.DB, logger, {
    action: "team.created",
    actorType: "user",
    actorId: userId,
    subject: teamResult.data.id,
    orgId: org.id,
    detail: { slug: body.slug, permissions },
  });

  logger.info("Team created", { teamId: teamResult.data.id, orgId: org.id, slug: body.slug });
  return created({ team: teamResult.data });
});

app.get("/:slug/teams", async (c) => {
  const { slug } = c.req.param();
  const logger = createLogger({
    path: c.req.path,
    slug,
  });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) {
    logger.warn("Org not found for team listing", { slug });
    return notFound("Org", slug);
  }
  const org = orgResult.data;

  // Team structure is member-only; non-members get a 404 (no existence leak).
  const callerId = c.get("userId") ?? c.get("agentOwnerId");
  const memberResult = callerId
    ? await isOrgMember(c.env.DB, logger, org.id, callerId)
    : { success: true as const, data: false };
  if (!memberResult.success || !memberResult.data) {
    // Fail closed on non-member or membership-lookup error (logged in isOrgMember).
    logger.debug("Team listing denied (non-member or lookup failure)", { slug, orgId: org.id });
    return notFound("Org", slug);
  }

  const result = await listTeams(c.env.DB, logger, org.id);
  if (!result.success) {
    logger.error("Failed to list teams", result.error, { orgId: org.id });
    return c.json({ error: "Failed to list teams" }, 500);
  }

  logger.debug("Teams listed", { orgId: org.id, count: result.data.length });
  return ok({ teams: result.data });
});

/**
 * This month's AI review count and cost for the org and each of its projects
 * (SI-258), as the org usage page shows them. Org admins only: anyone else,
 * a member included, gets the same 404 as a missing org.
 */
app.get("/:slug/usage", async (c) => {
  const { slug } = c.req.param();
  const logger = createLogger({ path: c.req.path, slug });
  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) return notFound("Org", slug);
  const org = orgResult.data;
  const callerId = c.get("userId") ?? c.get("agentOwnerId");
  const admin = callerId
    ? await holdsOrgAdmin(c.env.DB, logger, org, callerId)
    : { success: true as const, data: false };
  if (!admin.success || !admin.data) return notFound("Org", slug);

  const usage = await readOrgUsage(c.env, logger, org, new Date());
  if (!usage.success) return c.json({ error: "Failed to read the org's usage" }, 500);
  return ok({
    month: usage.data.month,
    org: usage.data.org,
    projects: usage.data.projects.map(
      ({ path, name, reviews, totalUsd, medianUsd, notPriced }) => ({
        project: path,
        name,
        reviews,
        totalUsd,
        medianUsd,
        notPriced,
      }),
    ),
  });
});

app.delete("/:slug/teams/:id", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const { slug, id } = c.req.param();
  const logger = createLogger({
    path: c.req.path,
    userId,
    slug,
    teamId: id,
  });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) {
    logger.warn("Org not found for team deletion", { slug });
    return notFound("Org", slug);
  }
  const org = orgResult.data;

  // Members who aren't admins get 403; anyone else the missing-org 404.
  const standing = await orgStanding(c.env.DB, logger, org, userId);
  if (standing !== "admin") {
    logger.warn("User not authorized to delete team", { orgId: org.id, userId });
    return refuseOrgNonAdmin(standing, slug);
  }

  const teamResult = await getTeam(c.env.DB, logger, id);
  if (!teamResult.success) {
    logger.warn("Team not found for deletion", { teamId: id });
    return notFound("Team", id);
  }
  const team = teamResult.data;

  if (team.orgId !== org.id) {
    logger.warn("Team does not belong to org", { teamId: id, orgId: org.id });
    return notFound("Team", id);
  }

  const deleteResult = await deleteTeam(c.env.DB, logger, id);
  if (!deleteResult.success) {
    logger.error("Failed to delete team", deleteResult.error, { teamId: id });
    return c.json({ error: "Failed to delete team" }, 500);
  }

  await recordAudit(c.env.DB, logger, {
    action: "team.deleted",
    actorType: "user",
    actorId: userId,
    subject: id,
    orgId: org.id,
    detail: { slug: team.slug },
  });

  logger.info("Team deleted", { teamId: id, orgId: org.id });
  return ok({ deleted: true, id });
});

app.post("/:slug/teams/:id/members", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const { slug, id } = c.req.param();
  const logger = createLogger({
    path: c.req.path,
    userId,
    slug,
    teamId: id,
  });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) {
    logger.warn("Org not found for team member addition", { slug });
    return notFound("Org", slug);
  }
  const org = orgResult.data;

  // Members who aren't admins get 403; anyone else the missing-org 404.
  const standing = await orgStanding(c.env.DB, logger, org, userId);
  if (standing !== "admin") {
    logger.warn("User not authorized to add team member", { orgId: org.id, userId });
    return refuseOrgNonAdmin(standing, slug);
  }

  const teamResult = await getTeam(c.env.DB, logger, id);
  if (!teamResult.success) {
    logger.warn("Team not found for member addition", { teamId: id });
    return notFound("Team", id);
  }
  const team = teamResult.data;

  if (team.orgId !== org.id) {
    logger.warn("Team does not belong to org", { teamId: id, orgId: org.id });
    return notFound("Team", id);
  }

  const body = await readJsonWithLimit<{ userId?: unknown }>(
    c,
    MAX_TEAM_MEMBER_BODY_BYTES,
    logger,
    {
      requireObject: true,
    },
  );
  if (body instanceof Response) return body;
  if (typeof body.userId !== "string" || !body.userId.trim()) {
    return badRequest("userId is required");
  }

  // Only a member of the org can join its teams. The same answer whether or
  // not such an account exists.
  const addResult = await addOrgTeamMember(c.env.DB, logger, id, body.userId);
  if (!addResult.success) {
    logger.error("Failed to add team member", addResult.error, { teamId: id, userId: body.userId });
    return c.json({ error: "Failed to add team member" }, 500);
  }
  if (addResult.data === "not_org_member") {
    return c.json({ error: NOT_ORG_MEMBER_MESSAGE, code: "NOT_ORG_MEMBER" }, 400);
  }

  await recordAudit(c.env.DB, logger, {
    action: "team.member.added",
    actorType: "user",
    actorId: userId,
    subject: id,
    orgId: org.id,
    detail: { userId: body.userId, teamId: id, teamSlug: team.slug },
  });

  logger.info("Team member added", { teamId: id, userId: body.userId });
  return ok({ added: true, teamId: id, userId: body.userId });
});

app.delete("/:slug/teams/:id/members/:uid", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const { slug, id, uid } = c.req.param();
  const logger = createLogger({
    path: c.req.path,
    userId,
    slug,
    teamId: id,
    targetUserId: uid,
  });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) {
    logger.warn("Org not found for team member removal", { slug });
    return notFound("Org", slug);
  }
  const org = orgResult.data;

  // Members who aren't admins get 403; anyone else the missing-org 404.
  const standing = await orgStanding(c.env.DB, logger, org, userId);
  if (standing !== "admin") {
    logger.warn("User not authorized to remove team member", { orgId: org.id, userId });
    return refuseOrgNonAdmin(standing, slug);
  }

  const teamResult = await getTeam(c.env.DB, logger, id);
  if (!teamResult.success) {
    logger.warn("Team not found for member removal", { teamId: id });
    return notFound("Team", id);
  }
  const team = teamResult.data;

  if (team.orgId !== org.id) {
    logger.warn("Team does not belong to org", { teamId: id, orgId: org.id });
    return notFound("Team", id);
  }

  const removeResult = await removeTeamMember(c.env.DB, logger, id, uid);
  if (!removeResult.success) {
    logger.error("Failed to remove team member", removeResult.error, { teamId: id, userId: uid });
    return c.json({ error: "Failed to remove team member" }, 500);
  }

  await recordAudit(c.env.DB, logger, {
    action: "team.member.removed",
    actorType: "user",
    actorId: userId,
    subject: id,
    orgId: org.id,
    detail: { userId: uid, teamId: id, teamSlug: team.slug },
  });

  logger.info("Team member removed", { teamId: id, userId: uid });
  return ok({ removed: true, teamId: id, userId: uid });
});

export { app as orgsRouter };
