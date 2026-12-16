/**
 * An organization's invites to teammates (SI-239).
 *
 *   POST   /api/orgs/:slug/invites       { email, role? }  invite someone by email
 *   GET    /api/orgs/:slug/invites       the org's invites, with where each stands
 *   DELETE /api/orgs/:slug/invites/:id   withdraw an unused invite
 *
 * Org admins only, signed in as themselves (an agent's credential is refused).
 * While sign-up is invite-only, only an org whose owner came in through an
 * instance invite (or is the instance administrator) may invite, so an org
 * can't become a way around the gate for people it never vetted. Each org
 * holds at most `ORG_INVITE_LIMIT` open invites (10 by default); an invite
 * admits only its email, only into that org, for 14 days. An email that
 * already has an account is added to the org at once and told by email.
 * Every send, use and withdrawal is audited, without the address.
 */
import { Hono } from "hono";
import { inviteOnlySignup } from "../beta/signup-access";
import { getOrgMemberAddedEmail, getSignupInviteEmail } from "../email/templates";
import { recordAudit } from "../storage/audit";
import {
  DuplicateOrgInviteError,
  type OrgInvite,
  OrgInviteLimitError,
  type OrgInviteRole,
  createOrgInvite,
  isOrgInviteId,
  listOrgInvites,
  orgInviteLimit,
  orgInviteState,
  withdrawOrgInvite,
} from "../storage/org-invites";
import {
  type Org,
  ensureOrgMember,
  getOrgBySlug,
  getOrgMemberRole,
  isOrgAdmin,
} from "../storage/orgs";
import { normalizeInviteValue } from "../storage/signup-invites";
import { getUser, getUserByEmail } from "../storage/users";
import type { Env } from "../types";
import { resolveAdminAuth } from "../utils/admin";
import { type Logger, createLogger } from "../utils/logger";
import { readJsonWithLimit } from "../utils/request-body";
import { badRequest, forbidden, internalError, notFound, ok } from "../utils/response";
import { validateEmail } from "../utils/validation";

const app = new Hono<{ Bindings: Env }>();

const MAX_INVITE_BODY_BYTES = 4 * 1024;

/** An invite as the API shows it: never who else it went to, only this org's. */
function view(invite: OrgInvite, now: Date) {
  return {
    id: invite.id,
    email: invite.email,
    role: invite.role,
    state: orgInviteState(invite, now),
    invitedBy: invite.invitedBy,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    acceptedAt: invite.acceptedAt,
    withdrawnAt: invite.withdrawnAt,
  };
}

type Access =
  | { ok: true; org: Org; userId: string; logger: Logger }
  | { ok: false; response: Response };

/** The org, if the caller is signed in as a person and administers it. */
async function orgAdmin(c: {
  env: Env;
  req: { param: (k: "slug") => string; path: string; method: string };
  get: (k: "userId" | "agentOwnerId") => string | undefined;
  json: (body: unknown, status: 401) => Response;
}): Promise<Access> {
  const userId = c.get("userId");
  // An agent acts for its owner but may not invite people on their behalf.
  if (!userId || c.get("agentOwnerId") !== undefined) {
    return { ok: false, response: c.json({ error: "Unauthorized" }, 401) };
  }
  const slug = c.req.param("slug");
  const logger = createLogger({ path: c.req.path, method: c.req.method, userId, slug });
  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) return { ok: false, response: notFound("Org", slug) };
  const org = orgResult.data;
  const admin = await isOrgAdmin(c.env.DB, logger, org.id, userId);
  if (!admin.success) return { ok: false, response: internalError("Could not check access") };
  if (!admin.data) {
    // Members learn the org exists already; outsiders get the same 404 as
    // for an org that doesn't.
    const role = await getOrgMemberRole(c.env.DB, logger, org.id, userId);
    if (role.success && role.data !== null) {
      return { ok: false, response: forbidden("Only an org admin can manage invites") };
    }
    return { ok: false, response: notFound("Org", slug) };
  }
  return { ok: true, org, userId, logger };
}

/**
 * Whether this org may send invites through an invite-only gate: its owner
 * was admitted by an instance invite, or is the instance administrator, or
 * the caller is. With sign-up open there is no gate to keep, so any org may.
 */
async function mayInvite(env: Env, org: Org, callerId: string, logger: Logger): Promise<boolean> {
  if (!inviteOnlySignup(env)) return true;
  const ownerInvited = await env.DB.prepare(
    "SELECT 1 FROM signup_invites WHERE accepted_user_id = ? LIMIT 1",
  )
    .bind(org.ownerId)
    .first();
  if (ownerInvited !== null) return true;
  for (const userId of new Set([org.ownerId, callerId])) {
    if ((await resolveAdminAuth(env, { userId }, logger)).authorized) return true;
  }
  return false;
}

async function usernameOf(env: Env, userId: string, logger: Logger): Promise<string> {
  const user = await getUser(env.DB, userId, logger);
  return user.success ? user.data.username : "someone";
}

/** Email outcomes, as the admin sign-up invites report them (SI-222). */
type EmailOutcome = "sent" | "not_configured" | "failed";

async function sendEmail(
  env: Env,
  to: string,
  content: { subject: string; text: string; html: string },
  logger: Logger,
): Promise<EmailOutcome> {
  const from = env.EMAIL_FROM_ADDRESS;
  if (!env.EMAIL || !from) return "not_configured";
  try {
    await env.EMAIL.send({
      to,
      from: { email: from, name: "Stratum" },
      subject: content.subject,
      text: content.text,
      html: content.html,
    });
    return "sent";
  } catch (error) {
    logger.error("Could not send an org invite email", error instanceof Error ? error : undefined);
    return "failed";
  }
}

