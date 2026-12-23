/**
 * The credentials that can reach an org's projects (SI-439), read from the
 * existing tables for an org admin: no migration, no new table.
 *
 * A credential reaches the org when its holder is a live member of the org
 * (its owner included, with or without a member row) and it is live:
 *
 * - an API token (`api_tokens`, `purpose = 'api'`, not revoked, not expired)
 *   that is account-wide, bound to the org, or bound to one of its projects.
 *   A token bound to a personal project or to another org never reaches it;
 * - an agent with its own token (`agents`, `credential = 'token'`). An agent
 *   made for one MCP connection has no token of its own and is listed through
 *   that connection's grant instead;
 * - an OAuth grant (`oauth_tokens`, not revoked, its refresh token or, without
 *   one, its access token not expired): MCP connections and CLI sign-ins;
 * - the legacy account key (`users.token_hash`, SI-443), one per member. It
 *   has no row, no use time and no record of whether anyone holds it: every
 *   account gets one at sign-up that is never shown, rotating shows a new
 *   one, and disabling rotates it to one nobody can know. Nothing tells those
 *   apart, so every live member's is listed, as account-wide and never
 *   expiring, which is what it is whenever its holder has it.
 *
 * Expiry is compared in JavaScript, never SQL (see `isExpired`).
 *
 * Nothing here selects a token prefix, and the one hash read (the legacy
 * key's) only derives that key's opaque id (`legacyKeyCredentialId`) and is
 * never returned: an admin is shown what a credential is, never any part of
 * its secret.
 */
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import { isExpired, narrowTokenScope } from "./api-tokens";
import { narrowOAuthScope } from "./oauth";
import {
  legacyKeyCredentialId,
  legacyKeyCredentialOwner,
  type OrgCredentialKind,
} from "./org-credential-refusals";

/**
 * The later of a grant's two expiries; a missing refresh expiry leaves the
 * access token's. An unparseable one is left out, so the other decides.
 */
function laterOf(access: string, refresh: string | null): string {
  if (refresh === null) return access;
  const a = Date.parse(access);
  const r = Date.parse(refresh);
  if (!Number.isFinite(r)) return access;
  if (!Number.isFinite(a)) return refresh;
  return r >= a ? refresh : access;
}

/** How far a credential reaches, which decides what revoking it does. */
export type OrgCredentialReach =
  /** Bound to the org or one of its projects: revoking it deletes it. */
  | "org"
  /** Reaches more than the org (account-wide, or an agent or grant, which
   * act wherever their owner can): revoking it refuses it on the org only. */
  | "wider";

/** One credential that can reach the org, as an admin is shown it. */
export interface OrgCredential {
  kind: OrgCredentialKind;
  id: string;
  owner: { id: string; username: string };
  /** The token's or agent's name, the OAuth client's self-registered name, or
   * "Legacy API key". */
  name: string;
  scope: "read" | "read_write";
  /** For a legacy key, when the account was made: a rotation is not recorded. */
  createdAt: string;
  lastUsedAt: string | null;
  /** Null when it never expires. */
  expiresAt: string | null;
  reach: OrgCredentialReach;
  /** An API token bound to the org or one of its projects: which. */
  limitedTo?: { kind: "org" } | { kind: "project"; projectId: string };
  /** An OAuth grant that acts as one of its owner's agents: that agent. */
  actsAsAgent?: { id: string; name: string };
}

/** Rows read at most per kind. Far past what an org holds (20 live tokens per
 * member); the listing says so when it is reached. */
export const ORG_CREDENTIALS_ROW_LIMIT = 5_000;

export interface OrgCredentialListing {
  credentials: OrgCredential[];
  /** A kind reached the row bound: there are more than listed. */
  truncated?: true;
}

/**
 * Members of the org, including its owner, whose accounts are live. Binds the
 * org id TWICE (anonymous placeholders, as in second-factor-impact.ts).
 */
const MEMBERS_CTE = `WITH members(user_id, username) AS (
    SELECT u.id, u.username FROM users u
     WHERE u.deleting_at IS NULL AND u.disabled_at IS NULL
       AND (u.id = (SELECT owner_id FROM orgs WHERE id = ?)
            OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ? AND m.user_id = u.id)))`;

interface TokenRow {
  id: string;
  user_id: string;
  username: string;
  name: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  binding_kind: string | null;
  binding_id: string | null;
}

interface AgentRow {
  id: string;
  user_id: string;
  username: string;
  name: string;
  created_at: string;
}

