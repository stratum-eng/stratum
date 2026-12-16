/**
 * Invitations to sign up while sign-up is invite-only (SI-172).
 *
 *   GET    /api/admin/signup-invites        list every invite
 *   POST   /api/admin/signup-invites        { email } or { github }, optional { note, notify }
 *   DELETE /api/admin/signup-invites/:id    withdraw an invite, or an org's (`oinv_` id)
 *
 * The list also carries `orgInvites`: the invites org admins sent their
 * teammates (SI-239), which admit through the same gate.
 *
 * Administrators only: the ADMIN_API_KEY header or the ADMIN_EMAIL account,
 * as for the other `/api/admin` routes. Adding or withdrawing an invite takes
 * effect at once, with no deploy. Each change is audited.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { inviteOnlySignup } from "../beta/signup-access";
import { getSignupInviteEmail } from "../email/templates";
import { recordAudit } from "../storage/audit";
import {
  getOrgInvite,
  isOrgInviteId,
  listAllOrgInvites,
  orgInviteState,
  withdrawOrgInvite,
} from "../storage/org-invites";
import {
  DuplicateInviteError,
  type SignupInvite,
  createSignupInvite,
  deleteSignupInvite,
  listSignupInvites,
} from "../storage/signup-invites";
import type { Env } from "../types";
import { resolveAdminAuth } from "../utils/admin";
import { type Logger, createLogger } from "../utils/logger";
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
    logger.error("Could not email a sign-up invite", error instanceof Error ? error : undefined, {
      inviteId: invite.id,
    });
    return "failed";
  }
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

export { app as signupInvitesRouter };
