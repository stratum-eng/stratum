/**
 * Who a promoted pull request is opened as on GitHub.
 *
 * GitHub makes a pull request's author whoever's token created it. With the
 * app's installation token that is the app's bot, and everything on GitHub
 * that keys on the author then sees a bot: a review tool asks for a seat for
 * it, and the person whose agent wrote the code can approve it themselves.
 *
 * So the pull request is opened as the person promoting, when they have
 * connected their GitHub account: the person at the keyboard, or the owner of
 * the agent doing it. Never anyone else. A change opened by one
 * person and promoted by another is the promoter's pull request, as it would be had they
 * pushed the branch themselves; nobody's identity is used for an action they
 * took no part in.
 *
 * Everything here fails towards the app. A missing secret, no connection, a
 * token GitHub will not refresh, a database error: each one yields the app as
 * author and a reason, never a failed promotion.
 */

import {
  checkGitHubUserToken,
  type GitHubAppOAuthConfig,
  type GitHubAppUserTokens,
  githubAppOAuthConfig,
  refreshGitHubAppUserTokens,
  revokeGitHubAppUserAuthorization,
  revokeGitHubAppUserGrant,
  revokeGitHubAppUserToken,
} from "../github/user-access";
import {
  type ConnectionTokens,
  claimRefresh,
  connectionsForGitHubUser,
  type DecryptedDroppedConnection,
  type DroppedConnectionsHandler,
  decryptConnectionAccessToken,
  decryptDroppedTokens,
  deleteConnection,
  deleteConnectionIfUnchanged,
  deleteStaleConnection,
  githubUsersWithConnections,
  linkedGitHubId,
  readConnection,
  releaseRefresh,
  storeRefreshedTokens,
} from "../storage/github-user-connections";
import type { Env } from "../types";
import type { Logger } from "../utils/logger";
import {
  clearGrantRevoking,
  grantRevokedSince,
  markGrantRevoking,
  noteConnectionReset,
  noteGrantRevoked,
} from "./github-grant-revoke-guard";

/**
 * A token this close to expiry is refreshed first: the pull request call that
 * follows has its own retries, and a token that dies between two of them
 * would read as GitHub refusing the person.
 */
const EXPIRY_MARGIN_SECONDS = 120;

/** Why a pull request was opened as the app although the feature exists. */
export type AppAuthorReason =
  /** The deployment has not turned the feature on. */
  | "not_configured"
  /** The person promoting has not connected a GitHub account. */
  | "not_connected"
  /** Their authorization lapsed or was revoked; they need to connect again. */
  | "connection_expired"
  /** Another promotion of theirs was refreshing the token at that moment. */
  | "refresh_in_progress"
  /** The connection could not be read or refreshed just now. */
  | "unavailable"
  /** GitHub would not let them open this pull request. */
  | "github_refused";

export type PrAuthor =
  | { kind: "user"; userId: string; githubLogin: string; token: string }
  | { kind: "app"; reason: AppAuthorReason };

/** What the feature needs from the deployment; null when it is off. */
export interface UserConnectionConfig {
  oauth: GitHubAppOAuthConfig;
  secret: string;
}

type ConnectionEnv = Pick<
  Env,
  "GITHUB_APP_CLIENT_ID" | "GITHUB_APP_CLIENT_SECRET" | "GITHUB_USER_TOKEN_SECRET"
>;

/**
 * The deployment's configuration for connecting GitHub accounts.
 *
 * @param env - Worker environment
 * @returns The app's OAuth credentials and the encryption secret, or null when
 *   either is missing and nobody can connect
 */
export function userConnectionConfig(env: ConnectionEnv): UserConnectionConfig | null {
  const oauth = githubAppOAuthConfig(env);
  const secret = env.GITHUB_USER_TOKEN_SECRET?.trim();
  if (!oauth || !secret) return null;
  return { oauth, secret };
}

/** Where work runs after the response: a request's `waitUntil`. */
export type WaitUntil = (promise: Promise<unknown>) => void;

/**
 * What revoking a removed connection needs from the deployment. `STATE` holds
 * the marker a reconnect waits on and the notice a reset connection leaves
 * (SI-451); every Worker has it, and only a caller built without it, such as a
 * test, revokes with neither.
 */
type RevocationEnv = ConnectionEnv &
  Pick<Env, "DB" | "GITHUB_CLIENT_ID"> &
  Partial<Pick<Env, "STATE">>;

