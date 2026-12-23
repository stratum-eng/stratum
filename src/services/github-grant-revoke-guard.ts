/**
 * Keeps a GitHub grant revoke from silently killing a connection made while it
 * runs (SI-451).
 *
 * Revoking a removed connection's whole authorization ends every token of the
 * app for that GitHub user (SI-443). It is done only once no stored connection
 * holds a token for that user, but someone can reconnect in the moment between
 * that check and GitHub's answer, and GitHub then ends the new token too. Two
 * things close that gap:
 *
 * - While the revoke runs, a short-lived KV marker names the GitHub user, and
 *   the connect callback waits for it to clear before it trades its code for a
 *   token, so the new token is issued after the revoke, not before it.
 * - After the revoke, any connection stored for that GitHub user since is
 *   checked at GitHub. One GitHub rejects is removed, and its person is told on
 *   the settings page to connect again, rather than finding out from a pull
 *   request opened as the app.
 * - A connect still trading its code when the revoke ends can store its
 *   connection after that check has run. So the revoke also records when it
 *   ended, and a connect that began before then checks its own new token once
 *   it is stored.
 *
 * KV is eventually consistent between locations, so the marker narrows the gap
 * rather than closing it; the check after the revoke is what catches the rest.
 * Nothing here holds or logs a token.
 */
import type { KVNamespace } from "@cloudflare/workers-types";
import type { Logger } from "../utils/logger";

/** How long a marker lives if the revoke never clears it: KV's shortest expiry. */
export const GRANT_REVOKE_MARKER_TTL_SECONDS = 60;

/** How long the connect callback waits for a marker to clear. */
export const GRANT_REVOKE_WAIT_MS = 10_000;

/** How often the connect callback looks again while it waits. */
const GRANT_REVOKE_POLL_MS = 500;

/** How long a reset notice waits on the settings page for its person. */
const RESET_NOTICE_TTL_SECONDS = 30 * 24 * 60 * 60;

/** How long the record of a finished grant revoke is kept. */
const GRANT_REVOKED_TTL_SECONDS = 5 * 60;

/**
 * Clock skew allowed between the Worker that revoked and the one connecting:
 * a connect that began this long after the revoke ended still checks its token.
 */
export const GRANT_REVOKED_CLOCK_SLACK_MS = 2_000;

/** The marker for a grant revoke under way for one GitHub user. */
export function grantRevokeMarkerKey(githubUserId: string): string {
  return `github_grant_revoke:${githubUserId}`;
}

/** When the last grant revoke for one GitHub user ended. */
export function grantRevokedKey(githubUserId: string): string {
  return `github_grant_revoked:${githubUserId}`;
}

