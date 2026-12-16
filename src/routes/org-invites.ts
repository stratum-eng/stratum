/**
 * An organization's invites to teammates (SI-239).
 *
 *   POST   /api/orgs/:slug/invites         { email, role? }  invite someone by email
 *   GET    /api/orgs/:slug/invites         the org's invites, with where each stands
 *   DELETE /api/orgs/:slug/invites/:id     withdraw an unused invite
 *   POST   /api/orgs/:slug/invites/accept  join, as the account an invite names
 *
 * Org admins only for the first three, signed in as themselves (an agent's
 * credential is refused).
 * While sign-up is invite-only, only an org whose owner came in through an
 * instance invite (or is the instance administrator) may invite, so an org
 * can't become a way around the gate for people it never vetted. Each org
 * holds at most `ORG_INVITE_LIMIT` open invites (10 by default); an invite
 * admits only its email, only into that org, for 14 days.
 *
 * Inviting never reveals whether an address has an account: every invite gets
 * the same answer, decided before anything about the address is looked up,
 * and the email goes out after the answer. An address with no account gets a
 * sign-up invite; an existing account gets a note and joins only when its
 * owner accepts. Every send, use and withdrawal is audited, without the
 * address.
 */
import { Hono } from "hono";
import { inviteOnlySignup } from "../beta/signup-access";
import { getOrgInviteForAccountEmail, getSignupInviteEmail } from "../email/templates";
import { recordAudit } from "../storage/audit";
import {
  DuplicateOrgInviteError,
  type OrgInvite,
  OrgInviteLimitError,
  type OrgInviteRole,
  claimOrgInviteFor,
  createOrgInvite,
  findOpenOrgInviteForOrg,
  isOrgInviteId,
  listOpenOrgInvitesForEmail,
  listOrgInvites,
  orgInviteLimit,
  orgInviteState,
  releaseOrgInviteFor,
  withdrawOrgInvite,
} from "../storage/org-invites";
import {
  type Org,
  ensureOrgMember,
  getOrg,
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
export async function mayInvite(
  env: Env,
  org: Org,
  callerId: string,
  logger: Logger,
): Promise<boolean> {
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

/**
 * Send an invite's email: a sign-up invite to an address with no account, a
 * note to accept to an existing account, nothing to someone already in the
 * org. Runs after the answer has gone, so neither the answer nor its timing
 * says which it was.
 */
async function deliverInvite(
  env: Env,
  org: Org,
  invite: OrgInvite,
  inviter: string,
  origin: string,
  logger: Logger,
): Promise<void> {
  try {
    const account = await getUserByEmail(env.DB, invite.email, logger);
    if (account.success) {
      const role = await getOrgMemberRole(env.DB, logger, org.id, account.data.id);
      if (role.success && role.data !== null) return;
      await sendEmail(
        env,
        invite.email,
        getOrgInviteForAccountEmail({
          orgSlug: org.slug,
          invitedBy: inviter,
          dashboardUrl: new URL("/", origin).toString(),
        }),
        logger,
      );
      return;
    }
    await sendEmail(
      env,
      invite.email,
      getSignupInviteEmail({
        email: invite.email,
        signupUrl: new URL("/auth/signup", origin).toString(),
        org: { slug: org.slug, invitedBy: inviter },
      }),
      logger,
    );
  } catch (error) {
    logger.error("Could not deliver an org invite", error instanceof Error ? error : undefined, {
      inviteId: invite.id,
    });
  }
}

export type AcceptOutcome =
  | { ok: true; role: string; inviteId: string }
  | { ok: false; reason: "none" | "failed" };

/**
 * Join an org on the open invite addressed to this account's email: the API's
 * accept and the dashboard's Join button (SI-246) both come here. With
 * `inviteId`, only that invite is accepted, so a stale page can't accept a
 * newer invite with another role. The invite is claimed for the account
 * first, so two tries can't both join on it, and given back if the join fails.
 * Audited as `org_invite.accepted`.
 */
export async function acceptOrgInvite(
  db: D1Database,
  logger: Logger,
  input: { org: Org; userId: string; email: string; via: string; inviteId?: string },
): Promise<AcceptOutcome> {
  const { org, userId } = input;
  let invite: OrgInvite | null;
  try {
    invite = await findOpenOrgInviteForOrg(db, org.id, input.email);
    // Given an id (the dashboard's Join), only that invite will do.
    if (invite !== null && input.inviteId !== undefined && invite.id !== input.inviteId) {
      invite = null;
    }
    if (invite === null || !(await claimOrgInviteFor(db, invite.id, userId))) {
      return { ok: false, reason: "none" };
    }
  } catch (error) {
    logger.error("Could not read an org invite", error instanceof Error ? error : undefined);
    return { ok: false, reason: "failed" };
  }
  const joined = await ensureOrgMember(db, logger, org.id, userId, invite.role);
  if (!joined.success) {
    // Not joined, so the invite stays open for another try.
    try {
      await releaseOrgInviteFor(db, invite.id, userId);
    } catch (error) {
      logger.error(
        "Could not give back an org invite; it stays used",
        error instanceof Error ? error : undefined,
        { inviteId: invite.id },
      );
    }
    return { ok: false, reason: "failed" };
  }
  // Audit never throws: the join and the invite already agree.
  await recordAudit(db, logger, {
    action: "org_invite.accepted",
    actorType: "user",
    actorId: userId,
    subject: invite.id,
    orgId: org.id,
    detail: { userId, role: invite.role, via: input.via },
  });
  // Someone already in the org keeps the role they had.
  const role = await getOrgMemberRole(db, logger, org.id, userId);
  return {
    ok: true,
    role: role.success && role.data !== null ? role.data : invite.role,
    inviteId: invite.id,
  };
}

/** One of the signed-in person's own open invites, as the API and dashboard show it. */
export interface MyOrgInvite {
  id: string;
  org: string;
  role: OrgInviteRole;
  invitedBy: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * The open invites addressed to this account's own email, across orgs
 * (SI-246). Takes the email from the account, never from the request, so it
 * can't list someone else's.
 */
export async function myOrgInvites(
  db: D1Database,
  logger: Logger,
  email: string,
): Promise<MyOrgInvite[]> {
  const invites = await listOpenOrgInvitesForEmail(db, email);
  const names = new Map<string, string>();
  const slugs = new Map<string, string | null>();
  const out: MyOrgInvite[] = [];
  for (const invite of invites) {
    if (!slugs.has(invite.orgId)) {
      const org = await getOrg(db, logger, invite.orgId);
      slugs.set(invite.orgId, org.success ? org.data.slug : null);
    }
    const slug = slugs.get(invite.orgId);
    if (!slug) continue;
    if (!names.has(invite.invitedBy)) {
      const user = await getUser(db, invite.invitedBy, logger);
      names.set(invite.invitedBy, user.success ? user.data.username : "someone");
    }
    out.push({
      id: invite.id,
      org: slug,
      role: invite.role,
      invitedBy: names.get(invite.invitedBy) ?? "someone",
      createdAt: invite.createdAt,
      expiresAt: invite.expiresAt,
    });
  }
  return out;
}

/** Run work after the response where the runtime allows it, else now. */
async function afterResponse(
  c: { executionCtx: { waitUntil: (p: Promise<unknown>) => void } },
  work: Promise<void>,
): Promise<void> {
  let ctx: { waitUntil: (p: Promise<unknown>) => void } | undefined;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  if (ctx) ctx.waitUntil(work);
  else await work;
}

export const NOT_ALLOWED_MESSAGE =
  "This organization can't send invites yet: its owner joined before invites, so ask the Stratum team to invite your teammates.";

export function limitMessage(limit: number): string {
  return `This organization has as many open invites as it may hold (${limit}). Withdraw one, or wait for one to be used or expire; a withdrawn invite still counts for a day.`;
}

export type InviteOutcome =
  | { ok: true; invite: OrgInvite; emailed: "queued" | "not_configured" }
  | { ok: false; reason: "not_allowed" | "duplicate" | "failed" }
  | { ok: false; reason: "limit"; limit: number };

/**
 * Send one invite for an org admin: the API's and the org page's shared
 * path (SI-244). The caller has checked that the inviter administers the org
 * and that the email is valid. Same answer for every address; the email goes
 * out after the response.
 */
export async function inviteToOrg(
  c: { env: Env; executionCtx: { waitUntil: (p: Promise<unknown>) => void } },
  opts: {
    org: Org;
    inviterId: string;
    email: string;
    role: OrgInviteRole;
    origin: string;
    logger: Logger;
  },
): Promise<InviteOutcome> {
  const { org, inviterId, email, role, origin, logger } = opts;
  if (!(await mayInvite(c.env, org, inviterId, logger))) {
    return { ok: false, reason: "not_allowed" };
  }

  const limit = orgInviteLimit(c.env.ORG_INVITE_LIMIT);
  let invite: OrgInvite;
  try {
    invite = await createOrgInvite(c.env.DB, {
      orgId: org.id,
      email,
      role,
      invitedBy: inviterId,
      limit,
    });
  } catch (error) {
    if (error instanceof OrgInviteLimitError) return { ok: false, reason: "limit", limit };
    if (error instanceof DuplicateOrgInviteError) return { ok: false, reason: "duplicate" };
    logger.error("Could not create an org invite", error instanceof Error ? error : undefined);
    return { ok: false, reason: "failed" };
  }
  await recordAudit(c.env.DB, logger, {
    action: "org_invite.sent",
    actorType: "user",
    actorId: inviterId,
    subject: invite.id,
    orgId: org.id,
    detail: { role, expiresAt: invite.expiresAt },
  });

  // The same answer for every address; who it reaches is settled afterwards.
  const emailed = c.env.EMAIL && c.env.EMAIL_FROM_ADDRESS ? "queued" : "not_configured";
  await afterResponse(
    c,
    usernameOf(c.env, inviterId, logger).then((inviter) =>
      deliverInvite(c.env, org, invite, inviter, origin, logger),
    ),
  );
  return { ok: true, invite, emailed };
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

  const origin = c.env.APP_URL?.trim() ? c.env.APP_URL.trim() : c.req.url;
  const sent = await inviteToOrg(c, { org, inviterId: userId, email, role, origin, logger });
  if (!sent.ok) {
    if (sent.reason === "not_allowed") {
      return c.json({ error: NOT_ALLOWED_MESSAGE, code: "ORG_INVITES_NOT_ALLOWED" }, 403);
    }
    if (sent.reason === "limit") {
      return c.json({ error: limitMessage(sent.limit), code: "ORG_INVITE_LIMIT" }, 429);
    }
    if (sent.reason === "duplicate") {
      return c.json(
        { error: "That email already has an open invite", code: "ALREADY_INVITED" },
        409,
      );
    }
    return internalError("Could not create the invite");
  }
  const { invite, emailed } = sent;
  return ok({ status: "invited", invite: view(invite, new Date()), emailed }, 201);
});

app.post("/:slug/invites/accept", async (c) => {
  const userId = c.get("userId");
  // Joining an org is the account owner's own yes, not an agent's.
  if (!userId || c.get("agentOwnerId") !== undefined) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const slug = c.req.param("slug");
  const logger = createLogger({ path: c.req.path, method: c.req.method, userId, slug });
  // One answer for an unknown org and for no invite, so this says nothing
  // about orgs that never invited this account.
  const noInvite = () => notFound("Invite", slug);
  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) return noInvite();
  const org = orgResult.data;
  const user = await getUser(c.env.DB, userId, logger);
  if (!user.success) return c.json({ error: "Unauthorized" }, 401);

  const joined = await acceptOrgInvite(c.env.DB, logger, {
    org,
    userId,
    email: user.data.email,
    via: "accept",
  });
  if (!joined.ok) {
    return joined.reason === "none" ? noInvite() : internalError("Could not accept the invite");
  }
  return ok({ joined: true, org: org.slug, role: joined.role });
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