/**
 * Which removed connections' whole authorization may be revoked at GitHub, by
 * GitHub account. A grant revoke ends every token of that GitHub user for the
 * app, so it is safe only when nothing Stratum still holds is one of them:
 *
 * - no stored connection still holds a token for that GitHub user (another
 *   account's row, or the very connection that just replaced this one);
 * - GitHub sign-in is not the same GitHub App (`GITHUB_CLIENT_ID` equal to
 *   `GITHUB_APP_CLIENT_ID`), since the sign-in token kept on the account
 *   would then be one of that grant's tokens too.
 *
 * When either cannot be shown, nobody's grant is revoked: only access tokens.
 * The check runs after the removing write has committed, so a connection made
 * in the moment between it and GitHub's answer could still lose its tokens.
 * {@link revokeDroppedConnection} guards that moment (SI-451).
 */
async function grantRevocableAccounts(
  env: RevocationEnv,
  config: UserConnectionConfig,
  connections: DecryptedDroppedConnection[],
  logger: Logger,
): Promise<ReadonlySet<string>> {
  if (env.GITHUB_CLIENT_ID?.trim() === config.oauth.clientId) {
    logger.info(
      "Revoking removed GitHub connections' access tokens only: sign-in uses the same GitHub App",
      { removed: connections.length },
    );
    return new Set();
  }
  const ids = connections.map((connection) => connection.githubUserId);
  const held = await githubUsersWithConnections(env.DB, ids, logger);
  if (!held.success) return new Set();
  return new Set(ids.filter((id) => !held.data.has(id)));
}

/**
 * Revokes one removed connection at GitHub: its whole authorization when that
 * is safe, its access token otherwise.
 *
 * GitHub names an authorization by a valid access token of it, so one whose
 * access token has already expired is refreshed first: the refresh token is
 * still good for months, and is exactly what revoking the grant is for. The
 * refresh spends it, and the new pair is revoked with the grant.
 *
 * A grant revoke ends every token of the app for that GitHub user, including
 * one issued to a reconnect that slipped in after the safety check (SI-451).
 * So while it runs, a marker tells the connect callback to wait; without one,
 * only the access token is revoked. Once the grant is revoked, any connection
 * stored for that GitHub user since is checked: see
 * {@link resetConnectionsEndedByGrantRevoke}.
 */
async function revokeDroppedConnection(
  env: RevocationEnv,
  config: UserConnectionConfig,
  connection: DecryptedDroppedConnection,
  wholeGrant: boolean,
  nowSeconds: number,
  logger: Logger,
): Promise<void> {
  const marked =
    wholeGrant && env.STATE !== undefined
      ? await markGrantRevoking(env.STATE, connection.githubUserId, logger)
      : wholeGrant;
  if (!marked) {
    await revokeGitHubAppUserAuthorization(config.oauth, connection.accessToken, logger, "token");
    return;
  }
  let grant: "revoked" | "already_invalid" | "failed" | "refused_refresh" = "failed";
  try {
    let token = connection.accessToken;
    if (
      connection.refreshToken !== undefined &&
      connection.accessExpiresAt !== undefined &&
      connection.accessExpiresAt <= nowSeconds
    ) {
      const refreshed = await refreshGitHubAppUserTokens(
        config.oauth,
        connection.refreshToken,
        logger,
      );
      // Refused: the refresh token is dead too, so nothing of it is left to
      // revoke. Not answered: try the grant with the old token all the same.
      if (refreshed.success && refreshed.data === null) grant = "refused_refresh";
      else if (refreshed.success && refreshed.data) token = refreshed.data.accessToken;
    }
    if (grant !== "refused_refresh") {
      grant = await revokeGitHubAppUserGrant(config.oauth, token, logger);
      if (grant === "failed") await revokeGitHubAppUserToken(config.oauth, token, logger);
    }
  } finally {
    // Cleared however the revoke ended, a failure included: a reconnect from
    // now on gets a token the revoke can no longer reach.
    if (env.STATE !== undefined)
      await clearGrantRevoking(env.STATE, connection.githubUserId, logger);
  }
  if (grant === "revoked") {
    // Recorded before the check below, so a connect that stores its connection
    // after the check has run still knows to check its own token.
    if (env.STATE !== undefined)
      await noteGrantRevoked(env.STATE, connection.githubUserId, Date.now(), logger);
    await resetConnectionsEndedByGrantRevoke(env, config, connection.githubUserId, logger);
  }
}

