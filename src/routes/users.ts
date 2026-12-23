import type { Context } from "hono";
import { Hono } from "hono";
import { buildUsageReport } from "../billing/usage-report";
import { cannotMintLegacyCredential } from "../middleware/auth";
import {
  credentialMintRefused,
  mintFactorsOf,
  orgBlockingCredentialMint,
} from "../services/org-second-factor";
import {
  checkTokenLifetimeForMint,
  TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT,
  tokenLifetimeMintRefusalMessage,
  tokenLifetimeRefusalMessage,
} from "../services/org-token-lifetime";
import { notifySecurityEvent } from "../services/security-notices";
import {
  describeTokenBindings,
  parseBindingRequest,
  resolveBindingRequest,
} from "../services/token-binding";
import { getAgent } from "../storage/agents";
import {
  apiTokenCanDeleteAccount,
  createApiToken,
  listApiTokens,
  MAX_TOKEN_EXPIRY_DAYS,
  MIN_TOKEN_EXPIRY_DAYS,
  revokeApiToken,
} from "../storage/api-tokens";
import { recordAudit } from "../storage/audit";
import { createDeletionJob } from "../storage/deletion-jobs";
import { listOrgMembershipsForUser } from "../storage/orgs";
import { usernameNamespaceTaken } from "../storage/project-namespace";
import {
  disableLegacyToken,
  getUser,
  getUserByUsername,
  markUserDeleting,
  rotateUserToken,
} from "../storage/users";
import type { ApiTokenScope, Env } from "../types";
import { credentialBindingFrom } from "../utils/authz";
import { createLogger, type Logger } from "../utils/logger";
import { readJsonWithLimit } from "../utils/request-body";
import { badRequest, internalError, notFound, ok } from "../utils/response";
import { validateUsername } from "../utils/username-validation";

const app = new Hono<{ Bindings: Env }>();

// A backstop against an unbounded read, not a real limit: this route reads back
// only a short confirmation value, so 1 MiB is already far more headroom than
// any request matching the route's contract could use.
const MAX_ACCOUNT_DELETE_BODY_BYTES = 1024 * 1024;

// NOTE: user creation has no API route. Accounts are bootstrapped only through
// verified flows (`/auth/github`, `/auth/google`, `/auth/email` magic link, and
// the localhost-gated `/dev-login`). API tokens are issued only to an
// authenticated caller — see `POST /me/rotate-token` below and `POST /api/agents`.
// An unauthenticated `email → token` endpoint previously lived here; it let
// anyone mint a working token, bypass the closed beta, and squat emails.

/**
 * `{ orgs: [{ slug, role }] }` for `whoami` (SI-285): the organizations the
 * user (or an agent's owner) belongs to, so an agent can find its team's
 * projects. A token bound to one org lists only that org, and one bound to a
 * project lists none, so a binding never learns about the rest of the
 * account. Left out when the read fails, rather than answering "none".
 */
