/**
 * Invitations to create an account while sign-up is invite-only (SI-172).
 * See migrations/106_signup_invites.sql. Admins add and remove them through
 * `/api/admin/signup-invites`; the sign-up flows read them through
 * `src/beta/signup-access.ts`.
 */

export interface SignupInvite {
  id: string;
  email: string | null;
  githubLogin: string | null;
  note: string | null;
  invitedBy: string | null;
  createdAt: string;
  acceptedAt: string | null;
  acceptedUserId: string | null;
}

interface SignupInviteRow {
  id: string;
  email: string | null;
  github_login: string | null;
  note: string | null;
  invited_by: string | null;
  created_at: string;
  accepted_at: string | null;
  accepted_user_id: string | null;
}

const COLUMNS =
  "id, email, github_login, note, invited_by, created_at, accepted_at, accepted_user_id";

/**
 * What an accepted invite's email becomes once its account exists (SI-249):
 * the account holds the address, so the invite keeps none. The table requires
 * an email or a GitHub login on every row, and emails are unique, so the
 * column holds this marker and the invite's own id; it reads back as no email.
 */
export const REMOVED_EMAIL_PREFIX = "removed:";

function fromRow(row: SignupInviteRow): SignupInvite {
  return {
    id: row.id,
    email: row.email?.startsWith(REMOVED_EMAIL_PREFIX) ? null : row.email,
    githubLogin: row.github_login,
    note: row.note,
    invitedBy: row.invited_by,
    createdAt: row.created_at,
    acceptedAt: row.accepted_at,
    acceptedUserId: row.accepted_user_id,
  };
}

