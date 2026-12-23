import { type Context, Hono } from "hono";
import {
  clientIpOf,
  ipAllowedByList,
  validateIpAllowlistInput,
} from "../services/org-ip-allowlist";
import {
  emptySsoCredentialCounts,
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
  SSO_OWNER_SECOND_FACTOR_REQUIRED,
  type SsoConnectionState,
  ssoConnectionState,
  writeOrgSsoRequired,
} from "../services/org-sso-required";
import { tokenLifetimeImpactFor, writeOrgTokenLifetime } from "../services/org-token-lifetime";
import { recordAudit } from "../storage/audit";
import {
  asTokenLifetimeDays,
  getOrgTokenLifetime,
  TOKEN_LIFETIME_CHOICES,
  type TokenLifetimeDays,
} from "../storage/org-token-lifetime";
import { getOrgBySlug, setOrgIpAllowlist, setOrgRequireSecondFactor } from "../storage/orgs";
import { countSecondFactorImpact } from "../storage/second-factor-impact";
import { listProjectsByNamespace } from "../storage/state";
import { countPasskeys } from "../storage/webauthn";
import type { Env } from "../types";
import { createLogger } from "../utils/logger";
import { readJsonWithLimit } from "../utils/request-body";
import { badRequest, forbidden, internalError, notFound, ok } from "../utils/response";
import { orgStanding, requireOrgAdmin } from "./org-admin-access";

/**
 * Org security policy (#256), mounted under `/api/orgs/:slug/security`.
 *
 * The settings:
 * - `requireSecondFactor`: every member's browser session must have passed a
 *   passkey check (or, for a session that signed in through THIS org's SSO,
 *   the IdP's own MFA is trusted). A token, agent or OAuth grant is held to
 *   the same rule by how the session that minted it had signed in (#441).
 * - `ipAllowlist` (#399): CIDR ranges the org's resources may be reached from,
 *   by any credential. Empty means no restriction. Enforced in authz and
 *   `orgIpAllowlistMiddleware`.
 * - `maxTokenLifetimeDays` (SI-403): 30, 90 or 365, or null for off. An API
 *   token that can reach the org must expire within that many days of its
 *   creation. Kept in KV, not on the org row. Enforced in authz and
 *   `orgTokenLifetimeMiddleware`; see src/services/org-token-lifetime.ts.
 * - `requireSsoForVerifiedDomains` (SI-411): browser sign-in for an address on
 *   one of the org's verified SSO domains must go through the org's IdP. Can
 *   be turned on only while the org's OIDC connection is enabled with verified
 *   domains (409 `SSO_CONNECTION_NOT_ACTIVE` otherwise), and only while the
 *   org's owner has a passkey, which break-glass asks for (409
 *   `SSO_OWNER_SECOND_FACTOR_REQUIRED` otherwise, SI-440). Kept in KV.
 *   Enforced at every browser sign-in and session use; see
 *   src/services/org-sso-required.ts. With it, `revokeExistingCredentials:
 *   true` revokes the credentials that covered members made before (SI-440,
 *   src/services/org-sso-credentials.ts); `POST …/security/sso-credentials/revoke`
 *   does that on its own, any time.
 *
 * Any member may read the policy (they are subject to it); only an org admin
 * or the owner may change it.
 */
const app = new Hono<{ Bindings: Env }>();

// Room for a full allowlist (100 IPv6 ranges) with whitespace.
const MAX_BODY_BYTES = 16 * 1024;

type AppContext = Context<{ Bindings: Env }>;

/**
 * Resolve the org in the path for the signed-in caller. Non-members get the
 * missing-org 404; members get a 403 only where an admin is required.
 */
async function loadOrgFor(c: AppContext, needAdmin: boolean) {
  const userId = c.get("userId");
  if (!userId) return { response: c.json({ error: "Unauthorized" }, 401) };
  const slug = c.req.param("slug") ?? "";
  const logger = createLogger({ path: c.req.path, userId, slug });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) return { response: notFound("Org", slug) };
  const org = orgResult.data;

  const standing = await orgStanding(c.env.DB, logger, org, userId);
  const isAdmin = standing === "admin";
  // Non-members (and lookup failures) get the missing-org 404: no existence leak.
  if (standing === "none") return { response: notFound("Org", slug) };
  if (!isAdmin && needAdmin) {
    return { response: forbidden("Only an org admin can change security policy") };
  }
  return { org, userId, logger, isAdmin };
}

