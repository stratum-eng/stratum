/**
 * "Require SSO for verified domains" (SI-411), kept in KV under the org's id
 * beside its other security settings (SI-403's token lifetime), so no
 * migration. One key per org; no key means off.
 *
 * Also kept here: the marker that says a browser session was opened by an org
 * owner's break-glass magic link while the org requires SSO. The sessions table
 * has no column for it and gets none (no migration), so the marker is a KV
 * record keyed by the session's stored hash, living as long as the session.
 */
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

/** The KV key for one org's setting. Keyed by id, so a renamed org keeps it. */
export function orgSsoRequiredKey(orgId: string): string {
  return `org-sso-required:${orgId}`;
}

/**
 * The version of an org's SSO connection a stored setting was turned on
 * against. Any change to the connection (disabled, re-enabled, deleted and made
 * again, domains edited and verified again, or any other edit that stamps
 * `updated_at`) gives a different version, and a setting bound to another
 * version is OFF: re-enabling a connection never silently brings enforcement
 * back, however the change and the setting's write raced.
 */
export interface SsoConnectionVersion {
  connectionId: string;
  /** `domains_verified_at` as stored. */
  domainsVerifiedAt: string;
  /** `updated_at` as stored. */
  updatedAt: string;
}

export interface OrgSsoRequired {
  /** The user id of the org admin who turned it on. */
  setBy: string;
  /** When it was turned on, as an ISO-8601 time. */
  setAt: string;
  /** The connection, as it was when the setting was turned on. */
  connection: SsoConnectionVersion;
}

function parseConnectionVersion(raw: unknown): SsoConnectionVersion | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { connectionId, domainsVerifiedAt, updatedAt } = raw as Record<string, unknown>;
  if (
    typeof connectionId !== "string" ||
    typeof domainsVerifiedAt !== "string" ||
    typeof updatedAt !== "string"
  ) {
    return null;
  }
  return { connectionId, domainsVerifiedAt, updatedAt };
}

/** The stored record, or null when it is not one this code wrote. */
export function parseOrgSsoRequired(raw: unknown): OrgSsoRequired | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { setBy, setAt, connection } = raw as Record<string, unknown>;
  if (typeof setBy !== "string" || typeof setAt !== "string") return null;
  const version = parseConnectionVersion(connection);
  if (version === null) return null;
  return { setBy, setAt, connection: version };
}

/** Whether a stored setting was turned on against exactly this connection version. */
export function sameConnectionVersion(a: SsoConnectionVersion, b: SsoConnectionVersion): boolean {
  return (
    a.connectionId === b.connectionId &&
    a.domainsVerifiedAt === b.domainsVerifiedAt &&
    a.updatedAt === b.updatedAt
  );
}

/**
 * How long the enforcement path lets a KV edge cache hold the setting (the
 * Workers KV minimum). Turning the setting on or off can therefore take up to
 * this long, on top of KV's own propagation, to reach every location; in
 * return a KV outage at one location fails fewer requests closed.
 */
export const SSO_REQUIRED_CACHE_TTL_SECONDS = 30;

/**
 * The org's setting: the record when it is on, null when it is off, or an
 * error when it can't be read. A record this code did not write is an error,
 * never "off": the org meant to require SSO, and enforcement must not quietly
 * open.
 */
export async function getOrgSsoRequired(
  kv: KVNamespace,
  orgId: string,
  logger: Logger,
  options: { cacheTtl?: number } = {},
): Promise<Result<OrgSsoRequired | null, Error>> {
  let text: string | null;
  try {
    text =
      options.cacheTtl !== undefined
        ? await kv.get(orgSsoRequiredKey(orgId), { type: "text", cacheTtl: options.cacheTtl })
        : await kv.get(orgSsoRequiredKey(orgId));
  } catch (error) {
    const e = error instanceof Error ? error : new Error(String(error));
    logger.error("Failed to read an org's require-SSO setting", e, { orgId });
    return err(e);
  }
  if (text === null) return ok(null);
  let raw: unknown = null;
  try {
    raw = JSON.parse(text);
  } catch {
    // Not JSON at all: reported below as unreadable.
  }
  const parsed = parseOrgSsoRequired(raw);
  if (parsed === null) {
    logger.error("Stored require-SSO setting is not a record this code wrote", undefined, {
      orgId,
    });
    return err(new Error("The stored require-SSO setting is unreadable"));
  }
  return ok(parsed);
}

