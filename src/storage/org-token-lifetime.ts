/**
 * An organization's maximum API token lifetime (SI-403), kept in KV under the
 * org's id beside its default policy: the limit an org admin set, who set it
 * and when. One key per org, so no migration. No key means "off".
 */
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import { isExpired } from "./api-tokens";

/** The lifetimes an admin may choose, in days. "Off" is the absence of a key. */
export const TOKEN_LIFETIME_CHOICES = [30, 90, 365] as const;
export type TokenLifetimeDays = (typeof TOKEN_LIFETIME_CHOICES)[number];

/** Narrow any value to a lifetime choice, or null when it is not one. */
export function asTokenLifetimeDays(value: unknown): TokenLifetimeDays | null {
  return TOKEN_LIFETIME_CHOICES.find((choice) => choice === value) ?? null;
}

/** The KV key for one org's limit. Keyed by id, so a renamed org keeps it. */
export function orgTokenLifetimeKey(orgId: string): string {
  return `org-token-lifetime:${orgId}`;
}

export interface OrgTokenLifetime {
  maxDays: TokenLifetimeDays;
  /** The user id of the org admin who last set it. */
  setBy: string;
  /** When it was last set, as an ISO-8601 time. */
  setAt: string;
}

/** The stored record, or null when it is not one this code wrote. */
export function parseOrgTokenLifetime(raw: unknown): OrgTokenLifetime | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { maxDays, setBy, setAt } = raw as Record<string, unknown>;
  const days = asTokenLifetimeDays(maxDays);
  if (days === null || typeof setBy !== "string" || typeof setAt !== "string") return null;
  return { maxDays: days, setBy, setAt };
}

/**
 * The org's limit, null when none is set, or an error when it can't be read.
 *
 * A record this code did not write is an error, never "off": the org meant to
 * have a limit, and enforcement must not quietly open.
 */
export async function getOrgTokenLifetime(
  kv: KVNamespace,
  orgId: string,
  logger: Logger,
): Promise<Result<OrgTokenLifetime | null, Error>> {
  let text: string | null;
  try {
    text = await kv.get(orgTokenLifetimeKey(orgId));
  } catch (error) {
    const e = error instanceof Error ? error : new Error(String(error));
    logger.error("Failed to read an org token lifetime limit", e, { orgId });
    return err(e);
  }
  if (text === null) return ok(null);
  let raw: unknown = null;
  try {
    raw = JSON.parse(text);
  } catch {
    // Not JSON at all: reported below as unreadable.
  }
  const parsed = parseOrgTokenLifetime(raw);
  if (parsed === null) {
    logger.error("Stored org token lifetime limit is not a record this code wrote", undefined, {
      orgId,
    });
    return err(new Error("The stored token lifetime limit is unreadable"));
  }
  return ok(parsed);
}

/** Store the org's limit, replacing any earlier one. */
export async function putOrgTokenLifetime(
  kv: KVNamespace,
  orgId: string,
  record: OrgTokenLifetime,
): Promise<void> {
  await kv.put(orgTokenLifetimeKey(orgId), JSON.stringify(record));
}

/** Turn the org's limit off. Removing one that is not set is not an error. */
export async function deleteOrgTokenLifetime(kv: KVNamespace, orgId: string): Promise<void> {
  await kv.delete(orgTokenLifetimeKey(orgId));
}

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Slack allowed on a measured lifetime. Tokens minted before SI-403 took their
 * creation time and their expiry from two clock reads, so a "90 days" token can
 * measure a few milliseconds over 90 days; a minute absorbs that and nothing
 * a person could choose.
 */
const LIFETIME_SLACK_MS = 60 * 1000;

/**
 * Whether a token with this creation time and expiry keeps within `maxDays`:
 * it must expire, and `expiresAt - createdAt` must be at most `maxDays` days.
 * A time that does not parse keeps within nothing.
 */
