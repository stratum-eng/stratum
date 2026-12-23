/**
 * Invitations an organization's admin sends to a teammate (SI-239). See
 * migrations/111_org_invites.sql. The org routes create and withdraw them;
 * the sign-up gate (`src/beta/signup-access.ts`) reads, claims and records
 * them the way it does instance invites.
 *
 * An invite names its invitee by email or, since migration 112 (SI-250), by
 * GitHub account: GitHub's numeric user id, resolved from a login when the
 * invite is sent. A GitHub invite is matched on that id only, never on a login
 * or an email.
 */
import { normalizeInviteValue } from "./signup-invites";

/** How long an org invite admits its email. */
export const ORG_INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** How long a withdrawn invite still counts toward its org's cap. */
export const WITHDRAWN_COUNTS_MS = 24 * 60 * 60 * 1000;

/** Open invites an org may hold at once, unless `ORG_INVITE_LIMIT` says otherwise. */
export const DEFAULT_ORG_INVITE_LIMIT = 10;

export type OrgInviteRole = "member" | "admin";

export interface OrgInvite {
  id: string;
  orgId: string;
  /** The invited address, lowercased; null on a GitHub invite. */
  email: string | null;
  /** GitHub's numeric user id, as text, on a GitHub invite; else null. */
  githubId: string | null;
  /** The GitHub login when the invite was sent, for display only. */
  githubLogin: string | null;
  role: OrgInviteRole;
  invitedBy: string;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedUserId: string | null;
  withdrawnAt: string | null;
}

/** Where an invite stands, from its row and the time. */
export type OrgInviteState = "open" | "expired" | "accepted" | "withdrawn";

interface OrgInviteRow {
  id: string;
  org_id: string;
  email: string | null;
  github_id: string | null;
  github_login: string | null;
  role: string;
  invited_by: string;
  created_at: string;
  expires_at: string;
  accepted_at: string | null;
  accepted_user_id: string | null;
  withdrawn_at: string | null;
}

const COLUMNS =
  "id, org_id, email, github_id, github_login, role, invited_by, created_at, expires_at, accepted_at, accepted_user_id, withdrawn_at";

const ORG_INVITE_ID = /^oinv_[0-9a-f]{32}$/;

/** An invite id as {@link createOrgInvite} makes them. */
export function isOrgInviteId(id: string): boolean {
  return ORG_INVITE_ID.test(id);
}

/**
 * Holds while an invite's sender still belongs to the org it is for (SI-274),
 * in any role. Every read and write that lets an invite admit someone carries
 * it, so an invite from someone who has left admits no one even when the
 * withdrawal that should have closed it failed or has yet to run (an account
 * deletion's withdrawal is retried by its re-drive), and giving back a claim
 * can't reopen one. The display lists carry it too, so the dashboard never
 * offers a Join that would be refused.
 *
 * The rule applies to every invite, with no exception for other senders,
 * because there are none: `invited_by` is NOT NULL since migration 111, and
 * {@link createOrgInvite} is its only writer, reached only through
 * `inviteToOrg` by a caller who is an admin of that org (its owner, or an
 * `org_members` row with role 'admin') on the API, the org's invites page and
 * MCP. No instance-administrator,
 * API-key, SCIM, system or org-creation path sends org invites. A sender
 * demoted to member is still in the org, so their invites still admit.
 *
 * The org's owner (`orgs.owner_id`) counts as in the org whether or not they
 * have a member row, as the org admin rule does (SI-433, SI-436), so the
 * owner's invites admit and the owner can send them.
 *
 * A sender whose account is disabled (deactivated by SCIM, SI-428) keeps their
 * `org_members` row, so the rule also requires the sender's account to be
 * enabled: while it is disabled their open invites admit no one, as for a
 * sender who left. Reactivating the account makes them admit again, as it
 * restores the account's other credentials (`enableUser`).
 */
const SENDER_STILL_IN_ORG = `((EXISTS (SELECT 1 FROM org_members
            WHERE org_members.org_id = org_invites.org_id
              AND org_members.user_id = org_invites.invited_by)
           OR EXISTS (SELECT 1 FROM orgs
            WHERE orgs.id = org_invites.org_id
              AND orgs.owner_id = org_invites.invited_by))
          AND NOT EXISTS (SELECT 1 FROM users
            WHERE users.id = org_invites.invited_by
              AND users.disabled_at IS NOT NULL))`;

