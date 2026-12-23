/**
 * Invitations to sign up while sign-up is invite-only (SI-172).
 *
 *   GET    /api/admin/signup-invites        list every invite
 *   POST   /api/admin/signup-invites        { email } or { github }, optional { note, notify }
 *   DELETE /api/admin/signup-invites/:id    withdraw an invite, or an org's (`oinv_` id)
 *   POST   /api/admin/signup-invites/:id/resend  email an unused email invite again (SI-275)
 *
 * The list also carries `orgInvites`: the invites org admins sent their
 * teammates (SI-239), which admit through the same gate.
 *
 * Administrators only: the ADMIN_API_KEY header or the ADMIN_EMAIL account,
 * as for the other `/api/admin` routes. Adding or withdrawing an invite takes
 * effect at once, with no deploy. Each change is audited. Resending also
 * refuses agent credentials outright, whatever header rides along.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { inviteOnlySignup } from "../beta/signup-access";
import { getSignupInviteEmail } from "../email/templates";
import { insertAuditOncePerWindow, recordAudit } from "../storage/audit";
import {
  getOrgInvite,
  isOrgInviteId,
  listAllOrgInvites,
  orgInviteState,
  withdrawOrgInvite,
} from "../storage/org-invites";
import {
  createSignupInvite,
  DuplicateInviteError,
  deleteSignupInvite,
  getSignupInvite,
  listSignupInvites,
  type SignupInvite,
} from "../storage/signup-invites";
import type { Env } from "../types";
import { resolveAdminAuth } from "../utils/admin";
import { errorKind } from "../utils/error-fields";
import { createLogger, type Logger } from "../utils/logger";
import { badRequest, forbidden, internalError, notFound, ok } from "../utils/response";
import { validateEmail } from "../utils/validation";

const app = new Hono<{ Bindings: Env }>();

/** GitHub's own rule: 1-39 letters, digits or single hyphens, not at either end. */
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const INVITE_ID = /^sinv_[0-9a-f]{32}$/;
const MAX_NOTE = 200;

/** An invite as asked for: exactly one of an email or a GitHub login, and an optional note. */
export interface InviteInput {
  email?: string;
  github?: string;
  note?: string;
}

/**
 * Check an invite request the way the API does, for the API and the admin
 * page (SI-221) alike. Trims each value and drops a GitHub login's leading `@`.
 */
export function parseInviteInput(
  input: InviteInput,
  logger: Logger,
): { ok: true; value: InviteInput } | { ok: false; message: string } {
  const email = input.email?.trim();
  const github = input.github?.trim().replace(/^@/, "");
  const note = input.note?.trim();
  if ((email === undefined || email === "") === (github === undefined || github === "")) {
    return { ok: false, message: "Give exactly one of email or github" };
  }
  if (email !== undefined && email !== "" && !validateEmail(email, logger).success) {
    return { ok: false, message: "Not a valid email address" };
  }
  if (github !== undefined && github !== "" && !GITHUB_LOGIN.test(github)) {
    return { ok: false, message: "Not a valid GitHub login" };
  }
  if (note !== undefined && note.length > MAX_NOTE) {
    return { ok: false, message: `note is at most ${MAX_NOTE} characters` };
  }
  return {
    ok: true,
    value: {
      ...(email ? { email } : {}),
      ...(github ? { github } : {}),
      ...(note ? { note } : {}),
    },
  };
}

/** An invite id as `createSignupInvite` makes them. */
export function isInviteId(id: string): boolean {
  return INVITE_ID.test(id);
}

/**
 * What became of the email to a new invite (SI-222): `sent`; `skipped` when
 * the invite is for a GitHub login or the admin asked for no email;
 * `not_configured` when this instance has no `EMAIL` binding or
 * `EMAIL_FROM_ADDRESS`; `failed` when the send threw. The invite stands in
 * every case.
 */
export type InviteEmailOutcome = "sent" | "skipped" | "not_configured" | "failed";

/**
 * Email the person a new invite admits, with where to sign up and the quick
 * start for invited teams. Only for an email invite, and only for one just
 * created, so adding an address again sends nothing. Never throws.
 */