/**
 * Run by the connect callback once it has stored a connection. When a grant
 * revoke for the same GitHub user ended after the callback began trading its
 * code, the new token may have been ended with it, and the revoke's own check
 * may have run before the connection was stored (SI-451). The token is then
 * checked at GitHub. If GitHub rejects it, the connection is removed (only
 * while it still holds that token) and its person gets the reset notice.
 * Never throws, and logs no token.
 *
 * @param startedAt - When the callback began trading its code, epoch ms
 * @returns True when the new connection was reset
 */
export async function resetIfEndedByGrantRevoke(
  env: RevocationEnv,
  config: UserConnectionConfig,
  connection: { userId: string; githubUserId: string; accessToken: string },
  startedAt: number,
  logger: Logger,
): Promise<boolean> {
  if (env.STATE === undefined) return false;
  if (!(await grantRevokedSince(env.STATE, connection.githubUserId, startedAt, logger))) {
    return false;
  }
  if ((await checkGitHubUserToken(connection.accessToken, logger)) !== "rejected") return false;
  const stored = await connectionsForGitHubUser(env.DB, connection.githubUserId, logger);
  if (!stored.success) return false;
  for (const row of stored.data) {
    if (row.userId !== connection.userId) continue;
    if ((await decryptConnectionAccessToken(row, config.secret)) !== connection.accessToken) {
      continue;
    }
    const removed = await deleteConnectionIfUnchanged(env.DB, row, logger);
    if (!removed.success || !removed.data) return false;
    await noteConnectionReset(env.STATE, row.userId, logger);
    logger.info("A GitHub connection stored after a grant revoke ended was reset", {
      userId: row.userId,
    });
    return true;
  }
  return false;
}

/**
 * After a grant revoke: removes any connection for that GitHub user whose
 * token GitHub no longer honours, and leaves its person a notice to connect
 * again (SI-451). Only a connection stored after the safety check can be here,
 * since the revoke ran only when none was. One GitHub still honours, made
 * after the revoke ended, is left alone, and so is one GitHub could not be
 * asked about: its next use finds out. Never throws, and logs no token.
 */
async function resetConnectionsEndedByGrantRevoke(
  env: RevocationEnv,
  config: UserConnectionConfig,
  githubUserId: string,
  logger: Logger,
): Promise<void> {
  const stored = await connectionsForGitHubUser(env.DB, githubUserId, logger);
  if (!stored.success) return;
  for (const row of stored.data) {
    const token = await decryptConnectionAccessToken(row, config.secret);
    if (token === null) continue;
    if ((await checkGitHubUserToken(token, logger)) !== "rejected") continue;
    const removed = await deleteConnectionIfUnchanged(env.DB, row, logger);
    if (!removed.success || !removed.data) continue;
    if (env.STATE !== undefined) await noteConnectionReset(env.STATE, row.userId, logger);
    logger.info("A GitHub connection made during a grant revoke was reset", {
      userId: row.userId,
    });
  }
}

/**
 * The handler every write that removes stored connections is given: it asks
 * GitHub to revoke each removed connection, so a token Stratum no longer holds
 * does not stay valid at GitHub until it expires (SI-441). Where no other
 * stored connection holds a token for the same GitHub user, the whole
 * authorization is revoked, refresh token included; otherwise, or when GitHub
 * will not revoke the grant, the access token alone (SI-443).
 *
 * It is called only after the write has committed, with the rows it removed,
 * so a token still on record is never revoked. Revocation is best effort and
 * never throws: a GitHub error or timeout is logged with its status and no
 * token, and GitHub calling a token already invalid counts as done. Without the
 * app's credentials or the encryption secret nothing can be revoked, and that
 * is logged too.
 *
 * @param env - Worker environment
 * @param logger - Request logger
 * @param waitUntil - Where to run the revocation after the response, when the
 *   caller has an ExecutionContext; without one it is awaited
 * @returns The handler
 */