function fromRow(row: OrgInviteRow): OrgInvite {
  return {
    id: row.id,
    orgId: row.org_id,
    email: row.email,
    githubId: row.github_id,
    githubLogin: row.github_login,
    role: row.role === "admin" ? "admin" : "member",
    invitedBy: row.invited_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    acceptedUserId: row.accepted_user_id,
    withdrawnAt: row.withdrawn_at,
  };
}

export function orgInviteState(invite: OrgInvite, now: Date = new Date()): OrgInviteState {
  if (invite.acceptedAt !== null) return "accepted";
  // Closed at its own expiry when the address was invited again: it expired.
  if (invite.withdrawnAt !== null && invite.withdrawnAt < invite.expiresAt) return "withdrawn";
  return Date.parse(invite.expiresAt) > now.getTime() ? "open" : "expired";
}

/** The cap on an org's open invites, from `ORG_INVITE_LIMIT` (a whole number, 0 to 100). */
export function orgInviteLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_ORG_INVITE_LIMIT;
  const value = Number(raw.trim());
  return Number.isInteger(value) && value >= 0 && value <= 100 ? value : DEFAULT_ORG_INVITE_LIMIT;
}

/**
 * The open invite that admits this email, if any: the oldest unused,
 * unwithdrawn, unexpired one. The email must come from a verified source.
 * Throws on a failed read, so the gate can refuse rather than guess.
 */
export async function findOpenOrgInvite(
  db: D1Database,
  email: string,
  now: Date = new Date(),
): Promise<OrgInvite | null> {
  const row = await db
    .prepare(
      `SELECT ${COLUMNS} FROM org_invites
        WHERE email = ? AND accepted_at IS NULL AND withdrawn_at IS NULL AND expires_at > ?
          AND org_id IN (SELECT id FROM orgs) AND ${SENDER_STILL_IN_ORG}
        ORDER BY created_at LIMIT 1`,
    )
    .bind(normalizeInviteValue(email), now.toISOString())
    .first<OrgInviteRow>();
  return row ? fromRow(row) : null;
}

/**
 * The open invite that admits this GitHub account, if any (SI-250): the
 * oldest unused, unwithdrawn, unexpired one. `githubId` must be the numeric id
 * GitHub itself reported at sign-in. Throws on a failed read.
 */
export async function findOpenOrgInviteForGithub(
  db: D1Database,
  githubId: string,
  now: Date = new Date(),
): Promise<OrgInvite | null> {
  const row = await db
    .prepare(
      `SELECT ${COLUMNS} FROM org_invites
        WHERE github_id = ? AND accepted_at IS NULL AND withdrawn_at IS NULL AND expires_at > ?
          AND org_id IN (SELECT id FROM orgs) AND ${SENDER_STILL_IN_ORG}
        ORDER BY created_at LIMIT 1`,
    )
    .bind(githubId, now.toISOString())
    .first<OrgInviteRow>();
  return row ? fromRow(row) : null;
}

/**
 * Who an invite may go to: the account's own verified email and, when the
 * account is linked to a GitHub account, that account's numeric id. Never a
 * value from the request.
 */
export interface InviteeIdentity {
  email: string;
  githubId?: string | undefined;
}

/** The SQL that matches an invite to an invitee, with its bound values. */
function inviteeMatch(invitee: InviteeIdentity): { sql: string; values: string[] } {
  const email = normalizeInviteValue(invitee.email);
  return invitee.githubId !== undefined && invitee.githubId !== ""
    ? { sql: "(email = ? OR github_id = ?)", values: [email, invitee.githubId] }
    : { sql: "email = ?", values: [email] };
}

/**
 * The open invite to one org addressed to this invitee, if there is one: what
 * an existing account accepts (SI-239), by its email or its linked GitHub
 * account (SI-250).
 */