app.post("/:slug/invites", async (c) => {
  const access = await orgAdmin(c);
  if (!access.ok) return access.response;
  const { org, userId, logger } = access;

  const body = await readJsonWithLimit<{ email?: unknown; role?: unknown }>(
    c,
    MAX_INVITE_BODY_BYTES,
    logger,
  );
  if (body instanceof Response) return body;
  if (typeof body.email !== "string" || !validateEmail(body.email.trim(), logger).success) {
    return badRequest("email must be a valid email address");
  }
  if (body.role !== undefined && body.role !== "member" && body.role !== "admin") {
    return badRequest('role must be "member" or "admin"');
  }
  const email = normalizeInviteValue(body.email);
  const role: OrgInviteRole = body.role === "admin" ? "admin" : "member";

  if (!(await mayInvite(c.env, org, userId, logger))) {
    return c.json(
      {
        error:
          "This organization can't send invites yet: its owner joined before invites, so ask the Stratum team to invite your teammates.",
        code: "ORG_INVITES_NOT_ALLOWED",
      },
      403,
    );
  }
  const inviter = await usernameOf(c.env, userId, logger);

  // Someone with an account already is added now, and told.
  const existing = await getUserByEmail(c.env.DB, email, logger);
  if (existing.success) {
    const member = existing.data;
    const prior = await getOrgMemberRole(c.env.DB, logger, org.id, member.id);
    if (prior.success && prior.data !== null) {
      return ok({ status: "already_member", userId: member.id, role: prior.data });
    }
    const added = await ensureOrgMember(c.env.DB, logger, org.id, member.id, role);
    if (!added.success) return internalError("Could not add the member");
    await recordAudit(c.env.DB, logger, {
      action: "org.member.added",
      actorType: "user",
      actorId: userId,
      subject: org.id,
      orgId: org.id,
      detail: { userId: member.id, role, via: "invite" },
    });
    const emailed = await sendEmail(
      c.env,
      member.email,
      getOrgMemberAddedEmail({ orgSlug: org.slug, addedBy: inviter }),
      logger,
    );
    return ok({ status: "added", userId: member.id, role, emailed });
  }

  let invite: OrgInvite;
  try {
    invite = await createOrgInvite(c.env.DB, {
      orgId: org.id,
      email,
      role,
      invitedBy: userId,
      limit: orgInviteLimit(c.env.ORG_INVITE_LIMIT),
    });
  } catch (error) {
    if (error instanceof OrgInviteLimitError) {
      return c.json(
        {
          error: `This organization has as many open invites as it may hold (${orgInviteLimit(c.env.ORG_INVITE_LIMIT)}). Withdraw one, or wait for one to be used or expire; a withdrawn invite still counts for a day.`,
          code: "ORG_INVITE_LIMIT",
        },
        429,
      );
    }
    if (error instanceof DuplicateOrgInviteError) {
      return c.json(
        { error: "That email already has an open invite", code: "ALREADY_INVITED" },
        409,
      );
    }
    logger.error("Could not create an org invite", error instanceof Error ? error : undefined);
    return internalError("Could not create the invite");
  }
  await recordAudit(c.env.DB, logger, {
    action: "org_invite.sent",
    actorType: "user",
    actorId: userId,
    subject: invite.id,
    orgId: org.id,
    detail: { role, expiresAt: invite.expiresAt },
  });

  const origin = c.env.APP_URL?.trim() ? c.env.APP_URL.trim() : c.req.url;
  const emailed = await sendEmail(
    c.env,
    invite.email,
    getSignupInviteEmail({
      email: invite.email,
      signupUrl: new URL("/auth/signup", origin).toString(),
      org: { slug: org.slug, invitedBy: inviter },
    }),
    logger,
  );
  return ok({ status: "invited", invite: view(invite, new Date()), emailed }, 201);
});

app.get("/:slug/invites", async (c) => {
  const access = await orgAdmin(c);
  if (!access.ok) return access.response;
  try {
    const now = new Date();
    const invites = await listOrgInvites(c.env.DB, access.org.id);
    return ok({
      limit: orgInviteLimit(c.env.ORG_INVITE_LIMIT),
      invites: invites.map((invite) => view(invite, now)),
    });
  } catch (error) {
    access.logger.error("Could not list org invites", error instanceof Error ? error : undefined);
    return internalError("Could not list invites");
  }
});

app.delete("/:slug/invites/:id", async (c) => {
  const access = await orgAdmin(c);
  if (!access.ok) return access.response;
  const id = c.req.param("id");
  if (!isOrgInviteId(id)) return notFound("Invite", id);
  let withdrawn: boolean;
  try {
    withdrawn = await withdrawOrgInvite(c.env.DB, id, { orgId: access.org.id });
  } catch (error) {
    access.logger.error(
      "Could not withdraw an org invite",
      error instanceof Error ? error : undefined,
    );
    return internalError("Could not withdraw the invite");
  }
  // Used, already withdrawn, or another org's: nothing changed.
  if (!withdrawn) return notFound("Invite", id);
  await recordAudit(c.env.DB, access.logger, {
    action: "org_invite.withdrawn",
    actorType: "user",
    actorId: access.userId,
    subject: id,
    orgId: access.org.id,
    detail: { via: "org" },
  });
  return ok({ withdrawn: true });
});

export { app as orgInvitesRouter };