interface LegacyKeyRow {
  user_id: string;
  username: string;
  token_hash: string;
  created_at: string;
}

/** What the listing names every legacy account key. */
export const LEGACY_KEY_NAME = "Legacy API key";

interface GrantRow {
  id: string;
  user_id: string;
  username: string;
  client_name: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
  access_expires_at: string;
  refresh_expires_at: string | null;
  agent_id: string | null;
  agent_name: string | null;
}

/** An optional `AND <column> = ?` for a lookup of one credential. */
function idFilter(column: string, id: string | undefined): string {
  return id === undefined ? "" : ` AND ${column} = ?`;
}

function binds(orgId: string, id: string | undefined, limit: number): unknown[] {
  return id === undefined ? [orgId, orgId, limit] : [orgId, orgId, id, limit];
}

/** Where a page of a newest-first listing ends: the next page starts after this row. */
interface PageEnd {
  createdAt: string;
  id: string;
}

/** Rows after `after` in `ORDER BY created_at DESC, id` order. */
function afterFilter(alias: string, after: PageEnd | undefined): string {
  return after === undefined
    ? ""
    : ` AND (${alias}.created_at < ? OR (${alias}.created_at = ? AND ${alias}.id > ?))`;
}

function afterBinds(after: PageEnd | undefined): unknown[] {
  return after === undefined ? [] : [after.createdAt, after.createdAt, after.id];
}

/** How many pages a listing reads before it stops and reports itself truncated. */
const MAX_LIVE_PAGES = 10;

/**
 * Read a newest-first listing page by page until `limit` rows pass `keep`
 * (SI-442). Expiry is compared in JavaScript (see `isExpired`), so expired
 * rows come back from SQL; reading on past them means they never fill the cap
 * and push out a live credential. `truncated` means more kept rows exist than
 * were returned, or the read stopped at `MAX_LIVE_PAGES` with rows left.
 */
async function readLive<R extends { id: string; created_at: string }>(
  page: (after: PageEnd | undefined, size: number) => Promise<R[]>,
  keep: (row: R) => boolean,
  limit: number,
): Promise<{ rows: R[]; truncated: boolean }> {
  const kept: R[] = [];
  let after: PageEnd | undefined;
  for (let n = 0; n < MAX_LIVE_PAGES; n++) {
    const rows = await page(after, limit + 1);
    for (const row of rows) {
      if (!keep(row)) continue;
      kept.push(row);
      if (kept.length > limit) return { rows: kept.slice(0, limit), truncated: true };
    }
    const last = rows[rows.length - 1];
    if (rows.length <= limit || last === undefined) return { rows: kept, truncated: false };
    after = { createdAt: last.created_at, id: last.id };
  }
  // Stopped at the page limit: truncated only if a row is left unread.
  const rest = await page(after, 1);
  return { rows: kept, truncated: rest.length > 0 };
}

/**
 * Read the credentials that reach org `orgId`, or, with `only`, the one
 * credential of that kind and id when it does (none otherwise: a credential
 * that does not reach the org is not found, whoever's it is).
 *
 * `orgProjectIds` are the ids of the projects the org owns. Projects live in
 * KV, not D1, so the caller supplies them.
 */