/** Turn the setting on, replacing any earlier record. */
export async function putOrgSsoRequired(
  kv: KVNamespace,
  orgId: string,
  record: OrgSsoRequired,
): Promise<void> {
  await kv.put(orgSsoRequiredKey(orgId), JSON.stringify(record));
}

/** Turn the setting off. Removing one that is not set is not an error. */
export async function deleteOrgSsoRequired(kv: KVNamespace, orgId: string): Promise<void> {
  await kv.delete(orgSsoRequiredKey(orgId));
}

/**
 * The domain of an email address, as the SSO requirement compares it: the part
 * after the LAST "@", trimmed and lowercased, with one trailing dot dropped
 * (`acme.com.` is `acme.com` to DNS and to mail) and converted to its ASCII
 * (punycode) form, as verified domains are stored, so `bücher.example` is
 * `xn--bcher-kva.example`. A domain that does not parse as a host name is
 * compared as it is (lowercased), as before. Empty when there is no "@".
 * Plus-addressing lives in the local part and so never changes the domain.
 * Compared exactly against a connection's verified domains: `acme.com` covers
 * neither `evilacme.com` nor `sub.acme.com`.
 */
export function emailDomainOf(email: string): string {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at < 0) return "";
  return normalizeDomain(normalized.slice(at + 1));
}