export async function emailSignupInvite(
  env: Pick<Env, "EMAIL" | "EMAIL_FROM_ADDRESS" | "APP_URL">,
  invite: SignupInvite,
  requestUrl: string,
  logger: Logger,
): Promise<InviteEmailOutcome> {
  if (invite.email === null) return "skipped";
  const from = env.EMAIL_FROM_ADDRESS;
  if (!env.EMAIL || !from) return "not_configured";
  try {
    const origin = env.APP_URL?.trim() ? env.APP_URL.trim() : requestUrl;
    const content = getSignupInviteEmail({
      email: invite.email,
      signupUrl: new URL("/auth/signup", origin).toString(),
    });
    await env.EMAIL.send({
      to: invite.email,
      from: { email: from, name: "Stratum" },
      subject: content.subject,
      text: content.text,
      html: content.html,
    });
    return "sent";
  } catch (error) {
    // Name and code only: the mail binding's message can quote the address.
    logger.error("Could not email a sign-up invite", undefined, {
      inviteId: invite.id,
      ...errorKind(error),
    });
    return "failed";
  }
}

/** How long after one resend of an invite the next is refused (SI-275). */
export const RESEND_INTERVAL_SECONDS = 10 * 60;

export type ResendSignupInviteResult =
  | { ok: true; invite: SignupInvite; emailed: InviteEmailOutcome }
  | { ok: false; reason: "not_found" | "used" | "no_email" | "failed" }
  | { ok: false; reason: "too_soon"; retryAfterSeconds: number };

/**
 * Seconds until an invite may be resent again, from its newest
 * `signup_invite.resent` row: at least a minute, at most the full interval,
 * and the full interval when the row can't be read.
 */
async function resendRetryAfter(env: Env, inviteId: string, now: Date): Promise<number> {
  try {
    const row = await env.DB.prepare(
      "SELECT MAX(created_at) AS last FROM audit_log WHERE action = ? AND subject = ? AND org_id IS NULL",
    )
      .bind("signup_invite.resent", inviteId)
      .first<{ last: string | null }>();
    const since = Math.floor((now.getTime() - Date.parse(row?.last ?? "")) / 1000);
    const left = Number.isFinite(since) ? RESEND_INTERVAL_SECONDS - since : RESEND_INTERVAL_SECONDS;
    return Math.min(RESEND_INTERVAL_SECONDS, Math.max(60, left));
  } catch {
    return RESEND_INTERVAL_SECONDS;
  }
}

/**
 * Email an unused email invite again (SI-275), for the admin API and the
 * `/admin/invites` page alike. The email goes only to the address the invite
 * holds, through {@link emailSignupInvite}. Nothing written names the address.
 *
 * At most one resend per invite in ten minutes. The limit is the
 * `signup_invite.resent` audit row itself, written BEFORE the send by one
 * guarded statement (`INSERT … SELECT … WHERE NOT EXISTS` on that invite's
 * rows from the last ten minutes, as `recordAuditOncePerWindow` does). D1
 * runs a statement atomically and serializes writes, so of two requests at
 * the same moment exactly one writes the row and sends; the other is refused.
 * The audit trail is append-only, so the row can't be amended afterwards:
 * what became of the email is recorded in a `signup_invite.resend_outcome`
 * row (the outcome and the credential, never the address).
 *
 * The row stays when the send fails, so a broken mail setup is not retried
 * in a loop; the admin waits ten minutes or tells the person directly. An
 * instance with no email set up takes no `resent` row, since nothing was
 * sent, and records only the outcome. A failed reservation refuses the
 * resend rather than risk sending without a limit.
 */
