import type { Context, MiddlewareHandler } from "hono";
import {
  orgRefusesTokenLifetime,
  requestTokenMayBreakOrgLimit,
  TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT,
  type TokenLifetimeRefusal,
  tokenLifetimeRefusalFor,
  tokenLifetimeRefusalMessage,
} from "../services/org-token-lifetime";
import { getOrgAccess, getOrgBySlug } from "../storage/orgs";
import type { Env } from "../types";
import { NotFoundError } from "../utils/errors";
import { createLogger } from "../utils/logger";

type AppContext = Context<{ Bindings: Env }>;

/**
 * Enforces an org's maximum API token lifetime (SI-403) on THAT ORG'S
 * resources only. Runs after `authMiddleware`, which records the scoped API
 * token's creation and expiry (`apiTokenLifetime`); every other credential
 * passes straight through.
 *
 * Two halves, mirroring `orgIpAllowlistMiddleware`:
 * - Before routing: `/api/orgs/:slug/*` is refused for a member's token that
 *   breaks the org's limit. Two exits stay open: reading the policy
 *   (`GET …/security`, which says what the limit is) and leaving the org
 *   (`DELETE …/members/<own id>`). A caller who is not a member is let through
 *   to the route, which answers with its usual 404.
 * - After routing: org-owned projects are guarded in `src/utils/authz.ts`,
 *   which denies access and records which org's limit did it. A route answers
 *   that with its usual 403/404; this replaces it with an explicit
 *   `TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT` naming the org and the limit.
 */
export const orgTokenLifetimeMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  if (!requestTokenMayBreakOrgLimit(c)) {
    await next();
    return;
  }
  const refusal = await guardOrgRoute(c);
  if (refusal !== undefined) return refusal;

  await next();

  const denial = c.get("tokenLifetimeDeniedOrg");
  if (denial !== undefined && (c.res.status === 403 || c.res.status === 404)) {
    const resolved = await tokenLifetimeRefusalFor(c, denial);
    c.res = undefined;
    c.res = tokenLifetimeRefusalResponse(c, resolved);
  }
};

async function guardOrgRoute(c: AppContext): Promise<Response | undefined> {
  const match = /^\/api\/orgs\/([^/]+)(\/.*)?$/.exec(c.req.path);
  if (!match) return undefined;
  const actor = c.get("userId");
  if (actor === undefined) return undefined;
  let slug: string;
  try {
    slug = decodeURIComponent(match[1] ?? "");
  } catch {
    // A malformed escape names no org; the route answers it.
    return undefined;
  }
  const rest = match[2] ?? "";
  if (c.req.method === "GET" && rest === "/security") return undefined;
  if (c.req.method === "DELETE" && rest === `/members/${actor}`) return undefined;

  const logger = createLogger({ component: "OrgTokenLifetime", path: c.req.path });
  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) {
    // A missing org is the route's to answer. A failed lookup is not: the
    // route's own query could succeed and serve the org to this token.
    if (orgResult.error instanceof NotFoundError) return undefined;
    return lookupFailed(c);
  }
  const org = orgResult.data;
  // Only a member learns about the limit. The owner counts without a member row.
  if (org.ownerId !== actor) {
    const access = await getOrgAccess(c.env.DB, logger, org.id, actor);
    if (access.lookupFailed) return lookupFailed(c);
    if (access.level === "none") return undefined;
  }
  if (!(await orgRefusesTokenLifetime(c, org.id, true))) return undefined;
  const denial = c.get("tokenLifetimeDeniedOrg");
  if (denial === undefined) return undefined;
  return tokenLifetimeRefusalResponse(c, await tokenLifetimeRefusalFor(c, denial));
}

function lookupFailed(c: AppContext): Response {
  return c.json(
    { error: "Could not check access to this organization", code: "ORG_ACCESS_LOOKUP_FAILED" },
    503,
  );
}

/**
 * The refusal: 403 `TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT` naming the org and its
 * limit, or 503 with the same code when the limit could not be read. JSON
 * only: the caller is a token, never a browser session.
 */
export function tokenLifetimeRefusalResponse(
  c: AppContext,
  refusal: TokenLifetimeRefusal,
): Response {
  return c.json(
    {
      error: tokenLifetimeRefusalMessage(refusal),
      code: TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT,
      org: refusal.slug,
      maxTokenLifetimeDays: refusal.maxDays,
    },
    refusal.maxDays === null ? 503 : 403,
  );
}
