/**
 * An org admin's invites page (SI-244).
 *
 *   GET  /orgs/:slug/invites                  the org's invites, and the invite form
 *   GET  /orgs/:slug/invites?withdraw=:id     the same, with a confirm card for one open invite
 *   POST /orgs/:slug/invites                  invite someone by email
 *   POST /orgs/:slug/invites/:id/withdraw     withdraw an open invite
 *   POST /orgs/:slug/invites/:id/resend       send an open invite's email again (SI-248)
 *   POST /orgs/:slug/invites/:id/renew        reopen an expired invite for 14 days (SI-248)
 *   POST /orgs/:slug/invites/:id/join         join on your own open invite (SI-246)
 *   POST /orgs/:slug/invites/:id/decline      decline your own open invite (SI-246)
 *   GET  /orgs/:slug/members                  the org's members and their roles (SI-247), and
 *                                             webhooks created by former members (SI-428)
 *   POST /orgs/:slug/members/:uid/role        change a member's role (SI-247)
 *   POST /orgs/:slug/members/add              add an existing account by username (SI-240)
 *   POST /orgs/:slug/teams                    create a team (SI-281)
 *   POST /orgs/:slug/teams/:id/members        add an org member to a team (SI-281)
 *   POST /orgs/:slug/teams/:id/members/:uid/remove  take someone out of a team (SI-281)
 *   POST /orgs/:slug/teams/:id/delete         delete a team (SI-281)
 *   GET  /orgs/:slug/usage                    this month's AI review count and cost (SI-258)
 *   GET  /orgs/:slug/activity                 every org project's events in one feed, for members (SI-334)
 *   GET  /orgs/:slug/settings                 the org's default policy (SI-388), security
 *                                             settings and credentials (SI-439)
 *   POST /orgs/:slug/settings/credentials/:kind/:id/revoke  revoke a credential that
 *                                             reaches the org (SI-439)
 *   POST /orgs/:slug/settings/default-policy  save or remove the org's default policy (SI-388)
 *
 * The invites, members, usage and settings pages are shown only to the org's admins,
 * signed in with a browser session; everyone else gets the ordinary 404, so the pages
 * don't advertise which orgs exist.
 * Sending goes through the API's own path (`inviteToOrg`), so the cap, the
 * invite-only rule, the audit and the same answer for every address all hold
 * here too. Forms are guarded by the app-wide same-origin check
 * (csrfMiddleware).
 *
 * Join and Decline are the invitee's own buttons on the dashboard. They act
 * only on an invite addressed to the signed-in account's email, so nobody can
 * join or decline on another person's invite, and they answer the same way
 * for an unknown org as for no invite.
 */
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isGithubLogin, normalizeGithubLogin, resolveGithubLogin } from "../services/github-login";
import {
  listOrgCredentialsFor,
  OWNER_CREDENTIAL_MESSAGE,
  revokeOrgCredential,
} from "../services/org-credentials";
import {
  ORG_DEFAULT_POLICY_MAX_BYTES,
  writeOrgDefaultPolicy,
} from "../services/org-default-policy";
import {
  revokeSsoCoveredCredentials,
  type SsoCredentialRevocation,
  ssoCredentialImpactFor,
  totalCredentials,
} from "../services/org-sso-credentials";
import {
  noActiveConnectionMessage,
  OWNER_SECOND_FACTOR_MESSAGE,
  orgOwnerHasSecondFactor,
  readOrgSsoRequiredInForce,
  ssoConnectionState,
  writeOrgSsoRequired,
} from "../services/org-sso-required";
import { tokenLifetimeImpactFor, writeOrgTokenLifetime } from "../services/org-token-lifetime";
import { recordAudit } from "../storage/audit";
import { asOrgCredentialKind } from "../storage/org-credential-refusals";
import { getOrgDefaultPolicy } from "../storage/org-default-policy";
import {
  declineOrgInvite,
  isOrgInviteId,
  listOrgInvites,
  type OrgInvite,
  type OrgInviteRole,
  orgInviteLimit,
  orgInviteState,
  WITHDRAWN_COUNTS_MS,
  withdrawOrgInvite,
} from "../storage/org-invites";
import { asTokenLifetimeDays, getOrgTokenLifetime } from "../storage/org-token-lifetime";
import { readOrgUsage } from "../storage/org-usage";
import {
  addOrgMemberIfAbsent,
  getOrgBySlug,
  listOrgMembers,
  type Org,
  setOrgMemberRole,
} from "../storage/orgs";
import { normalizeInviteValue } from "../storage/signup-invites";
import { listProjectsByNamespace } from "../storage/state";
import {
  addOrgTeamMember,
  createTeam,
  deleteTeam,
  getTeam,
  listOrgTeamMembers,
  listTeamMembers,
  listTeams,
  removeTeamMember,
  type Team,
} from "../storage/teams";
import { getUser, getUserByUsername } from "../storage/users";
import { readWebhookHealth } from "../storage/webhook-health";
import { listFormerMemberWebhooks } from "../storage/webhooks";
import type { Env } from "../types";
import { notFoundResponse, serverErrorResponse } from "../ui/pages/error";
import { type OrgInviteRow, type OrgInvitesNotice, OrgInvitesPage } from "../ui/pages/org-invites";
import {
  type OrgFormerMemberWebhookRow,
  type OrgMembersNotice,
  OrgMembersPage,
  type OrgTeamRow,
} from "../ui/pages/org-members";
import {
  type OrgCredentialsListView,
  type OrgDefaultPolicyView,
  type OrgSettingsNotice,
  OrgSettingsPage,
  type OrgSsoRequiredView,
  type OrgTokenLifetimeView,
  type SsoCredentialsOutcome,
} from "../ui/pages/org-settings";
import { OrgUsagePage } from "../ui/pages/org-usage";
import { NotFoundError } from "../utils/errors";
import { createLogger, type Logger } from "../utils/logger";
import { isValidSlug, validateEmail } from "../utils/validation";
import { orgActivityPage } from "./org-activity-page";
import { holdsOrgAdmin } from "./org-admin-access";
import {
  acceptOrgInvite,
  githubLookupMessage,
  type InviteOutcome,
  inviteToOrg,
  limitMessage,
  mayInvite,
  NOT_ALLOWED_MESSAGE,
  renewInvite,
  resendInvite,
} from "./org-invites";
import {
  LAST_ADMIN_MESSAGE,
  NO_SUCH_USERNAME_MESSAGE,
  normalizeUsernameInput,
  OWNER_DEMOTION_MESSAGE,
} from "./orgs";

type AppContext = Context<{ Bindings: Env }>;