export async function findOpenOrgInviteForOrg(
  db: D1Database,
  orgId: string,
  invitee: InviteeIdentity,
  now: Date = new Date(),
  inviteId?: string,
): Promise<OrgInvite | null> {
  const match = inviteeMatch(invitee);
  // With an id, only that invite (the dashboard's Join), so a person holding
  // both an email and a GitHub invite to one org can pick either.
  const byId = inviteId === undefined ? "" : " AND id = ?";
  const row = await db
    .prepare(
      `SELECT ${COLUMNS} FROM org_invites
        WHERE org_id = ? AND ${match.sql}${byId} AND accepted_at IS NULL AND withdrawn_at IS NULL
          AND expires_at > ? AND ${SENDER_STILL_IN_ORG}
        ORDER BY created_at LIMIT 1`,
    )
    .bind(orgId, ...match.values, ...(inviteId === undefined ? [] : [inviteId]), now.toISOString())
    .first<OrgInviteRow>();
  return row ? fromRow(row) : null;
}

/**
 * How many invites to one org are open: unused, unwithdrawn, unexpired, and
 * sent by someone still in the org. A count only, for the project setup card
 * (SI-449), which names nobody. Throws on a failed read.
 */
export async function countOpenOrgInvites(
  db: D1Database,
  orgId: string,
  now: Date = new Date(),
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS open FROM org_invites
        WHERE org_id = ? AND accepted_at IS NULL AND withdrawn_at IS NULL
          AND expires_at > ? AND ${SENDER_STILL_IN_ORG}`,
    )
    .bind(orgId, now.toISOString())
    .first<{ open: number }>();
  return Number(row?.open ?? 0);
}

/**
 * The open invites addressed to one email, across orgs, oldest first: what the
 * signed-in person can join or decline (SI-246). The email must be the
 * account's own, never a value from the request.
 */
export async function listOpenOrgInvitesForEmail(
  db: D1Database,
  invitee: InviteeIdentity,
  now: Date = new Date(),
): Promise<OrgInvite[]> {
  const match = inviteeMatch(invitee);
  const result = await db
    .prepare(
      `SELECT ${COLUMNS} FROM org_invites
        WHERE ${match.sql} AND accepted_at IS NULL AND withdrawn_at IS NULL AND expires_at > ?
          AND org_id IN (SELECT id FROM orgs) AND ${SENDER_STILL_IN_ORG}
        ORDER BY created_at LIMIT 50`,
    )
    .bind(...match.values, now.toISOString())
    .all<OrgInviteRow>();
  return (result.results ?? []).map(fromRow);
}

/** How long the dashboard still shows an invite that expired unused (SI-274). */
export const RECENTLY_EXPIRED_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The invites addressed to this invitee that expired unused in the last 30
 * days, newest expiry first (SI-274): shown on the dashboard so a late
 * invitee knows to ask again. For display only, never for acceptance, which
 * goes through the open-invite reads above. Leaves out withdrawn and declined
 * ones, one closed because the address was invited again, since its newer
 * invite is listed instead, and one whose sender has left the org, who can't
 * send it again. The invitee comes from the account, never
 * from the request.
 */
export async function listRecentlyExpiredOrgInvitesForEmail(
  db: D1Database,
  invitee: InviteeIdentity,
  now: Date = new Date(),
): Promise<OrgInvite[]> {
  const match = inviteeMatch(invitee);
  const result = await db
    .prepare(
      `SELECT ${COLUMNS} FROM org_invites
        WHERE ${match.sql} AND accepted_at IS NULL AND withdrawn_at IS NULL
          AND expires_at <= ? AND expires_at > ?
          AND org_id IN (SELECT id FROM orgs) AND ${SENDER_STILL_IN_ORG}
        ORDER BY expires_at DESC LIMIT 50`,
    )
    .bind(
      ...match.values,
      now.toISOString(),
      new Date(now.getTime() - RECENTLY_EXPIRED_MS).toISOString(),
    )
    .all<OrgInviteRow>();
  return (result.results ?? []).map(fromRow);
}

/**
 * The invitee turning an open invite down (SI-246): closed like a withdrawal,
 * but only by the address or GitHub account it names, in the org it is for. False when it was
 * already used, withdrawn or expired, or names another address or org.
 */
export async function declineOrgInvite(
  db: D1Database,
  id: string,
  opts: { orgId: string } & InviteeIdentity,
  now: Date = new Date(),
): Promise<boolean> {
  const at = now.toISOString();
  const match = inviteeMatch(opts);
  const result = await db
    .prepare(
      `UPDATE org_invites SET withdrawn_at = ?
        WHERE id = ? AND org_id = ? AND ${match.sql} AND accepted_at IS NULL
          AND withdrawn_at IS NULL AND expires_at > ?`,
    )
    .bind(at, id, opts.orgId, ...match.values, at)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** What `renewOrgInvite` did (SI-248). */
export type RenewOutcome = "renewed" | "not_expired" | "closed" | "not_found" | "limit";

/**
 * Give an expired invite a fresh 14-day expiry on the same row (SI-248): same
 * address, same role. Only an invite that expired unused and unwithdrawn
 * qualifies, and only while the org is under its cap, checked in the same
 * write as for a new invite, since a renewed invite counts like any open one.
 */
export async function renewOrgInvite(
  db: D1Database,
  id: string,
  opts: { orgId: string; limit: number },
  now: Date = new Date(),
): Promise<{ outcome: RenewOutcome; invite?: OrgInvite }> {
  const at = now.toISOString();
  const expiresAt = new Date(now.getTime() + ORG_INVITE_TTL_MS).toISOString();
  const result = await db
    .prepare(
      `UPDATE org_invites SET expires_at = ?
        WHERE id = ? AND org_id = ? AND accepted_at IS NULL AND withdrawn_at IS NULL
          AND expires_at <= ?
          AND (SELECT COUNT(*) FROM org_invites
                WHERE org_id = ? AND accepted_at IS NULL
                  AND ((withdrawn_at IS NULL AND expires_at > ?)
                    OR (withdrawn_at > ? AND withdrawn_at < expires_at))) < ?`,
    )
    .bind(
      expiresAt,
      id,
      opts.orgId,
      at,
      opts.orgId,
      at,
      new Date(now.getTime() - WITHDRAWN_COUNTS_MS).toISOString(),
      opts.limit,
    )
    .run();
  const invite = await getOrgInvite(db, id);
  if (invite === null || invite.orgId !== opts.orgId) return { outcome: "not_found" };
  if ((result.meta?.changes ?? 0) > 0) return { outcome: "renewed", invite };
  const state = orgInviteState(invite, now);
  if (state === "open") return { outcome: "not_expired", invite };
  // Expired and still unwithdrawn, yet not renewed: the org is at its cap.
  if (state === "expired" && invite.withdrawnAt === null) return { outcome: "limit", invite };
  return { outcome: "closed", invite };
}

export async function getOrgInvite(db: D1Database, id: string): Promise<OrgInvite | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM org_invites WHERE id = ?`)
    .bind(id)
    .first<OrgInviteRow>();
  return row ? fromRow(row) : null;
}

