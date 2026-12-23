import type { Context, MiddlewareHandler } from "hono";
import {
  CREDENTIAL_REFUSED_BY_ORG,
  type CredentialRefusal,
  credentialRefusalFor,
  credentialRefusalMessage,
  orgRefusesCredential,
  requestCredentialMayBeRefused,
} from "../services/org-credential-refusal";
import { getOrgAccess, getOrgBySlug } from "../storage/orgs";
import type { Env } from "../types";
import { NotFoundError } from "../utils/errors";
import { createLogger } from "../utils/logger";

type AppContext = Context<{ Bindings: Env }>;

/**
 * Enforces an org admin's refusal of a credential (SI-439) on THAT ORG'S
 * resources only. Runs after `authMiddleware`; a request with no API token,
 * agent, OAuth grant or legacy key passes straight through without a read.
 *
 * Two halves, mirroring `orgTokenLifetimeMiddleware` (SI-403):
 * - Before routing: `/api/orgs/:slug/*` is refused for a member's credential
 *   the org refuses, so a refused admin token can't manage the org either.
 *   Two exits stay open: reading the security policy (`GET …/security`) and
 *   leaving the org (`DELETE …/members/<own id>`). A caller who is not a
 *   member is let through to the route, which answers with its usual 404.
 * - After routing: org-owned projects are guarded in `src/utils/authz.ts`,
 *   which denies access and records which org did it. A route answers that
 *   with its usual 403/404; this replaces it with an explicit
 *   `CREDENTIAL_REFUSED_BY_ORG` naming the org.
 */
export const orgCredentialRefusalMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (
  c,
  next,
) => {
  if (!requestCredentialMayBeRefused(c)) {
    await next();
    return;
  }
  const refusal = await guardOrgRoute(c);
  if (refusal !== undefined) return refusal;

  await next();

  const denial = c.get("credentialRefusedByOrg");
  if (denial !== undefined && (c.res.status === 403 || c.res.status === 404)) {
    const resolved = await credentialRefusalFor(c, denial);
    c.res = undefined;
    c.res = credentialRefusalResponse(c, resolved);
  }
};

async function guardOrgRoute(c: AppContext): Promise<Response | undefined> {
  const match = /^\/api\/orgs\/([^/]+)(\/.*)?$/.exec(c.req.path);
  if (!match) return undefined;
  const actor = c.get("userId") ?? c.get("agentOwnerId");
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

  const logger = createLogger({ component: "OrgCredentialRefusal", path: c.req.path });
  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) {
    // A missing org is the route's to answer. A failed lookup is not: the
    // route's own query could succeed and serve the org to this credential.
    if (orgResult.error instanceof NotFoundError) return undefined;
    return lookupFailed(c);
  }
  const org = orgResult.data;
  // Only a member learns about the refusal. The owner counts without a member row.
  if (org.ownerId !== actor) {
    const access = await getOrgAccess(c.env.DB, logger, org.id, actor);
    if (access.lookupFailed) return lookupFailed(c);
    if (access.level === "none") return undefined;
  }
  if (!(await orgRefusesCredential(c, org.id, true))) return undefined;
  const denial = c.get("credentialRefusedByOrg");
  if (denial === undefined) return undefined;
  return credentialRefusalResponse(c, await credentialRefusalFor(c, denial));
}

function lookupFailed(c: AppContext): Response {
  return c.json(
    { error: "Could not check access to this organization", code: "ORG_ACCESS_LOOKUP_FAILED" },
    503,
  );
}

/**
 * The refusal: 403 `CREDENTIAL_REFUSED_BY_ORG` naming the org, or 503 with the
 * same code when the org's refusals could not be read. JSON only: the caller
 * is a credential, never a browser session.
 */
export function credentialRefusalResponse(c: AppContext, refusal: CredentialRefusal): Response {
  return c.json(
    {
      error: credentialRefusalMessage(refusal),
      code: CREDENTIAL_REFUSED_BY_ORG,
      org: refusal.slug,
    },
    refusal.unavailable ? 503 : 403,
  );
}