const app = new Hono<{ Bindings: Env }>();

interface PageUser {
  id: string;
  email: string;
  username: string;
  displayName?: string | undefined;
}

type Access = { user: PageUser; org: Org; logger: Logger } | null;

/** The signed-in admin of the org in the path, or null for anyone else (a 404). */
async function orgAdminSession(c: AppContext): Promise<Access> {
  const userId = c.get("userId");
  if (userId === undefined || c.get("authVia") !== "session") return null;
  const slug = c.req.param("slug") ?? "";
  const logger = createLogger({ userId, slug, path: c.req.path, method: c.req.method });
  const org = await getOrgBySlug(c.env.DB, logger, slug);
  if (!org.success) return null;
  const admin = await holdsOrgAdmin(c.env.DB, logger, org.data, userId);
  if (!admin.success || !admin.data) return null;
  const user = await getUser(c.env.DB, userId, logger);
  if (!user.success) return null;
  return {
    user: {
      id: user.data.id,
      email: user.data.email,
      username: user.data.username,
      ...(user.data.displayName ? { displayName: user.data.displayName } : {}),
    },
    org: org.data,
    logger,
  };
}

/** Who sent each invite, by username: one lookup per distinct account. */
async function toRows(
  c: AppContext,
  logger: Logger,
  invites: OrgInvite[],
): Promise<OrgInviteRow[]> {
  const now = new Date();
  const names = new Map<string, string>();
  for (const id of new Set(invites.map((invite) => invite.invitedBy))) {
    const user = await getUser(c.env.DB, id, logger);
    names.set(id, user.success ? `@${user.data.username}` : "Unknown");
  }
  return invites.map((invite) => ({
    id: invite.id,
    invitee: invite.email ?? `@${invite.githubLogin ?? invite.githubId}`,
    github: invite.email === null,
    role: invite.role,
    state: orgInviteState(invite, now),
    invitedBy: names.get(invite.invitedBy) ?? "Unknown",
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    acceptedAt: invite.acceptedAt,
    renewable: orgInviteState(invite, now) === "expired" && invite.withdrawnAt === null,
  }));
}

/** Invites the cap counts now: open ones, and ones withdrawn in the last day. */
function countedAgainstCap(invites: OrgInvite[], now: Date): number {
  const since = now.getTime() - WITHDRAWN_COUNTS_MS;
  return invites.filter((invite) => {
    const state = orgInviteState(invite, now);
    if (state === "open") return true;
    return (
      state === "withdrawn" &&
      invite.withdrawnAt !== null &&
      new Date(invite.withdrawnAt).getTime() > since &&
      invite.withdrawnAt < invite.expiresAt
    );
  }).length;
}

async function renderPage(
  c: AppContext,
  access: NonNullable<Access>,
  opts: {
    notice?: OrgInvitesNotice;
    form?: { invitee: string; role: OrgInviteRole };
    withdraw?: string;
    status?: 200 | 400 | 403 | 404 | 409 | 429 | 503;
  } = {},
): Promise<Response> {
  const { user, org, logger } = access;
  let invites: OrgInvite[];
  let canInvite: boolean;
  try {
    invites = await listOrgInvites(c.env.DB, org.id);
    canInvite = await mayInvite(c.env, org, user.id, logger);
  } catch (error) {
    logger.error("Could not load the org invites page", error instanceof Error ? error : undefined);
    return serverErrorResponse(c);
  }
  const rows = await toRows(c, logger, invites);
  const confirm =
    opts.withdraw !== undefined
      ? rows.find((row) => row.id === opts.withdraw && row.state === "open")
      : undefined;
  return c.html(
    <OrgInvitesPage
      user={user}
      org={{ slug: org.slug, name: org.name }}
      invites={rows}
      limit={orgInviteLimit(c.env.ORG_INVITE_LIMIT)}
      counted={countedAgainstCap(invites, new Date())}
      canInvite={canInvite}
      {...(opts.notice !== undefined ? { notice: opts.notice } : {})}
      {...(opts.form !== undefined ? { form: opts.form } : {})}
      {...(confirm !== undefined ? { confirm } : {})}
    />,
    opts.status ?? 200,
  );
}

app.get("/:slug/invites", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const invited = c.req.query("invited");
  const invitedGithub = c.req.query("invited_github");
  const withdraw = c.req.query("withdraw");
  // Only an email or a GitHub login is echoed back, so a crafted link can't
  // put other words in the notice.
  const notice: OrgInvitesNotice | undefined =
    invited !== undefined && invited.length <= 254 && validateEmail(invited, access.logger).success
      ? {
          kind: "invited",
          email: invited,
          emailed: c.req.query("emailed") === "queued" ? "queued" : "not_configured",
        }
      : invitedGithub !== undefined && isGithubLogin(invitedGithub)
        ? { kind: "invited_github", login: invitedGithub, signupUrl: signupUrl(c) }
        : c.req.query("withdrawn") === "1"
          ? { kind: "withdrawn" }
          : c.req.query("resent") === "1"
            ? { kind: "resent" }
            : c.req.query("renewed") === "1"
              ? { kind: "renewed" }
              : c.req.query("renewed") === "github"
                ? { kind: "renewed_github" }
                : undefined;
  return renderPage(c, access, {
    ...(notice !== undefined ? { notice } : {}),
    ...(withdraw !== undefined && isOrgInviteId(withdraw) ? { withdraw } : {}),
  });
});