/**
 * The credentials the second-factor policy refuses (#441), for an admin
 * deciding whether to turn it on. Undefined on a failed count: the policy
 * itself is still readable, and a wrong zero would be worse than no number.
 */
async function secondFactorImpactFor(
  c: AppContext,
  org: { id: string; slug: string },
  logger: ReturnType<typeof createLogger>,
) {
  const projects = await listProjectsByNamespace(c.env.STATE, `@${org.slug}`, logger);
  if (!projects.success) return undefined;
  const orgProjectIds = new Set(
    projects.data
      .filter((project) => project.ownerType === "org" && project.ownerId === org.id)
      .map((project) => project.id),
  );
  const impact = await countSecondFactorImpact(c.env.DB, logger, org.id, orgProjectIds);
  return impact.success ? impact.data : undefined;
}

function policyBody(org: {
  requireSecondFactor: boolean;
  ipAllowlist: string[];
  maxTokenLifetimeDays: TokenLifetimeDays | null;
  requireSsoForVerifiedDomains: boolean;
}) {
  return {
    requireSecondFactor: org.requireSecondFactor,
    ipAllowlist: org.ipAllowlist,
    maxTokenLifetimeDays: org.maxTokenLifetimeDays,
    requireSsoForVerifiedDomains: org.requireSsoForVerifiedDomains,
  };
}

app.get("/:slug/security", async (c) => {
  const ctx = await loadOrgFor(c, false);
  if ("response" in ctx) return ctx.response;
  const lifetime = await getOrgTokenLifetime(c.env.STATE, ctx.org.id, ctx.logger);
  if (!lifetime.success) return internalError("Could not read the token lifetime limit");
  const maxTokenLifetimeDays = lifetime.data?.maxDays ?? null;
  const ssoRequired = await readOrgSsoRequiredInForce(c.env, ctx.logger, ctx.org.id);
  if (!ssoRequired.success) return internalError("Could not read the single sign-on requirement");
  const requireSsoForVerifiedDomains = ssoRequired.data;
  // Admins only: the counts describe other members' credentials.
  const impact = ctx.isAdmin ? await secondFactorImpactFor(c, ctx.org, ctx.logger) : undefined;
  const lifetimeImpact =
    ctx.isAdmin && maxTokenLifetimeDays !== null
      ? await tokenLifetimeImpactFor(c.env, ctx.org, maxTokenLifetimeDays, ctx.logger)
      : undefined;
  // Admins only (SI-440): counts of covered members' credentials, by kind and
  // never by name, and whether the owner can pass break-glass's second factor.
  const ssoImpact = ctx.isAdmin
    ? await ssoCredentialImpactFor(c.env, ctx.org, ctx.logger)
    : undefined;
  // Only while the connection is active, when the setting can be turned on.
  const ownerSecondFactor =
    ssoImpact !== undefined && ssoImpact !== "no_active_connection"
      ? await orgOwnerHasSecondFactor(c.env, ctx.logger, ctx.org.id)
      : null;
  return ok({
    ...policyBody({ ...ctx.org, maxTokenLifetimeDays, requireSsoForVerifiedDomains }),
    ...(impact !== undefined ? { secondFactorImpact: impact } : {}),
    ...(lifetimeImpact !== undefined ? { tokenLifetimeImpact: lifetimeImpact } : {}),
    ...(ssoImpact !== undefined && ssoImpact !== "no_active_connection"
      ? { ssoCredentialImpact: ssoImpact }
      : {}),
    ...(ownerSecondFactor !== null ? { ssoOwnerHasSecondFactor: ownerSecondFactor } : {}),
  });
});

interface PolicyUpdate {
  requireSecondFactor?: unknown;
  ipAllowlist?: unknown;
  allowSelfLockout?: unknown;
  maxTokenLifetimeDays?: unknown;
  requireSsoForVerifiedDomains?: unknown;
  revokeExistingCredentials?: unknown;
}

