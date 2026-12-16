/**
 * The sign-up invites page for the instance administrator (SI-221).
 *
 *   GET  /admin/invites                  list every invite, and the add form
 *   GET  /admin/invites?withdraw=:id     the same, with a confirm card for one unused invite
 *   POST /admin/invites                  add an invite by email or GitHub login
 *   POST /admin/invites/:id/withdraw     withdraw an unused invite
 *   POST /admin/invites/:id/resend       email an unused email invite again (SI-275)
 *
 * Shown only to the `ADMIN_EMAIL` account signed in with a browser session:
 * everyone else, signed in or not, gets the ordinary 404, so the page's
 * existence is not advertised. The admin API key does not open it; that key
 * is for `/api/admin/signup-invites`, which this page mirrors without a new
 * API. Forms are guarded by the app-wide same-origin check (csrfMiddleware).
 * Each add, withdrawal and resend is audited as the API's are.
 */
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { inviteOnlySignup } from "../beta/signup-access";
import { recordAudit } from "../storage/audit";
import {
  type OrgInvite,
  getOrgInvite,
  isOrgInviteId,
  listAllOrgInvites,
  orgInviteState,
  withdrawOrgInvite,
} from "../storage/org-invites";
import { findOrgSlugById } from "../storage/orgs";
import {
  DuplicateInviteError,
  type SignupInvite,
  createSignupInvite,
  deleteUnusedSignupInvite,
  listSignupInvites,
} from "../storage/signup-invites";
import { getUser } from "../storage/users";
import type { Env } from "../types";
import {
  type AdminInviteRow,
  type AdminInvitesNotice,
  AdminInvitesPage,
} from "../ui/pages/admin-invites";
import { notFoundResponse, serverErrorResponse } from "../ui/pages/error";
import { resolveAdminAuth } from "../utils/admin";
import { type Logger, createLogger } from "../utils/logger";
import {
  type InviteEmailOutcome,
  emailSignupInvite,
  isInviteId,
  parseInviteInput,
  resendSignupInvite,
} from "./signup-invites";

type AppContext = Context<{ Bindings: Env }>;

const app = new Hono<{ Bindings: Env }>();

interface AdminUser {
  id: string;
  email: string;
  username: string;
  displayName?: string | undefined;
}

/** The signed-in administrator, or null for anyone else (who then gets a 404). */
async function adminSession(c: AppContext, logger: Logger): Promise<AdminUser | null> {
  const userId = c.get("userId");
  if (userId === undefined || c.get("authVia") !== "session") return null;
  const auth = await resolveAdminAuth(c.env, { userId }, logger);
  if (!auth.authorized || auth.via !== "user") return null;
  const user = await getUser(c.env.DB, userId, logger);
  if (!user.success) return null;
  return {
    id: user.data.id,
    email: user.data.email,
    username: user.data.username,
    ...(user.data.displayName ? { displayName: user.data.displayName } : {}),
  };
}

function inviteeOf(invite: SignupInvite): string {
  if (invite.email !== null) return invite.email;
  // An accepted invite's address is removed once the account exists (SI-249).
  return invite.githubLogin !== null ? `@${invite.githubLogin}` : "Address removed";
}

/** Who added each invite, by username: one lookup per distinct account. */
async function toRows(
  c: AppContext,
  logger: Logger,
  invites: SignupInvite[],
): Promise<AdminInviteRow[]> {
  const names = new Map<string, string>();
  for (const id of new Set(invites.flatMap((invite) => invite.invitedBy ?? []))) {
    if (id === "admin-api-key") {
      names.set(id, "Admin API key");
      continue;
    }
    const user = await getUser(c.env.DB, id, logger);
    names.set(id, user.success ? `@${user.data.username}` : "Unknown");
  }
  return invites.map((invite) => ({
    id: invite.id,
    invitee: inviteeOf(invite),
    note: invite.note,
    invitedBy: invite.invitedBy !== null ? (names.get(invite.invitedBy) ?? "Unknown") : "Unknown",
    createdAt: invite.createdAt,
    acceptedAt: invite.acceptedAt,
    // Only an unused email invite has an email to send again (SI-275).
    ...(invite.email !== null && invite.acceptedAt === null ? { resendable: true } : {}),
  }));
}

/** An org's invites (SI-239) as rows: the note names the org and the role. */
async function orgRows(
  c: AppContext,
  logger: Logger,
  invites: OrgInvite[],
): Promise<AdminInviteRow[]> {
  const now = new Date();
  const slugs = new Map<string, string>();
  for (const orgId of new Set(invites.map((invite) => invite.orgId))) {
    const slug = await findOrgSlugById(c.env.DB, logger, orgId);
    slugs.set(orgId, slug.success && slug.data !== null ? slug.data : "a deleted org");
  }
  const names = new Map<string, string>();
  for (const id of new Set(invites.map((invite) => invite.invitedBy))) {
    const user = await getUser(c.env.DB, id, logger);
    names.set(id, user.success ? `@${user.data.username}` : "Unknown");
  }
  return invites.map((invite) => {
    const state = orgInviteState(invite, now);
    return {
      id: invite.id,
      invitee: invite.email ?? `@${invite.githubLogin ?? invite.githubId} on GitHub`,
      note: `Org ${slugs.get(invite.orgId) ?? "unknown"}, as ${invite.role}`,
      invitedBy: names.get(invite.invitedBy) ?? "Unknown",
      createdAt: invite.createdAt,
      acceptedAt: invite.acceptedAt,
      ...(state === "withdrawn" ? { closed: "Withdrawn" } : {}),
      ...(state === "expired" ? { closed: "Expired" } : {}),
    };
  });
}