async function orgsField(
  c: Context<{ Bindings: Env }>,
  userId: string,
  logger: Logger,
): Promise<{ orgs?: Array<{ slug: string; role: string }> }> {
  let memberships: Awaited<ReturnType<typeof listOrgMembershipsForUser>>;
  try {
    memberships = await listOrgMembershipsForUser(c.env.DB, userId);
  } catch (error) {
    logger.warn("Could not list the caller's organizations for whoami", {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
  const binding = credentialBindingFrom(c);
  const visible = memberships.filter((m) =>
    binding.kind === "unbound" ? true : binding.kind === "org" ? m.orgId === binding.orgId : false,
  );
  return { orgs: visible.map(({ slug, role }) => ({ slug, role })) };
}

/**
 * The credential this request authenticated with (SI-448), for `whoami`: its
 * kind, scope, expiry and binding, so a caller can tell before starting long
 * work (the cutover's preflight, say) whether the credential in hand will
 * outlast it. Only the calling credential, from what the auth middleware has
 * already resolved: no read, and never its secret, hash or id. `expiresAt` is
 * null for a credential that never expires and left out where it isn't known
 * here (an OAuth grant's access token).
 */
export interface CallerCredential {
  kind: "api_token" | "legacy_key" | "oauth_grant" | "session";
  scope?: ApiTokenScope;
  expiresAt?: string | null;
  binding?: "unbound" | "project" | "org";
}

function callerCredential(c: Context<{ Bindings: Env }>): CallerCredential {
  if (c.get("authVia") === "session") return { kind: "session" };
  const scope = c.get("tokenScope");
  if (c.get("oauthGrantId") !== undefined) {
    return { kind: "oauth_grant", ...(scope !== undefined ? { scope } : {}) };
  }
  if (c.get("apiTokenId") !== undefined) {
    return {
      kind: "api_token",
      ...(scope !== undefined ? { scope } : {}),
      expiresAt: c.get("apiTokenLifetime")?.expiresAt ?? null,
      binding: credentialBindingFrom(c).kind,
    };
  }
  // The legacy account key: full account power, and it never expires.
  return { kind: "legacy_key", scope: scope ?? "read_write", expiresAt: null };
}

app.get("/me", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentId = c.get("agentId");
  const agentOwnerId = c.get("agentOwnerId");

  // An OAuth grant bound to an agent (#409, ADR 010) learns who it is here.
  // The client was given its identity on a consent page it never saw, so
  // unlike a bare agent token (still a 401 below) it has no other way to find
  // out. The owner's email is withheld: the agent acts for the owner and does
  // not need their contact details.
  if (!userId && agentId && agentOwnerId && c.get("oauthGrantId") !== undefined) {
    const [agent, owner] = await Promise.all([
      getAgent(c.env.DB, agentId, logger),
      getUser(c.env.DB, agentOwnerId, logger),
    ]);
    if (!agent.success || !owner.success) {
      logger.warn("Agent-bound grant identity lookup failed", { agentId });
      return c.json({ error: "Unauthorized" }, 401);
    }
    return ok({
      actingAs: "agent",
      agent: { id: agent.data.id, name: agent.data.name },
      owner: { id: owner.data.id, username: owner.data.username },
      credential: callerCredential(c),
      ...(await orgsField(c, owner.data.id, logger)),
    });
  }

  if (!userId) {
    logger.warn("Unauthorized access to /me");
    return c.json({ error: "Unauthorized" }, 401);
  }

  const result = await getUser(c.env.DB, userId, logger);
  if (!result.success) {
    logger.warn("User not found", { userId });
    return c.json({ error: "Unauthorized" }, 401);
  }

  const user = result.data;
  logger.debug("User retrieved", { userId });

  // `actingAs` is how an MCP client tells a grant acting as the user (no agent
  // provenance) from one bound to an agent. Every user credential reports it.
  // `username` names the caller's personal `@username` namespace, which a
  // client needs to address its own projects (the MCP import tool resolves its
  // default target from it).
  return ok({
    id: user.id,
    email: user.email,
    username: user.username,
    createdAt: user.createdAt,
    actingAs: "user",
    credential: callerCredential(c),
    ...(await orgsField(c, user.id, logger)),
  });
});

/**
 * GET /api/users/me/usage — the caller's metered usage against their plan.
 *
 * Read-only, and deliberately the ONLY billing surface reachable from a token:
 * there is no endpoint here to raise a limit, buy capacity or attach a payment
 * method (PRD §4c). An agent that can lift its own ceiling does not have one,
 * which is the same line this codebase already draws at review verdicts.
 *
 * An AGENT token resolves to its owner (`agentOwnerId`), because that is the
 * §4a enforcement subject its evaluations are actually charged to — an agent
 * shown its own empty allowance would be reading a number no check uses.
 */
app.get("/me/usage", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId: c.get("userId"),
  });

  // The acting user, or the person an agent acts for. Never a project's org:
  // limits follow the person (PRD §4a).
  const actorUserId = c.get("userId") ?? c.get("agentOwnerId");
  if (!actorUserId) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const report = await buildUsageReport(c.env, logger, { actorUserId, includeByok: true });
  if (!report.success) {
    logger.error("Failed to build usage report", report.error);
    return internalError("Usage could not be read");
  }
  return ok(report.data);
});