/** The body's `maxTokenLifetimeDays`: null or "off" turns the limit off. */
function parseMaxTokenLifetime(
  value: unknown,
): { maxDays: TokenLifetimeDays | null } | { error: string } {
  if (value === null || value === "off") return { maxDays: null };
  const days = asTokenLifetimeDays(value);
  if (days === null) {
    return {
      error: `maxTokenLifetimeDays must be one of ${TOKEN_LIFETIME_CHOICES.join(", ")}, or null to turn the limit off`,
    };
  }
  return { maxDays: days };
}

app.put("/:slug/security", async (c) => {
  const ctx = await loadOrgFor(c, true);
  if ("response" in ctx) return ctx.response;
  const { org, userId, logger } = ctx;

  const body = await readJsonWithLimit<PolicyUpdate>(c, MAX_BODY_BYTES, logger);
  if (body instanceof Response) return body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return badRequest("Body must be a JSON object");
  }
  if (
    body.requireSecondFactor === undefined &&
    body.ipAllowlist === undefined &&
    body.maxTokenLifetimeDays === undefined &&
    body.requireSsoForVerifiedDomains === undefined
  ) {
    return badRequest(
      "Provide requireSecondFactor (boolean), ipAllowlist (array), maxTokenLifetimeDays (30, 90, 365 or null) and/or requireSsoForVerifiedDomains (boolean)",
    );
  }
  if (
    body.requireSsoForVerifiedDomains !== undefined &&
    typeof body.requireSsoForVerifiedDomains !== "boolean"
  ) {
    return badRequest("requireSsoForVerifiedDomains must be a boolean");
  }
  if (body.requireSecondFactor !== undefined && typeof body.requireSecondFactor !== "boolean") {
    return badRequest("requireSecondFactor must be a boolean");
  }
  if (body.allowSelfLockout !== undefined && typeof body.allowSelfLockout !== "boolean") {
    return badRequest("allowSelfLockout must be a boolean");
  }
  if (
    body.revokeExistingCredentials !== undefined &&
    typeof body.revokeExistingCredentials !== "boolean"
  ) {
    return badRequest("revokeExistingCredentials must be a boolean");
  }
  // Revoking goes with turning the requirement on (SI-440); on its own it is
  // POST …/security/sso-credentials/revoke.
  const revokeExisting = body.revokeExistingCredentials === true;
  if (revokeExisting && body.requireSsoForVerifiedDomains !== true) {
    return badRequest(
      "revokeExistingCredentials goes with requireSsoForVerifiedDomains: true; to revoke them on their own, POST /api/orgs/:slug/security/sso-credentials/revoke",
    );
  }

  let maxTokenLifetime: TokenLifetimeDays | null | undefined;
  // The limit in force when this request leaves it alone, read before any
  // write so a failed read changes nothing.
  let currentMaxTokenLifetime: TokenLifetimeDays | null = null;
  if (body.maxTokenLifetimeDays !== undefined) {
    const parsed = parseMaxTokenLifetime(body.maxTokenLifetimeDays);
    if ("error" in parsed) return badRequest(parsed.error);
    maxTokenLifetime = parsed.maxDays;
  } else {
    const stored = await getOrgTokenLifetime(c.env.STATE, org.id, logger);
    if (!stored.success) return internalError("Could not read the token lifetime limit");
    currentMaxTokenLifetime = stored.data?.maxDays ?? null;
  }

  // Require SSO (SI-411): read, and checked against the connection, before any
  // write, so a refusal changes nothing.
  const requireSso =
    typeof body.requireSsoForVerifiedDomains === "boolean"
      ? body.requireSsoForVerifiedDomains
      : undefined;
  let currentRequireSso = false;
  if (requireSso === undefined) {
    const stored = await readOrgSsoRequiredInForce(c.env, logger, org.id);
    if (!stored.success) return internalError("Could not read the single sign-on requirement");
    currentRequireSso = stored.data;
  } else if (requireSso) {
    const state = await ssoConnectionState(c.env, logger, org.id);
    if (state === null) return internalError("Could not read the SSO connection");
    if (state !== "active") return ssoConnectionNotActive(c, state);
  }

  let ipAllowlist: string[] | undefined;
  if (body.ipAllowlist !== undefined) {
    const validated = validateIpAllowlistInput(body.ipAllowlist);
    if (!validated.success) return badRequest(validated.error);
    ipAllowlist = validated.data;

    // Self-lockout guard: a list that excludes the admin's own address would
    // refuse the very next request they make, including the one that would
    // fix it — and nobody outside the listed networks could fix it either.
    // Saving it anyway takes an explicit `allowSelfLockout: true` (an admin
    // configuring the list from home for an office network, say).
    const ip = clientIpOf(c);
    if (!ipAllowedByList(ipAllowlist, ip) && body.allowSelfLockout !== true) {
      return c.json(
        {
          error: `This allowlist does not include your current address (${ip === "" ? "unknown" : ip}), so saving it would lock you out of the organization. Add your address, or resend with "allowSelfLockout": true to save it anyway.`,
          code: "IP_ALLOWLIST_SELF_LOCKOUT",
          ip: ip === "" ? null : ip,
        },
        409,
      );
    }
  }

  const required =
    typeof body.requireSecondFactor === "boolean" ? body.requireSecondFactor : undefined;
  if (required !== undefined) {
    // An admin turning the policy on must satisfy it themselves — otherwise the
    // very next request they make with their session is blocked, and an org whose
    // only admin is locked out cannot turn it back off. A session that signed in
    // through this org's SSO already satisfies it (IdP MFA is delegated).
    if (required && !org.requireSecondFactor && c.get("sessionSsoOrgId") !== org.id) {
      const passkeys = await countPasskeys(c.env.DB, logger, userId);
      if (!passkeys.success) return internalError("Could not check your passkeys");
      if (passkeys.data === 0) {
        return c.json(
          {
            error:
              "Register a passkey for your own account (/settings/security) before requiring one for the organization.",
            code: "ADMIN_SECOND_FACTOR_REQUIRED",
          },
          409,
        );
      }
    }
  }

  // Every check is done. The SSO requirement is written FIRST: it is the one
  // write that can still be refused (its connection may have changed since the
  // check above), so a 409 or 500 from it means nothing else was written.
  if (requireSso !== undefined) {
    const written = await writeOrgSsoRequired(c.env, logger, {
      org,
      actorId: userId,
      required: requireSso,
      via: "api",
    });
    if (written.outcome === "failed") return internalError(written.message);
    // The connection changed between the check above and the write.
    if (written.outcome === "no_active_connection") {
      return ssoConnectionNotActive(c, written.state);
    }
    if (written.outcome === "owner_second_factor_missing") return ownerSecondFactorMissing(c);
  }

  if (ipAllowlist !== undefined) {
    const changed = await setOrgIpAllowlist(c.env.DB, logger, org.id, ipAllowlist);
    if (!changed.success) return internalError("Failed to update IP allowlist");
    if (changed.data.changed) {
      await recordAudit(c.env.DB, logger, {
        action: "org.ip_allowlist_changed",
        actorType: "user",
        actorId: userId,
        subject: org.id,
        orgId: org.id,
        detail: {
          slug: org.slug,
          ipAllowlist,
          previous: changed.data.previous,
          ...(body.allowSelfLockout === true ? { allowSelfLockout: true } : {}),
        },
      });
    }
  }

  if (required !== undefined) {
    const changed = await setOrgRequireSecondFactor(c.env.DB, logger, org.id, required);
    if (!changed.success) return internalError("Failed to update security policy");
    if (changed.data) {
      await recordAudit(c.env.DB, logger, {
        action: "org.second_factor_policy_changed",
        actorType: "user",
        actorId: userId,
        subject: org.id,
        orgId: org.id,
        detail: { slug: org.slug, requireSecondFactor: required },
      });
    }
  }

  if (maxTokenLifetime !== undefined) {
    const written = await writeOrgTokenLifetime(c.env, logger, {
      org,
      actorId: userId,
      maxDays: maxTokenLifetime,
      via: "api",
    });
    if (written.outcome === "failed") return internalError(written.message);
  }
  const maxTokenLifetimeDays =
    maxTokenLifetime !== undefined ? maxTokenLifetime : currentMaxTokenLifetime;

  // Last, once everything else is saved (SI-440): revoke the credentials
  // covered members made before, when asked, and say what is left.
  let ssoCredentials: Record<string, unknown> = {};
  if (requireSso === true) {
    if (revokeExisting) {
      const revocation = await revokeSsoCoveredCredentials(c, logger, {
        org,
        actorId: userId,
        via: "api",
      });
      ssoCredentials = {
        ssoCredentialRevocation: revocationBody(revocation),
        ...(revocation.outcome === "done" ? { ssoCredentialImpact: revocation.remaining } : {}),
      };
    } else {
      const impact = await ssoCredentialImpactFor(c.env, org, logger);
      if (impact !== undefined && impact !== "no_active_connection") {
        ssoCredentials = { ssoCredentialImpact: impact };
      }
    }
  }

  return ok({
    ...policyBody({
      requireSecondFactor: required ?? org.requireSecondFactor,
      ipAllowlist: ipAllowlist ?? org.ipAllowlist,
      maxTokenLifetimeDays,
      requireSsoForVerifiedDomains: requireSso ?? currentRequireSso,
    }),
    ...ssoCredentials,
  });
});