async function renderPage(
  c: AppContext,
  logger: Logger,
  user: AdminUser,
  opts: {
    notice?: AdminInvitesNotice;
    form?: { invitee: string; note: string; notify: boolean };
    withdraw?: string;
    status?: 200 | 400 | 404 | 409 | 429;
  } = {},
): Promise<Response> {
  let rows: AdminInviteRow[];
  try {
    rows = [
      ...(await toRows(c, logger, await listSignupInvites(c.env.DB))),
      ...(await orgRows(c, logger, await listAllOrgInvites(c.env.DB))),
    ];
  } catch (error) {
    logger.error("Could not list sign-up invites", error instanceof Error ? error : undefined);
    return serverErrorResponse(c);
  }
  const confirm =
    opts.withdraw !== undefined
      ? rows.find((row) => row.id === opts.withdraw && row.acceptedAt === null && !row.closed)
      : undefined;
  const inviteOnly = await inviteOnlySignup(c.env);
  return c.html(
    <AdminInvitesPage
      user={user}
      invites={rows}
      inviteOnly={inviteOnly}
      {...(opts.notice !== undefined ? { notice: opts.notice } : {})}
      {...(opts.form !== undefined ? { form: opts.form } : {})}
      {...(confirm !== undefined ? { confirm } : {})}
    />,
    opts.status ?? 200,
  );
}

const EMAIL_OUTCOMES: ReadonlySet<InviteEmailOutcome> = new Set([
  "sent",
  "skipped",
  "not_configured",
  "failed",
]);

function loggerFor(c: AppContext): Logger {
  return createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });
}

app.get("/", async (c) => {
  const logger = loggerFor(c);
  const user = await adminSession(c, logger);
  if (user === null) return notFoundResponse(c);
  const added = c.req.query("added");
  const resent = c.req.query("resent");
  const withdraw = c.req.query("withdraw");
  const emailedQuery = c.req.query("emailed");
  const emailed: InviteEmailOutcome = EMAIL_OUTCOMES.has(emailedQuery as InviteEmailOutcome)
    ? (emailedQuery as InviteEmailOutcome)
    : "skipped";
  const notice: AdminInvitesNotice | undefined =
    added !== undefined && added !== ""
      ? { kind: "added", invitee: added.slice(0, 254), emailed }
      : resent !== undefined && resent !== ""
        ? { kind: "resent", invitee: resent.slice(0, 254), emailed }
        : c.req.query("withdrawn") === "1"
          ? { kind: "withdrawn" }
          : undefined;
  return renderPage(c, logger, user, {
    ...(notice !== undefined ? { notice } : {}),
    ...(withdraw !== undefined && (isInviteId(withdraw) || isOrgInviteId(withdraw))
      ? { withdraw }
      : {}),
  });
});

app.post("/", bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
  const logger = loggerFor(c);
  const user = await adminSession(c, logger);
  if (user === null) return notFoundResponse(c);

  const body = await c.req.parseBody();
  const invitee = typeof body.invitee === "string" ? body.invitee.trim() : "";
  const note = typeof body.note === "string" ? body.note : "";
  const notify = body.notify === "on";
  // An `@` after the first character is an email; anything else is a GitHub
  // login, with or without its leading `@`.
  const isEmail = invitee.indexOf("@") > 0;
  const parsed = parseInviteInput(
    { ...(isEmail ? { email: invitee } : { github: invitee }), note },
    logger,
  );
  const form = { invitee, note, notify };
  if (!parsed.ok) {
    const message =
      invitee === ""
        ? "Enter an email address or a GitHub login."
        : parsed.message === "note is at most 200 characters"
          ? "The note can be at most 200 characters."
          : `${parsed.message}.`;
    return renderPage(c, logger, user, { notice: { kind: "error", message }, form, status: 400 });
  }

  const { email, github } = parsed.value;
  try {
    const invite = await createSignupInvite(c.env.DB, {
      ...(email ? { email } : {}),
      ...(github ? { githubLogin: github } : {}),
      ...(parsed.value.note ? { note: parsed.value.note } : {}),
      invitedBy: user.id,
    });
    await recordAudit(c.env.DB, logger, {
      action: "signup_invite.created",
      actorType: "user",
      actorId: user.id,
      subject: invite.id,
      detail: { kind: invite.email ? "email" : "github", via: "page" },
    });
    const emailed = notify ? await emailSignupInvite(c.env, invite, c.req.url, logger) : "skipped";
    const query = new URLSearchParams({ added: inviteeOf(invite), emailed });
    return c.redirect(`/admin/invites?${query.toString()}`, 303);
  } catch (error) {
    if (error instanceof DuplicateInviteError) {
      return renderPage(c, logger, user, {
        notice: { kind: "error", message: `${invitee} is already invited.` },
        form,
        status: 409,
      });
    }
    logger.error("Could not create a sign-up invite", error instanceof Error ? error : undefined);
    return serverErrorResponse(c);
  }
});

