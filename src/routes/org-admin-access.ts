import type { Context } from "hono";
import { getOrgBySlug, isOrgAdmin, isOrgMember, type Org } from "../storage/orgs";
import type { Env } from "../types";
import { createLogger, type Logger } from "../utils/logger";
import { forbidden, notFound } from "../utils/response";
import { ok, type Result } from "../utils/result";

export interface OrgAdminContext {
  org: Org;
  userId: string;
  logger: Logger;
}

/**
 * The one rule for org admin (SI-433): the org's owner (the `orgs.owner_id`
 * column) holds every admin power, whatever their `org_members` row says or
 * whether they still have one; anyone else is an admin when their member row
 * has role 'admin'. No code path writes an 'owner' role. Every check that
 * grants an org admin power goes through here (or {@link orgStanding}), so
 * the owner can't be locked out of one surface by a demoted member row. The
 * project-level counterpart, `getOrgAccess` in storage/orgs.ts, applies the
 * same rule in SQL.
 *
 * A failed member-row lookup is an error, for callers that answer it with a
 * 500; the owner is answered without one.
 */
export async function holdsOrgAdmin(
  db: D1Database,
  logger: Logger,
  org: Pick<Org, "id" | "ownerId">,
  userId: string,
): Promise<Result<boolean, Error>> {
  if (org.ownerId === userId) return ok(true);
  return isOrgAdmin(db, logger, org.id, userId);
}

/**
 * Where the caller stands in the org: `admin` by {@link holdsOrgAdmin},
 * `member` for any other member, `none` for everyone else. A lookup failure
 * is `none`, so it fails closed to the missing-org answer.
 */
export type OrgStanding = "admin" | "member" | "none";

export async function orgStanding(
  db: D1Database,
  logger: Logger,
  org: Pick<Org, "id" | "ownerId">,
  userId: string,
): Promise<OrgStanding> {
  const admin = await holdsOrgAdmin(db, logger, org, userId);
  if (admin.success && admin.data) return "admin";
  const member = await isOrgMember(db, logger, org.id, userId);
  return member.success && member.data ? "member" : "none";
}

/**
 * The refusal for a caller who is not an org admin: a member gets 403 (they
 * know the org exists), anyone else the same 404 as a missing org, so org
 * existence isn't disclosed cross-tenant.
 */
export function refuseOrgNonAdmin(
  standing: Exclude<OrgStanding, "admin">,
  slug: string,
  message = "Forbidden",
): Response {
  return standing === "member" ? forbidden(message) : notFound("Org", slug);
}

/**
 * Org-admin gate for the `/api/orgs/:slug/...` admin surfaces (SSO config,
 * audit log, members and teams). Admin is {@link holdsOrgAdmin}. Non-members
 * (and membership-lookup failures) get the same 404 as a missing org; members
 * without admin get 403. Requires a user: agents and anonymous callers get 401.
 */
export async function requireOrgAdmin(
  c: Context<{ Bindings: Env }>,
  message = "Forbidden",
): Promise<OrgAdminContext | Response> {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Unauthorized" }, 401);

  const slug = c.req.param("slug") ?? "";
  const logger = createLogger({ path: c.req.path, userId, slug });

  const orgResult = await getOrgBySlug(c.env.DB, logger, slug);
  if (!orgResult.success) {
    logger.warn("Org not found for admin request", { slug });
    return notFound("Org", slug);
  }
  const org = orgResult.data;

  const standing = await orgStanding(c.env.DB, logger, org, userId);
  if (standing !== "admin") {
    if (standing === "member") {
      logger.warn("Non-admin member denied org admin access", { orgId: org.id, userId });
    } else {
      logger.debug("Org admin access denied (non-member or lookup failure)", { orgId: org.id });
    }
    return refuseOrgNonAdmin(standing, slug, message);
  }

  return { org, userId, logger };
}