/** An org's invites, newest first. */
export async function listOrgInvites(db: D1Database, orgId: string): Promise<OrgInvite[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM org_invites WHERE org_id = ? ORDER BY created_at DESC`)
    .bind(orgId)
    .all<OrgInviteRow>();
  return (results ?? []).map(fromRow);
}

/** Every org's invites, newest first, for the instance administrator. */
export async function listAllOrgInvites(db: D1Database): Promise<OrgInvite[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM org_invites ORDER BY created_at DESC`)
    .all<OrgInviteRow>();
  return (results ?? []).map(fromRow);
}

/** A GitHub account an invite names: its numeric id (as text) and its login when sent. */
export interface GithubInvitee {
  id: string;
  login: string;
}

export class OrgInviteLimitError extends Error {}
export class DuplicateOrgInviteError extends Error {}
/** The sender left the org between the request's check and the write (SI-280). */
export class OrgInviteSenderGoneError extends Error {}

/**
 * Send an invite: one conditional write that stores it only while the org
 * holds fewer than `limit` open invites, so two sends at once can't both slip
 * under the cap. An invite withdrawn in the last day still counts, so
 * withdrawing and sending again can't turn the cap into a stream of emails.
 * Email and GitHub invites count toward the same cap. An expired unused invite
 * to the same address or GitHub account is withdrawn first. Throws
 * OrgInviteLimitError at the cap and DuplicateOrgInviteError when the invitee
 * already has an open invite from this org. The sender must still be in the
 * org (a member, or its owner with or without a member row, SI-436) when the
 * row is written, in the same write (SI-280), so an invite never
 * lands after its sender's removal or account deletion has withdrawn the
 * rest; otherwise it throws OrgInviteSenderGoneError.
 */