// POST /api/users/me/rotate-token - Replace the caller's API key
app.post("/me/rotate-token", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId: c.get("userId"),
  });

  const userId = c.get("userId");
  if (!userId) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  // Sessions and the legacy key still rotate — that is the backward
  // compatibility this route exists to keep. A scoped token or an OAuth grant
  // may not, because the key it would mint outlives the revocation of the
  // credential that minted it.
  if (cannotMintLegacyCredential(c)) {
    logger.warn("Rotate rejected - delegated credential cannot mint the legacy key", { userId });
    return c.json(
      {
        error: "A scoped API token or OAuth grant cannot rotate the legacy API key",
        code: "SESSION_REQUIRED",
      },
      403,
    );
  }

  // The legacy key is account-wide, so an unmet org second-factor policy (#256)
  // refuses it outright.
  const blockingOrg = orgBlockingCredentialMint(c);
  if (blockingOrg) return credentialMintRefused(c, blockingOrg, { bindable: false });

  const result = await rotateUserToken(c.env.DB, userId, logger, mintFactorsOf(c));
  if (!result.success) {
    logger.error("Failed to rotate API key", result.error, { userId });
    return c.json({ error: "Failed to rotate API key" }, 500);
  }

  await recordAudit(c.env.DB, logger, {
    action: "token.rotated",
    actorType: "user",
    actorId: userId,
  });
  await notifySecurityEvent(c, logger, userId, { kind: "account_key" });

  // The old key is invalid as of this response; the new one is shown once.
  return ok({ token: result.data });
});

/** A token body is two short strings; anything larger is a client bug. */
const MAX_TOKEN_BODY_BYTES = 4 * 1024;

/**
 * Requires a browser SESSION, not an API token (#254).
 *
 * A `read_write` token that could mint tokens, revoke its siblings, and rotate
 * the legacy credential would make the whole feature circular: the "revoke the
 * lost laptop" story fails if the lost laptop can simply issue itself a
 * replacement. GitHub forbids PATs from managing PATs for the same reason.
 *
 * `POST /me/rotate-token` still accepts the LEGACY key, so existing automation
 * keeps working, but refuses a scoped token or an OAuth grant: see
 * `cannotMintLegacyCredential`. The
 * backward-compatibility argument only ever covered credentials that predate
 * this feature, and a scoped token minting a permanent key would reopen exactly
 * the circularity this helper closes.
 */
function requireSession(
  c: Context<{ Bindings: Env }>,
): { userId: string } | { response: Response } {
  const userId = c.get("userId");
  if (!userId) return { response: c.json({ error: "Unauthorized" }, 401) };
  if (c.get("authVia") !== "session") {
    return {
      response: c.json(
        {
          error: "Token management requires a signed-in session, not an API token",
          code: "SESSION_REQUIRED",
        },
        403,
      ),
    };
  }
  return { userId };
}

// GET /api/users/me/tokens — the caller's tokens. Never returns a hash.
app.get("/me/tokens", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId: c.get("userId"),
  });

  const access = requireSession(c);
  if ("response" in access) return access.response;

  const result = await listApiTokens(c.env.DB, logger, access.userId);
  if (!result.success) return internalError(result.error.message);
  // A bound token (#323) carries a human-readable label next to its ids, so a
  // caller auditing their tokens need not resolve project ids themselves.
  const labels = await describeTokenBindings(c.env, logger, result.data);
  return ok({
    tokens: result.data.map((token) =>
      token.binding === undefined
        ? token
        : { ...token, binding: { ...token.binding, label: labels.get(token.id) ?? "" } },
    ),
  });
});

