/**
 * A person's stored connection to GitHub (migration 086): the GitHub App
 * user-to-server token Stratum opens their promoted pull requests with.
 *
 * This is the one place a GitHub user token is kept at rest. Both tokens are
 * encrypted before they reach D1 and decrypted only by {@link readConnection};
 * nothing here logs a token, a ciphertext, or an error that could carry one.
 */

import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { decryptToken, encryptToken } from "../utils/crypto";
import { AppError, ConflictError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

/** PBKDF2 salt for these rows, so the key is not shared with any other use of the secret. */
const CONNECTION_SALT = "stratum-github-user-connection-salt";

/** How long one refresh may take before another caller may try. */
export const REFRESH_LEASE_SECONDS = 30;

/** The tokens of one authorization, with expiries as epoch seconds. */
export interface ConnectionTokens {
  accessToken: string;
  /** Absent when the app issues tokens that do not expire. */
  refreshToken?: string;
  accessExpiresAt?: number;
  refreshExpiresAt?: number;
}

/**
 * A connection a write has just removed, as it was stored: its tokens are
 * still ciphertext. Every statement that removes connections reads them back
 * with `RETURNING`, in the statement that deletes them, so the token to revoke
 * is in hand once the write commits and the row is gone (SI-441). The GitHub
 * account, the refresh token and the access token's expiry come with it, so
 * the whole authorization can be revoked where that is safe (SI-443).
 */
export interface DroppedConnection {
  userId: string;
  githubUserId: string;
  encryptedAccessToken: string;
  encryptedRefreshToken: string | null;
  accessExpiresAt: number | null;
}

/**
 * What a write that removes connections hands them to once it has committed:
 * revocation at GitHub, in production (`revokeDroppedConnections`). It is only
 * called with rows that are already gone, never with one still stored, and a
 * failure in it never undoes or fails the write.
 */
export type DroppedConnectionsHandler = (dropped: DroppedConnection[]) => Promise<void>;

/** The columns a removing statement reads back. */
const RETURNING_DROPPED =
  "RETURNING user_id, github_user_id, access_token, refresh_token, access_expires_at";

/**
 * The connections a removing statement read back.
 *
 * @param rows - The statement's `results`
 * @returns One entry per removed row
 */
function droppedRows(rows: unknown[] | undefined): DroppedConnection[] {
  return (
    (rows ?? []) as Array<{
      user_id: string;
      github_user_id: string;
      access_token: string;
      refresh_token: string | null;
      access_expires_at: number | null;
    }>
  ).map((row) => ({
    userId: row.user_id,
    githubUserId: row.github_user_id,
    encryptedAccessToken: row.access_token,
    encryptedRefreshToken: row.refresh_token ?? null,
    accessExpiresAt: row.access_expires_at ?? null,
  }));
}

/**
 * Hands removed connections over, after the write that removed them has
 * committed. Nothing to hand over is not a call; a handler that throws is
 * logged, with no token, and goes no further.
 *
 * @param onDropped - The handler
 * @param dropped - What the write removed
 * @param logger - Request logger
 */
async function handOver(
  onDropped: DroppedConnectionsHandler,
  dropped: DroppedConnection[],
  logger: Logger,
): Promise<void> {
  if (dropped.length === 0) return;
  try {
    await onDropped(dropped);
  } catch (error) {
    logger.warn("Could not hand over removed GitHub connections for revocation", {
      removed: dropped.length,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}

/** A removed connection with its tokens decrypted, for the revocation that follows. */
export interface DecryptedDroppedConnection {
  githubUserId: string;
  accessToken: string;
  /** Absent when none was stored, or when it no longer decrypts. */
  refreshToken?: string;
  accessExpiresAt?: number;
}

/**
 * The tokens of removed connections, decrypted for revocation. One whose access
 * token no longer decrypts (the secret was rotated) is left out and counted in
 * a log line that names no token; a refresh token that no longer decrypts is
 * simply left off, since the access token alone can still be revoked.
 *
 * @param dropped - What a write removed
 * @param secret - `GITHUB_USER_TOKEN_SECRET`
 * @param logger - Request logger
 * @returns The connections whose access token decrypted
 */
export async function decryptDroppedTokens(
  dropped: DroppedConnection[],
  secret: string,
  logger: Logger,
): Promise<DecryptedDroppedConnection[]> {
  const decrypted: DecryptedDroppedConnection[] = [];
  for (const connection of dropped) {
    const accessToken = await decryptToken(
      connection.encryptedAccessToken,
      secret,
      CONNECTION_SALT,
    );
    if (accessToken === null) {
      logger.warn("A removed GitHub connection does not decrypt; its token cannot be revoked", {
        userId: connection.userId,
      });
      continue;
    }
    const refreshToken =
      connection.encryptedRefreshToken !== null
        ? await decryptToken(connection.encryptedRefreshToken, secret, CONNECTION_SALT)
        : null;
    decrypted.push({
      githubUserId: connection.githubUserId,
      accessToken,
      ...(refreshToken !== null ? { refreshToken } : {}),
      ...(connection.accessExpiresAt !== null
        ? { accessExpiresAt: connection.accessExpiresAt }
        : {}),
    });
  }
  return decrypted;
}

/** GitHub ids asked about per statement, well under D1's limit on bound values. */
const GITHUB_IDS_PER_QUERY = 50;

/**
 * Which of these GitHub accounts a stored connection still holds a token for.
 * Revoking a GitHub account's whole authorization ends every token of it,
 * including one another connection still uses, so a removed connection's
 * grant is only revoked when this names nobody (SI-443).
 *
 * @param db - D1 database
 * @param githubUserIds - GitHub user ids, as strings; repeats are fine
 * @param logger - Request logger
 * @returns The ids that still have a connection, or an error when D1 could not
 *   be asked, which the caller must read as "maybe all of them"
 */
export async function githubUsersWithConnections(
  db: D1Database,
  githubUserIds: readonly string[],
  logger: Logger,
): Promise<Result<Set<string>, AppError>> {
  const wanted = [...new Set(githubUserIds)];
  const held = new Set<string>();
  try {
    for (let start = 0; start < wanted.length; start += GITHUB_IDS_PER_QUERY) {
      const chunk = wanted.slice(start, start + GITHUB_IDS_PER_QUERY);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = await db
        .prepare(
          `SELECT DISTINCT github_user_id FROM github_user_connections
           WHERE github_user_id IN (${placeholders})`,
        )
        .bind(...chunk)
        .all<{ github_user_id: string }>();
      for (const row of rows.results ?? []) held.add(row.github_user_id);
    }
    return ok(held);
  } catch (error) {
    logger.error(
      "Failed to check for other GitHub connections of the same GitHub accounts",
      undefined,
      {
        error: reason(error),
      },
    );
    return err(storageError("Failed to check for other GitHub connections"));
  }
}

/**
 * The connections a batch's removing statement read back, handed over: for the
 * writes elsewhere that put {@link staleConnectionDelete} in their own batch.
 *
 * @param result - That statement's entry in the batch's results
 * @param onDropped - The handler
 * @param logger - Request logger
 */
export async function handOverDroppedFromBatch(
  result: { results?: unknown[] } | undefined,
  onDropped: DroppedConnectionsHandler,
  logger: Logger,
): Promise<void> {
  await handOver(onDropped, droppedRows(result?.results), logger);
}

/** What may be shown about a connection: never a token. */
export interface ConnectionSummary {
  githubUserId: string;
  githubLogin: string;
  connectedAt: string;
}

/** A connection with its tokens decrypted, for the request that is about to use them. */
export interface StoredConnection extends ConnectionSummary, ConnectionTokens {}

interface ConnectionRow {
  github_user_id: string;
  github_login: string;
  access_token: string;
  refresh_token: string | null;
  access_expires_at: number | null;
  refresh_expires_at: number | null;
  created_at: string;
}

function storageError(message: string): AppError {
  return new AppError(message, "STORAGE_ERROR", 500);
}

/** A failure's message only: a D1 error names the statement, never a bound value. */
function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function encryptTokens(
  tokens: ConnectionTokens,
  secret: string,
): Promise<{ access: string; refresh: string | null }> {
  return {
    access: await encryptToken(tokens.accessToken, secret, CONNECTION_SALT),
    refresh:
      tokens.refreshToken !== undefined
        ? await encryptToken(tokens.refreshToken, secret, CONNECTION_SALT)
        : null,
  };
}

/**
 * Stores a person's connection, replacing any they had.
 *
 * A connection is only ever stored for the GitHub account the Stratum account
 * is linked to (`users.github_id`, which is unique), so no two Stratum
 * accounts hold tokens for one GitHub account. The check and the write are
 * one statement, so a link that changes in between cannot slip past it. A row
 * another account still holds for the same GitHub account, made before that
 * account's link changed, is removed in the same batch: it is no longer
 * usable, and only the linked account may hold one.
 *
 * Every row the batch removes, that stale row and the person's own earlier
 * connection alike, is handed to `onDropped` once the batch has committed, so
 * its token can be revoked: neither is on record any more (SI-441). A removed
 * row holding the very access token just stored is left out, since revoking
 * it would revoke the new connection.
 *
 * @param db - D1 database
 * @param secret - `GITHUB_USER_TOKEN_SECRET`
 * @param connection - Whose it is on both sides, and the tokens GitHub issued
 * @param logger - Request logger
 * @param onDropped - Receives the connections the batch removed
 * @returns A `CONFLICT` error, storing nothing, when the GitHub account is not
 *   the one this Stratum account is linked to
 */
export async function saveConnection(
  db: D1Database,
  secret: string,
  connection: { userId: string; githubUserId: string; githubLogin: string } & ConnectionTokens,
  logger: Logger,
  onDropped: DroppedConnectionsHandler,
): Promise<Result<void, AppError>> {
  let dropped: DroppedConnection[];
  try {
    const encrypted = await encryptTokens(connection, secret);
    const [cleared, replaced, saved] = await db.batch([
      db
        .prepare(
          `DELETE FROM github_user_connections
           WHERE github_user_id = ? AND user_id <> ?
             AND NOT EXISTS (
               SELECT 1 FROM users u
               WHERE u.id = github_user_connections.user_id
                 AND u.github_id = github_user_connections.github_user_id
             )
           ${RETURNING_DROPPED}`,
        )
        .bind(connection.githubUserId, connection.userId),
      // The person's own earlier connection, removed here rather than
      // overwritten so its token is read back for revocation; only when the
      // insert below will take its place, so a refused connect keeps it.
      db
        .prepare(
          `DELETE FROM github_user_connections
           WHERE user_id = ?
             AND EXISTS (SELECT 1 FROM users WHERE id = ? AND github_id = ?)
           ${RETURNING_DROPPED}`,
        )
        .bind(connection.userId, connection.userId, connection.githubUserId),
      db
        .prepare(
          `INSERT INTO github_user_connections
             (user_id, github_user_id, github_login, access_token, refresh_token,
              access_expires_at, refresh_expires_at, refresh_lease_until)
           SELECT ?, ?, ?, ?, ?, ?, ?, NULL
           WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND github_id = ?)
           ON CONFLICT(user_id) DO UPDATE SET
             github_user_id = excluded.github_user_id,
             github_login = excluded.github_login,
             access_token = excluded.access_token,
             refresh_token = excluded.refresh_token,
             access_expires_at = excluded.access_expires_at,
             refresh_expires_at = excluded.refresh_expires_at,
             refresh_lease_until = NULL,
             created_at = datetime('now'),
             updated_at = datetime('now')`,
        )
        .bind(
          connection.userId,
          connection.githubUserId,
          connection.githubLogin,
          encrypted.access,
          encrypted.refresh,
          connection.accessExpiresAt ?? null,
          connection.refreshExpiresAt ?? null,
          connection.userId,
          connection.githubUserId,
        ),
    ]);
    const stale = droppedRows(cleared?.results);
    dropped = [...stale, ...droppedRows(replaced?.results)];
    if (stale.length > 0) {
      logger.info(
        "Removed GitHub connections left by accounts no longer linked to that GitHub account",
        {
          userId: connection.userId,
          removed: stale.length,
        },
      );
    }
    if ((saved?.meta.changes ?? 0) === 0) {
      logger.warn(
        "Refused a GitHub connection for a GitHub account this account is not linked to",
        {
          userId: connection.userId,
        },
      );
      await handOver(onDropped, dropped, logger);
      return err(
        new ConflictError(
          "This GitHub account is not the one linked to this Stratum account, so it cannot be connected",
        ),
      );
    }
  } catch (error) {
    logger.error("Failed to store a GitHub connection", undefined, {
      userId: connection.userId,
      error: reason(error),
    });
    return err(storageError("Failed to store the GitHub connection"));
  }
  await handOver(onDropped, await withoutToken(dropped, connection.accessToken, secret), logger);
  return ok(undefined);
}

/**
 * The removed connections whose access token is not the one just stored.
 * GitHub can hand back the same access token on a reconnect; revoking the
 * replaced row's token then would revoke the new connection's too. A row that
 * no longer decrypts is kept, so the handler logs it as it does elsewhere.
 *
 * @param dropped - What the write removed
 * @param storedAccessToken - The access token the write stored
 * @param secret - `GITHUB_USER_TOKEN_SECRET`
 * @returns The rows safe to revoke
 */
async function withoutToken(
  dropped: DroppedConnection[],
  storedAccessToken: string,
  secret: string,
): Promise<DroppedConnection[]> {
  const kept: DroppedConnection[] = [];
  for (const connection of dropped) {
    const token = await decryptToken(connection.encryptedAccessToken, secret, CONNECTION_SALT);
    if (token !== storedAccessToken) kept.push(connection);
  }
  return kept;
}

/**
 * The statement that ends a person's connection unless it was made as the
 * GitHub account they are now linked to: for every write that sets or clears
 * `users.github_id`, to run in the same batch. Tokens for a GitHub account the
 * Stratum account no longer signs in as must not stay usable by it. It reads
 * back the row it removes: pass its batch result to
 * {@link handOverDroppedFromBatch} so the token is revoked at GitHub.
 *
 * @param db - D1 database
 * @param userId - The Stratum user
 * @param githubUserId - Their GitHub id after the write, or null when cleared
 * @returns A bound statement; it removes nothing when the connection matches
 */
export function staleConnectionDelete(
  db: D1Database,
  userId: string,
  githubUserId: string | null,
): D1PreparedStatement {
  return db
    .prepare(
      `DELETE FROM github_user_connections WHERE user_id = ? AND (? IS NULL OR github_user_id <> ?)
       ${RETURNING_DROPPED}`,
    )
    .bind(userId, githubUserId, githubUserId);
}

/**
 * Removes a person's connection if it was made as a GitHub account other than
 * the one they are linked to now. A connection made since, as the linked
 * account, is left alone.
 *
 * @param db - D1 database
 * @param userId - The Stratum user
 * @param githubUserId - Their current GitHub id, or null when they have none
 * @param logger - Request logger
 * @param onDropped - Receives the connection, once removed
 * @returns True when there was one to remove
 */
export async function deleteStaleConnection(
  db: D1Database,
  userId: string,
  githubUserId: string | null,
  logger: Logger,
  onDropped: DroppedConnectionsHandler,
): Promise<Result<boolean, AppError>> {
  let dropped: DroppedConnection[];
  try {
    const removed = await staleConnectionDelete(db, userId, githubUserId).all();
    dropped = droppedRows(removed.results);
  } catch (error) {
    logger.error("Failed to remove a stale GitHub connection", undefined, {
      userId,
      error: reason(error),
    });
    return err(storageError("Failed to remove the GitHub connection"));
  }
  await handOver(onDropped, dropped, logger);
  return ok(dropped.length > 0);
}

/**
 * The GitHub account a person's connection must have been made as: the one
 * their Stratum account is linked to.
 *
 * @param db - D1 database
 * @param userId - The Stratum user
 * @param logger - Request logger
 * @returns Their GitHub id, or null when they have none (or no account)
 */
export async function linkedGitHubId(
  db: D1Database,
  userId: string,
  logger: Logger,
): Promise<Result<string | null, AppError>> {
  try {
    const row = await db
      .prepare("SELECT github_id FROM users WHERE id = ?")
      .bind(userId)
      .first<{ github_id: string | null }>();
    return ok(row?.github_id ?? null);
  } catch (error) {
    logger.error("Failed to read an account's linked GitHub id", undefined, {
      userId,
      error: reason(error),
    });
    return err(storageError("Failed to read the account's GitHub identity"));
  }
}

/**
 * Whether a person is connected, and as whom. Reads no token.
 *
 * @param db - D1 database
 * @param userId - The Stratum user
 * @param logger - Request logger
 * @returns The summary, or null when they are not connected
 */
export async function getConnectionSummary(
  db: D1Database,
  userId: string,
  logger: Logger,
): Promise<Result<ConnectionSummary | null, AppError>> {
  try {
    const row = await db
      .prepare(
        `SELECT github_user_id, github_login, created_at
         FROM github_user_connections WHERE user_id = ?`,
      )
      .bind(userId)
      .first<Pick<ConnectionRow, "github_user_id" | "github_login" | "created_at">>();
    if (!row) return ok(null);
    return ok({
      githubUserId: row.github_user_id,
      githubLogin: row.github_login,
      connectedAt: row.created_at,
    });
  } catch (error) {
    logger.error("Failed to read a GitHub connection", undefined, { userId, error: reason(error) });
    return err(storageError("Failed to read the GitHub connection"));
  }
}

/**
 * A person's connection with its tokens decrypted.
 *
 * A row that no longer decrypts (the secret was rotated) is reported as an
 * error, not as "not connected": the caller falls back to the app either way,
 * and the person is not told they disconnected when they did not.
 *
 * @param db - D1 database
 * @param secret - `GITHUB_USER_TOKEN_SECRET`
 * @param userId - The Stratum user
 * @param logger - Request logger
 * @returns The connection, or null when they are not connected
 */
export async function readConnection(
  db: D1Database,
  secret: string,
  userId: string,
  logger: Logger,
): Promise<Result<StoredConnection | null, AppError>> {
  try {
    const row = await db
      .prepare(
        `SELECT github_user_id, github_login, access_token, refresh_token,
                access_expires_at, refresh_expires_at, created_at
         FROM github_user_connections WHERE user_id = ?`,
      )
      .bind(userId)
      .first<ConnectionRow>();
    if (!row) return ok(null);
    const accessToken = await decryptToken(row.access_token, secret, CONNECTION_SALT);
    const refreshToken =
      row.refresh_token !== null
        ? await decryptToken(row.refresh_token, secret, CONNECTION_SALT)
        : undefined;
    if (accessToken === null || refreshToken === null) {
      logger.error("A stored GitHub connection does not decrypt", undefined, { userId });
      return err(storageError("The stored GitHub connection could not be read"));
    }
    return ok({
      githubUserId: row.github_user_id,
      githubLogin: row.github_login,
      connectedAt: row.created_at,
      accessToken,
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      ...(row.access_expires_at !== null ? { accessExpiresAt: row.access_expires_at } : {}),
      ...(row.refresh_expires_at !== null ? { refreshExpiresAt: row.refresh_expires_at } : {}),
    });
  } catch (error) {
    logger.error("Failed to read a GitHub connection", undefined, { userId, error: reason(error) });
    return err(storageError("Failed to read the GitHub connection"));
  }
}

/**
 * Takes the right to refresh a person's token, for {@link REFRESH_LEASE_SECONDS}.
 *
 * Only while the row still holds the tokens the caller read: `readAccessExpiresAt`
 * is the access token's expiry as the caller saw it, and every refresh stores
 * a later one. Without that, a caller that read the old pair before another
 * finished refreshing would find the lease free again and spend a refresh
 * token GitHub has already retired, and the refusal would remove a connection
 * that works.
 *
 * @param db - D1 database
 * @param userId - The Stratum user
 * @param nowSeconds - The current time, epoch seconds
 * @param readAccessExpiresAt - `access_expires_at` as the caller read it
 * @param logger - Request logger
 * @returns True for the one caller that may spend the refresh token
 */
export async function claimRefresh(
  db: D1Database,
  userId: string,
  nowSeconds: number,
  readAccessExpiresAt: number,
  logger: Logger,
): Promise<Result<boolean, AppError>> {
  try {
    const claimed = await db
      .prepare(
        `UPDATE github_user_connections SET refresh_lease_until = ?
         WHERE user_id = ? AND access_expires_at = ?
           AND (refresh_lease_until IS NULL OR refresh_lease_until <= ?)`,
      )
      .bind(nowSeconds + REFRESH_LEASE_SECONDS, userId, readAccessExpiresAt, nowSeconds)
      .run();
    return ok((claimed.meta.changes ?? 0) > 0);
  } catch (error) {
    logger.error("Failed to claim a GitHub token refresh", undefined, {
      userId,
      error: reason(error),
    });
    return err(storageError("Failed to claim the GitHub token refresh"));
  }
}

/**
 * Stores the tokens a refresh returned and gives the lease back.
 *
 * @param db - D1 database
 * @param secret - `GITHUB_USER_TOKEN_SECRET`
 * @param userId - The Stratum user
 * @param tokens - The new pair; the old one no longer works
 * @param logger - Request logger
 */
export async function storeRefreshedTokens(
  db: D1Database,
  secret: string,
  userId: string,
  tokens: ConnectionTokens,
  logger: Logger,
): Promise<Result<void, AppError>> {
  try {
    const encrypted = await encryptTokens(tokens, secret);
    await db
      .prepare(
        `UPDATE github_user_connections SET
           access_token = ?, refresh_token = ?, access_expires_at = ?,
           refresh_expires_at = ?, refresh_lease_until = NULL, updated_at = datetime('now')
         WHERE user_id = ?`,
      )
      .bind(
        encrypted.access,
        encrypted.refresh,
        tokens.accessExpiresAt ?? null,
        tokens.refreshExpiresAt ?? null,
        userId,
      )
      .run();
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to store refreshed GitHub tokens", undefined, {
      userId,
      error: reason(error),
    });
    return err(storageError("Failed to store the refreshed GitHub tokens"));
  }
}

/**
 * Gives a refresh lease back without new tokens, after a refresh that did not
 * reach GitHub. Best effort: a lease left behind expires by itself.
 *
 * @param db - D1 database
 * @param userId - The Stratum user
 * @param logger - Request logger
 */
export async function releaseRefresh(
  db: D1Database,
  userId: string,
  logger: Logger,
): Promise<void> {
  try {
    await db
      .prepare("UPDATE github_user_connections SET refresh_lease_until = NULL WHERE user_id = ?")
      .bind(userId)
      .run();
  } catch (error) {
    logger.warn("Could not release a GitHub token refresh lease", { userId, error: reason(error) });
  }
}

/**
 * Removes a person's connection. The row goes whether or not its token can be
 * revoked: a row that no longer decrypts, or a deployment whose secret has
 * since been unset, must still be removable.
 *
 * @param db - D1 database
 * @param userId - The Stratum user
 * @param logger - Request logger
 * @param onDropped - Receives the connection, once removed
 * @returns True when there was one to remove
 */
export async function deleteConnection(
  db: D1Database,
  userId: string,
  logger: Logger,
  onDropped: DroppedConnectionsHandler,
): Promise<Result<boolean, AppError>> {
  let dropped: DroppedConnection[];
  try {
    const removed = await db
      .prepare(`DELETE FROM github_user_connections WHERE user_id = ? ${RETURNING_DROPPED}`)
      .bind(userId)
      .all();
    dropped = droppedRows(removed.results);
  } catch (error) {
    logger.error("Failed to remove a GitHub connection", undefined, {
      userId,
      error: reason(error),
    });
    return err(storageError("Failed to remove the GitHub connection"));
  }
  await handOver(onDropped, dropped, logger);
  return ok(dropped.length > 0);
}

/** A stored connection for one GitHub account, its access token still ciphertext. */
export interface GitHubUserConnectionRow {
  userId: string;
  encryptedAccessToken: string;
}

/**
 * The connections stored for one GitHub account, for the check after a grant
 * revoke (SI-451): a connection made while the revoke ran holds a token GitHub
 * may have just ended.
 *
 * @param db - D1 database
 * @param githubUserId - The GitHub user id, as a string
 * @param logger - Request logger
 * @returns Each connection's owner and encrypted access token
 */
export async function connectionsForGitHubUser(
  db: D1Database,
  githubUserId: string,
  logger: Logger,
): Promise<Result<GitHubUserConnectionRow[], AppError>> {
  try {
    const rows = await db
      .prepare("SELECT user_id, access_token FROM github_user_connections WHERE github_user_id = ?")
      .bind(githubUserId)
      .all<{ user_id: string; access_token: string }>();
    return ok(
      (rows.results ?? []).map((row) => ({
        userId: row.user_id,
        encryptedAccessToken: row.access_token,
      })),
    );
  } catch (error) {
    logger.error("Failed to read the GitHub connections of a GitHub account", undefined, {
      error: reason(error),
    });
    return err(storageError("Failed to read the GitHub connections"));
  }
}

/**
 * The plaintext access token of a connection {@link connectionsForGitHubUser}
 * read, or null when it no longer decrypts.
 *
 * @param row - The connection
 * @param secret - `GITHUB_USER_TOKEN_SECRET`
 */
export async function decryptConnectionAccessToken(
  row: GitHubUserConnectionRow,
  secret: string,
): Promise<string | null> {
  return decryptToken(row.encryptedAccessToken, secret, CONNECTION_SALT);
}

/**
 * Removes a person's connection only while it still holds the access token the
 * caller checked, so one they made again since is left alone. Nothing is handed
 * on for revocation: GitHub has already ended the token.
 *
 * @param db - D1 database
 * @param row - The connection as it was read
 * @param logger - Request logger
 * @returns True when it was removed
 */
export async function deleteConnectionIfUnchanged(
  db: D1Database,
  row: GitHubUserConnectionRow,
  logger: Logger,
): Promise<Result<boolean, AppError>> {
  try {
    const removed = await db
      .prepare("DELETE FROM github_user_connections WHERE user_id = ? AND access_token = ?")
      .bind(row.userId, row.encryptedAccessToken)
      .run();
    return ok((removed.meta?.changes ?? 0) > 0);
  } catch (error) {
    logger.error("Failed to remove a GitHub connection GitHub no longer honours", undefined, {
      userId: row.userId,
      error: reason(error),
    });
    return err(storageError("Failed to remove the GitHub connection"));
  }
}

/**
 * Removes every connection made by one GitHub account, when GitHub reports that
 * the account's authorization of the app was revoked (by the person, or by
 * Stratum revoking a dropped connection's grant, SI-443). Nothing is revoked
 * here: GitHub has already invalidated every token of that authorization.
 *
 * @param db - D1 database
 * @param githubUserId - The GitHub user id, as a string
 * @param logger - Request logger
 * @returns How many were removed
 */
export async function deleteConnectionsForGitHubUser(
  db: D1Database,
  githubUserId: string,
  logger: Logger,
): Promise<Result<number, AppError>> {
  try {
    const removed = await db
      .prepare("DELETE FROM github_user_connections WHERE github_user_id = ?")
      .bind(githubUserId)
      .run();
    return ok(removed.meta.changes ?? 0);
  } catch (error) {
    logger.error("Failed to remove GitHub connections for a GitHub account", undefined, {
      error: reason(error),
    });
    return err(storageError("Failed to remove the GitHub connections"));
  }
}