/** The notice that a person's connection was reset by a grant revoke. */
export function connectionResetKey(userId: string): string {
  return `github_connection_reset:${userId}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Marks a grant revoke as under way for a GitHub user.
 *
 * @returns False when the marker could not be written: the caller then does
 *   not revoke the whole grant, since a reconnect would not know to wait
 */
export async function markGrantRevoking(
  kv: KVNamespace,
  githubUserId: string,
  logger: Logger,
): Promise<boolean> {
  try {
    await kv.put(grantRevokeMarkerKey(githubUserId), "1", {
      expirationTtl: GRANT_REVOKE_MARKER_TTL_SECONDS,
    });
    return true;
  } catch (error) {
    logger.warn("Could not mark a GitHub grant revoke as under way", { error: message(error) });
    return false;
  }
}

/** Clears the marker once the revoke has ended, whether it worked or not. */
export async function clearGrantRevoking(
  kv: KVNamespace,
  githubUserId: string,
  logger: Logger,
): Promise<void> {
  try {
    await kv.delete(grantRevokeMarkerKey(githubUserId));
  } catch (error) {
    // It expires on its own within a minute.
    logger.warn("Could not clear a GitHub grant revoke marker", { error: message(error) });
  }
}

/** How a wait for a grant revoke ended. */
export type GrantRevokeWait = "clear" | "waited" | "timed_out" | "unknown";

/**
 * Waits, up to {@link GRANT_REVOKE_WAIT_MS}, for a grant revoke under way for
 * this GitHub user to end. Never throws: a marker that can't be read is not
 * waited on, and the check after the revoke still catches a token it ends.
 *
 * @param options - `sleep` and `timeoutMs`, parameters so tests need not wait
 * @returns `clear` when none was under way, `waited` when one ended while
 *   waiting, `timed_out` when one was still marked, `unknown` when unreadable
 */
export async function waitForGrantRevoke(
  kv: KVNamespace,
  githubUserId: string,
  logger: Logger,
  options: { timeoutMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<GrantRevokeWait> {
  const timeoutMs = options.timeoutMs ?? GRANT_REVOKE_WAIT_MS;
  const pollMs = options.pollMs ?? GRANT_REVOKE_POLL_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const key = grantRevokeMarkerKey(githubUserId);
  let waited = 0;
  try {
    while ((await kv.get(key)) !== null) {
      if (waited >= timeoutMs) {
        logger.warn("Connecting GitHub while a grant revoke is still marked; going ahead", {
          waitedMs: waited,
        });
        return "timed_out";
      }
      await sleep(pollMs);
      waited += pollMs;
    }
  } catch (error) {
    logger.warn("Could not read the GitHub grant revoke marker", { error: message(error) });
    return "unknown";
  }
  return waited > 0 ? "waited" : "clear";
}

/** Records that a person's connection was reset, for the settings page to say. */
export async function noteConnectionReset(
  kv: KVNamespace,
  userId: string,
  logger: Logger,
): Promise<void> {
  try {
    await kv.put(connectionResetKey(userId), "1", { expirationTtl: RESET_NOTICE_TTL_SECONDS });
  } catch (error) {
    logger.warn("Could not record a GitHub connection reset", { userId, error: message(error) });
  }
}

/** Whether a person's connection was reset and they have not connected since. */
export async function readConnectionReset(
  kv: KVNamespace,
  userId: string,
  logger: Logger,
): Promise<boolean> {
  try {
    return (await kv.get(connectionResetKey(userId))) !== null;
  } catch (error) {
    logger.warn("Could not read a GitHub connection reset", { userId, error: message(error) });
    return false;
  }
}

/** Forgets the reset once the person has connected again. */
export async function clearConnectionReset(
  kv: KVNamespace,
  userId: string,
  logger: Logger,
): Promise<void> {
  try {
    await kv.delete(connectionResetKey(userId));
  } catch (error) {
    logger.warn("Could not clear a GitHub connection reset", { userId, error: message(error) });
  }
}

/** Records when a grant revoke for a GitHub user ended, in epoch milliseconds. */
export async function noteGrantRevoked(
  kv: KVNamespace,
  githubUserId: string,
  at: number,
  logger: Logger,
): Promise<void> {
  try {
    await kv.put(grantRevokedKey(githubUserId), String(at), {
      expirationTtl: GRANT_REVOKED_TTL_SECONDS,
    });
  } catch (error) {
    logger.warn("Could not record a finished GitHub grant revoke", {
      githubUserId,
      error: message(error),
    });
  }
}

/**
 * Whether a grant revoke for this GitHub user ended at or after `since` (epoch
 * milliseconds), less {@link GRANT_REVOKED_CLOCK_SLACK_MS}. An unreadable
 * record counts as yes: the caller then only checks a token it could skip.
 */
export async function grantRevokedSince(
  kv: KVNamespace,
  githubUserId: string,
  since: number,
  logger: Logger,
): Promise<boolean> {
  let raw: string | null;
  try {
    raw = await kv.get(grantRevokedKey(githubUserId));
  } catch (error) {
    logger.warn("Could not read a finished GitHub grant revoke", {
      githubUserId,
      error: message(error),
    });
    return true;
  }
  if (raw === null) return false;
  const at = Number(raw);
  if (!Number.isFinite(at)) return true;
  return at >= since - GRANT_REVOKED_CLOCK_SLACK_MS;
}