// POST /api/users/me/tokens — mint a named token. The plaintext is returned
// exactly once, here, and never stored.
app.post("/me/tokens", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId: c.get("userId"),
  });

  const access = requireSession(c);
  if ("response" in access) return access.response;

  type TokenBody = {
    name?: unknown;
    scope?: unknown;
    expiresInDays?: unknown;
    project?: unknown;
    org?: unknown;
    canDeleteAccount?: unknown;
  };
  const parsed = await readJsonWithLimit<TokenBody>(c, MAX_TOKEN_BODY_BYTES, logger);
  if (parsed instanceof Response) return parsed;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return badRequest("Request body must be a JSON object");
  }

  const { name, scope, expiresInDays, project, org, canDeleteAccount } = parsed;
  if (typeof name !== "string" || name.trim().length === 0 || name.length > 100) {
    return badRequest("name must be a non-empty string of at most 100 characters");
  }
  if (scope !== undefined && scope !== "read" && scope !== "read_write") {
    return badRequest("scope must be 'read' or 'read_write'");
  }
  // SI-435: never granted by default, only asked for here, from a browser
  // session (requireSession above), on an account-wide read_write token.
  if (canDeleteAccount !== undefined && typeof canDeleteAccount !== "boolean") {
    return badRequest("canDeleteAccount must be true or false");
  }
  if (canDeleteAccount === true) {
    if (scope !== "read_write") {
      return badRequest("canDeleteAccount needs scope 'read_write'");
    }
    if (project !== undefined || org !== undefined) {
      return badRequest("canDeleteAccount can't be combined with a project or org binding");
    }
  }
  if (
    expiresInDays !== undefined &&
    (typeof expiresInDays !== "number" ||
      !Number.isInteger(expiresInDays) ||
      expiresInDays < MIN_TOKEN_EXPIRY_DAYS ||
      expiresInDays > MAX_TOKEN_EXPIRY_DAYS)
  ) {
    return badRequest(
      `expiresInDays must be an integer between ${MIN_TOKEN_EXPIRY_DAYS} and ${MAX_TOKEN_EXPIRY_DAYS}`,
    );
  }

  // Optional binding to one project or org (#323). The creator must be able to
  // reach the target; an unreachable one is a 404 like a missing one.
  const bindingRequest = parseBindingRequest(project, org);
  if (!bindingRequest.success) return badRequest(bindingRequest.error.message);
  const resolvedBinding = await resolveBindingRequest(c.env, logger, {
    userId: access.userId,
    creatorBinding: credentialBindingFrom(c),
    request: bindingRequest.data,
  });
  if (!resolvedBinding.success) {
    if (resolvedBinding.error.statusCode === 400) return badRequest(resolvedBinding.error.message);
    if (resolvedBinding.error.statusCode === 404) {
      return c.json({ error: resolvedBinding.error.message, code: "NOT_FOUND" }, 404);
    }
    logger.error("Failed to resolve token binding", resolvedBinding.error);
    return internalError("Could not check the requested binding");
  }

  // Org second-factor policy (#256): an unbound token reaches every org the
  // user belongs to, so a session short of any org's policy may only mint one
  // bound to a target that reaches no unmet org (decided on the target's
  // owning org, not its visibility).
  const blockingOrg = orgBlockingCredentialMint(c, resolvedBinding.data);
  if (blockingOrg) return credentialMintRefused(c, blockingOrg, { bindable: true });

  // Org maximum token lifetime (SI-403): a token bound to an org, or to one of
  // its projects, must expire within the org's limit. An account-wide token is
  // not refused here: it is checked each time it reaches the org instead.
  const lifetimeCheck = await checkTokenLifetimeForMint(
    c.env,
    logger,
    resolvedBinding.data?.reachesOrgId,
    expiresInDays,
  );
  if (lifetimeCheck.outcome === "unavailable") {
    // Fail closed: no token is minted while the limit can't be read. Same
    // answer as a token refused on use for the same reason.
    return c.json(
      {
        error: tokenLifetimeRefusalMessage({ slug: lifetimeCheck.slug, maxDays: null }),
        code: TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT,
        org: lifetimeCheck.slug,
        maxTokenLifetimeDays: null,
      },
      503,
    );
  }
  if (lifetimeCheck.outcome === "refused") {
    return c.json(
      {
        error: tokenLifetimeMintRefusalMessage(lifetimeCheck.slug, lifetimeCheck.maxDays),
        code: TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT,
        org: lifetimeCheck.slug,
        maxTokenLifetimeDays: lifetimeCheck.maxDays,
      },
      400,
    );
  }

  const result = await createApiToken(c.env.DB, logger, {
    userId: access.userId,
    name: name.trim(),
    // Default to the weaker scope: a caller who does not say what they need
    // should not be handed the ability to write.
    scope: (scope ?? "read") as ApiTokenScope,
    ...(expiresInDays !== undefined ? { expiresInDays } : {}),
    ...(resolvedBinding.data !== null ? { binding: resolvedBinding.data.binding } : {}),
    mintFactors: mintFactorsOf(c),
    ...(canDeleteAccount === true ? { canDeleteAccount: true } : {}),
  });
  if (!result.success) {
    // A rejected name or expiry is a 400; only the active-token cap is a 409.
    // Reporting a validation failure as a conflict tells the caller to retry
    // after freeing a slot, which will never help.
    if (result.error.statusCode === 400) {
      return c.json({ error: result.error.message, code: result.error.code }, 400);
    }
    if (result.error.statusCode === 409) {
      return c.json({ error: result.error.message, code: result.error.code }, 409);
    }
    return internalError(result.error.message);
  }

  await recordAudit(c.env.DB, logger, {
    action: "token.created",
    actorType: "user",
    actorId: access.userId,
    // The token id is the audit subject, matching the settings-form routes —
    // `subject` is what an audit query filters on; `detail` is not indexed.
    subject: result.data.token.id,
    detail: {
      scope: result.data.token.scope,
      ...(result.data.token.binding !== undefined ? { binding: result.data.token.binding } : {}),
      ...(result.data.token.canDeleteAccount === true ? { canDeleteAccount: true } : {}),
    },
  });

  const token =
    result.data.token.binding !== undefined && resolvedBinding.data !== null
      ? {
          ...result.data.token,
          binding: { ...result.data.token.binding, label: resolvedBinding.data.label },
        }
      : result.data.token;

  // SI-387: the owner hears about every new token, from wherever it came.
  await notifySecurityEvent(c, logger, access.userId, {
    kind: "api_token",
    tokenName: result.data.token.name,
    scope: result.data.token.scope,
    ...(result.data.token.expiresAt !== undefined
      ? { expiresAt: result.data.token.expiresAt }
      : {}),
    ...(resolvedBinding.data !== null ? { limitedTo: resolvedBinding.data.label } : {}),
  });

  // The plaintext exists nowhere else after this response, so it must not be
  // cached anywhere on the way back.
  return new Response(JSON.stringify({ token, plaintext: result.data.plaintext }), {
    status: 201,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
});