app.post("/:slug/invites", bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { user, org, logger } = access;

  const body = await c.req.parseBody();
  const raw = typeof body.email === "string" ? body.email.trim() : "";
  const role: OrgInviteRole = body.role === "admin" ? "admin" : "member";
  const form = { invitee: raw, role };
  const origin = c.env.APP_URL?.trim() ? c.env.APP_URL.trim() : c.req.url;
  const error = (message: string, status: 400 | 503 = 400) =>
    renderPage(c, access, { notice: { kind: "error", message }, form, status });

  // One field takes either: an address is an email invite, anything else a
  // GitHub username (SI-250).
  let sent: InviteOutcome;
  let invitee: string;
  if (raw.includes("@") && !raw.startsWith("@")) {
    if (!validateEmail(raw, logger).success) return error("Enter a valid email address.");
    const email = normalizeInviteValue(raw);
    invitee = email;
    sent = await inviteToOrg(c, { org, inviterId: user.id, email, role, origin, logger });
  } else {
    const login = normalizeGithubLogin(raw);
    if (!isGithubLogin(login)) {
      return error("Enter a valid email address or GitHub username.");
    }
    const lookup = await resolveGithubLogin(login);
    if (!lookup.found) {
      return lookup.reason === "unavailable"
        ? error("GitHub didn't answer. Try again in a minute.", 503)
        : error(`${githubLookupMessage(lookup.reason)}.`);
    }
    invitee = `@${lookup.login}`;
    sent = await inviteToOrg(c, {
      org,
      inviterId: user.id,
      github: { id: lookup.id, login: lookup.login },
      role,
      origin,
      logger,
    });
  }
  if (sent.ok) {
    const query = new URLSearchParams(
      sent.invite.email !== null
        ? {
            invited: sent.invite.email,
            emailed: sent.emailed === "queued" ? "queued" : "not_configured",
          }
        : { invited_github: sent.invite.githubLogin ?? "" },
    );
    return c.redirect(`/orgs/${org.slug}/invites?${query.toString()}`, 303);
  }
  if (sent.reason === "failed") return serverErrorResponse(c);
  const refusal =
    sent.reason === "not_allowed"
      ? { message: NOT_ALLOWED_MESSAGE, status: 403 as const }
      : sent.reason === "limit"
        ? { message: limitMessage(sent.limit), status: 429 as const }
        : { message: `${invitee} already has an open invite.`, status: 409 as const };
  return renderPage(c, access, {
    notice: { kind: "error", message: refusal.message },
    form,
    status: refusal.status,
  });
});

app.post("/:slug/invites/:id/resend", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { user, org, logger } = access;
  const id = c.req.param("id");
  if (!isOrgInviteId(id)) return notFoundResponse(c);
  const origin = c.env.APP_URL?.trim() ? c.env.APP_URL.trim() : c.req.url;
  const sent = await resendInvite(c, {
    org,
    actorId: user.id,
    inviteId: id,
    origin,
    via: "page",
    logger,
  });
  if (sent.ok) return c.redirect(`/orgs/${org.slug}/invites?resent=1`, 303);
  if (sent.reason === "failed") return serverErrorResponse(c);
  const refusals = {
    not_found: { status: 404, message: "That invite is not in this organization." },
    not_open: { status: 409, message: "Only an open invite can be resent. Renew an expired one." },
    too_soon: { status: 429, message: "That invite was already resent in the last 24 hours." },
    not_allowed: { status: 403, message: NOT_ALLOWED_MESSAGE },
    no_email: {
      status: 409,
      message: "A GitHub invite has no email to resend. Send them the sign-up link instead.",
    },
  } as const;
  const refusal = refusals[sent.reason];
  return renderPage(c, access, {
    notice: { kind: "error", message: refusal.message },
    status: refusal.status,
  });
});

app.post("/:slug/invites/:id/renew", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { user, org, logger } = access;
  const id = c.req.param("id");
  if (!isOrgInviteId(id)) return notFoundResponse(c);
  const origin = c.env.APP_URL?.trim() ? c.env.APP_URL.trim() : c.req.url;
  const renewed = await renewInvite(c, {
    org,
    actorId: user.id,
    inviteId: id,
    origin,
    via: "page",
    logger,
  });
  if (renewed.ok) {
    const which = renewed.invite.email === null ? "github" : "1";
    return c.redirect(`/orgs/${org.slug}/invites?renewed=${which}`, 303);
  }
  if (renewed.reason === "failed") return serverErrorResponse(c);
  if (renewed.reason === "limit") {
    return renderPage(c, access, {
      notice: { kind: "error", message: limitMessage(renewed.limit) },
      status: 429,
    });
  }
  const refusals = {
    not_found: { status: 404, message: "That invite is not in this organization." },
    not_expired: { status: 409, message: "That invite hasn't expired. Resend it instead." },
    closed: { status: 409, message: "Only an expired, unused invite can be renewed." },
    not_allowed: { status: 403, message: NOT_ALLOWED_MESSAGE },
  } as const;
  const refusal = refusals[renewed.reason];
  return renderPage(c, access, {
    notice: { kind: "error", message: refusal.message },
    status: refusal.status,
  });
});

app.post("/:slug/invites/:id/withdraw", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { user, org, logger } = access;
  const id = c.req.param("id");
  if (!isOrgInviteId(id)) return notFoundResponse(c);

  let withdrawn: boolean;
  try {
    withdrawn = await withdrawOrgInvite(c.env.DB, id, { orgId: org.id });
  } catch (error) {
    logger.error("Could not withdraw an org invite", error instanceof Error ? error : undefined);
    return serverErrorResponse(c);
  }
  // Used, withdrawn already, or another org's: nothing changed.
  if (!withdrawn) {
    return renderPage(c, access, {
      notice: { kind: "error", message: "That invite was already used or withdrawn." },
      status: 409,
    });
  }
  await recordAudit(c.env.DB, logger, {
    action: "org_invite.withdrawn",
    actorType: "user",
    actorId: user.id,
    subject: id,
    orgId: org.id,
    detail: { via: "page" },
  });
  return c.redirect(`/orgs/${org.slug}/invites?withdrawn=1`, 303);
});

/** The signed-in account, from a browser session only, or null. */
async function sessionUser(
  c: AppContext,
): Promise<{ id: string; email: string; githubId?: string; logger: Logger } | null> {
  const userId = c.get("userId");
  if (userId === undefined || c.get("authVia") !== "session") return null;
  const logger = createLogger({ userId, path: c.req.path, method: c.req.method });
  const user = await getUser(c.env.DB, userId, logger);
  if (!user.success) return null;
  return {
    id: user.data.id,
    email: user.data.email,
    ...(user.data.githubId !== undefined ? { githubId: user.data.githubId } : {}),
    logger,
  };
}

/** Where a GitHub invitee signs up: the admin sends it to them (SI-250). */
function signupUrl(c: AppContext): string {
  const origin = c.env.APP_URL?.trim() ? c.env.APP_URL.trim() : c.req.url;
  return new URL("/auth/signup", origin).toString();
}

/** Back to the dashboard, saying the invite is no longer open. */
const inviteGone = (c: AppContext) => c.redirect("/?invite=gone", 303);

/**
 * The org in the path: a missing org reads as an invite that is no longer
 * open, but a failed lookup is an error, never "gone" for an invite that may
 * still be open.
 */
async function orgForInvite(
  c: AppContext,
  logger: Logger,
): Promise<{ org: Org } | { response: Response }> {
  const org = await getOrgBySlug(c.env.DB, logger, c.req.param("slug") ?? "");
  if (org.success) return { org: org.data };
  return {
    response: org.error instanceof NotFoundError ? inviteGone(c) : await serverErrorResponse(c),
  };
}