export async function readOrgCredentials(
  db: D1Database,
  logger: Logger,
  orgId: string,
  orgProjectIds: ReadonlySet<string>,
  only?: { kind: OrgCredentialKind; id: string },
  rowLimit: number = ORG_CREDENTIALS_ROW_LIMIT,
): Promise<Result<OrgCredentialListing, AppError>> {
  const limit = rowLimit;
  const wants = (kind: OrgCredentialKind) => only === undefined || only.kind === kind;
  const id = only?.id;
  // A legacy key is looked up by the account its id names; the fingerprint is
  // compared after, against the key the account holds now.
  const legacyOwner = only?.kind === "legacy_key" ? legacyKeyCredentialOwner(only.id) : undefined;
  try {
    const projectIdsJson = JSON.stringify([...orgProjectIds]);
    const [tokens, agents, grants, legacyKeys] = await Promise.all([
      wants("api_token")
        ? readLive<TokenRow>(
            (after, size) =>
              db
                .prepare(
                  `${MEMBERS_CTE}
                   SELECT t.id, t.user_id, members.username, t.name, t.scope, t.created_at,
                          t.last_used_at, t.expires_at, t.binding_kind, t.binding_id
                     FROM api_tokens t JOIN members ON members.user_id = t.user_id
                    WHERE t.purpose = 'api' AND t.revoked_at IS NULL${idFilter("t.id", id)}
                      AND ((t.binding_kind IS NULL AND t.binding_id IS NULL)
                           OR (t.binding_kind = 'org' AND t.binding_id = ?)
                           OR (t.binding_kind = 'project'
                               AND t.binding_id IN (SELECT value FROM json_each(?))))${afterFilter("t", after)}
                    ORDER BY t.created_at DESC, t.id
                    LIMIT ?`,
                )
                .bind(
                  orgId,
                  orgId,
                  ...(id === undefined ? [] : [id]),
                  orgId,
                  projectIdsJson,
                  ...afterBinds(after),
                  size,
                )
                .all<TokenRow>()
                .then((r) => r.results ?? []),
            (row) => !isExpired(row.expires_at),
            limit,
          )
        : null,
      wants("agent")
        ? db
            .prepare(
              `${MEMBERS_CTE}
               SELECT a.id, a.owner_id AS user_id, members.username, a.name, a.created_at
                 FROM agents a JOIN members ON members.user_id = a.owner_id
                WHERE a.credential != 'oauth_grant'${idFilter("a.id", id)}
                ORDER BY a.created_at DESC, a.id
                LIMIT ?`,
            )
            .bind(...binds(orgId, id, limit + 1))
            .all<AgentRow>()
        : null,
      wants("oauth_grant")
        ? readLive<GrantRow>(
            (after, size) =>
              db
                .prepare(
                  `${MEMBERS_CTE}
                   SELECT t.id, t.user_id, members.username, c.client_name, t.scope, t.created_at,
                          t.last_used_at, t.access_expires_at, t.refresh_expires_at,
                          t.agent_id, a.name AS agent_name
                     FROM oauth_tokens t JOIN members ON members.user_id = t.user_id
                     JOIN oauth_clients c ON c.id = t.client_id
                     LEFT JOIN agents a ON a.id = t.agent_id AND a.owner_id = t.user_id
                    WHERE t.revoked_at IS NULL${idFilter("t.id", id)}${afterFilter("t", after)}
                    ORDER BY t.created_at DESC, t.id
                    LIMIT ?`,
                )
                .bind(...binds(orgId, id, size).slice(0, -1), ...afterBinds(after), size)
                .all<GrantRow>()
                .then((r) => r.results ?? []),
            (row) =>
              !isExpired(laterOf(row.access_expires_at, row.refresh_expires_at)) &&
              !(row.agent_id !== null && row.agent_name === null),
            limit,
          )
        : null,
      wants("legacy_key") && legacyOwner !== null
        ? db
            .prepare(
              `${MEMBERS_CTE}
               SELECT u.id AS user_id, members.username, u.token_hash, u.created_at
                 FROM users u JOIN members ON members.user_id = u.id
                WHERE 1 = 1${idFilter("u.id", legacyOwner)}
                ORDER BY u.created_at DESC, u.id
                LIMIT ?`,
            )
            .bind(...binds(orgId, legacyOwner, limit + 1))
            .all<LegacyKeyRow>()
        : null,
    ]);

    let truncated = tokens?.truncated === true || grants?.truncated === true;
    const capped = <T>(rows: T[] | undefined): T[] => {
      const all = rows ?? [];
      if (all.length > limit) truncated = true;
      return all.slice(0, limit);
    };

    const credentials: OrgCredential[] = [];
    for (const row of tokens?.rows ?? []) {
      if (isExpired(row.expires_at)) continue;
      let reach: OrgCredentialReach;
      let limitedTo: OrgCredential["limitedTo"];
      if (row.binding_kind === null && row.binding_id === null) {
        reach = "wider";
      } else if (row.binding_kind === "org" && row.binding_id === orgId) {
        reach = "org";
        limitedTo = { kind: "org" };
      } else if (
        row.binding_kind === "project" &&
        row.binding_id !== null &&
        orgProjectIds.has(row.binding_id)
      ) {
        reach = "org";
        limitedTo = { kind: "project", projectId: row.binding_id };
      } else {
        // Bound elsewhere, or a malformed binding that authenticates nowhere.
        continue;
      }
      credentials.push({
        kind: "api_token",
        id: row.id,
        owner: { id: row.user_id, username: row.username },
        name: row.name,
        scope: narrowTokenScope(row.scope),
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
        expiresAt: row.expires_at,
        reach,
        ...(limitedTo !== undefined ? { limitedTo } : {}),
      });
    }
    for (const row of capped(agents?.results)) {
      credentials.push({
        kind: "agent",
        id: row.id,
        owner: { id: row.user_id, username: row.username },
        name: row.name,
        // An agent token acts with its owner's whole access.
        scope: "read_write",
        createdAt: row.created_at,
        lastUsedAt: null,
        expiresAt: null,
        reach: "wider",
      });
    }
    for (const row of grants?.rows ?? []) {
      // A grant reaches the org until both its tokens have expired: an access
      // token issued before the refresh token ran out still works.
      const expiresAt = laterOf(row.access_expires_at, row.refresh_expires_at);
      if (isExpired(expiresAt)) continue;
      // Bound to an agent that is gone: the grant authenticates nowhere.
      if (row.agent_id !== null && row.agent_name === null) continue;
      credentials.push({
        kind: "oauth_grant",
        id: row.id,
        owner: { id: row.user_id, username: row.username },
        name: row.client_name,
        scope: narrowOAuthScope(row.scope),
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
        expiresAt,
        reach: "wider",
        ...(row.agent_id !== null && row.agent_name !== null
          ? { actsAsAgent: { id: row.agent_id, name: row.agent_name } }
          : {}),
      });
    }
    for (const row of capped(legacyKeys?.results)) {
      const keyId = await legacyKeyCredentialId(row.user_id, row.token_hash);
      // Looked up by id: the account's key now, or nothing (a rotated key's
      // old id is not found).
      if (id !== undefined && keyId !== id) continue;
      credentials.push({
        kind: "legacy_key",
        id: keyId,
        owner: { id: row.user_id, username: row.username },
        name: LEGACY_KEY_NAME,
        // The legacy key predates scopes and carries the account's full power.
        scope: "read_write",
        createdAt: row.created_at,
        lastUsedAt: null,
        expiresAt: null,
        reach: "wider",
      });
    }
    return ok({ credentials, ...(truncated ? { truncated: true as const } : {}) });
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to list the org's credentials",
            "DATABASE_ERROR",
            500,
            { operation: "readOrgCredentials", orgId },
          );
    logger.error("Failed to list the credentials that reach an org", appError, { orgId });
    return err(appError);
  }
}

