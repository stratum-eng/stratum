import { AppError, NotFoundError } from "../utils/errors";
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import { revokedTokenIds, revokeOrgBoundTokensOfNonMemberStatement } from "./api-tokens";
import {
  type SentInviteWithdrawalAudit,
  type WithdrawnSentInvite,
  withdrawInvitesSentByStatements,
  withdrawnSentInvites,
} from "./org-invites";
import { dropTeamPlacesOfNonMemberStatement } from "./teams";

export interface Org {
  id: string;
  name: string;
  slug: string;
  ownerId: string;
  createdAt: string;
  /** Members must use a second factor (passkey) to reach the app (#256). */
  requireSecondFactor: boolean;
  /**
   * Allowed client networks, as canonical CIDR strings (#399). Empty means no
   * restriction. See `src/services/org-ip-allowlist.ts`.
   */
  ipAllowlist: string[];
}

export interface OrgMember {
  orgId: string;
  userId: string;
  role: "member" | "admin";
  joinedAt: string;
}

interface OrgRow {
  id: string;
  name: string;
  slug: string;
  owner_id: string;
  created_at: string;
  require_second_factor?: number | null;
  ip_allowlist?: string | null;
}

interface OrgMemberRow {
  org_id: string;
  user_id: string;
  role: string;
  joined_at: string;
}

function rowToOrg(row: OrgRow): Org {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    ownerId: row.owner_id,
    createdAt: row.created_at,
    requireSecondFactor: row.require_second_factor === 1,
    ipAllowlist: parseStoredIpAllowlist(row.ip_allowlist),
  };
}

/**
 * The stored `orgs.ip_allowlist` column as a list. NULL is "no restriction".
 *
 * A value that is not a JSON array of strings cannot have been written by
 * `setOrgIpAllowlist`, so it is corruption — and corruption of a security
 * restriction fails CLOSED: it comes back as a non-empty list whose entry
 * matches no address, so the org stays restricted (to nothing) rather than
 * silently opening up. An operator clears it by writing NULL.
 */
export function parseStoredIpAllowlist(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")) {
      return parsed as string[];
    }
  } catch {
    // Fall through to the fail-closed value below.
  }
  return [CORRUPT_IP_ALLOWLIST];
}

/** Stands in for an unreadable stored allowlist; parses as no range at all. */
export const CORRUPT_IP_ALLOWLIST = "<unreadable>";

/**
 * Create an org owned by `ownerId`, with the owner as its first admin member.
 * Both rows are written in one batch, so neither exists without the other.
 */