app.post("/:slug/invites/:id/join", async (c) => {
  const user = await sessionUser(c);
  if (user === null) return notFoundResponse(c);
  const id = c.req.param("id");
  if (!isOrgInviteId(id)) return inviteGone(c);
  const found = await orgForInvite(c, user.logger);
  if ("response" in found) return found.response;
  // The exact invite the card showed: a stale card can't accept a newer one
  // with another role.
  const joined = await acceptOrgInvite(c.env.DB, user.logger, {
    org: found.org,
    userId: user.id,
    email: user.email,
    githubId: user.githubId,
    via: "dashboard",
    inviteId: id,
  });
  if (!joined.ok) return joined.reason === "none" ? inviteGone(c) : serverErrorResponse(c);
  return c.redirect(`/?joined=${encodeURIComponent(found.org.slug)}`, 303);
});

app.post("/:slug/invites/:id/decline", async (c) => {
  const user = await sessionUser(c);
  if (user === null) return notFoundResponse(c);
  const id = c.req.param("id");
  if (!isOrgInviteId(id)) return inviteGone(c);
  const found = await orgForInvite(c, user.logger);
  if ("response" in found) return found.response;
  const org = found.org;
  let declined: boolean;
  try {
    declined = await declineOrgInvite(c.env.DB, id, {
      orgId: org.id,
      email: user.email,
      githubId: user.githubId,
    });
  } catch (error) {
    user.logger.error(
      "Could not decline an org invite",
      error instanceof Error ? error : undefined,
    );
    return serverErrorResponse(c);
  }
  if (!declined) return inviteGone(c);
  await recordAudit(c.env.DB, user.logger, {
    action: "org_invite.declined",
    actorType: "user",
    actorId: user.id,
    subject: id,
    orgId: org.id,
    detail: { via: "dashboard" },
  });
  return c.redirect("/?declined=1", 303);
});

/**
 * The org's teams with their members, by username (SI-281). Only people still
 * in the org are listed: a team row left behind by someone who has gone gives
 * them nothing, since every access check starts from the org's members.
 * Throws when a read fails, for the page's error.
 */
async function teamRows(
  c: AppContext,
  logger: Logger,
  orgId: string,
  members: Array<{ userId: string; username: string }>,
): Promise<OrgTeamRow[]> {
  const listed = await listTeams(c.env.DB, logger, orgId);
  if (!listed.success) throw listed.error;
  // Every team's members in one query, not one per team (SI-452).
  const teamMembers = await listOrgTeamMembers(c.env.DB, logger, orgId);
  if (!teamMembers.success) throw teamMembers.error;
  const names = new Map(members.map((member) => [member.userId, member.username]));
  const rows: OrgTeamRow[] = [];
  for (const team of [...listed.data].sort((a, b) => a.name.localeCompare(b.name))) {
    rows.push({
      id: team.id,
      name: team.name,
      permissions: team.permissions,
      members: (teamMembers.data.get(team.id) ?? [])
        .filter((id) => names.has(id))
        .map((id) => ({ userId: id, username: names.get(id) ?? "" }))
        .sort((a, b) => a.username.localeCompare(b.username)),
    });
  }
  return rows;
}