export async function resendSignupInvite(
  env: Env,
  id: string,
  requestUrl: string,
  actor: { actorId?: string; via: string },
  logger: Logger,
  now: Date = new Date(),
): Promise<ResendSignupInviteResult> {
  let invite: SignupInvite | null;
  try {
    invite = await getSignupInvite(env.DB, id);
  } catch (error) {
    logger.error("Could not read a sign-up invite", error instanceof Error ? error : undefined);
    return { ok: false, reason: "failed" };
  }
  // A withdrawn invite was deleted, so it reads as not found.
  if (invite === null) return { ok: false, reason: "not_found" };
  if (invite.acceptedAt !== null) return { ok: false, reason: "used" };
  if (invite.email === null) return { ok: false, reason: "no_email" };

  const who = {
    actorType: actor.actorId !== undefined ? ("user" as const) : ("system" as const),
    ...(actor.actorId !== undefined ? { actorId: actor.actorId } : {}),
    subject: invite.id,
  };
  let emailed: InviteEmailOutcome;
  if (!env.EMAIL || !env.EMAIL_FROM_ADDRESS) {
    emailed = "not_configured";
  } else {
    let reserved: boolean;
    try {
      reserved = await insertAuditOncePerWindow(
        env.DB,
        { action: "signup_invite.resent", ...who, detail: { via: actor.via } },
        new Date(now.getTime() - RESEND_INTERVAL_SECONDS * 1000).toISOString(),
        now.toISOString(),
      );
    } catch (error) {
      logger.error(
        "Could not take the resend limit for a sign-up invite",
        error instanceof Error ? error : undefined,
        { inviteId: invite.id },
      );
      return { ok: false, reason: "failed" };
    }
    if (!reserved) {
      return {
        ok: false,
        reason: "too_soon",
        retryAfterSeconds: await resendRetryAfter(env, invite.id, now),
      };
    }
    emailed = await emailSignupInvite(env, invite, requestUrl, logger);
  }

  await recordAudit(env.DB, logger, {
    action: "signup_invite.resend_outcome",
    ...who,
    detail: { emailed, via: actor.via },
  });
  return { ok: true, invite, emailed };
}

type AdminContext = {
  env: Env;
  req: { header: (n: string) => string | undefined; path: string; method: string };
  get: (k: "userId") => string | undefined;
};

async function requireAdmin(
  c: AdminContext,
): Promise<{ ok: true; logger: Logger; actorId?: string; via: string } | { ok: false }> {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });
  const userId = c.get("userId");
  const header = c.req.header("X-Admin-API-Key");
  const auth = await resolveAdminAuth(
    c.env,
    {
      ...(header !== undefined ? { adminApiKeyHeader: header } : {}),
      ...(userId !== undefined ? { userId } : {}),
    },
    logger,
  );
  if (!auth.authorized || auth.via === undefined) return { ok: false };
  // Credit the credential that granted access, not whatever session rode along.
  return auth.via === "user" && userId !== undefined
    ? { ok: true, logger, actorId: userId, via: "user" }
    : { ok: true, logger, via: "api-key" };
}

app.get("/", async (c) => {
  const auth = await requireAdmin(c);
  if (!auth.ok) return forbidden("Administrator access required");
  try {
    const now = new Date();
    return ok({
      inviteOnly: await inviteOnlySignup(c.env),
      invites: await listSignupInvites(c.env.DB),
      orgInvites: (await listAllOrgInvites(c.env.DB)).map((invite) => ({
        ...invite,
        state: orgInviteState(invite, now),
      })),
    });
  } catch (error) {
    auth.logger.error("Could not list sign-up invites", error instanceof Error ? error : undefined);
    return internalError("Could not list invites");
  }
});

app.post("/", bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
  const auth = await requireAdmin(c);
  if (!auth.ok) return forbidden("Administrator access required");
  const { logger } = auth;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return badRequest("Send a JSON body with email or github");
  }
  const input = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const parsed = parseInviteInput(
    {
      ...(typeof input.email === "string" ? { email: input.email } : {}),
      ...(typeof input.github === "string" ? { github: input.github } : {}),
      ...(typeof input.note === "string" ? { note: input.note } : {}),
    },
    logger,
  );
  if (!parsed.ok) return badRequest(parsed.message);
  const { email, github, note } = parsed.value;
  if (input.notify !== undefined && typeof input.notify !== "boolean") {
    return badRequest("notify must be true or false");
  }
  const notify = input.notify !== false;

  try {
    const invite = await createSignupInvite(c.env.DB, {
      ...(email ? { email } : {}),
      ...(github ? { githubLogin: github } : {}),
      ...(note ? { note } : {}),
      ...(auth.actorId !== undefined
        ? { invitedBy: auth.actorId }
        : { invitedBy: "admin-api-key" }),
    });
    await recordAudit(c.env.DB, logger, {
      action: "signup_invite.created",
      actorType: auth.actorId !== undefined ? "user" : "system",
      ...(auth.actorId !== undefined ? { actorId: auth.actorId } : {}),
      subject: invite.id,
      detail: { kind: invite.email ? "email" : "github", via: auth.via },
    });
    const emailed = notify ? await emailSignupInvite(c.env, invite, c.req.url, logger) : "skipped";
    return ok({ invite, emailed }, 201);
  } catch (error) {
    if (error instanceof DuplicateInviteError) {
      return c.json({ error: "Already invited", code: "ALREADY_INVITED" }, 409);
    }
    logger.error("Could not create a sign-up invite", error instanceof Error ? error : undefined);
    return internalError("Could not create the invite");
  }
});