export async function createOrgInvite(
  db: D1Database,
  input: {
    orgId: string;
    role: OrgInviteRole;
    invitedBy: string;
    limit: number;
  } & ({ email: string; github?: undefined } | { email?: undefined; github: GithubInvitee }),
  now: Date = new Date(),
): Promise<OrgInvite> {
  const invite: OrgInvite = {
    id: `oinv_${crypto.randomUUID().replaceAll("-", "")}`,
    orgId: input.orgId,
    email: input.email !== undefined ? normalizeInviteValue(input.email) : null,
    githubId: input.github?.id ?? null,
    githubLogin: input.github?.login ?? null,
    role: input.role,
    invitedBy: input.invitedBy,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ORG_INVITE_TTL_MS).toISOString(),
    acceptedAt: null,
    acceptedUserId: null,
    withdrawnAt: null,
  };
  // Close an expired invite to the same invitee so the unique index allows a
  // new one. It is stamped with its own expiry, not now, so it never counts as
  // a recent withdrawal against the cap (SI-245).
  const sameInvitee = invite.githubId !== null ? "github_id = ?" : "email = ?";
  await db
    .prepare(
      `UPDATE org_invites SET withdrawn_at = expires_at
        WHERE org_id = ? AND ${sameInvitee} AND accepted_at IS NULL AND withdrawn_at IS NULL
          AND expires_at <= ?`,
    )
    .bind(invite.orgId, invite.githubId ?? invite.email, invite.createdAt)
    .run();
  let changes: number;
  try {
    const result = await db
      .prepare(
        `INSERT INTO org_invites (id, org_id, email, github_id, github_login, role, invited_by,
           created_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE (EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?)
                 OR EXISTS (SELECT 1 FROM orgs WHERE id = ? AND owner_id = ?))
            AND (SELECT COUNT(*) FROM org_invites
                  WHERE org_id = ? AND accepted_at IS NULL
                    AND ((withdrawn_at IS NULL AND expires_at > ?)
                      OR (withdrawn_at > ? AND withdrawn_at < expires_at))) < ?`,
      )
      .bind(
        invite.id,
        invite.orgId,
        invite.email,
        invite.githubId,
        invite.githubLogin,
        invite.role,
        invite.invitedBy,
        invite.createdAt,
        invite.expiresAt,
        invite.orgId,
        invite.invitedBy,
        invite.orgId,
        invite.invitedBy,
        invite.orgId,
        invite.createdAt,
        new Date(now.getTime() - WITHDRAWN_COUNTS_MS).toISOString(),
        input.limit,
      )
      .run();
    changes = result.meta?.changes ?? 0;
  } catch (error) {
    if (error instanceof Error && /UNIQUE/i.test(error.message)) {
      throw new DuplicateOrgInviteError("Already invited");
    }
    throw error;
  }
  if (changes !== 1) {
    // Not written: the sender has left the org since the request checked
    // them (SI-280), or the org is at its cap.
    const sender = await db
      .prepare(
        `SELECT 1 AS present
          WHERE EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?)
             OR EXISTS (SELECT 1 FROM orgs WHERE id = ? AND owner_id = ?)`,
      )
      .bind(invite.orgId, invite.invitedBy, invite.orgId, invite.invitedBy)
      .first<{ present: number }>();
    if (!sender) throw new OrgInviteSenderGoneError("The sender is no longer in the org");
    throw new OrgInviteLimitError("Invite limit reached");
  }
  return invite;
}

/**
 * Withdraw an unused invite, in one conditional write so a sign-up taking it
 * at the same moment keeps its record. Answers whether it was withdrawn.
 * `orgId`, when given, limits the write to that org's invites.
 */