// DELETE /api/users/me/tokens/:id — revoke one of the caller's own tokens.
app.delete("/me/tokens/:id", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId: c.get("userId"),
  });

  const access = requireSession(c);
  if ("response" in access) return access.response;

  const tokenId = c.req.param("id");
  const result = await revokeApiToken(c.env.DB, logger, { userId: access.userId, tokenId });
  if (!result.success) {
    // Another user's token id is indistinguishable from one that does not exist.
    if (result.error.statusCode === 404) return notFound("Token", tokenId);
    return internalError(result.error.message);
  }

  await recordAudit(c.env.DB, logger, {
    action: "token.revoked",
    actorType: "user",
    actorId: access.userId,
    subject: tokenId,
  });
  return ok({ revoked: tokenId });
});

// POST /api/users/me/legacy-token/disable — turn off the pre-scopes credential.
//
// Without this, every account that existed before scoped tokens permanently
// keeps one un-revocable, un-expiring, unnamed read_write credential alongside
// its scoped ones — leaving this feature's guarantee unavailable to exactly the
// people who already have accounts.
app.post("/me/legacy-token/disable", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId: c.get("userId"),
  });

  const access = requireSession(c);
  if ("response" in access) return access.response;

  const result = await disableLegacyToken(c.env.DB, access.userId, logger);
  if (!result.success) return internalError(result.error.message);

  await recordAudit(c.env.DB, logger, {
    action: "token.legacy_disabled",
    actorType: "user",
    actorId: access.userId,
  });
  return ok({ disabled: true });
});

