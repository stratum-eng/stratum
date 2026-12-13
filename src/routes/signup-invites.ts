/**
 * Invitations to sign up while sign-up is invite-only (SI-172).
 *
 *   GET    /api/admin/signup-invites        list every invite
 *   POST   /api/admin/signup-invites        { email } or { github }, optional { note }
 *   DELETE /api/admin/signup-invites/:id    withdraw an invite
 *
 * Administrators only: the ADMIN_API_KEY header or the ADMIN_EMAIL account,
 * as for the other `/api/admin` routes. Adding or withdrawing an invite takes
 * effect at once, with no deploy. Each change is audited.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { inviteOnlySignup } from "../beta/signup-access";
import { recordAudit } from "../storage/audit";
import {
  DuplicateInviteError,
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
    return ok({ inviteOnly: inviteOnlySignup(c.env), invites: await listSignupInvites(c.env.DB) });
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
  const email = typeof input.email === "string" ? input.email.trim() : undefined;
  const github =
    typeof input.github === "string" ? input.github.trim().replace(/^@/, "") : undefined;
  const note = typeof input.note === "string" ? input.note.trim() : undefined;

  if ((email === undefined || email === "") === (github === undefined || github === "")) {
    return badRequest("Give exactly one of email or github");
  }
  if (email !== undefined && email !== "" && !validateEmail(email, logger).success) {
    return badRequest("Not a valid email address");
  }
  if (github !== undefined && github !== "" && !GITHUB_LOGIN.test(github)) {
    return badRequest("Not a valid GitHub login");
  }
  if (note !== undefined && note.length > MAX_NOTE) {
    return badRequest(`note is at most ${MAX_NOTE} characters`);
  }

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
    return ok({ invite }, 201);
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
  if (!INVITE_ID.test(id)) return badRequest("Invalid invite id");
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