export function revokeDroppedConnections(
  env: RevocationEnv,
  logger: Logger,
  waitUntil?: WaitUntil,
): DroppedConnectionsHandler {
  return async (dropped) => {
    if (dropped.length === 0) return;
    const revoking = (async (): Promise<void> => {
      try {
        const config = userConnectionConfig(env);
        if (!config) {
          logger.warn(
            "Removed GitHub connections cannot be revoked: the feature is not configured",
            {
              removed: dropped.length,
            },
          );
          return;
        }
        const connections = await decryptDroppedTokens(dropped, config.secret, logger);
        if (connections.length === 0) return;
        const grantable = await grantRevocableAccounts(env, config, connections, logger);
        const nowSeconds = Math.floor(Date.now() / 1000);
        await Promise.all(
          connections.map((connection) =>
            revokeDroppedConnection(
              env,
              config,
              connection,
              grantable.has(connection.githubUserId),
              nowSeconds,
              logger,
            ),
          ),
        );
      } catch (error) {
        // Nothing above should throw; if it does, the name alone is logged,
        // since a message is not checked for what it carries.
        logger.warn("Could not revoke removed GitHub connections", {
          removed: dropped.length,
          error: error instanceof Error ? error.name : typeof error,
        });
      }
    })();
    if (waitUntil) waitUntil(revoking);
    else await revoking;
  };
}

/**
 * Runs work after the response without holding it: the request's `waitUntil`
 * when there is one, and otherwise a promise left running with its failure
 * caught and logged, for a caller with no ExecutionContext.
 *
 * @param logger - Request logger
 * @param waitUntil - The request's `waitUntil`, if any
 * @returns A `waitUntil` that never makes its caller wait
 */
function inBackground(logger: Logger, waitUntil: WaitUntil | undefined): WaitUntil {
  if (waitUntil) return waitUntil;
  return (promise) => {
    promise.catch((error: unknown) => {
      logger.warn("Background revocation of removed GitHub connections failed", {
        error: error instanceof Error ? error.name : typeof error,
      });
    });
  };
}

/**
 * Turns the lifetimes GitHub reports into the expiry times that are stored.
 *
 * @param tokens - What the token endpoint answered
 * @param nowSeconds - When it answered, epoch seconds
 * @returns The same tokens with absolute expiries
 */
export function toConnectionTokens(
  tokens: GitHubAppUserTokens,
  nowSeconds: number,
): ConnectionTokens {
  return {
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
    ...(tokens.accessExpiresIn !== undefined
      ? { accessExpiresAt: nowSeconds + tokens.accessExpiresIn }
      : {}),
    ...(tokens.refreshExpiresIn !== undefined
      ? { refreshExpiresAt: nowSeconds + tokens.refreshExpiresIn }
      : {}),
  };
}

/**
 * Decides who opens a promoted pull request, and returns their token when it
 * is a person.
 *
 * A connection this removes (stale, or lapsed) is revoked at GitHub in the
 * background: through `waitUntil` when the request has one, otherwise left
 * running with its failure logged. The answer never waits on GitHub's, and
 * never depends on it (SI-443).
 *
 * @param env - Worker environment
 * @param actingUserId - The person promoting, or the owner of the agent
 *   promoting; undefined when the caller is neither
 * @param logger - Request logger
 * @param options - `nowMs`, the current time, a parameter so tests can move
 *   it; `waitUntil`, the request's, for revoking a removed connection
 * @returns The person and a usable token, or the app and why
 */