/** One trailing dot dropped, then the ASCII form; the input itself when that fails. */
function normalizeDomain(domain: string): string {
  const trimmed = domain.endsWith(".") ? domain.slice(0, -1) : domain;
  // Only a bare host name goes through the URL parser: anything that would
  // make it read a port, path, query, credentials or escape is left as it is.
  if (trimmed === "" || /[\s/?#@:%\\[\]]/.test(trimmed)) return trimmed;
  try {
    const hostname = new URL(`http://${trimmed}`).hostname;
    return hostname === "" ? trimmed : hostname;
  } catch {
    return trimmed;
  }
}

/**
 * The address as the SSO requirement reads it: trimmed, lowercased, its domain
 * normalised as {@link emailDomainOf}. Used only to derive a digest for audit
 * deduplication; never stored or logged itself.
 */
export function normalizedEmailForSso(email: string): string {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at < 0) return normalized;
  return `${normalized.slice(0, at)}@${normalizeDomain(normalized.slice(at + 1))}`;
}

/** An enabled, domain-verified SSO connection: the only kind that can enforce. */
export interface ActiveSsoDomains {
  orgId: string;
  connectionId: string;
  domains: string[];
  /** The connection's version, which a stored setting must match. */
  version: SsoConnectionVersion;
}

/**
 * Every enabled connection whose domains are verified, with its domains. One
 * connection per org, and verified domains are unique across connections, so
 * this is small. A malformed stored list yields no domains for that row.
 */
export async function listActiveSsoDomains(
  db: D1Database,
  logger: Logger,
): Promise<Result<ActiveSsoDomains[], AppError>> {
  try {
    const { results } = await db
      .prepare(
        `SELECT id, org_id, email_domains, domains_verified_at, updated_at
           FROM org_sso_connections
          WHERE enabled = 1 AND domains_verified_at IS NOT NULL
          ORDER BY created_at, id`,
      )
      .all<{
        id: string;
        org_id: string;
        email_domains: string;
        domains_verified_at: string;
        updated_at: string;
      }>();
    return ok(
      (results ?? []).map((row) => {
        let domains: string[] = [];
        try {
          const parsed: unknown = JSON.parse(row.email_domains);
          if (Array.isArray(parsed)) {
            domains = parsed.filter((d): d is string => typeof d === "string");
          }
        } catch {
          // Unreadable list: this connection covers no domain.
        }
        return {
          orgId: row.org_id,
          connectionId: row.id,
          domains,
          version: {
            connectionId: row.id,
            domainsVerifiedAt: row.domains_verified_at,
            updatedAt: row.updated_at,
          },
        };
      }),
    );
  } catch (error) {
    logger.error(
      "Failed to list active SSO connections",
      error instanceof Error ? error : undefined,
    );
    return err(new AppError("Failed to list active SSO connections", "STORAGE_ERROR", 500));
  }
}

/**
 * A SQL expression for `getSession`'s one query: a JSON object naming the org
 * whose enabled, domain-verified SSO connection covers the session user's
 * email domain, with that connection's version ({@link parseSsoDomainConnection}),
 * or NULL. Exact domain match on the part after the last "@" (an email ends
 * with "@" + the domain). A malformed stored domain list is read as empty
 * rather than failing the session lookup.
 *
 * SQL compares the stored address's domain as it is ({@link sqlEmailDomainOf}):
 * it cannot drop a trailing dot or convert a Unicode domain to punycode as
 * {@link emailDomainOf} does. The session check covers that in TypeScript: for
 * an address whose domain those steps change ({@link needsDomainNormalising}),
 * it looks the normalised domain up itself, so such a session is judged
 * exactly as one this column matched.
 */
export function ssoDomainConnectionSql(userIdColumn: string): string {
  return `(SELECT json_object('orgId', c.org_id, 'connectionId', c.id,
                              'domainsVerifiedAt', c.domains_verified_at,
                              'updatedAt', c.updated_at)
             FROM org_sso_connections c JOIN users u ON u.id = ${userIdColumn}
            WHERE c.enabled = 1 AND c.domains_verified_at IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM json_each(
                  CASE WHEN json_valid(c.email_domains) THEN c.email_domains ELSE '[]' END
                ) d
                WHERE d.type = 'text' AND length(d.value) > 0
                  AND substr(lower(trim(u.email)), -length(d.value) - 1) = '@' || d.value)
            ORDER BY c.created_at, c.id LIMIT 1)`;
}

/**
 * The domain of an address as {@link ssoDomainConnectionSql} compares it: the
 * part after the last "@" once SQLite's `lower(trim(...))` has run, which trims
 * spaces only and lowercases ASCII letters only. Empty when there is no "@".
 */
export function sqlEmailDomainOf(email: string): string {
  const lowered = email.replace(/^ +| +$/g, "").replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  const at = lowered.lastIndexOf("@");
  return at < 0 ? "" : lowered.slice(at + 1);
}

/**
 * Whether the session query's SQL reads this address's domain differently
 * from {@link emailDomainOf} (a trailing dot, a Unicode or non-ASCII domain,
 * other surrounding whitespace), so the session check must look the
 * normalised domain up itself. False for an ordinary lowercase ASCII address,
 * which is the common path and costs no extra query.
 */
export function needsDomainNormalising(email: string): boolean {
  const domain = emailDomainOf(email);
  return domain !== "" && domain !== sqlEmailDomainOf(email);
}

/** The covering connection a session row names, with its org. */
export interface SsoDomainConnection extends SsoConnectionVersion {
  orgId: string;
}

/** Read {@link ssoDomainConnectionSql}'s column; undefined when absent or malformed. */
export function parseSsoDomainConnection(
  text: string | null | undefined,
): SsoDomainConnection | undefined {
  if (typeof text !== "string" || text === "") return undefined;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const version = parseConnectionVersion(raw);
    if (version === null || typeof raw.orgId !== "string") return undefined;
    return { ...version, orgId: raw.orgId };
  } catch {
    return undefined;
  }
}

// --- Break-glass sessions ------------------------------------------------------

/** The KV key marking one session (by its stored hash) as an owner's break-glass session. */
export function breakGlassSessionKey(sessionHash: string): string {
  return `org-sso-break-glass:${sessionHash}`;
}