/** A team of this org by id, or null for any other id (a 404 on the page). */
async function orgTeam(
  c: AppContext,
  logger: Logger,
  orgId: string,
  id: string,
): Promise<Team | null> {
  if (!/^team_[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const team = await getTeam(c.env.DB, logger, id);
  return team.success && team.data.orgId === orgId ? team.data : null;
}

/** A slug for a team from its name: lowercase words joined by hyphens. */
export function teamSlugFromName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

/** Back to the members page's teams card, with a notice the GET re-checks. */
function teamsRedirect(c: AppContext, org: Org, params: Record<string, string>): Response {
  return c.redirect(`/orgs/${org.slug}/members?${new URLSearchParams(params)}#teams`, 303);
}

async function renderMembers(
  c: AppContext,
  access: NonNullable<Access>,
  opts: {
    notice?: OrgMembersNotice;
    status?: 200 | 400 | 404 | 409;
    form?: { username: string; role: "member" | "admin" };
  } = {},
): Promise<Response> {
  const { user, org, logger } = access;
  let members: Awaited<ReturnType<typeof listOrgMembers>>;
  let teams: OrgTeamRow[];
  let formerWebhooks: OrgFormerMemberWebhookRow[];
  try {
    members = await listOrgMembers(c.env.DB, org.id);
    teams = await teamRows(c, logger, org.id, members);
    formerWebhooks = await formerMemberWebhookRows(c, logger, org);
  } catch (error) {
    logger.error("Could not load the org members page", error instanceof Error ? error : undefined);
    return serverErrorResponse(c);
  }
  return c.html(
    <OrgMembersPage
      user={user}
      org={{ slug: org.slug, name: org.name, ownerId: org.ownerId }}
      members={members.map((member) => ({
        userId: member.userId,
        username: member.username,
        role: member.role,
        joinedAt: member.joinedAt,
      }))}
      teams={teams}
      formerMemberWebhooks={formerWebhooks}
      {...(opts.notice !== undefined ? { notice: opts.notice } : {})}
      {...(opts.form !== undefined ? { form: opts.form } : {})}
    />,
    opts.status ?? 200,
  );
}

/**
 * The webhooks on the org's own projects created by someone who is no longer
 * an active member (SI-428): out of the org, or deactivated by SCIM. They keep
 * delivering, so the members page lists them for an admin to review. Throws
 * when a read fails, like the rest of the page's data.
 */
async function formerMemberWebhookRows(
  c: AppContext,
  logger: Logger,
  org: Org,
): Promise<OrgFormerMemberWebhookRow[]> {
  // The org's own projects only: a namespace can briefly hold an entry that moved.
  const listed = await listProjectsByNamespace(c.env.STATE, `@${org.slug}`, logger);
  if (!listed.success) throw listed.error;
  const projects = new Map(
    listed.data
      .filter((project) => project.ownerType === "org" && project.ownerId === org.id)
      .map((project) => [project.id, project]),
  );
  const found = await listFormerMemberWebhooks(c.env.DB, org.id, [...projects.keys()]);
  return Promise.all(
    found.map(async ({ webhook, creatorUsername, creatorState }) => {
      const project = projects.get(webhook.projectId ?? "");
      // Only an inactive webhook can be paused (SI-384); an active one costs no read.
      const health = webhook.active ? null : await readWebhookHealth(c.env.STATE, webhook.id);
      return {
        id: webhook.id,
        project: project ? `${project.namespace}/${project.slug}` : webhook.project,
        url: webhook.url,
        creator: creatorUsername,
        creatorState,
        state: webhook.active
          ? ("active" as const)
          : health?.pausedAt !== undefined
            ? ("paused" as const)
            : ("disabled" as const),
      };
    }),
  );
}

app.get("/:slug/usage", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { user, org, logger } = access;
  // A failed read is its own state on the page, never zero reviews.
  const usage = await readOrgUsage(c.env, logger, org, new Date());
  return c.html(
    <OrgUsagePage
      user={user}
      org={{ slug: org.slug, name: org.name }}
      usage={usage.success ? usage.data : null}
    />,
  );
});

// Any member, not only admins: see org-activity-page.tsx.
app.get("/:slug/activity", (c) => orgActivityPage(c));

/** The closed vocabulary a default-policy save redirects with (SI-388). */
const POLICY_SAVED = ["set", "changed", "unchanged", "removed"] as const;

/** The closed vocabulary a token lifetime save redirects with (SI-403). */
const LIFETIME_SAVED = ["changed", "unchanged"] as const;

/** The org's maximum token lifetime and what it refuses, as the settings page shows it. */
async function tokenLifetimeView(
  c: AppContext,
  org: { id: string; slug: string },
  logger: Logger,
): Promise<OrgTokenLifetimeView | "unavailable"> {
  const stored = await getOrgTokenLifetime(c.env.STATE, org.id, logger);
  if (!stored.success) return "unavailable";
  if (stored.data === null) return { maxDays: null };
  const impact = await tokenLifetimeImpactFor(c.env, org, stored.data.maxDays, logger);
  return { maxDays: stored.data.maxDays, ...(impact !== undefined ? { impact } : {}) };
}

/** The org's "Require SSO for verified domains" (SI-411) as the settings page shows it. */
async function ssoRequiredView(
  c: AppContext,
  org: Pick<Org, "id" | "slug" | "ownerId">,
  logger: Logger,
): Promise<OrgSsoRequiredView | "unavailable"> {
  const [inForce, connection, ownerHasSecondFactor, impact] = await Promise.all([
    readOrgSsoRequiredInForce(c.env, logger, org.id),
    ssoConnectionState(c.env, logger, org.id),
    orgOwnerHasSecondFactor(c.env, logger, org.id),
    ssoCredentialImpactFor(c.env, org, logger),
  ]);
  if (!inForce.success || connection === null) return "unavailable";
  return {
    required: inForce.data,
    connection,
    ...(ownerHasSecondFactor !== null ? { ownerHasSecondFactor } : {}),
    ...(impact !== undefined && impact !== "no_active_connection"
      ? { credentialImpact: impact }
      : {}),
  };
}

/** What a batch revocation (SI-440) did, as the redirect's closed vocabulary names it. */
function ssoCredentialsOutcome(
  revocation: Extract<SsoCredentialRevocation, { outcome: "done" }>,
): SsoCredentialsOutcome {
  // The owner's own credentials (SI-443) are left for the owner: "try again"
  // would not move them.
  const ownerOnly = revocation.ownerOnly !== undefined ? totalCredentials(revocation.ownerOnly) : 0;
  const left =
    totalCredentials(revocation.remaining) - ownerOnly > 0 || revocation.remaining.truncated;
  if (left || revocation.failed !== undefined) return "partial";
  if (ownerOnly > 0) return "owner_only";
  return totalCredentials(revocation.revoked) > 0 ? "revoked" : "none";
}

/** The closed vocabulary a batch revocation redirects with (SI-440). */
const SSO_CREDENTIALS_REVOKED = ["revoked", "partial", "owner_only", "none"] as const;

/** The credentials that reach the org (SI-439), as the settings page lists them. */
async function credentialsView(
  c: AppContext,
  org: Pick<Org, "id" | "slug" | "ownerId">,
  actorId: string,
  logger: Logger,
): Promise<OrgCredentialsListView> {
  const view = await listOrgCredentialsFor(c.env, org, logger, actorId);
  if (view === undefined) return "unavailable";
  return {
    credentials: view.credentials.map((credential) => ({
      kind: credential.kind,
      id: credential.id,
      ownerUsername: credential.owner.username,
      name: credential.name,
      scope: credential.scope,
      createdAt: credential.createdAt,
      lastUsedAt: credential.lastUsedAt,
      expiresAt: credential.expiresAt,
      reach: credential.reach,
      refusedForOrg: credential.refusedForOrgAt !== undefined,
      revocable: credential.revocable,
      ...(credential.actsAsAgent !== undefined ? { actsAsAgent: credential.actsAsAgent.name } : {}),
    })),
    ...(view.truncated ? { truncated: true as const } : {}),
  };
}

async function renderSettings(
  c: AppContext,
  access: NonNullable<Access>,
  opts: {
    notice?: OrgSettingsNotice;
    draft?: string;
    status?: 200 | 400 | 403 | 404 | 409 | 500;
  } = {},
): Promise<Response> {
  const { user, org, logger } = access;
  const tokenLifetime = await tokenLifetimeView(c, org, logger);
  const ssoRequired = await ssoRequiredView(c, org, logger);
  const credentials = await credentialsView(c, org, user.id, logger);
  const stored = await getOrgDefaultPolicy(c.env.STATE, org.id, logger);
  let defaultPolicy: OrgDefaultPolicyView | null | "unavailable" = "unavailable";
  if (stored.success) {
    defaultPolicy = null;
    if (stored.data !== null) {
      const setter = await getUser(c.env.DB, stored.data.setBy, logger);
      defaultPolicy = {
        content: stored.data.content,
        setAt: stored.data.setAt,
        ...(setter.success ? { setByUsername: setter.data.username } : {}),
      };
    }
  }
  return c.html(
    <OrgSettingsPage
      user={user}
      org={{ slug: org.slug, name: org.name }}
      defaultPolicy={defaultPolicy}
      tokenLifetime={tokenLifetime}
      ssoRequired={ssoRequired}
      credentials={credentials}
      {...(opts.notice !== undefined ? { notice: opts.notice } : {})}
      {...(opts.draft !== undefined ? { draft: opts.draft } : {})}
    />,
    opts.status ?? 200,
  );
}

app.get("/:slug/settings", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const saved = POLICY_SAVED.find((value) => value === c.req.query("policy"));
  if (saved) return renderSettings(c, access, { notice: { kind: "saved", change: saved } });
  const lifetime = LIFETIME_SAVED.find((value) => value === c.req.query("tokenLifetime"));
  if (lifetime)
    return renderSettings(c, access, { notice: { kind: "lifetime", change: lifetime } });
  const sso = SSO_SAVED.find((value) => value === c.req.query("sso"));
  const ssoCredentials = SSO_CREDENTIALS_REVOKED.find(
    (value) => value === c.req.query("ssoCredentials"),
  );
  if (sso) {
    return renderSettings(c, access, {
      notice: {
        kind: "sso",
        change: sso,
        ...(ssoCredentials !== undefined ? { credentials: ssoCredentials } : {}),
      },
    });
  }
  if (ssoCredentials) {
    return renderSettings(c, access, {
      notice: { kind: "sso_credentials", outcome: ssoCredentials },
    });
  }
  const credential = CREDENTIAL_REVOKED.find((value) => value === c.req.query("credential"));
  if (credential) {
    return renderSettings(c, access, { notice: { kind: "credential", outcome: credential } });
  }
  return renderSettings(c, access);
});