/** Emails and GitHub logins are matched case-insensitively. */
export function normalizeInviteValue(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * The invite that admits this identity, if any: an unused one for its email,
 * or for its GitHub login when the sign-up came through GitHub. Both values must come
 * from a verified source (a magic link, or the provider). Throws on a failed
 * read, so a caller can refuse rather than guess.
 */
export async function findSignupInvite(
  db: D1Database,
  identity: { email: string; githubLogin?: string | undefined },
): Promise<SignupInvite | null> {
  const email = normalizeInviteValue(identity.email);
  const login =
    identity.githubLogin !== undefined && identity.githubLogin.trim() !== ""
      ? normalizeInviteValue(identity.githubLogin)
      : null;
  const row = await db
    .prepare(
      `SELECT ${COLUMNS} FROM signup_invites
        WHERE accepted_at IS NULL
          AND (email = ? OR (? IS NOT NULL AND github_login = ?))
        ORDER BY created_at LIMIT 1`,
    )
    .bind(email, login, login)
    .first<SignupInviteRow>();
  return row ? fromRow(row) : null;
}

export class DuplicateInviteError extends Error {}

/** Add an invite. Throws DuplicateInviteError when the email or login is already invited. */
export async function createSignupInvite(
  db: D1Database,
  input: { email?: string; githubLogin?: string; note?: string; invitedBy?: string },
  now: Date = new Date(),
): Promise<SignupInvite> {
  const invite: SignupInvite = {
    id: `sinv_${crypto.randomUUID().replaceAll("-", "")}`,
    email: input.email !== undefined ? normalizeInviteValue(input.email) : null,
    githubLogin: input.githubLogin !== undefined ? normalizeInviteValue(input.githubLogin) : null,
    note: input.note ?? null,
    invitedBy: input.invitedBy ?? null,
    createdAt: now.toISOString(),
    acceptedAt: null,
    acceptedUserId: null,
  };
  try {
    await db
      .prepare(
        `INSERT INTO signup_invites (id, email, github_login, note, invited_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        invite.id,
        invite.email,
        invite.githubLogin,
        invite.note,
        invite.invitedBy,
        invite.createdAt,
      )
      .run();
  } catch (error) {
    if (error instanceof Error && /UNIQUE/i.test(error.message)) {
      throw new DuplicateInviteError("Already invited");
    }
    throw error;
  }
  return invite;
}

/** One invite by its id, or null when there is none (never added, or withdrawn). */
export async function getSignupInvite(db: D1Database, id: string): Promise<SignupInvite | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM signup_invites WHERE id = ?`)
    .bind(id)
    .first<SignupInviteRow>();
  return row ? fromRow(row) : null;
}

/** Every invite, newest first. */
export async function listSignupInvites(db: D1Database): Promise<SignupInvite[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM signup_invites ORDER BY created_at DESC`)
    .all<SignupInviteRow>();
  return (results ?? []).map(fromRow);
}

/** Remove an invite. Answers whether one was removed. An account it already created stays. */
export async function deleteSignupInvite(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare("DELETE FROM signup_invites WHERE id = ?").bind(id).run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Remove an invite only while it is unused (SI-221), in one conditional write,
 * so a sign-up that takes the invite at the same moment keeps its record.
 * Answers whether one was removed: false when it was used or is gone.
 */
export async function deleteUnusedSignupInvite(db: D1Database, id: string): Promise<boolean> {
  const result = await db
    .prepare("DELETE FROM signup_invites WHERE id = ? AND accepted_at IS NULL")
    .bind(id)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Take an invite for one account, just before that account is created. A
 * conditional write, so of two sign-ups racing on one invite only one wins.
 * Answers whether this caller got it. Throws on a failed write, so a caller
 * can refuse rather than create an account the invite was never charged for.
 */
export async function claimSignupInvite(
  db: D1Database,
  id: string,
  now: Date = new Date(),
): Promise<boolean> {
  const result = await db
    .prepare("UPDATE signup_invites SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL")
    .bind(now.toISOString(), id)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/**
 * Give a claimed invite back when the account could not be created after
 * all. Only a claim with no account recorded is released. Best effort: a
 * claim left behind only means an admin re-invites.
 */
export async function releaseSignupInvite(db: D1Database, id: string): Promise<void> {
  await db
    .prepare(
      "UPDATE signup_invites SET accepted_at = NULL WHERE id = ? AND accepted_user_id IS NULL",
    )
    .bind(id)
    .run()
    .catch(() => undefined);
}

/**
 * Record which account a claimed invite created. Best effort: the claim
 * already keeps the invite from admitting anyone else.
 */
export async function markSignupInviteAccepted(
  db: D1Database,
  id: string,
  userId: string,
  now: Date = new Date(),
): Promise<void> {
  await db
    .prepare(
      "UPDATE signup_invites SET accepted_at = COALESCE(accepted_at, ?), accepted_user_id = ? WHERE id = ? AND accepted_user_id IS NULL",
    )
    .bind(now.toISOString(), userId, id)
    .run()
    .catch(() => undefined);
}

/** How long an unused sign-up invite is kept (SI-249). */
export const UNUSED_SIGNUP_INVITE_KEEP_DAYS = 90;

/**
 * Sign-up invite housekeeping (SI-249). An invite never used within 90 days is
 * deleted, with its address. An accepted invite keeps its row, which records
 * that its account came in by invite, but its email is removed once that
 * account has been created (the account holds the address, or, if it was
 * deleted since, nothing should). A withdrawn invite was already deleted when withdrawn.
 * Returns how many rows went and how many addresses were removed.
 */
export async function purgeFinishedSignupInvites(
  db: D1Database,
  now: Date = new Date(),
  batch = 5000,
): Promise<{ deleted: number; emailsRemoved: number }> {
  const cutoff = new Date(
    now.getTime() - UNUSED_SIGNUP_INVITE_KEEP_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const deleted = await db
    .prepare(
      `DELETE FROM signup_invites WHERE rowid IN (
         SELECT rowid FROM signup_invites
          WHERE accepted_at IS NULL AND created_at < ? LIMIT ?
       )`,
    )
    .bind(cutoff, batch)
    .run();
  const blanked = await db
    .prepare(
      `UPDATE signup_invites SET email = ? || id
        WHERE rowid IN (
          SELECT rowid FROM signup_invites
           WHERE email IS NOT NULL AND email NOT LIKE ?
             AND accepted_user_id IS NOT NULL
           LIMIT ?
        )`,
    )
    .bind(REMOVED_EMAIL_PREFIX, `${REMOVED_EMAIL_PREFIX}%`, batch)
    .run();
  return { deleted: deleted.meta?.changes ?? 0, emailsRemoved: blanked.meta?.changes ?? 0 };
}
