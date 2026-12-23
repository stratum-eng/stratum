/**
 * An organization's invites to teammates (SI-239).
 *
 *   POST   /api/orgs/:slug/invites         { email, role? }  invite someone by email
 *                                           { github, role? } or by GitHub username (SI-250)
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
 *
 * A GitHub invite (SI-250) names a GitHub account instead: the login is
 * resolved to GitHub's numeric user id through GitHub's public API when the
 * invite is sent, and only that id matches, at sign-up or for an existing
 * account linked to it. No email goes out for one, since the address isn't
 * known: the admin sends the person the sign-up link.
 */
import { Hono } from "hono";
import { inviteOnlySignup } from "../beta/signup-access";
import { getOrgInviteForAccountEmail, getSignupInviteEmail } from "../email/templates";
import { normalizeGithubLogin, resolveGithubLogin } from "../services/github-login";
import { recordAudit, recordAuditOncePerWindow } from "../storage/audit";
import {
  claimOrgInviteFor,
  createOrgInvite,
  DuplicateOrgInviteError,
  findOpenOrgInviteForOrg,
  type GithubInvitee,
  getOrgInvite,
  type InviteeIdentity,
  type InviteJoinOutcome,
  isOrgInviteId,
  joinOrgOnInvite,
  listOpenOrgInvitesForEmail,
  listOrgInvites,
  listRecentlyExpiredOrgInvitesForEmail,
  type OrgInvite,
  OrgInviteLimitError,
  type OrgInviteRole,
  OrgInviteSenderGoneError,
  orgInviteLimit,
  orgInviteState,
  releaseOrgInviteFor,
  renewOrgInvite,
  withdrawOrgInvite,
} from "../storage/org-invites";
import { getOrg, getOrgBySlug, getOrgMemberRole, type Org } from "../storage/orgs";
import { normalizeInviteValue } from "../storage/signup-invites";
import { getUser, getUserByEmail } from "../storage/users";
import type { Env } from "../types";
import { resolveAdminAuth } from "../utils/admin";
import { errorKind } from "../utils/error-fields";
import { createLogger, type Logger } from "../utils/logger";
import { readJsonWithLimit } from "../utils/request-body";
import { badRequest, forbidden, internalError, notFound, ok } from "../utils/response";
import { validateEmail } from "../utils/validation";
import { holdsOrgAdmin } from "./org-admin-access";

const app = new Hono<{ Bindings: Env }>();

const MAX_INVITE_BODY_BYTES = 4 * 1024;