/** The closed vocabulary a credential revocation redirects with (SI-439). */
const CREDENTIAL_REVOKED = ["revoked", "refused_for_org", "unchanged"] as const;

// Revoke a credential that reaches the org (SI-439). Org admins only
// (`orgAdminSession`); the CSRF middleware's same-origin check covers the form.
app.post("/:slug/settings/credentials/:kind/:id/revoke", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { org, user, logger } = access;
  const kind = asOrgCredentialKind(c.req.param("kind"));
  const id = c.req.param("id");
  const notFoundNotice = {
    notice: {
      kind: "error" as const,
      message: "That credential no longer reaches this organization.",
    },
    status: 404 as const,
  };
  if (kind === null || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    return renderSettings(c, access, notFoundNotice);
  }
  const result = await revokeOrgCredential(c, logger, {
    org,
    actorId: user.id,
    credential: { kind, id },
    via: "page",
  });
  if (result.outcome === "not_found") return renderSettings(c, access, notFoundNotice);
  if (result.outcome === "owner_only") {
    return renderSettings(c, access, {
      notice: { kind: "error", message: OWNER_CREDENTIAL_MESSAGE },
      status: 403,
    });
  }
  if (result.outcome === "failed") {
    return renderSettings(c, access, {
      notice: { kind: "error", message: `${result.message}. Try again in a moment.` },
      status: 500,
    });
  }
  return c.redirect(`/orgs/${org.slug}/settings?credential=${result.outcome}#credentials`, 303);
});

/** The closed vocabulary a require-SSO save redirects with (SI-411). */
const SSO_SAVED = ["on", "off", "unchanged"] as const;

// Require SSO for verified domains (SI-411): "on" or "off". Org admins only
// (`orgAdminSession`); the CSRF middleware's same-origin check covers the form.
app.post("/:slug/settings/sso-required", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { org, user, logger } = access;
  const body = await c.req.parseBody();
  const raw = typeof body.required === "string" ? body.required : "";
  if (raw !== "on" && raw !== "off") {
    return renderSettings(c, access, {
      notice: { kind: "error", message: "Choose whether single sign-on is required." },
      status: 400,
    });
  }
  // "Revoke them" (SI-440): unchecked unless the admin ticks it, and only
  // with "Required".
  const revokeExisting = body.revokeExistingCredentials === "on" && raw === "on";
  const written = await writeOrgSsoRequired(c.env, logger, {
    org,
    actorId: user.id,
    required: raw === "on",
    via: "page",
  });
  if (written.outcome === "no_active_connection") {
    return renderSettings(c, access, {
      notice: { kind: "error", message: noActiveConnectionMessage(written.state) },
      status: 409,
    });
  }
  if (written.outcome === "owner_second_factor_missing") {
    return renderSettings(c, access, {
      notice: { kind: "error", message: OWNER_SECOND_FACTOR_MESSAGE },
      status: 409,
    });
  }
  if (written.outcome === "failed") {
    return renderSettings(c, access, {
      notice: { kind: "error", message: `${written.message}. Try again in a moment.` },
      status: 500,
    });
  }
  const change = written.outcome === "unchanged" ? "unchanged" : raw;
  let credentials = "";
  if (revokeExisting) {
    const revocation = await revokeSsoCoveredCredentials(c, logger, {
      org,
      actorId: user.id,
      via: "page",
    });
    credentials = `&ssoCredentials=${revocation.outcome === "done" ? ssoCredentialsOutcome(revocation) : "partial"}`;
  }
  return c.redirect(`/orgs/${org.slug}/settings?sso=${change}${credentials}#sso-required`, 303);
});

// Revoke the credentials that members the org's verified SSO domains cover
// made before (SI-440). Org admins only (`orgAdminSession`); the CSRF
// middleware's same-origin check covers the form.
app.post("/:slug/settings/sso-credentials/revoke", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { org, user, logger } = access;
  const revocation = await revokeSsoCoveredCredentials(c, logger, {
    org,
    actorId: user.id,
    via: "page",
  });
  if (revocation.outcome === "no_active_connection") {
    return renderSettings(c, access, {
      notice: { kind: "error", message: noActiveConnectionMessage(revocation.state) },
      status: 409,
    });
  }
  if (revocation.outcome === "failed") {
    return renderSettings(c, access, {
      notice: { kind: "error", message: `${revocation.message}. Try again in a moment.` },
      status: 500,
    });
  }
  return c.redirect(
    `/orgs/${org.slug}/settings?ssoCredentials=${ssoCredentialsOutcome(revocation)}#sso-required`,
    303,
  );
});

// Org maximum API token lifetime (SI-403): "off", "30", "90" or "365".
app.post("/:slug/settings/token-lifetime", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { org, user, logger } = access;
  const body = await c.req.parseBody();
  const raw = typeof body.maxDays === "string" ? body.maxDays : "";
  const maxDays = raw === "off" ? null : asTokenLifetimeDays(Number(raw));
  if (raw !== "off" && (maxDays === null || !/^\d+$/.test(raw))) {
    return renderSettings(c, access, {
      notice: { kind: "error", message: "Choose off, 30, 90 or 365 days." },
      status: 400,
    });
  }
  const written = await writeOrgTokenLifetime(c.env, logger, {
    org,
    actorId: user.id,
    maxDays,
    via: "page",
  });
  if (written.outcome === "failed") {
    return renderSettings(c, access, {
      notice: { kind: "error", message: `${written.message}. Try again in a moment.` },
      status: 500,
    });
  }
  return c.redirect(
    `/orgs/${org.slug}/settings?tokenLifetime=${written.outcome}#token-lifetime`,
    303,
  );
});