app.post("/:id/withdraw", async (c) => {
  const logger = loggerFor(c);
  const user = await adminSession(c, logger);
  if (user === null) return notFoundResponse(c);
  const id = c.req.param("id");
  if (isOrgInviteId(id)) return withdrawOrgInviteFromPage(c, logger, user, id);
  if (!isInviteId(id)) return notFoundResponse(c);

  try {
    const invite = (await listSignupInvites(c.env.DB)).find((row) => row.id === id);
    if (invite === undefined) return notFoundResponse(c);
    if (invite.acceptedAt !== null) {
      return renderPage(c, logger, user, {
        notice: {
          kind: "error",
          message: `The invite for ${inviteeOf(invite)} was already used, so it stays.`,
        },
        status: 409,
      });
    }
    // Conditional on still being unused: a sign-up that took it since the
    // read above keeps its record, and the page says it stays.
    if (!(await deleteUnusedSignupInvite(c.env.DB, id))) {
      return renderPage(c, logger, user, {
        notice: {
          kind: "error",
          message: `The invite for ${inviteeOf(invite)} was used or closed just now, so it stays.`,
        },
        status: 409,
      });
    }
  } catch (error) {
    logger.error("Could not withdraw a sign-up invite", error instanceof Error ? error : undefined);
    return serverErrorResponse(c);
  }
  await recordAudit(c.env.DB, logger, {
    action: "signup_invite.deleted",
    actorType: "user",
    actorId: user.id,
    subject: id,
    detail: { via: "page" },
  });
  return c.redirect("/admin/invites?withdrawn=1", 303);
});

app.post("/:id/resend", async (c) => {
  const logger = loggerFor(c);
  const user = await adminSession(c, logger);
  if (user === null) return notFoundResponse(c);
  const id = c.req.param("id");
  // An org's invite is resent from its org's own page, not here.
  if (!isInviteId(id)) return notFoundResponse(c);

  const sent = await resendSignupInvite(
    c.env,
    id,
    c.req.url,
    { actorId: user.id, via: "page" },
    logger,
  );
  if (sent.ok) {
    const query = new URLSearchParams({ resent: inviteeOf(sent.invite), emailed: sent.emailed });
    return c.redirect(`/admin/invites?${query.toString()}`, 303);
  }
  if (sent.reason === "failed") return serverErrorResponse(c);
  const refusals = {
    not_found: { status: 404, message: "That invite was withdrawn or no longer exists." },
    used: { status: 409, message: "That invite was already used, so there is nothing to resend." },
    no_email: {
      status: 409,
      message: "A GitHub invite has no email to resend. Send them the sign-up link instead.",
    },
    too_soon: {
      status: 429,
      message: "That invite was emailed in the last 10 minutes. Try again later.",
    },
  } as const;
  const refusal = refusals[sent.reason];
  return renderPage(c, logger, user, {
    notice: { kind: "error", message: refusal.message },
    status: refusal.status,
  });
});

/** The instance administrator withdrawing an org's invite (SI-239). */
async function withdrawOrgInviteFromPage(
  c: AppContext,
  logger: Logger,
  user: AdminUser,
  id: string,
): Promise<Response> {
  let invite: OrgInvite | null;
  try {
    invite = await getOrgInvite(c.env.DB, id);
    if (invite === null) return notFoundResponse(c);
    if (orgInviteState(invite) !== "open" && orgInviteState(invite) !== "expired") {
      return renderPage(c, logger, user, {
        notice: {
          kind: "error",
          message: `The invite for ${invite.email} was already used or withdrawn, so it stays.`,
        },
        status: 409,
      });
    }
    if (!(await withdrawOrgInvite(c.env.DB, id))) {
      return renderPage(c, logger, user, {
        notice: {
          kind: "error",
          message: `The invite for ${invite.email} was used or closed just now, so it stays.`,
        },
        status: 409,
      });
    }
  } catch (error) {
    logger.error("Could not withdraw an org invite", error instanceof Error ? error : undefined);
    return serverErrorResponse(c);
  }
  await recordAudit(c.env.DB, logger, {
    action: "org_invite.withdrawn",
    actorType: "user",
    actorId: user.id,
    subject: id,
    orgId: invite.orgId,
    detail: { via: "admin-page" },
  });
  return c.redirect("/admin/invites?withdrawn=1", 303);
}

export { app as adminInvitesRouter };