/**
 * DELETE /api/users/me — GDPR-grade account erasure. The caller must be the
 * user, and must confirm with a token equal to their own username (real
 * confirmation, hard to fire by accident). Sets users.deleting_at (which
 * immediately invalidates their credentials via the auth middleware) and
 * enqueues the account cascade job.
 *
 * v1 grace window: deleting_at marks the account and gates access immediately,
 * while the cascade runs now via the job. A bounded soft window before the
 * irreversible purge (PRD "Grace window") is a future refinement — kept minimal
 * and correct here rather than over-built.
 *
 * Only a browser session, or a scoped token minted from one with
 * `canDeleteAccount` (SI-435), may delete the account. A plain read_write
 * token, the legacy key, an agent token, an OAuth grant and a SCIM token get a
 * 403 and nothing changes.
 */
async function handleAccountDelete(c: Context<{ Bindings: Env }>): Promise<Response> {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId: c.get("userId"),
  });

  const refused = () =>
    c.json(
      {
        error:
          "Deleting your account needs a signed-in browser session, or an API token created " +
          "in the browser with permission to delete the account",
        code: ACCOUNT_DELETE_NEEDS_SESSION,
        confirmUrl: "/settings#danger",
      },
      403,
    );
  // An agent acts for its owner but is never the owner: refused before the
  // missing user id would read as signed out.
  if (c.get("agentId") !== undefined) {
    logger.warn("Account deletion refused: agent credential", { agentId: c.get("agentId") });
    return refused();
  }

  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const allowed = await mayDeleteAccount(c, userId, logger);
  if (allowed === "unavailable") {
    return internalError("Could not check whether this credential may delete the account");
  }
  if (!allowed) {
    logger.warn("Account deletion refused: credential lacks the account-deletion permission", {
      userId,
    });
    return refused();
  }

  const userResult = await getUser(c.env.DB, userId, logger);
  if (!userResult.success) return c.json({ error: "Unauthorized" }, 401);
  const user = userResult.data;

  const isJson = c.req.header("content-type")?.includes("application/json") ?? false;
  let confirm: unknown;
  if (isJson) {
    const body = await readJsonWithLimit<{ confirm?: unknown }>(
      c,
      MAX_ACCOUNT_DELETE_BODY_BYTES,
      logger,
      { requireObject: true },
    );
    if (body instanceof Response) return body;
    confirm = body.confirm;
  } else {
    const form = await c.req.parseBody();
    confirm = form.confirm;
  }
  if (confirm !== user.username) {
    return badRequest(`Confirmation must exactly equal your username "${user.username}"`);
  }

  // Mark deleting FIRST — this alone revokes access (auth rejects) even if the
  // enqueue below is lost; the sweep will still find the deleting user later.
  const marked = await markUserDeleting(c.env.DB, userId, logger);
  if (!marked.success) {
    logger.error("Failed to mark user deleting", marked.error);
    return internalError(marked.error.message);
  }

  const jobResult = await createDeletionJob(c.env.DB, logger, {
    kind: "account",
    target: { userId },
    targetId: userId,
  });
  if (!jobResult.success) {
    logger.error("Failed to create account deletion job", jobResult.error);
    return internalError(jobResult.error.message);
  }
  const { job, created } = jobResult.data;

  // A concurrent/repeated request returns the in-flight job — the partial unique
  // index guarantees only one active cascade per user (atomic, no TOCTOU).
  if (!created) {
    logger.info("Account deletion already in flight", { userId, jobId: job.id });
    return isJson ? c.json({ jobId: job.id, status: "deleting" }, 202) : c.redirect("/", 302);
  }

  // Route-level "requested" — the runner records "deletion.started" when the
  // cascade begins, so this must not duplicate that action.
  await recordAudit(c.env.DB, logger, {
    action: "deletion.requested",
    actorType: "user",
    actorId: userId,
    subject: job.id,
    detail: { kind: "account" },
  });

  // Best-effort immediate drive; the sweep is authoritative. We do NOT destroy
  // the acting session here — the response is committed first (deleting_at
  // already gates the NEXT request).
  const { runDeletionJob } = await import("../queue/deletion-runner");
  c.executionCtx.waitUntil(
    runDeletionJob(c.env, job.id, logger).then((r) => {
      if (!r.success) logger.error("Account deletion drive failed", r.error);
    }),
  );

  logger.info("Account deletion enqueued", { userId, jobId: job.id });
  if (!isJson) {
    return c.redirect("/", 302);
  }
  return c.json({ status: "deleting", jobId: job.id }, 202);
}