/**
 * Revoke an API token limited to the org or one of its projects (SI-439): a
 * soft revoke, as `revokeApiToken` does, so a workspace git credential minted
 * from it stops with it. The binding is checked again in the UPDATE itself,
 * so a token that does not reach the org as a limited one is never touched.
 * True when it revoked the token, false when there was nothing to revoke.
 */
export async function revokeOrgLimitedApiToken(
  db: D1Database,
  opts: {
    tokenId: string;
    userId: string;
    limitedTo: { kind: "org"; orgId: string } | { kind: "project"; projectId: string };
    now?: Date;
  },
): Promise<boolean> {
  const [bindingKind, bindingId] =
    opts.limitedTo.kind === "org"
      ? ["org", opts.limitedTo.orgId]
      : ["project", opts.limitedTo.projectId];
  const result = await db
    .prepare(
      `UPDATE api_tokens SET revoked_at = ?
        WHERE id = ? AND user_id = ? AND purpose = 'api' AND revoked_at IS NULL
          AND binding_kind = ? AND binding_id = ?`,
    )
    .bind((opts.now ?? new Date()).toISOString(), opts.tokenId, opts.userId, bindingKind, bindingId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * The account address of every live member of the org, its owner included
 * (the same people {@link readOrgCredentials} lists credentials for), by user
 * id. Used to decide whose credentials an org's verified SSO domains cover
 * (SI-440); never shown to anyone.
 */
export async function readOrgMemberEmails(
  db: D1Database,
  logger: Logger,
  orgId: string,
): Promise<Result<Map<string, string>, AppError>> {
  try {
    const { results } = await db
      .prepare(
        `SELECT u.id, u.email FROM users u
          WHERE u.deleting_at IS NULL AND u.disabled_at IS NULL
            AND (u.id = (SELECT owner_id FROM orgs WHERE id = ?)
                 OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ? AND m.user_id = u.id))`,
      )
      .bind(orgId, orgId)
      .all<{ id: string; email: string }>();
    return ok(new Map((results ?? []).map((row) => [row.id, row.email])));
  } catch (error) {
    logger.error(
      "Failed to read the addresses of an org's members",
      error instanceof Error ? error : undefined,
      { orgId },
    );
    return err(
      new AppError("Failed to read the org's members", "DATABASE_ERROR", 500, {
        operation: "readOrgMemberEmails",
        orgId,
      }),
    );
  }
}