export async function withdrawOrgInvite(
  db: D1Database,
  id: string,
  opts: { orgId?: string } = {},
  now: Date = new Date(),
): Promise<boolean> {
  const scoped = opts.orgId !== undefined;
  const result = await db
    .prepare(
      `UPDATE org_invites SET withdrawn_at = ?
        WHERE id = ? AND accepted_at IS NULL AND withdrawn_at IS NULL${scoped ? " AND org_id = ?" : ""}`,
    )
    .bind(now.toISOString(), id, ...(scoped ? [opts.orgId] : []))
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** An invite withdrawn because the person who sent it left (SI-274). */
export interface WithdrawnSentInvite {
  id: string;
  orgId: string;
}

/**
 * Who withdrew the invites and why, for the `org_invite.withdrawn` row each
 * one gets (SI-274). `detail` holds flat string fields only, written with
 * SQLite's `json_object` in the order given, so a row reads the same as one
 * `recordAudit` writes from the same object.
 */
export interface SentInviteWithdrawalAudit {
  actorType: "user" | "system";
  actorId?: string;
  detail: Record<string, string>;
}

/**
 * The invites one person sent that are still unused: unaccepted and
 * unwithdrawn, open or expired. With `orgId`, only that org's. The audit
 * insert and the withdrawing update share it, so they always name the same
 * invites.
 */
function sentByPredicate(invitedBy: string, opts: SentByScope): { sql: string; values: string[] } {
  const { orgId } = opts;
  // With `onlyIfSenderLeft`, an invite is withdrawn only once its sender is
  // no longer in its org, so a removal that was refused in the same batch
  // leaves the sender's invites as they were. The org's owner never leaves it
  // (SI-436), member row or not.
  const senderLeft = opts.onlyIfSenderLeft
    ? `
          AND NOT EXISTS (SELECT 1 FROM org_members m
                           WHERE m.org_id = org_invites.org_id AND m.user_id = org_invites.invited_by)
          AND NOT EXISTS (SELECT 1 FROM orgs o
                           WHERE o.id = org_invites.org_id AND o.owner_id = org_invites.invited_by)`
    : "";
  return {
    sql: `invited_by = ?${orgId !== undefined ? " AND org_id = ?" : ""}
          AND accepted_at IS NULL AND withdrawn_at IS NULL${senderLeft}`,
    values: orgId !== undefined ? [invitedBy, orgId] : [invitedBy],
  };
}

/** Which of one sender's invites the withdrawal statements cover. */
export interface SentByScope {
  /** Only this org's invites. */
  orgId?: string;
  /** Only invites whose sender is, by then, no longer in the invite's org. */
  onlyIfSenderLeft?: boolean;
}

/**
 * One `org_invite.withdrawn` audit row for every invite that
 * {@link withdrawInvitesSentByStatement} would withdraw, written as a single
 * `INSERT … SELECT` over the same predicate (SI-274). It must run BEFORE the
 * update in the same batch: the batch commits the rows and the withdrawals
 * together or neither, and a re-drive that finds the invites already
 * withdrawn has nothing left to audit.
 *
 * The id is made in SQL in `newId("aud")`'s shape: `aud_` and 32 lowercase
 * hex digits. They are 128 random bits rather than a UUID v4's 122 (no
 * version or variant nibble); nothing reads an audit id's digits, only
 * compares and orders them. The org comes from each invite row, the project
 * is none, the same scope `recordAudit` gives an explicit `orgId`.
 */
function auditWithdrawnInvitesSentByStatement(
  db: D1Database,
  invitedBy: string,
  opts: SentByScope,
  audit: SentInviteWithdrawalAudit,
  now: Date = new Date(),
): D1PreparedStatement {
  const where = sentByPredicate(invitedBy, opts);
  const detail = Object.entries(audit.detail);
  return db
    .prepare(
      `INSERT INTO audit_log (id, action, actor_type, actor_id, subject, detail, created_at, org_id, project_id)
       SELECT 'aud_' || lower(hex(randomblob(16))), 'org_invite.withdrawn', ?, ?, id,
              json_object(${detail.map(() => "?, ?").join(", ")}), ?, org_id, NULL
         FROM org_invites
        WHERE ${where.sql}`,
    )
    .bind(
      audit.actorType,
      audit.actorId ?? null,
      ...detail.flat(),
      now.toISOString(),
      ...where.values,
    );
}

/**
 * The write that withdraws every unused invite one person sent (SI-274):
 * unaccepted and unwithdrawn, open or expired, so none can be accepted or
 * renewed once they are out of the org. With `orgId`, only that org's.
 * Returns the ids and orgs it withdrew. Only ever run through
 * {@link withdrawInvitesSentByStatements}, which audits each one in the same
 * batch.
 */
function withdrawInvitesSentByStatement(
  db: D1Database,
  invitedBy: string,
  opts: SentByScope = {},
  now: Date = new Date(),
): D1PreparedStatement {
  const where = sentByPredicate(invitedBy, opts);
  return db
    .prepare(
      `UPDATE org_invites SET withdrawn_at = ?
        WHERE ${where.sql}
        RETURNING id, org_id`,
    )
    .bind(now.toISOString(), ...where.values);
}

/**
 * The audit insert, then the withdrawal, for one batch (SI-274): every invite
 * withdrawn gets exactly one audit row, atomically. The withdrawal's result is
 * the batch's second, and {@link withdrawnSentInvites} reads it.
 */
export function withdrawInvitesSentByStatements(
  db: D1Database,
  invitedBy: string,
  opts: SentByScope,
  audit: SentInviteWithdrawalAudit,
  now: Date = new Date(),
): [audit: D1PreparedStatement, withdraw: D1PreparedStatement] {
  return [
    auditWithdrawnInvitesSentByStatement(db, invitedBy, opts, audit, now),
    withdrawInvitesSentByStatement(db, invitedBy, opts, now),
  ];
}

/** The rows {@link withdrawInvitesSentByStatement} returned. */
export function withdrawnSentInvites(rows: unknown[] | undefined): WithdrawnSentInvite[] {
  return ((rows ?? []) as Array<{ id: string; org_id: string }>).map((row) => ({
    id: row.id,
    orgId: row.org_id,
  }));
}

/**
 * Withdraw every unused invite one person sent, across orgs, each audited in
 * the same batch: for an account being deleted, which leaves every org at
 * once (SI-274). Throws on a failed write, having changed nothing.
 */
export async function withdrawInvitesSentBy(
  db: D1Database,
  invitedBy: string,
  audit: SentInviteWithdrawalAudit,
  now: Date = new Date(),
): Promise<WithdrawnSentInvite[]> {
  const [, withdrawn] = await db.batch(
    withdrawInvitesSentByStatements(db, invitedBy, {}, audit, now),
  );
  return withdrawnSentInvites(withdrawn?.results);
}

/**
 * Take an open invite for one account, just before that account is created
 * (or added): of two sign-ups racing on one invite only one wins, and an
 * invite withdrawn or expired since it was read, or whose sender has left the
 * org, admits no one. Throws on a failed write, so a caller refuses rather
 * than admit an uncharged account.
 */
export async function claimOrgInvite(
  db: D1Database,
  id: string,
  now: Date = new Date(),
): Promise<boolean> {
  const at = now.toISOString();
  const result = await db
    .prepare(
      `UPDATE org_invites SET accepted_at = ?
        WHERE id = ? AND accepted_at IS NULL AND withdrawn_at IS NULL AND expires_at > ?
          AND org_id IN (SELECT id FROM orgs) AND ${SENDER_STILL_IN_ORG}`,
    )
    .bind(at, id, at)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/**
 * Take an open invite for an account that already exists, recording the
 * account in the same write, so an accepted invite never lacks the account
 * it went to. Refused, like a withdrawn one, once the sender has left the
 * org. Throws on a failed write.
 */
export async function claimOrgInviteFor(
  db: D1Database,
  id: string,
  userId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const at = now.toISOString();
  const result = await db
    .prepare(
      `UPDATE org_invites SET accepted_at = ?, accepted_user_id = ?
        WHERE id = ? AND accepted_at IS NULL AND withdrawn_at IS NULL AND expires_at > ?
          AND org_id IN (SELECT id FROM orgs) AND ${SENDER_STILL_IN_ORG}`,
    )
    .bind(at, userId, id, at)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/**
 * Give back a claim `claimOrgInviteFor` made, when the account could not be
 * added to the org. Retries once; throws if both attempts fail. A claim given
 * back after the sender left (the withdrawal skips a claimed invite) leaves
 * the invite unused but still refused by every read and claim above.
 */
export async function releaseOrgInviteFor(
  db: D1Database,
  id: string,
  userId: string,
): Promise<void> {
  const release = () =>
    db
      .prepare(
        "UPDATE org_invites SET accepted_at = NULL, accepted_user_id = NULL WHERE id = ? AND accepted_user_id = ?",
      )
      .bind(id, userId)
      .run();
  try {
    await release();
  } catch {
    await release();
  }
}

/**
 * Give a claim back when its account could not be created. Retries once;
 * throws if both attempts fail, for the caller to report.
 */
export async function releaseOrgInvite(db: D1Database, id: string): Promise<void> {
  const release = () =>
    db
      .prepare(
        "UPDATE org_invites SET accepted_at = NULL WHERE id = ? AND accepted_user_id IS NULL",
      )
      .bind(id)
      .run();
  // One retry for a passing D1 error; a second failure is the caller's to
  // report, since the invite then stays claimed and admits no one.
  try {
    await release();
  } catch {
    await release();
  }
}

/**
 * Record which account a claimed invite admitted. Answers whether this call
 * recorded it: not when the sender left the org after the claim, so the
 * account isn't added on it (the invite then stays claimed and admits no one).
 */
export async function markOrgInviteAccepted(
  db: D1Database,
  id: string,
  userId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE org_invites SET accepted_at = COALESCE(accepted_at, ?), accepted_user_id = ?
        WHERE id = ? AND accepted_user_id IS NULL AND ${SENDER_STILL_IN_ORG}`,
    )
    .bind(now.toISOString(), userId, id)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/** What {@link joinOrgOnInvite} did. */
export type InviteJoinOutcome = "joined" | "already_member" | "refused";

/**
 * Add the account an invite was claimed for to the invite's org with the
 * invite's role, in one write that also checks the invite is still claimed
 * by that account, unwithdrawn, and that its sender is still in the org
 * (SI-280). Before, the sender was checked when the invite was claimed and
 * the membership written separately, so a sender removed between the two
 * still let the account in. `already_member` means the account was in the
 * org already: it keeps the role it had. `refused` means nobody was added;
 * the caller gives the claim back, and every read and claim then refuses the
 * invite. Throws on a failed write.
 */
export async function joinOrgOnInvite(
  db: D1Database,
  inviteId: string,
  userId: string,
  now: Date = new Date(),
): Promise<InviteJoinOutcome> {
  const [, result] = await db.batch([
    // Team places left from an earlier membership don't come back with this
    // one; see dropTeamPlacesOfNonMemberStatement.
    db
      .prepare(
        `DELETE FROM team_members
          WHERE user_id = ?
            AND team_id IN (SELECT t.id FROM teams t JOIN org_invites i ON i.org_id = t.org_id
                             WHERE i.id = ?)
            AND NOT EXISTS (SELECT 1 FROM org_members m JOIN org_invites i ON i.org_id = m.org_id
                             WHERE i.id = ? AND m.user_id = ?)`,
      )
      .bind(userId, inviteId, inviteId, userId),
    db
      .prepare(
        `INSERT INTO org_members (org_id, user_id, role, joined_at)
         SELECT org_id, ?, role, ? FROM org_invites
          WHERE id = ? AND accepted_user_id = ? AND withdrawn_at IS NULL
            AND org_id IN (SELECT id FROM orgs) AND ${SENDER_STILL_IN_ORG}
         ON CONFLICT (org_id, user_id) DO NOTHING`,
      )
      .bind(userId, now.toISOString(), inviteId, userId),
  ]);
  if ((result?.meta?.changes ?? 0) > 0) return "joined";
  const member = await db
    .prepare(
      `SELECT 1 AS present FROM org_members
        WHERE user_id = ? AND org_id = (SELECT org_id FROM org_invites WHERE id = ?)`,
    )
    .bind(userId, inviteId)
    .first<{ present: number }>();
  return member ? "already_member" : "refused";
}

/** How long a finished org invite, and the address on it, is kept (SI-249). */
export const FINISHED_ORG_INVITE_KEEP_DAYS = 30;

/** The most invite rows one daily run deletes, so a backlog clears over a few days. */
export const INVITE_PURGE_BATCH = 5000;

/**
 * Delete org invites finished more than 30 days ago (SI-249): used, withdrawn
 * or declined, or expired without either. Each holds an email address that is
 * no longer needed; the audit trail never held it. Open invites stay, and a
 * withdrawn one is long past the day it counts toward the org's cap.
 */
export async function purgeFinishedOrgInvites(
  db: D1Database,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(
    now.getTime() - FINISHED_ORG_INVITE_KEEP_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const result = await db
    .prepare(
      `DELETE FROM org_invites WHERE rowid IN (
         SELECT rowid FROM org_invites
          WHERE (accepted_at IS NOT NULL AND accepted_at < ?)
             OR (accepted_at IS NULL AND withdrawn_at IS NOT NULL AND withdrawn_at < ?)
             OR (accepted_at IS NULL AND withdrawn_at IS NULL AND expires_at < ?)
          LIMIT ?
       )`,
    )
    .bind(cutoff, cutoff, cutoff, INVITE_PURGE_BATCH)
    .run();
  return result.meta?.changes ?? 0;
}