/** Refusal code for an account deletion asked for with too weak a credential. */
export const ACCOUNT_DELETE_NEEDS_SESSION = "ACCOUNT_DELETE_NEEDS_SESSION";

/**
 * Whether the caller's credential may delete the account (SI-435): a browser
 * session, or a scoped API token of this user that was minted with the
 * account-deletion permission. Read from the token's own row, so the check
 * fails closed if it can't be read.
 */
async function mayDeleteAccount(
  c: Context<{ Bindings: Env }>,
  userId: string,
  logger: Logger,
): Promise<boolean | "unavailable"> {
  if (c.get("authVia") === "session") return true;
  // OAuth grants and SCIM connections never carry the permission, whatever
  // user they act for; neither does the legacy key (no token id). Agents are
  // refused before this is asked.
  if (c.get("oauthGrantId") !== undefined) return false;
  if (c.get("scimConnectionId") !== undefined) return false;
  const tokenId = c.get("apiTokenId");
  if (tokenId === undefined || c.get("tokenScope") !== "read_write") return false;
  const allowed = await apiTokenCanDeleteAccount(c.env.DB, logger, { userId, tokenId });
  return allowed.success ? allowed.data : "unavailable";
}

app.delete("/me", handleAccountDelete);
// Form-friendly alias for the UI "Danger Zone".
app.post("/me/delete", handleAccountDelete);

// GET /api/users/check-username - Check if username is available
app.get("/check-username", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  try {
    const username = c.req.query("username");

    if (!username || typeof username !== "string") {
      return c.json({ available: false, message: "Username is required" }, 400);
    }

    const normalizedUsername = username.toLowerCase().trim();

    // Validate username using shared validator (includes reserved name check)
    const validation = validateUsername(normalizedUsername, logger);
    if (!validation.success) {
      const message = validation.error[0]?.message ?? "Invalid username format";
      return c.json({ available: false, message }, 400);
    }

    // Check if username exists
    const existingUser = await getUserByUsername(c.env.DB, normalizedUsername, logger);

    if (existingUser.success) {
      return c.json({
        available: false,
        message: "This username is already taken",
      });
    }

    // Users and orgs share the `@name` namespace; a namespace holding projects
    // from an account that has since moved off it is not free either.
    const namespaceTaken = await usernameNamespaceTaken(c.env, normalizedUsername, logger);
    if (!namespaceTaken.success) {
      return c.json({ available: false, message: "Could not check availability" }, 500);
    }
    if (namespaceTaken.data) {
      return c.json({
        available: false,
        message: "This username is already taken",
      });
    }

    return c.json({ available: true, message: "Username is available" });
  } catch (error) {
    logger.error(
      "Error checking username availability",
      error instanceof Error ? error : undefined,
    );
    return c.json({ available: false, message: "Unable to check username availability" }, 500);
  }
});

export { app as usersRouter };