export function lifetimeWithin(
  token: { createdAt: string; expiresAt: string | null },
  maxDays: number,
): boolean {
  if (token.expiresAt === null) return false;
  const created = Date.parse(token.createdAt);
  const expires = Date.parse(token.expiresAt);
  if (!Number.isFinite(created) || !Number.isFinite(expires)) return false;
  return expires - created <= maxDays * DAY_MS + LIFETIME_SLACK_MS;
}

/** Rows the impact count reads at most. Far past what any org holds (20 live
 * tokens per member), and the count says so when it is reached. */
export const TOKEN_LIFETIME_IMPACT_ROW_LIMIT = 10_000;

/** How many of the org's members' tokens a limit refuses. Counts only, no names. */
export interface TokenLifetimeImpact {
  /** Live API tokens that can reach the org and break the limit. */
  apiTokens: number;
  /** Members holding at least one of them. */
  members: number;
  /** The row bound was reached: the real numbers are at least these. */
  truncated?: true;
}

/**
 * Count the live API tokens of the org's members (its owner included) that can
 * reach the org and break a `maxDays` limit: account-wide tokens, tokens bound
 * to the org, and tokens bound to one of its projects.
 *
 * `orgProjectIds` are the ids of the projects the org owns. Projects live in
 * KV, not D1, so the caller supplies them, bound once as a JSON array
 * (`json_each`) so the bind count does not grow with the org.
 *
 * Which tokens reach the org is decided in SQL, before the row bound, so
 * tokens bound to other orgs or their projects can never fill it. Expiry and
 * lifetime are compared in JavaScript, never SQL (see `isExpired`), so rows
 * the bound admits may still be expired or within the limit; they are read in
 * a fixed order (oldest first) so the same data always gives the same count.
 *
 * @param rowLimit Rows counted at most (one more is read to tell a capped count). Tests lower it; production uses the default.
 */
export async function countTokenLifetimeImpact(
  db: D1Database,
  logger: Logger,
  orgId: string,
  orgProjectIds: ReadonlySet<string>,
  maxDays: number,
  rowLimit: number = TOKEN_LIFETIME_IMPACT_ROW_LIMIT,
): Promise<Result<TokenLifetimeImpact, AppError>> {
  try {
    const rows = await db
      .prepare(
        `SELECT t.user_id, t.created_at, t.expires_at
           FROM api_tokens t JOIN users u ON u.id = t.user_id
          WHERE t.purpose = 'api' AND t.revoked_at IS NULL
            AND u.deleting_at IS NULL AND u.disabled_at IS NULL
            AND (u.id = (SELECT owner_id FROM orgs WHERE id = ?)
                 OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ? AND m.user_id = u.id))
            AND (t.binding_kind IS NULL
                 OR (t.binding_kind = 'org' AND t.binding_id = ?)
                 OR (t.binding_kind = 'project'
                     AND t.binding_id IN (SELECT p.value FROM json_each(?) p)))
          ORDER BY t.created_at, t.id
          LIMIT ?`,
      )
      .bind(orgId, orgId, orgId, JSON.stringify([...orgProjectIds]), rowLimit + 1)
      .all<{
        user_id: string;
        created_at: string;
        expires_at: string | null;
      }>();
    // One row past the bound tells a capped read from an exact one.
    const read = rows.results ?? [];
    const results = read.slice(0, rowLimit);
    const breaking = results.filter(
      (row) =>
        !isExpired(row.expires_at) &&
        !lifetimeWithin({ createdAt: row.created_at, expiresAt: row.expires_at }, maxDays),
    );
    const impact: TokenLifetimeImpact = {
      apiTokens: breaking.length,
      members: new Set(breaking.map((row) => row.user_id)).size,
    };
    if (read.length > rowLimit) impact.truncated = true;
    return ok(impact);
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to count affected tokens",
            "DATABASE_ERROR",
            500,
          );
    logger.error("Failed to count tokens over an org's lifetime limit", appError, { orgId });
    return err(appError);
  }
}