/** What a batch revocation did, as the JSON answer carries it: counts, never names. */
function revocationBody(revocation: SsoCredentialRevocation): Record<string, unknown> {
  if (revocation.outcome === "done") {
    const left = totalCredentials(revocation.remaining);
    return {
      revoked: revocation.revoked,
      remaining: revocation.remaining,
      // The owner's own (SI-443), left for the owner; counted in `remaining` too.
      ...(revocation.ownerOnly !== undefined ? { ownerOnly: revocation.ownerOnly } : {}),
      complete:
        left === 0 && revocation.remaining.truncated !== true && revocation.failed === undefined,
      ...(revocation.failed !== undefined ? { error: revocation.failed } : {}),
    };
  }
  return {
    revoked: emptySsoCredentialCounts(),
    complete: false,
    error:
      revocation.outcome === "failed"
        ? revocation.message
        : noActiveConnectionMessage(revocation.state),
  };
}

// Revoke, any time, the credentials that members the org's verified SSO
// domains cover made before (SI-440). Org admins and the owner, as people
// (`requireOrgAdmin`): a member who is not an admin gets 403, anyone else the
// missing-org 404, an agent credential 401.
app.post("/:slug/security/sso-credentials/revoke", async (c) => {
  const ctx = await requireOrgAdmin(c, "Only an org admin can revoke the org's credentials");
  if (ctx instanceof Response) return ctx;
  const revocation = await revokeSsoCoveredCredentials(c, ctx.logger, {
    org: ctx.org,
    actorId: ctx.userId,
    via: "api",
  });
  if (revocation.outcome === "no_active_connection") {
    return ssoConnectionNotActive(c, revocation.state);
  }
  if (revocation.outcome === "failed") return internalError(revocation.message);
  const body = revocationBody(revocation);
  if (revocation.failed !== undefined && totalCredentials(revocation.revoked) === 0) {
    return internalError(revocation.failed);
  }
  return ok({ org: ctx.org.slug, ...body });
});

/** 409: "Require SSO" needs the org's owner to have a second factor (SI-440). */
function ownerSecondFactorMissing(c: AppContext): Response {
  return c.json(
    { error: OWNER_SECOND_FACTOR_MESSAGE, code: SSO_OWNER_SECOND_FACTOR_REQUIRED },
    409,
  );
}

/** 409: "Require SSO" needs an enabled connection with verified domains (SI-411). */
function ssoConnectionNotActive(c: AppContext, state: SsoConnectionState): Response {
  return c.json(
    {
      error: noActiveConnectionMessage(state),
      code: "SSO_CONNECTION_NOT_ACTIVE",
      connection: state,
    },
    409,
  );
}

export { app as orgSecurityRouter };