export interface BreakGlassSession {
  orgId: string;
  userId: string;
}

/**
 * How long a break-glass session lives, whatever "remember me" said: 12 hours,
 * and it can't be refreshed. The marker lives exactly as long.
 */
export const BREAK_GLASS_SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;

/**
 * Mark a session as opened by the org owner's break-glass magic link. Lives as
 * long as the session (KV refuses a TTL under 60 seconds).
 */
export async function putBreakGlassSession(
  kv: KVNamespace,
  sessionHash: string,
  record: BreakGlassSession,
  expiresAt: string,
): Promise<void> {
  const ttl = Math.max(60, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));
  await kv.put(breakGlassSessionKey(sessionHash), JSON.stringify(record), {
    expirationTtl: ttl,
  });
}

/** A session's break-glass marker, as read. */
export type BreakGlassMarker =
  | { kind: "none" }
  | { kind: "marked"; record: BreakGlassSession }
  /** KV could not be asked: the caller must not treat the session as unmarked. */
  | { kind: "unreadable" };

/**
 * The break-glass marker of a session. A record this code did not write reads
 * as none (the session is then judged as unmarked); a KV error reads as
 * unreadable, never as none, so a failed read cannot end the owner's session.
 */
export async function getBreakGlassSession(
  kv: KVNamespace,
  sessionHash: string,
  logger: Logger,
): Promise<BreakGlassMarker> {
  let text: string | null;
  try {
    text = await kv.get(breakGlassSessionKey(sessionHash));
  } catch (error) {
    logger.warn("Failed to read a break-glass session marker", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: "unreadable" };
  }
  if (text === null) return { kind: "none" };
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (typeof raw.orgId !== "string" || typeof raw.userId !== "string") return { kind: "none" };
    return { kind: "marked", record: { orgId: raw.orgId, userId: raw.userId } };
  } catch {
    return { kind: "none" };
  }
}

/** How many admins one page of {@link listOrgAdminIdsExcept} reads. */
export const ORG_ADMIN_PAGE_SIZE = 50;

/**
 * One page of the org's admins (role `admin`) other than `exceptUserId`, the
 * people told of a break-glass sign-in besides the owner, in user-id order:
 * at most `limit` ids after `afterUserId` (from the start when omitted). A
 * page shorter than `limit` is the last.
 */
export async function listOrgAdminIdsExcept(
  db: D1Database,
  logger: Logger,
  orgId: string,
  exceptUserId: string,
  page: { afterUserId?: string; limit?: number } = {},
): Promise<Result<string[], AppError>> {
  const limit = Math.max(1, Math.floor(page.limit ?? ORG_ADMIN_PAGE_SIZE));
  try {
    const { results } = await db
      .prepare(
        `SELECT user_id FROM org_members
          WHERE org_id = ? AND role = 'admin' AND user_id != ? AND user_id > ?
          ORDER BY user_id LIMIT ?`,
      )
      .bind(orgId, exceptUserId, page.afterUserId ?? "", limit)
      .all<{ user_id: string }>();
    return ok((results ?? []).map((row) => row.user_id));
  } catch (error) {
    logger.warn("Failed to list an org's admins", {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return err(new AppError("Failed to list org admins", "DATABASE_ERROR", 500, { orgId }));
  }
}

/** The slug and owner of an org, telling "no such org" (null) from "could not ask" (err). */
export async function getOrgSlugAndOwner(
  db: D1Database,
  logger: Logger,
  orgId: string,
): Promise<Result<{ id: string; slug: string; ownerId: string } | null, AppError>> {
  try {
    const row = await db
      .prepare("SELECT id, slug, owner_id FROM orgs WHERE id = ?")
      .bind(orgId)
      .first<{ id: string; slug: string; owner_id: string }>();
    return ok(row ? { id: row.id, slug: row.slug, ownerId: row.owner_id } : null);
  } catch (error) {
    logger.warn("Failed to look up an org for SSO enforcement", {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return err(new AppError("Failed to look up org", "DATABASE_ERROR", 500, { orgId }));
  }
}