app.delete("/:id", async (c) => {
  const auth = await requireAdmin(c);
  if (!auth.ok) return forbidden("Administrator access required");
  const id = c.req.param("id");
  if (isOrgInviteId(id)) {
    let orgId: string;
    try {
      const invite = await getOrgInvite(c.env.DB, id);
      if (invite === null || !(await withdrawOrgInvite(c.env.DB, id))) {
        return notFound("Invite", id);
      }
      orgId = invite.orgId;
    } catch (error) {
      auth.logger.error(
        "Could not withdraw an org invite",
        error instanceof Error ? error : undefined,
      );
      return internalError("Could not withdraw the invite");
    }
    await recordAudit(c.env.DB, auth.logger, {
      action: "org_invite.withdrawn",
      actorType: auth.actorId !== undefined ? "user" : "system",
      ...(auth.actorId !== undefined ? { actorId: auth.actorId } : {}),
      subject: id,
      orgId,
      detail: { via: auth.via },
    });
    return ok({ deleted: true });
  }
  if (!isInviteId(id)) return badRequest("Invalid invite id");
  try {
    if (!(await deleteSignupInvite(c.env.DB, id))) return notFound("Invite", id);
  } catch (error) {
    auth.logger.error(
      "Could not delete a sign-up invite",
      error instanceof Error ? error : undefined,
    );
    return internalError("Could not delete the invite");
  }
  await recordAudit(c.env.DB, auth.logger, {
    action: "signup_invite.deleted",
    actorType: auth.actorId !== undefined ? "user" : "system",
    ...(auth.actorId !== undefined ? { actorId: auth.actorId } : {}),
    subject: id,
    detail: { via: auth.via },
  });
  return ok({ deleted: true });
});

app.post("/:id/resend", async (c) => {
  // An agent acts for its owner but is not the instance administrator: refused
  // before any admin check, even with the admin API key header attached.
  if (c.get("agentId") !== undefined) {
    return c.json(
      { error: "Agent credentials cannot resend invites", code: "AGENT_NOT_ALLOWED" },
      403,
    );
  }
  const auth = await requireAdmin(c);
  if (!auth.ok) return forbidden("Administrator access required");
  const id = c.req.param("id");
  if (!isInviteId(id)) return badRequest("Invalid invite id");
  const sent = await resendSignupInvite(
    c.env,
    id,
    c.req.url,
    { ...(auth.actorId !== undefined ? { actorId: auth.actorId } : {}), via: auth.via },
    auth.logger,
  );
  if (sent.ok) return ok({ resent: true, emailed: sent.emailed });
  switch (sent.reason) {
    case "not_found":
      return notFound("Invite", id);
    case "used":
      return c.json({ error: "This invite was already used", code: "INVITE_USED" }, 409);
    case "no_email":
      return c.json(
        {
          error: "A GitHub invite has no email to resend; send the person the sign-up link",
          code: "INVITE_HAS_NO_EMAIL",
        },
        409,
      );
    case "too_soon":
      return c.json(
        {
          error: "This invite was emailed in the last 10 minutes",
          code: "RESEND_TOO_SOON",
        },
        429,
        { "Retry-After": String(sent.retryAfterSeconds) },
      );
    default:
      return internalError("Could not resend the invite");
  }
});

export { app as signupInvitesRouter };