// A policy is at most ORG_DEFAULT_POLICY_MAX_BYTES; form encoding can triple it.
app.post(
  "/:slug/settings/default-policy",
  bodyLimit({ maxSize: ORG_DEFAULT_POLICY_MAX_BYTES * 3 + 1024 }),
  async (c) => {
    const access = await orgAdminSession(c);
    if (access === null) return notFoundResponse(c);
    const { org, user, logger } = access;
    const body = await c.req.parseBody();
    const removing = body.action === "remove";
    const content = typeof body.content === "string" ? body.content.replace(/\r\n/g, "\n") : "";
    if (!removing && content.trim() === "") {
      return renderSettings(c, access, {
        notice: { kind: "error", message: "Write a policy to save, or remove the default." },
        status: 400,
      });
    }
    const written = await writeOrgDefaultPolicy(c.env, logger, {
      org,
      actorId: user.id,
      content: removing ? null : content,
      via: "page",
    });
    if (written.outcome === "invalid") {
      return renderSettings(c, access, {
        notice: { kind: "error", message: written.message },
        draft: content,
        status: 400,
      });
    }
    if (written.outcome === "failed") {
      return renderSettings(c, access, {
        notice: { kind: "error", message: `${written.message}. Try again in a moment.` },
        ...(removing ? {} : { draft: content }),
        status: 500,
      });
    }
    const change =
      written.outcome === "replaced"
        ? "changed"
        : written.outcome === "removed"
          ? "removed"
          : written.outcome === "set"
            ? "set"
            : "unchanged";
    return c.redirect(`/orgs/${org.slug}/settings?policy=${change}#default-policy`, 303);
  },
);

app.get("/:slug/members", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const added = c.req.query("added");
  if (added !== undefined) {
    // As for `changed` below: only a real member's name reaches the page.
    const members = await listOrgMembers(c.env.DB, access.org.id).catch(() => []);
    const match = members.find((member) => member.username === added);
    if (match) {
      return renderMembers(c, access, {
        notice: { kind: "added", username: match.username, role: match.role },
      });
    }
  }
  const teamNotice = await teamNoticeFromQuery(c, access);
  if (teamNotice !== null) return renderMembers(c, access, { notice: teamNotice });
  const changed = c.req.query("changed");
  const role = c.req.query("role");
  if (changed !== undefined && (role === "member" || role === "admin")) {
    // Shown only for a real member with that role, so a crafted link can't
    // put other words on the page.
    const members = await listOrgMembers(c.env.DB, access.org.id).catch(() => []);
    const match = members.find((member) => member.username === changed && member.role === role);
    if (match) {
      return renderMembers(c, access, {
        notice: { kind: "changed", username: match.username, role },
      });
    }
  }
  return renderMembers(c, access);
});

app.post("/:slug/members/add", bodyLimit({ maxSize: 1024 }), async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { org, user, logger } = access;
  const body = await c.req.parseBody();
  const typed = typeof body.username === "string" ? body.username.slice(0, 100) : "";
  const role = body.role === "admin" ? "admin" : "member";
  const form = { username: typed, role } as const;
  const name = normalizeUsernameInput(typed);
  if (name === null) {
    return renderMembers(c, access, {
      notice: { kind: "error", message: "Enter a Stratum username, like @sam." },
      status: 400,
      form,
    });
  }
  const found = await getUserByUsername(c.env.DB, name, logger);
  if (!found.success) {
    return renderMembers(c, access, {
      notice: { kind: "error", message: `${NO_SUCH_USERNAME_MESSAGE}.` },
      status: 404,
      form,
    });
  }
  let added: boolean;
  try {
    added = await addOrgMemberIfAbsent(c.env.DB, org.id, found.data.id, role);
  } catch (error) {
    logger.error("Could not add an org member", error instanceof Error ? error : undefined);
    return serverErrorResponse(c);
  }
  if (!added) {
    return renderMembers(c, access, {
      notice: {
        kind: "error",
        message: `@${found.data.username} is already in this organization. Change their role in the list.`,
      },
      status: 409,
    });
  }
  await recordAudit(c.env.DB, logger, {
    action: "org.member.added",
    actorType: "user",
    actorId: user.id,
    subject: org.id,
    orgId: org.id,
    detail: { userId: found.data.id, role, via: "page" },
  });
  return c.redirect(
    `/orgs/${org.slug}/members?added=${encodeURIComponent(found.data.username)}`,
    303,
  );
});

app.post("/:slug/members/:uid/role", bodyLimit({ maxSize: 1024 }), async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { org, user, logger } = access;
  const uid = c.req.param("uid");
  const body = await c.req.parseBody();
  const role = body.role;
  if (role !== "member" && role !== "admin") {
    return renderMembers(c, access, {
      notice: { kind: "error", message: "Choose Member or Admin." },
      status: 400,
    });
  }
  let outcome: Awaited<ReturnType<typeof setOrgMemberRole>>;
  try {
    outcome = await setOrgMemberRole(c.env.DB, org.id, uid, role, user.id);
  } catch (error) {
    logger.error(
      "Could not change an org member's role",
      error instanceof Error ? error : undefined,
    );
    return serverErrorResponse(c);
  }
  if (outcome === "not_member") {
    return renderMembers(c, access, {
      notice: { kind: "error", message: "That person is no longer in this organization." },
      status: 404,
    });
  }
  if (outcome === "last_admin") {
    return renderMembers(c, access, {
      notice: { kind: "error", message: LAST_ADMIN_MESSAGE },
      status: 409,
    });
  }
  if (outcome === "owner") {
    return renderMembers(c, access, {
      notice: { kind: "error", message: OWNER_DEMOTION_MESSAGE },
      status: 409,
    });
  }
  if (outcome === "changed") {
    await recordAudit(c.env.DB, logger, {
      action: "org.member.role_changed",
      actorType: "user",
      actorId: user.id,
      subject: org.id,
      orgId: org.id,
      detail: {
        userId: uid,
        role,
        previousRole: role === "admin" ? "member" : "admin",
        via: "page",
      },
    });
  }
  const target = await getUser(c.env.DB, uid, logger);
  const name = target.success ? target.data.username : "";
  return c.redirect(
    `/orgs/${org.slug}/members?changed=${encodeURIComponent(name)}&role=${role}`,
    303,
  );
});

/**
 * The notice a team action's redirect asked for, shown only when the org's
 * teams say it's true now, so a crafted link can't put other words on the
 * page (SI-281). Null when there's nothing to show.
 */