export async function resolvePrAuthor(
  env: RevocationEnv,
  actingUserId: string | undefined,
  logger: Logger,
  options: { nowMs?: number; waitUntil?: WaitUntil | undefined } = {},
): Promise<PrAuthor> {
  const config = userConnectionConfig(env);
  if (!config) return { kind: "app", reason: "not_configured" };
  if (actingUserId === undefined) return { kind: "app", reason: "not_connected" };
  const nowMs = options.nowMs ?? Date.now();
  const revokeDropped = revokeDroppedConnections(
    env,
    logger,
    inBackground(logger, options.waitUntil),
  );

  const stored = await readConnection(env.DB, config.secret, actingUserId, logger);
  if (!stored.success) return { kind: "app", reason: "unavailable" };
  const connection = stored.data;
  if (!connection) return { kind: "app", reason: "not_connected" };

  // Only a connection made as the GitHub account the person is linked to now.
  // One made as an account they were linked to before is not theirs to open
  // pull requests with any more: it is removed and its token revoked.
  const linked = await linkedGitHubId(env.DB, actingUserId, logger);
  if (!linked.success) return { kind: "app", reason: "unavailable" };
  const linkedId = linked.data;
  if (connection.githubUserId !== linkedId) {
    await deleteStaleConnection(env.DB, actingUserId, linkedId, logger, revokeDropped);
    logger.warn("GitHub connection was made as an account no longer linked; removed", {
      userId: actingUserId,
    });
    return { kind: "app", reason: "not_connected" };
  }

  const asUser = (token: string): PrAuthor => ({
    kind: "user",
    userId: actingUserId,
    githubLogin: connection.githubLogin,
    token,
  });
  const nowSeconds = Math.floor(nowMs / 1000);
  const { accessExpiresAt, refreshToken, refreshExpiresAt } = connection;
  if (accessExpiresAt === undefined || accessExpiresAt - nowSeconds > EXPIRY_MARGIN_SECONDS) {
    return asUser(connection.accessToken);
  }

  // A lapsed access token may still have up to EXPIRY_MARGIN_SECONDS of life
  // at GitHub, so it is revoked with the row like any other.
  const lapsed = async (): Promise<PrAuthor> => {
    await deleteConnection(env.DB, actingUserId, logger, revokeDropped);
    logger.info("GitHub connection lapsed; removed", { userId: actingUserId });
    return { kind: "app", reason: "connection_expired" };
  };
  if (refreshToken === undefined) return lapsed();
  if (refreshExpiresAt !== undefined && refreshExpiresAt <= nowSeconds) return lapsed();

  // A refresh token works once. Of two promotions that both got here, only the
  // one holding the lease may spend it, and only while the row still holds the
  // pair it read.
  const claimed = await claimRefresh(env.DB, actingUserId, nowSeconds, accessExpiresAt, logger);
  if (!claimed.success) return { kind: "app", reason: "unavailable" };
  if (!claimed.data) {
    // Another promotion holds the lease, or has already stored a new pair since
    // this one read the row. In the second case the new token is usable now.
    const current = await readConnection(env.DB, config.secret, actingUserId, logger);
    const fresh = current.success ? current.data : null;
    if (
      fresh &&
      fresh.githubUserId === linkedId &&
      (fresh.accessExpiresAt === undefined ||
        fresh.accessExpiresAt - nowSeconds > EXPIRY_MARGIN_SECONDS)
    ) {
      return asUser(fresh.accessToken);
    }
    return { kind: "app", reason: "refresh_in_progress" };
  }

  const refreshed = await refreshGitHubAppUserTokens(config.oauth, refreshToken, logger);
  if (!refreshed.success) {
    // GitHub was not reached, so the refresh token is presumably unspent.
    await releaseRefresh(env.DB, actingUserId, logger);
    return { kind: "app", reason: "unavailable" };
  }
  if (refreshed.data === null) return lapsed();

  const saved = await storeRefreshedTokens(
    env.DB,
    config.secret,
    actingUserId,
    toConnectionTokens(refreshed.data, nowSeconds),
    logger,
  );
  if (!saved.success) {
    // The new pair is good for this request but is not on record, and the old
    // refresh token is spent: the next refresh will be refused and the
    // connection removed. Said loudly, because the person will have to connect
    // again without having done anything.
    logger.error("Refreshed GitHub tokens were not stored; the connection will lapse", undefined, {
      userId: actingUserId,
    });
  }
  return asUser(refreshed.data.accessToken);
}

/**
 * Removes a connection GitHub has just answered 401 for: the token is dead,
 * and keeping it would send every later promotion through the same failure.
 * Its revocation is asked for all the same, like every removal's; GitHub
 * calling it already invalid is the expected answer, and counts as done.
 *
 * @param env - Worker environment
 * @param userId - Whose connection it was
 * @param logger - Request logger
 * @param waitUntil - Where the revocation runs after the response, when there is one
 */
export async function dropRejectedConnection(
  env: RevocationEnv,
  userId: string,
  logger: Logger,
  waitUntil?: WaitUntil,
): Promise<void> {
  await deleteConnection(env.DB, userId, logger, revokeDroppedConnections(env, logger, waitUntil));
  logger.info("GitHub rejected a stored user token; connection removed", { userId });
}

/**
 * Removes a person's connection and asks GitHub to revoke its token, for an
 * account that is being erased. The row always goes; revocation is best
 * effort, since a token that cannot be read cannot be named to GitHub.
 *
 * @param env - Worker environment
 * @param userId - Whose connection to remove
 * @param logger - Request logger
 * @returns False only when the row could not be removed
 */
export async function forgetConnection(
  env: RevocationEnv,
  userId: string,
  logger: Logger,
): Promise<boolean> {
  const removed = await deleteConnection(
    env.DB,
    userId,
    logger,
    revokeDroppedConnections(env, logger),
  );
  return removed.success;
}