export async function createOrg(
  db: D1Database,
  logger: Logger,
  ownerId: string,
  name: string,
  slug: string,
): Promise<Result<Org, Error>> {
  logger.info("Creating org", { name, slug, ownerId });

  try {
    const id = newId("org");
    const createdAt = new Date().toISOString();

    // Users and orgs share the `@name` namespace. The username check sits in
    // the INSERT itself so a concurrent rename onto this slug cannot slip in
    // between a route-level preflight and the write (renameUser does the same
    // in reverse).
    //
    // The owner's admin membership is written in the same batch (SI-436), so
    // an org never exists without its owner's member row: a failed batch
    // leaves neither. The membership insert only fires when the org insert
    // did, so a lost username race writes nothing at all.
    const [result] = await db.batch([
      db
        .prepare(
          "INSERT INTO orgs (id, name, slug, owner_id, created_at) SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = ?)",
        )
        .bind(id, name, slug, ownerId, createdAt, slug),
      db
        .prepare(
          "INSERT INTO org_members (org_id, user_id, role, joined_at) SELECT ?, ?, 'admin', ? WHERE EXISTS (SELECT 1 FROM orgs WHERE id = ?)",
        )
        .bind(id, ownerId, createdAt, id),
    ]);
    if ((result?.meta?.changes ?? 0) === 0) {
      return err(new AppError("slug is already taken", "CONFLICT", 409, { slug }));
    }

    const org: Org = {
      id,
      name,
      slug,
      ownerId,
      createdAt,
      requireSecondFactor: false,
      ipAllowlist: [],
    };
    logger.info("Org created successfully", { orgId: id, slug });
    return ok(org);
  } catch (error) {
    logger.error("Failed to create org", error instanceof Error ? error : undefined, {
      name,
      slug,
      ownerId,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

export async function getOrg(
  db: D1Database,
  logger: Logger,
  id: string,
): Promise<Result<Org, NotFoundError>> {
  logger.debug("Querying org by ID", { orgId: id });

  try {
    const row = await db.prepare("SELECT * FROM orgs WHERE id = ?").bind(id).first<OrgRow>();

    if (!row) {
      logger.error("Org not found", undefined, { orgId: id });
      return err(new NotFoundError("Org", id));
    }

    logger.debug("Org found", { orgId: id });
    return ok(rowToOrg(row));
  } catch (error) {
    logger.error("Failed to get org", error instanceof Error ? error : undefined, { orgId: id });
    return err(new NotFoundError("Org", id));
  }
}

/**
 * An org's slug by id, telling "no such org" (`ok(null)`) apart from "could
 * not ask" (`err`). `getOrg` cannot: it reports a D1 failure as not-found,
 * which is fine for an authorization path that fails closed either way but
 * wrong for anything that tells a person the org is gone.
 */
export async function findOrgSlugById(
  db: D1Database,
  logger: Logger,
  id: string,
): Promise<Result<string | null, AppError>> {
  try {
    const row = await db
      .prepare("SELECT slug FROM orgs WHERE id = ?")
      .bind(id)
      .first<{ slug: string }>();
    return ok(row?.slug ?? null);
  } catch (error) {
    logger.warn("Failed to look up org slug", {
      orgId: id,
      error: error instanceof Error ? error.message : String(error),
    });
    return err(new AppError("Failed to look up org", "DATABASE_ERROR", 500, { orgId: id }));
  }
}

export async function getOrgBySlug(
  db: D1Database,
  logger: Logger,
  slug: string,
): Promise<Result<Org, NotFoundError | AppError>> {
  logger.debug("Querying org by slug", { slug });

  try {
    const row = await db.prepare("SELECT * FROM orgs WHERE slug = ?").bind(slug).first<OrgRow>();

    if (!row) {
      logger.error("Org not found by slug", undefined, { slug });
      return err(new NotFoundError("Org", slug));
    }

    logger.debug("Org found by slug", { slug, orgId: row.id });
    return ok(rowToOrg(row));
  } catch (error) {
    logger.error("Failed to get org by slug", error instanceof Error ? error : undefined, { slug });
    // Not NotFoundError: "no such org" lets a caller fall through to its own
    // 404, which a failed lookup must not do (see the IP allowlist guard).
    return err(new AppError("Failed to look up organization", "DATABASE_ERROR", 500, { slug }));
  }
}

export async function listOrgsForUser(
  db: D1Database,
  logger: Logger,
  userId: string,
): Promise<Result<Org[], Error>> {
  logger.debug("Listing orgs for user", { userId });

  try {
    const { results } = await db
      .prepare("SELECT o.* FROM orgs o JOIN org_members m ON o.id = m.org_id WHERE m.user_id = ?")
      .bind(userId)
      .all<OrgRow>();

    logger.debug("Orgs listed for user", { userId, count: results.length });
    return ok(results.map(rowToOrg));
  } catch (error) {
    logger.error("Failed to list orgs for user", error instanceof Error ? error : undefined, {
      userId,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * The orgs a user may administer by the org admin rule (SI-433): the ones
 * they own, whether or not they still have a member row, and the ones where
 * their member row has role 'admin' (SI-436). Each org once. The candidates
 * for the admin pickers (GitHub App setup, settings); callers still apply
 * their own checks (IP allowlist, block) per org. `listOrgsForUser` stays
 * membership-only for everyone else.
 */
export async function listAdminOrgsForUser(
  db: D1Database,
  logger: Logger,
  userId: string,
): Promise<Result<Org[], Error>> {
  logger.debug("Listing admin orgs for user", { userId });

  try {
    const { results } = await db
      .prepare(
        `SELECT o.* FROM orgs o
           LEFT JOIN org_members om ON om.org_id = o.id AND om.user_id = ?
          WHERE o.owner_id = ? OR (om.user_id = ? AND om.role = 'admin')
          ORDER BY o.slug`,
      )
      .bind(userId, userId, userId)
      .all<OrgRow>();

    logger.debug("Admin orgs listed for user", { userId, count: results.length });
    return ok(results.map(rowToOrg));
  } catch (error) {
    logger.error("Failed to list admin orgs for user", error instanceof Error ? error : undefined, {
      userId,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

/** One org a user belongs to, as `whoami` lists it (SI-285). */
export interface OrgMembershipSummary {
  orgId: string;
  slug: string;
  role: string;
}

/**
 * The orgs a user belongs to, with their role in each, ordered by slug
 * (SI-285). Throws on a failed read, so a caller can tell "none" from
 * "unknown".
 */
export async function listOrgMembershipsForUser(
  db: D1Database,
  userId: string,
): Promise<OrgMembershipSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT o.id AS org_id, o.slug AS slug, m.role AS role
         FROM org_members m JOIN orgs o ON o.id = m.org_id
        WHERE m.user_id = ?
        ORDER BY o.slug`,
    )
    .bind(userId)
    .all<{ org_id: string; slug: string; role: string }>();
  return results.map((row) => ({ orgId: row.org_id, slug: row.slug, role: row.role }));
}

export async function addOrgMember(
  db: D1Database,
  logger: Logger,
  orgId: string,
  userId: string,
  role: "member" | "admin" = "member",
): Promise<Result<void, Error>> {
  logger.info("Adding org member", { orgId, userId, role });

  try {
    const joinedAt = new Date().toISOString();
    await db.batch([
      dropTeamPlacesOfNonMemberStatement(db, orgId, userId),
      db
        .prepare(
          "INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?) ON CONFLICT (org_id, user_id) DO UPDATE SET role = excluded.role",
        )
        .bind(orgId, userId, role, joinedAt),
    ]);

    logger.info("Org member added successfully", { orgId, userId, role });
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to add org member", error instanceof Error ? error : undefined, {
      orgId,
      userId,
      role,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * Add a user to an org only if they are not already a member (`ON CONFLICT DO
 * NOTHING`). Exists for the SSO adopt/JIT login path: unlike `addOrgMember`,
 * which overwrites the stored role on conflict, a sign-in must never downgrade
 * an existing owner/admin to the default role.
 */
export async function ensureOrgMember(
  db: D1Database,
  logger: Logger,
  orgId: string,
  userId: string,
  role: "member" | "admin" = "member",
): Promise<Result<void, Error>> {
  logger.info("Ensuring org member", { orgId, userId, role });

  try {
    const joinedAt = new Date().toISOString();
    await db.batch([
      dropTeamPlacesOfNonMemberStatement(db, orgId, userId),
      db
        .prepare(
          "INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?) ON CONFLICT (org_id, user_id) DO NOTHING",
        )
        .bind(orgId, userId, role, joinedAt),
    ]);

    logger.info("Org member ensured", { orgId, userId, role });
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to ensure org member", error instanceof Error ? error : undefined, {
      orgId,
      userId,
      role,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * Add a user to an org unless they are already in it, and say whether this
 * call added them (SI-240). Never changes an existing member's role, and two
 * adds at once insert one row, so the caller audits only a real add.
 */
export async function addOrgMemberIfAbsent(
  db: D1Database,
  orgId: string,
  userId: string,
  role: "member" | "admin",
): Promise<boolean> {
  const [, result] = await db.batch([
    dropTeamPlacesOfNonMemberStatement(db, orgId, userId),
    db
      .prepare(
        "INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?) ON CONFLICT (org_id, user_id) DO NOTHING",
      )
      .bind(orgId, userId, role, new Date().toISOString()),
  ]);
  return (result?.meta?.changes ?? 0) > 0;
}

/**
 * A member's stored role, or null when they are not a member. Lets the
 * membership routes tell an add from a role change from a no-op, so the audit
 * trail records what actually happened (#255).
 */
export async function getOrgMemberRole(
  db: D1Database,
  logger: Logger,
  orgId: string,
  userId: string,
): Promise<Result<string | null, Error>> {
  try {
    const row = await db
      .prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = ?")
      .bind(orgId, userId)
      .first<{ role: string }>();
    return ok(row?.role ?? null);
  } catch (error) {
    logger.error("Failed to read org member role", error instanceof Error ? error : undefined, {
      orgId,
      userId,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

/** What `setOrgMemberRole` did. */
export type RoleChangeOutcome = "changed" | "unchanged" | "not_member" | "last_admin" | "owner";

/**
 * Change an existing member's role (SI-247), never leaving the org without an
 * admin: a demotion of an admin happens only while another admin remains, in
 * the same write, so two admins demoting each other at once can't both win.
 * The write also requires a different role, so of two identical changes at once
 * only one reports (and audits) a change.
 *
 * The org's owner can be made a member only by themselves (`actorId`): another
 * admin's demotion of the owner answers `owner` and changes nothing. Making the
 * owner an admin is open to any admin.
 */
export async function setOrgMemberRole(
  db: D1Database,
  orgId: string,
  userId: string,
  role: "member" | "admin",
  actorId: string,
): Promise<RoleChangeOutcome> {
  const prior = await db
    .prepare(
      `SELECT m.role, o.owner_id FROM org_members m JOIN orgs o ON o.id = m.org_id
        WHERE m.org_id = ? AND m.user_id = ?`,
    )
    .bind(orgId, userId)
    .first<{ role: string; owner_id: string }>();
  if (prior === null) return "not_member";
  if (prior.role === role) return "unchanged";
  if (role === "member" && prior.owner_id === userId && actorId !== userId) return "owner";
  const result = await db
    .prepare(
      `UPDATE org_members SET role = ?
        WHERE org_id = ? AND user_id = ? AND role <> ?
          AND (? = 'admin' OR role <> 'admin'
               OR (SELECT COUNT(*) FROM org_members WHERE org_id = ? AND role = 'admin') > 1)`,
    )
    .bind(role, orgId, userId, role, role, orgId)
    .run();
  if ((result.meta?.changes ?? 0) > 0) return "changed";
  // Nothing changed: the member left, or this was the org's last admin.
  const now = await db
    .prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = ?")
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (now === null) return "not_member";
  return now.role === role ? "unchanged" : "last_admin";
}

/** An org's members with their usernames, admins first, then by name (SI-247). */
export async function listOrgMembers(
  db: D1Database,
  orgId: string,
): Promise<Array<OrgMember & { username: string }>> {
  const result = await db
    .prepare(
      `SELECT m.org_id, m.user_id, m.role, m.joined_at, u.username
         FROM org_members m JOIN users u ON u.id = m.user_id
        WHERE m.org_id = ?
        ORDER BY CASE m.role WHEN 'admin' THEN 0 ELSE 1 END, u.username
        LIMIT 500`,
    )
    .bind(orgId)
    .all<OrgMemberRow & { username: string }>();
  return (result.results ?? []).map((row) => ({
    orgId: row.org_id,
    userId: row.user_id,
    role: row.role === "admin" ? "admin" : "member",
    joinedAt: row.joined_at,
    username: row.username,
  }));
}

/**
 * What `removeOrgMember` did: `removed` them, found them `absent` (not a
 * member, so nothing changed), or refused because they are the org's `owner`
 * or its `last_admin`.
 */
export type OrgMemberRemovalOutcome = "removed" | "absent" | "owner" | "last_admin";

/**
 * Remove a member from an org, in one batch: all of it happens or none.
 *
 * - The org's owner is never removed (`owner`): ownership lives on the org row
 *   and would outlive the membership.
 * - An admin is removed only while another admin remains (`last_admin`),
 *   checked in the same write as the delete, like `setOrgMemberRole`'s
 *   demotion guard, so two admins removing each other at once can't both win.
 * - Their places on the org's teams go with the membership, so a later re-add
 *   starts with no team access.
 * - The invites they sent for the org that are still unused are withdrawn
 *   (SI-274), each with its `org_invite.withdrawn` audit row
 *   (`withdrawalAudit` says who and why), so an invite never outlives its
 *   sender's place in the org and never goes unaudited. Invites they sent to
 *   other orgs, and ones already accepted, are left alone.
 *
 * - Their API tokens bound to this org are revoked (SI-428), so a removed
 *   member keeps no token made for the org; re-adding them later doesn't bring
 *   one back. Their unbound tokens, tokens bound elsewhere, agents and OAuth
 *   grants are left alone: those reach the org again only if an admin adds
 *   the person back.
 *
 * The team, invite and token statements run only once the person is out of
 * the org, so a refused removal changes nothing. Answers the outcome, the
 * invites withdrawn and the ids of the tokens revoked (sorted). For `absent`
 * the tokens are ones a non-member still held bound to the org (from before
 * removals revoked them), revoked all the same.
 */
export async function removeOrgMember(
  db: D1Database,
  logger: Logger,
  orgId: string,
  userId: string,
  withdrawalAudit: SentInviteWithdrawalAudit,
  now: Date = new Date(),
): Promise<
  Result<
    {
      outcome: OrgMemberRemovalOutcome;
      withdrawnInvites: WithdrawnSentInvite[];
      revokedTokenIds: string[];
    },
    Error
  >
> {
  logger.info("Removing org member", { orgId, userId });

  try {
    const [deleted, , , withdrawn, revoked] = await db.batch([
      db
        .prepare(
          `DELETE FROM org_members
            WHERE org_id = ? AND user_id = ?
              AND NOT EXISTS (SELECT 1 FROM orgs WHERE id = ? AND owner_id = ?)
              AND (role <> 'admin'
                   OR (SELECT COUNT(*) FROM org_members WHERE org_id = ? AND role = 'admin') > 1)`,
        )
        .bind(orgId, userId, orgId, userId, orgId),
      dropTeamPlacesOfNonMemberStatement(db, orgId, userId),
      ...withdrawInvitesSentByStatements(
        db,
        userId,
        { orgId, onlyIfSenderLeft: true },
        withdrawalAudit,
        now,
      ),
      revokeOrgBoundTokensOfNonMemberStatement(db, userId, orgId, now),
    ]);
    const withdrawnInvites = withdrawnSentInvites(withdrawn?.results);
    const revokedTokens = revokedTokenIds(revoked?.results);

    let outcome: OrgMemberRemovalOutcome = "removed";
    if ((deleted?.meta?.changes ?? 0) === 0) {
      const row = await db
        .prepare(
          `SELECT o.owner_id FROM org_members m JOIN orgs o ON o.id = m.org_id
            WHERE m.org_id = ? AND m.user_id = ?`,
        )
        .bind(orgId, userId)
        .first<{ owner_id: string }>();
      outcome = row === null ? "absent" : row.owner_id === userId ? "owner" : "last_admin";
    }

    logger.info("Org member removal finished", {
      orgId,
      userId,
      outcome,
      withdrawnInvites: withdrawnInvites.length,
      revokedTokens: revokedTokens.length,
    });
    return ok({ outcome, withdrawnInvites, revokedTokenIds: revokedTokens });
  } catch (error) {
    logger.error("Failed to remove org member", error instanceof Error ? error : undefined, {
      orgId,
      userId,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

export async function isOrgMember(
  db: D1Database,
  logger: Logger,
  orgId: string,
  userId: string,
): Promise<Result<boolean, Error>> {
  logger.debug("Checking org membership", { orgId, userId });

  try {
    const row = await db
      .prepare("SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?")
      .bind(orgId, userId)
      .first<OrgMemberRow>();

    const isMember = row !== null;
    logger.debug("Org membership checked", { orgId, userId, isMember });
    return ok(isMember);
  } catch (error) {
    logger.error("Failed to check org membership", error instanceof Error ? error : undefined, {
      orgId,
      userId,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

export type OrgAccessLevel = "none" | "read" | "write" | "admin";

interface AccessRow {
  /** Null for the org's owner when they have no member row. */
  org_role: string | null;
  /** 1 when the caller is the org's owner (`orgs.owner_id`). */
  is_owner?: number | null;
  team_level: number | null;
  ip_allowlist?: string | null;
}

/**
 * A user's effective access to an org's projects:
 * - the org's owner (`orgs.owner_id`, whatever their member row says, or with
 *   none) or a member with role admin → admin: the org admin rule of
 *   `holdsOrgAdmin` (routes/org-admin-access.ts), here in SQL (SI-433)
 * - member of a team with write/admin permissions → write
 * - plain org member → read
 * - not a member → none
 *
 * Team permissions are org-wide (no per-project team grants yet).
 * Fails closed: database errors report "none".
 */
export async function getOrgAccessLevel(
  db: D1Database,
  logger: Logger,
  orgId: string,
  userId: string,
): Promise<OrgAccessLevel> {
  return (await getOrgAccess(db, logger, orgId, userId)).level;
}

/** {@link getOrgAccessLevel}, plus the org's IP allowlist from the same row. */
export interface OrgAccess {
  level: OrgAccessLevel;
  /** The org's allowlist (#399); empty for non-members, whose level is none anyway. */
  ipAllowlist: string[];
  /**
   * The lookup failed, so `none` means "unknown", not "not a member". Most
   * callers can ignore it, as none already fails closed; one that lets a
   * confirmed non-member through (for the route's own 404) must not.
   */
  lookupFailed?: true;
}

/**
 * {@link getOrgAccessLevel} and the org's IP allowlist in ONE query, so the
 * authz path enforces the allowlist (#399) without a second D1 round-trip per
 * org-project check. Same fail-closed contract: a database error is "none".
 */
export async function getOrgAccess(
  db: D1Database,
  logger: Logger,
  orgId: string,
  userId: string,
): Promise<OrgAccess> {
  try {
    const row = await db
      .prepare(
        `SELECT om.role AS org_role,
                CASE WHEN o.owner_id = ? THEN 1 ELSE 0 END AS is_owner,
                MAX(CASE t.permissions WHEN 'admin' THEN 3 WHEN 'write' THEN 2 WHEN 'read' THEN 1 ELSE 0 END) AS team_level,
                o.ip_allowlist AS ip_allowlist
         FROM orgs o
         LEFT JOIN org_members om ON om.org_id = o.id AND om.user_id = ?
         LEFT JOIN team_members tm ON tm.user_id = om.user_id
         LEFT JOIN teams t ON t.id = tm.team_id AND t.org_id = o.id
         WHERE o.id = ? AND (om.user_id IS NOT NULL OR o.owner_id = ?)
         GROUP BY om.role, o.owner_id, o.ip_allowlist`,
      )
      .bind(userId, userId, orgId, userId)
      .first<AccessRow>();

    if (!row) return { level: "none", ipAllowlist: [] };
    const ipAllowlist = parseStoredIpAllowlist(row.ip_allowlist);
    // The owner holds every admin power whatever their member row says; anyone
    // else needs role 'admin' (SI-433). A row that says 'owner' grants nothing
    // extra: only `orgs.owner_id` makes someone the owner.
    if (row.is_owner === 1 || row.org_role === "admin") return { level: "admin", ipAllowlist };
    if ((row.team_level ?? 0) >= 2) return { level: "write", ipAllowlist };
    return { level: "read", ipAllowlist };
  } catch (error) {
    logger.error("Failed to resolve org access level", error instanceof Error ? error : undefined, {
      orgId,
      userId,
    });
    return { level: "none", ipAllowlist: [], lookupFailed: true };
  }
}

/**
 * Whether the caller's member row has role 'admin'. Only half of the org admin
 * rule: routes decide admin with `holdsOrgAdmin` (routes/org-admin-access.ts),
 * which also grants it to the org's owner whatever this row says.
 */
export async function isOrgAdmin(
  db: D1Database,
  logger: Logger,
  orgId: string,
  userId: string,
): Promise<Result<boolean, Error>> {
  logger.debug("Checking org admin status", { orgId, userId });

  try {
    const row = await db
      .prepare("SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ? AND role = 'admin'")
      .bind(orgId, userId)
      .first<OrgMemberRow>();

    const isAdmin = row !== null;
    logger.debug("Org admin status checked", { orgId, userId, isAdmin });
    return ok(isAdmin);
  } catch (error) {
    logger.error("Failed to check org admin status", error instanceof Error ? error : undefined, {
      orgId,
      userId,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * Turn the org's "require a second factor" policy on or off (#256). Returns
 * whether a row changed, so a caller can tell a no-op toggle from a real one.
 */
export async function setOrgRequireSecondFactor(
  db: D1Database,
  logger: Logger,
  orgId: string,
  required: boolean,
): Promise<Result<boolean, Error>> {
  try {
    const result = await db
      .prepare(
        "UPDATE orgs SET require_second_factor = ? WHERE id = ? AND require_second_factor != ?",
      )
      .bind(required ? 1 : 0, orgId, required ? 1 : 0)
      .run();
    return ok((result.meta?.changes ?? 0) > 0);
  } catch (error) {
    logger.error(
      "Failed to set org second-factor policy",
      error instanceof Error ? error : undefined,
      {
        orgId,
      },
    );
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * Replace the org's IP allowlist (#399). `entries` must already be validated
 * and canonical; an empty list clears the restriction (stored as NULL).
 * Returns the previous list and whether anything changed, for the audit entry.
 */
export async function setOrgIpAllowlist(
  db: D1Database,
  logger: Logger,
  orgId: string,
  entries: string[],
): Promise<Result<{ changed: boolean; previous: string[] }, Error>> {
  try {
    const before = await db
      .prepare("SELECT ip_allowlist FROM orgs WHERE id = ?")
      .bind(orgId)
      .first<{ ip_allowlist: string | null }>();
    const previous = parseStoredIpAllowlist(before?.ip_allowlist);
    const next = entries.length === 0 ? null : JSON.stringify(entries);
    const result = await db
      .prepare("UPDATE orgs SET ip_allowlist = ? WHERE id = ? AND ip_allowlist IS NOT ?")
      .bind(next, orgId, next)
      .run();
    return ok({ changed: (result.meta?.changes ?? 0) > 0, previous });
  } catch (error) {
    logger.error("Failed to set org IP allowlist", error instanceof Error ? error : undefined, {
      orgId,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}