async function teamNoticeFromQuery(
  c: AppContext,
  access: NonNullable<Access>,
): Promise<OrgMembersNotice | null> {
  const did = c.req.query("team_did");
  if (did === undefined) return null;
  if (did === "deleted") {
    // Only for a team of this org that is gone and was deleted on the record.
    const id = c.req.query("team") ?? "";
    if (!/^team_[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
    const gone = (await orgTeam(c, access.logger, access.org.id, id).catch(() => null)) === null;
    const recorded = await c.env.DB.prepare(
      "SELECT 1 AS present FROM audit_log WHERE action = 'team.deleted' AND subject = ? AND org_id = ? LIMIT 1",
    )
      .bind(id, access.org.id)
      .first<{ present: number }>()
      .catch(() => null);
    return gone && recorded ? { kind: "team_deleted" } : null;
  }
  const team = await orgTeam(c, access.logger, access.org.id, c.req.query("team") ?? "").catch(
    () => null,
  );
  if (team === null) return null;
  if (did === "created") return { kind: "team_created", team: team.name };
  const username = c.req.query("user");
  if (username === undefined) return null;
  const members = await listOrgMembers(c.env.DB, access.org.id).catch(() => []);
  const member = members.find((m) => m.username === username);
  if (!member) return null;
  const inTeam = await listTeamMembers(c.env.DB, access.logger, team.id);
  if (!inTeam.success) return null;
  const isIn = inTeam.data.includes(member.userId);
  if (did === "added" && isIn) {
    return { kind: "team_member_added", team: team.name, username: member.username };
  }
  if (did === "removed" && !isIn) {
    return { kind: "team_member_removed", team: team.name, username: member.username };
  }
  return null;
}

const TEAM_PERMISSIONS = ["read", "write", "admin"] as const;

app.post("/:slug/teams", bodyLimit({ maxSize: 1024 }), async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { org, user, logger } = access;
  const body = await c.req.parseBody();
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 64) : "";
  const permissions = TEAM_PERMISSIONS.find((p) => p === body.permissions);
  if (permissions === undefined) {
    return renderMembers(c, access, {
      notice: { kind: "error", message: "Choose Read, Write or Admin for the team." },
      status: 400,
    });
  }
  const slug = teamSlugFromName(name);
  if (!name || !isValidSlug(slug)) {
    return renderMembers(c, access, {
      notice: {
        kind: "error",
        message: "Give the team a name with at least one letter or digit, like Engineering.",
      },
      status: 400,
    });
  }
  const existing = await listTeams(c.env.DB, logger, org.id);
  if (existing.success && existing.data.some((team) => team.slug === slug)) {
    return renderMembers(c, access, {
      notice: { kind: "error", message: `${org.name} already has a team called ${name}.` },
      status: 409,
    });
  }
  const created = await createTeam(c.env.DB, logger, org.id, name, slug, permissions);
  if (!created.success) {
    // Two creates at once: the unique (org, slug) index lets one through.
    if (/UNIQUE/i.test(created.error.message)) {
      return renderMembers(c, access, {
        notice: { kind: "error", message: `${org.name} already has a team called ${name}.` },
        status: 409,
      });
    }
    return serverErrorResponse(c);
  }
  // The same row the team API writes.
  await recordAudit(c.env.DB, logger, {
    action: "team.created",
    actorType: "user",
    actorId: user.id,
    subject: created.data.id,
    orgId: org.id,
    detail: { slug, permissions },
  });
  return teamsRedirect(c, org, { team_did: "created", team: created.data.id });
});

app.post("/:slug/teams/:id/members", bodyLimit({ maxSize: 1024 }), async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { org, user, logger } = access;
  const team = await orgTeam(c, logger, org.id, c.req.param("id") ?? "");
  if (team === null) return notFoundResponse(c);
  const body = await c.req.parseBody();
  const uid = typeof body.userId === "string" ? body.userId : "";
  // Only someone in the org: the page offers no one else, and a team row for
  // anyone else would give them nothing.
  const members = await listOrgMembers(c.env.DB, org.id).catch(() => null);
  if (members === null) return serverErrorResponse(c);
  const member = members.find((m) => m.userId === uid);
  if (!member) {
    return renderMembers(c, access, {
      notice: { kind: "error", message: "That person is no longer in this organization." },
      status: 404,
    });
  }
  // Checked again in the write itself, in case they leave the org meanwhile.
  const added = await addOrgTeamMember(c.env.DB, logger, team.id, member.userId);
  if (!added.success) return serverErrorResponse(c);
  if (added.data === "not_org_member") {
    return renderMembers(c, access, {
      notice: { kind: "error", message: "That person is no longer in this organization." },
      status: 404,
    });
  }
  await recordAudit(c.env.DB, logger, {
    action: "team.member.added",
    actorType: "user",
    actorId: user.id,
    subject: team.id,
    orgId: org.id,
    detail: { userId: member.userId, teamId: team.id, teamSlug: team.slug },
  });
  return teamsRedirect(c, org, { team_did: "added", team: team.id, user: member.username });
});

app.post("/:slug/teams/:id/members/:uid/remove", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { org, user, logger } = access;
  const team = await orgTeam(c, logger, org.id, c.req.param("id") ?? "");
  if (team === null) return notFoundResponse(c);
  const uid = c.req.param("uid");
  const removed = await removeTeamMember(c.env.DB, logger, team.id, uid);
  if (!removed.success) return serverErrorResponse(c);
  await recordAudit(c.env.DB, logger, {
    action: "team.member.removed",
    actorType: "user",
    actorId: user.id,
    subject: team.id,
    orgId: org.id,
    detail: { userId: uid, teamId: team.id, teamSlug: team.slug },
  });
  const target = await getUser(c.env.DB, uid, logger);
  return teamsRedirect(c, org, {
    team_did: "removed",
    team: team.id,
    user: target.success ? target.data.username : "",
  });
});

app.post("/:slug/teams/:id/delete", async (c) => {
  const access = await orgAdminSession(c);
  if (access === null) return notFoundResponse(c);
  const { org, user, logger } = access;
  const team = await orgTeam(c, logger, org.id, c.req.param("id") ?? "");
  if (team === null) return notFoundResponse(c);
  const deleted = await deleteTeam(c.env.DB, logger, team.id);
  if (!deleted.success) return serverErrorResponse(c);
  await recordAudit(c.env.DB, logger, {
    action: "team.deleted",
    actorType: "user",
    actorId: user.id,
    subject: team.id,
    orgId: org.id,
    detail: { slug: team.slug },
  });
  return teamsRedirect(c, org, { team_did: "deleted", team: team.id });
});

export { app as orgInvitesPageRouter };