/** An invite as the API shows it: never who else it went to, only this org's. */
function view(invite: OrgInvite, now: Date) {
  return {
    id: invite.id,
    email: invite.email,
    github: invite.githubLogin,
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
  { ok: true; org: Org; userId: string; logger: Logger } | { ok: false; response: Response };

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
  const admin = await holdsOrgAdmin(c.env.DB, logger, org, userId);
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
  if (!(await inviteOnlySignup(env))) return true;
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
    // Name and code only: the mail binding's message can quote the address.
    logger.error("Could not send an org invite email", undefined, errorKind(error));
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
  // A GitHub invite has no address to write to (SI-250).
  if (invite.email === null) return;
  const email = invite.email;
  try {
    const account = await getUserByEmail(env.DB, email, logger);
    if (account.success) {
      const role = await getOrgMemberRole(env.DB, logger, org.id, account.data.id);
      if (role.success && role.data !== null) return;
      await sendEmail(
        env,
        email,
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
      email,
      getSignupInviteEmail({
        email,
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
  { ok: true; role: string; inviteId: string } | { ok: false; reason: "none" | "failed" };

/**
 * Join an org on the open invite addressed to this account's email or its
 * linked GitHub account (SI-250): the API's
 * accept and the dashboard's Join button (SI-246) both come here. With
 * `inviteId`, only that invite is accepted, so a stale page can't accept a
 * newer invite with another role. The invite is claimed for the account
 * first, so two tries can't both join on it, and given back if the join fails.
 * Audited as `org_invite.accepted`.
 */
export async function acceptOrgInvite(
  db: D1Database,
  logger: Logger,
  input: { org: Org; userId: string; via: string; inviteId?: string } & InviteeIdentity,
): Promise<AcceptOutcome> {
  const { org, userId } = input;
  let invite: OrgInvite | null;
  try {
    // Given an id (the dashboard's Join), only that invite will do.
    invite = await findOpenOrgInviteForOrg(
      db,
      org.id,
      { email: input.email, githubId: input.githubId },
      new Date(),
      input.inviteId,
    );
    if (invite === null || !(await claimOrgInviteFor(db, invite.id, userId))) {
      return { ok: false, reason: "none" };
    }
  } catch (error) {
    logger.error("Could not read an org invite", error instanceof Error ? error : undefined);
    return { ok: false, reason: "failed" };
  }
  // One write adds the account only while the invite's sender is still in
  // the org (SI-280); a sender removed since the claim admits no one.
  let joined: InviteJoinOutcome | "failed";
  try {
    joined = await joinOrgOnInvite(db, invite.id, userId);
  } catch (error) {
    logger.error(
      "Could not add an invited account to its org",
      error instanceof Error ? error : undefined,
      {
        inviteId: invite.id,
      },
    );
    joined = "failed";
  }
  if (joined === "failed" || joined === "refused") {
    // Not joined, so the claim is given back: after a failed write the
    // invite is open for another try; after a refusal its sender has left
    // the org and every read and claim refuses it.
    try {
      await releaseOrgInviteFor(db, invite.id, userId);
    } catch (error) {
      logger.error(
        "Could not give back an org invite; it stays used",
        error instanceof Error ? error : undefined,
        { inviteId: invite.id },
      );
    }
    return { ok: false, reason: joined === "refused" ? "none" : "failed" };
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
 * The open invites addressed to this account's own email or its linked GitHub
 * account, across orgs (SI-246, SI-250). Takes both from the account, never
 * from the request, so it can't list someone else's.
 */
export async function myOrgInvites(
  db: D1Database,
  logger: Logger,
  invitee: InviteeIdentity,
): Promise<MyOrgInvite[]> {
  return describeMyInvites(db, logger, await listOpenOrgInvitesForEmail(db, invitee));
}

/**
 * The invites addressed to this account that expired unused in the last 30
 * days (SI-274), for the dashboard to say so. Matched like
 * {@link myOrgInvites}, from the account only. None of them can be accepted.
 */
export async function myRecentlyExpiredOrgInvites(
  db: D1Database,
  logger: Logger,
  invitee: InviteeIdentity,
): Promise<MyOrgInvite[]> {
  return describeMyInvites(db, logger, await listRecentlyExpiredOrgInvitesForEmail(db, invitee));
}

/** Invites with their org's slug and the inviter's username; a deleted org's are left out. */
async function describeMyInvites(
  db: D1Database,
  logger: Logger,
  invites: OrgInvite[],
): Promise<MyOrgInvite[]> {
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

/** What an admin is told when a GitHub username can't be invited. */
export function githubLookupMessage(reason: "invalid" | "not_found" | "not_a_user"): string {
  switch (reason) {
    case "invalid":
      return "That isn't a GitHub username";
    case "not_found":
      return "GitHub has no account with that username";
    case "not_a_user":
      return "That GitHub account is an organization or a bot, which can't sign in";
  }
}

/**
 * Resolve the username an admin typed to the GitHub account it names now
 * (SI-250), or the response that says why it can't be invited.
 */
export async function resolveGithubInvitee(
  raw: string,
): Promise<{ ok: true; github: GithubInvitee } | { ok: false; response: Response }> {
  const lookup = await resolveGithubLogin(normalizeGithubLogin(raw));
  if (lookup.found) return { ok: true, github: { id: lookup.id, login: lookup.login } };
  if (lookup.reason === "unavailable") {
    return {
      ok: false,
      response: Response.json(
        {
          error: "GitHub didn't answer; try again in a minute",
          code: "GITHUB_UNAVAILABLE",
        },
        { status: 503 },
      ),
    };
  }
  return { ok: false, response: badRequest(githubLookupMessage(lookup.reason)) };
}

export const NOT_ALLOWED_MESSAGE =
  "This organization can't send invites yet: its owner joined before invites, so ask the Stratum team to invite your teammates.";

export function limitMessage(limit: number): string {
  return `This organization has as many open invites as it may hold (${limit}). Withdraw one, or wait for one to be used or expire; a withdrawn invite still counts for a day.`;
}

export type InviteOutcome =
  | { ok: true; invite: OrgInvite; emailed: "queued" | "not_configured" | "none" }
  | { ok: false; reason: "not_allowed" | "duplicate" | "failed" }
  | { ok: false; reason: "limit"; limit: number };

/**
 * Send one invite for an org admin: the API's and the org page's shared
 * path (SI-244). The caller has checked that the inviter administers the org
 * and that the email is valid, or resolved the GitHub login to its id. Same
 * answer for every address; the email goes out after the response, and none
 * for a GitHub invite.
 */
export async function inviteToOrg(
  c: { env: Env; executionCtx: { waitUntil: (p: Promise<unknown>) => void } },
  opts: {
    org: Org;
    inviterId: string;
    role: OrgInviteRole;
    origin: string;
    logger: Logger;
  } & ({ email: string; github?: undefined } | { email?: undefined; github: GithubInvitee }),
): Promise<InviteOutcome> {
  const { org, inviterId, role, origin, logger } = opts;
  if (!(await mayInvite(c.env, org, inviterId, logger))) {
    return { ok: false, reason: "not_allowed" };
  }

  const limit = orgInviteLimit(c.env.ORG_INVITE_LIMIT);
  let invite: OrgInvite;
  try {
    const common = { orgId: org.id, role, invitedBy: inviterId, limit };
    invite = await createOrgInvite(
      c.env.DB,
      opts.github !== undefined
        ? { ...common, github: opts.github }
        : { ...common, email: opts.email },
    );
  } catch (error) {
    if (error instanceof OrgInviteLimitError) return { ok: false, reason: "limit", limit };
    if (error instanceof DuplicateOrgInviteError) return { ok: false, reason: "duplicate" };
    if (error instanceof OrgInviteSenderGoneError) {
      // Removed from the org during this request (SI-280). A retry is
      // refused at the admin check, with its own message.
      logger.info("Invite not sent: the sender left the org", { orgId: org.id });
      return { ok: false, reason: "failed" };
    }
    logger.error("Could not create an org invite", error instanceof Error ? error : undefined);
    return { ok: false, reason: "failed" };
  }
  await recordAudit(c.env.DB, logger, {
    action: "org_invite.sent",
    actorType: "user",
    actorId: inviterId,
    subject: invite.id,
    orgId: org.id,
    detail: {
      role,
      expiresAt: invite.expiresAt,
      kind: invite.githubId !== null ? "github" : "email",
    },
  });

  // The same answer for every address; who it reaches is settled afterwards.
  // A GitHub invite sends nothing (SI-250).
  const emailed =
    invite.email === null
      ? "none"
      : c.env.EMAIL && c.env.EMAIL_FROM_ADDRESS
        ? "queued"
        : "not_configured";
  await afterResponse(
    c,
    usernameOf(c.env, inviterId, logger).then((inviter) =>
      deliverInvite(c.env, org, invite, inviter, origin, logger),
    ),
  );
  return { ok: true, invite, emailed };
}

/** How long after one resend the next is refused (SI-248). */
export const RESEND_WINDOW_MS = 24 * 60 * 60 * 1000;

export type ResendOutcome =
  | { ok: true; emailed: "queued" | "not_configured" }
  | {
      ok: false;
      reason: "not_found" | "not_open" | "too_soon" | "not_allowed" | "no_email" | "failed";
    };

/**
 * Send an open invite's email again (SI-248): no new row, at most once per
 * invite in 24 hours. The limit is the audit row itself, written in one guarded
 * statement, so two clicks at once send one email. The email names the admin
 * who sent the invite, as the first one did.
 */
export async function resendInvite(
  c: { env: Env; executionCtx: { waitUntil: (p: Promise<unknown>) => void } },
  opts: {
    org: Org;
    actorId: string;
    inviteId: string;
    origin: string;
    via: string;
    logger: Logger;
  },
): Promise<ResendOutcome> {
  const { org, actorId, inviteId, origin, logger } = opts;
  let invite: OrgInvite | null;
  try {
    if (!(await mayInvite(c.env, org, actorId, logger)))
      return { ok: false, reason: "not_allowed" };
    invite = await getOrgInvite(c.env.DB, inviteId);
  } catch (error) {
    logger.error("Could not read an org invite", error instanceof Error ? error : undefined);
    return { ok: false, reason: "failed" };
  }
  if (invite === null || invite.orgId !== org.id) return { ok: false, reason: "not_found" };
  if (orgInviteState(invite) !== "open") return { ok: false, reason: "not_open" };
  // A GitHub invite was never emailed, so there is nothing to send again (SI-250).
  if (invite.email === null) return { ok: false, reason: "no_email" };
  const wrote = await recordAuditOncePerWindow(
    c.env.DB,
    logger,
    {
      action: "org_invite.resent",
      actorType: "user",
      actorId,
      subject: invite.id,
      orgId: org.id,
      detail: { via: opts.via },
    },
    new Date(Date.now() - RESEND_WINDOW_MS).toISOString(),
  );
  if (!wrote) return { ok: false, reason: "too_soon" };
  const sent = invite;
  await afterResponse(
    c,
    usernameOf(c.env, sent.invitedBy, logger).then((inviter) =>
      deliverInvite(c.env, org, sent, inviter, origin, logger),
    ),
  );
  return {
    ok: true,
    emailed: c.env.EMAIL && c.env.EMAIL_FROM_ADDRESS ? "queued" : "not_configured",
  };
}

export type RenewInviteOutcome =
  | { ok: true; invite: OrgInvite; emailed: "queued" | "not_configured" | "none" }
  | { ok: false; reason: "not_found" | "not_expired" | "closed" | "not_allowed" | "failed" }
  | { ok: false; reason: "limit"; limit: number };

/**
 * Give an expired invite a fresh 14 days on the same row and send its email
 * again (SI-248). Same address and role; refused at the org's cap like a new
 * invite. Audited as `org_invite.renewed`.
 */
export async function renewInvite(
  c: { env: Env; executionCtx: { waitUntil: (p: Promise<unknown>) => void } },
  opts: {
    org: Org;
    actorId: string;
    inviteId: string;
    origin: string;
    via: string;
    logger: Logger;
  },
): Promise<RenewInviteOutcome> {
  const { org, actorId, inviteId, origin, logger } = opts;
  const limit = orgInviteLimit(c.env.ORG_INVITE_LIMIT);
  let renewed: Awaited<ReturnType<typeof renewOrgInvite>>;
  try {
    if (!(await mayInvite(c.env, org, actorId, logger)))
      return { ok: false, reason: "not_allowed" };
    renewed = await renewOrgInvite(c.env.DB, inviteId, { orgId: org.id, limit });
  } catch (error) {
    logger.error("Could not renew an org invite", error instanceof Error ? error : undefined);
    return { ok: false, reason: "failed" };
  }
  if (renewed.outcome === "limit") return { ok: false, reason: "limit", limit };
  if (renewed.outcome !== "renewed" || renewed.invite === undefined) {
    return { ok: false, reason: renewed.outcome === "renewed" ? "failed" : renewed.outcome };
  }
  const invite = renewed.invite;
  await recordAudit(c.env.DB, logger, {
    action: "org_invite.renewed",
    actorType: "user",
    actorId,
    subject: invite.id,
    orgId: org.id,
    detail: { via: opts.via, expiresAt: invite.expiresAt },
  });
  await afterResponse(
    c,
    usernameOf(c.env, invite.invitedBy, logger).then((inviter) =>
      deliverInvite(c.env, org, invite, inviter, origin, logger),
    ),
  );
  return {
    ok: true,
    invite,
    emailed:
      invite.email === null
        ? "none"
        : c.env.EMAIL && c.env.EMAIL_FROM_ADDRESS
          ? "queued"
          : "not_configured",
  };
}

app.post("/:slug/invites", async (c) => {
  const access = await orgAdmin(c);
  if (!access.ok) return access.response;
  const { org, userId, logger } = access;

  const body = await readJsonWithLimit<{ email?: unknown; github?: unknown; role?: unknown }>(
    c,
    MAX_INVITE_BODY_BYTES,
    logger,
    { requireObject: true },
  );
  if (body instanceof Response) return body;
  if ((body.email === undefined) === (body.github === undefined)) {
    return badRequest("give exactly one of email or github");
  }
  if (body.role !== undefined && body.role !== "member" && body.role !== "admin") {
    return badRequest('role must be "member" or "admin"');
  }
  const role: OrgInviteRole = body.role === "admin" ? "admin" : "member";
  const origin = c.env.APP_URL?.trim() ? c.env.APP_URL.trim() : c.req.url;

  let sent: InviteOutcome;
  if (body.github !== undefined) {
    if (typeof body.github !== "string") return badRequest("github must be a GitHub username");
    const resolved = await resolveGithubInvitee(body.github);
    if (!resolved.ok) return resolved.response;
    sent = await inviteToOrg(c, {
      org,
      inviterId: userId,
      github: resolved.github,
      role,
      origin,
      logger,
    });
  } else {
    if (typeof body.email !== "string" || !validateEmail(body.email.trim(), logger).success) {
      return badRequest("email must be a valid email address");
    }
    const email = normalizeInviteValue(body.email);
    sent = await inviteToOrg(c, { org, inviterId: userId, email, role, origin, logger });
  }
  if (!sent.ok) {
    if (sent.reason === "not_allowed") {
      return c.json({ error: NOT_ALLOWED_MESSAGE, code: "ORG_INVITES_NOT_ALLOWED" }, 403);
    }
    if (sent.reason === "limit") {
      return c.json({ error: limitMessage(sent.limit), code: "ORG_INVITE_LIMIT" }, 429);
    }
    if (sent.reason === "duplicate") {
      return c.json(
        {
          error:
            body.github !== undefined
              ? "That GitHub account already has an open invite"
              : "That email already has an open invite",
          code: "ALREADY_INVITED",
        },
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
    githubId: user.data.githubId,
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

app.post("/:slug/invites/:id/resend", async (c) => {
  const access = await orgAdmin(c);
  if (!access.ok) return access.response;
  const id = c.req.param("id");
  if (!isOrgInviteId(id)) return notFound("Invite", id);
  const origin = c.env.APP_URL?.trim() ? c.env.APP_URL.trim() : c.req.url;
  const sent = await resendInvite(c, {
    org: access.org,
    actorId: access.userId,
    inviteId: id,
    origin,
    via: "org",
    logger: access.logger,
  });
  if (sent.ok) return ok({ resent: true, emailed: sent.emailed });
  if (sent.reason === "not_found") return notFound("Invite", id);
  if (sent.reason === "not_allowed") {
    return c.json({ error: NOT_ALLOWED_MESSAGE, code: "ORG_INVITES_NOT_ALLOWED" }, 403);
  }
  if (sent.reason === "not_open") {
    return c.json(
      {
        error: "Only an open invite can be resent; renew an expired one",
        code: "INVITE_NOT_OPEN",
      },
      409,
    );
  }
  if (sent.reason === "no_email") {
    return c.json(
      {
        error: "A GitHub invite has no email to resend; send the person the sign-up link",
        code: "INVITE_HAS_NO_EMAIL",
      },
      409,
    );
  }
  if (sent.reason === "too_soon") {
    return c.json(
      { error: "This invite was resent in the last 24 hours", code: "RESEND_TOO_SOON" },
      429,
    );
  }
  return internalError("Could not resend the invite");
});

app.post("/:slug/invites/:id/renew", async (c) => {
  const access = await orgAdmin(c);
  if (!access.ok) return access.response;
  const id = c.req.param("id");
  if (!isOrgInviteId(id)) return notFound("Invite", id);
  const origin = c.env.APP_URL?.trim() ? c.env.APP_URL.trim() : c.req.url;
  const renewed = await renewInvite(c, {
    org: access.org,
    actorId: access.userId,
    inviteId: id,
    origin,
    via: "org",
    logger: access.logger,
  });
  if (renewed.ok) {
    return ok({
      renewed: true,
      invite: view(renewed.invite, new Date()),
      emailed: renewed.emailed,
    });
  }
  if (renewed.reason === "not_found") return notFound("Invite", id);
  if (renewed.reason === "not_allowed") {
    return c.json({ error: NOT_ALLOWED_MESSAGE, code: "ORG_INVITES_NOT_ALLOWED" }, 403);
  }
  if (renewed.reason === "limit") {
    return c.json({ error: limitMessage(renewed.limit), code: "ORG_INVITE_LIMIT" }, 429);
  }
  if (renewed.reason === "not_expired") {
    return c.json(
      { error: "This invite hasn't expired; resend it instead", code: "INVITE_NOT_EXPIRED" },
      409,
    );
  }
  if (renewed.reason === "closed") {
    return c.json(
      { error: "Only an expired, unused invite can be renewed", code: "INVITE_CLOSED" },
      409,
    );
  }
  return internalError("Could not renew the invite");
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
