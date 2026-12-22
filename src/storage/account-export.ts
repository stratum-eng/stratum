/**
 * A copy of what Stratum holds about one account, as one JSON file (SI-343).
 *
 * The mirror of `deleteAccountCascade` in `./deletion.ts`: what erasure removes
 * or anonymizes, a person can first download. Every read here is scoped by the
 * signed-in person's own id and names its columns, so a credential column
 * (`token_hash`, a session's id, a passkey's public key, a GitHub token, a
 * webhook secret) can never reach the file by a `SELECT *` picking up a column
 * added later.
 *
 * Each section holds at most {@link EXPORT_SECTION_CAP} rows, newest first,
 * with `truncated: true` when there were more. The file is written one section
 * at a time ({@link accountExportStream}), so only one section is in memory at
 * once, however large the account.
 *
 * Left out, and why:
 * - Workspaces: KV keeps them under each project, so the projects listed here
 *   already lead to them, and listing them per project would be a read per
 *   project.
 * - Audit entries' `detail`: it can name other people (a member added, an
 *   invite's org), so each entry carries its action, subject and time only.
 * - Notes left on Wrong marks: each is a separate KV read, so the marks carry
 *   their verdict and time only.
 */

import { readLegacyPrefs } from "../services/change-notifications";
import type { Env } from "../types";
import { getUserNamespace } from "../types";
import type { Logger } from "../utils/logger";
import { listFindingFeedbackSince } from "./review-feedback";
import { scanProjectsByNamespace } from "./state";

/** The most rows one section of the file holds. */
export const EXPORT_SECTION_CAP = 5000;

/** One export per account per this many seconds. */
export const EXPORT_INTERVAL_SECONDS = 60 * 60;

/** The KV key that holds when an account last downloaded its data. */
export function exportRateLimitKey(userId: string): string {
  return `account-export:${userId}`;
}

/** What the file says it is, so a reader can tell one version from the next. */
export const EXPORT_FORMAT = "stratum-account-export";
export const EXPORT_FORMAT_VERSION = 1;

export interface ExportSection<T> {
  items: T[];
  /** More rows existed than the section holds; the newest are the ones kept. */
  truncated: boolean;
}

export interface ExportAccount {
  id: string;
  username: string;
  displayName: string | null;
  email: string;
  githubUsername: string | null;
  createdAt: string;
  termsVersion: string | null;
  termsAcceptedAt: string | null;
  analyticsOptOut: boolean;
}

interface AccountRow {
  id: string;
  username: string | null;
  display_name: string | null;
  email: string;
  github_username: string | null;
  created_at: string;
  terms_version: string | null;
  terms_accepted_at: string | null;
  telemetry_opt_out: number | null;
}

/**
 * The account itself, or null when there is no live account by this id. Named
 * columns only: the row also holds the legacy key's hash and GitHub tokens.
 */
export async function readExportAccount(
  db: D1Database,
  userId: string,
): Promise<ExportAccount | null> {
  const row = await db
    .prepare(
      `SELECT id, username, display_name, email, github_username, created_at,
              terms_version, terms_accepted_at, telemetry_opt_out
         FROM users WHERE id = ? AND deleting_at IS NULL AND disabled_at IS NULL`,
    )
    .bind(userId)
    .first<AccountRow>();
  if (!row) return null;
  return {
    id: row.id,
    username: row.username ?? "",
    displayName: row.display_name,
    email: row.email,
    githubUsername: row.github_username,
    createdAt: row.created_at,
    termsVersion: row.terms_version,
    termsAcceptedAt: row.terms_accepted_at,
    analyticsOptOut: row.telemetry_opt_out === 1,
  };
}

/** Cut a list read with one row to spare down to the cap, noting the spare. */
function capped<T>(rows: T[], cap = EXPORT_SECTION_CAP): ExportSection<T> {
  return { items: rows.slice(0, cap), truncated: rows.length > cap };
}

/**
 * Run one bounded query. `sql` ends in `LIMIT ?`; the limit bound is one past
 * the cap, so a full section is told from one that was cut.
 */
async function boundedRows<T>(
  db: D1Database,
  sql: string,
  binds: unknown[],
  cap: number,
): Promise<ExportSection<T>> {
  const result = await db
    .prepare(sql)
    .bind(...binds, cap + 1)
    .all<T>();
  return capped(result.results, cap);
}

/** Map a section's rows without losing its `truncated` flag. */
function mapSection<T, U>(section: ExportSection<T>, fn: (row: T) => U): ExportSection<U> {
  return { items: section.items.map(fn), truncated: section.truncated };
}

interface SectionContext {
  env: Pick<Env, "DB" | "STATE">;
  userId: string;
  username: string;
  logger: Logger;
  cap: number;
}

/** A section of the file: its key in the JSON object, and how to read it. */
interface SectionReader {
  key: string;
  read(ctx: SectionContext): Promise<unknown>;
}

const SECTIONS: readonly SectionReader[] = [
  {
    // Sign-in identities (Google, OIDC, GitHub): the other addresses the
    // account is known by. The provider's subject id is left out.
    key: "emails",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        provider: string;
        email: string | null;
        created_at: string;
      }>(
        env.DB,
        `SELECT provider, email, created_at FROM identities
          WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
        [userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        provider: r.provider,
        email: r.email,
        createdAt: r.created_at,
      }));
    },
  },
  {
    // A session's id is the cookie that signs it in, so it never leaves here.
    key: "sessions",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        created_at: string;
        expires_at: string;
        second_factor: string | null;
        sso_org_id: string | null;
      }>(
        env.DB,
        `SELECT created_at, expires_at, second_factor, sso_org_id FROM sessions
          WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
        [userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        secondFactor: r.second_factor,
        ssoOrgId: r.sso_org_id,
      }));
    },
  },
  {
    // Names and dates only: never the credential id, public key or counter.
    key: "passkeys",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        id: string;
        name: string | null;
        transports: string | null;
        created_at: string;
        last_used_at: string | null;
      }>(
        env.DB,
        `SELECT id, name, transports, created_at, last_used_at FROM webauthn_credentials
          WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
        [userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        id: r.id,
        name: r.name,
        transports: r.transports,
        createdAt: r.created_at,
        lastUsedAt: r.last_used_at,
      }));
    },
  },
  {
    // How many recovery codes there are and how many are unused; never a code.
    key: "recoveryCodes",
    read: async ({ env, userId }) => {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN used_at IS NULL THEN 1 ELSE 0 END) AS unused
           FROM recovery_codes WHERE user_id = ?`,
      )
        .bind(userId)
        .first<{ total: number; unused: number | null }>();
      return { total: row?.total ?? 0, unused: row?.unused ?? 0 };
    },
  },
  {
    // Never the hash, and not the prefix either: the prefix is the start of the
    // token's value.
    key: "apiTokens",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        id: string;
        name: string;
        scope: string;
        purpose: string | null;
        binding_kind: string | null;
        binding_id: string | null;
        created_at: string;
        last_used_at: string | null;
        expires_at: string | null;
        revoked_at: string | null;
      }>(
        env.DB,
        `SELECT id, name, scope, purpose, binding_kind, binding_id, created_at,
                last_used_at, expires_at, revoked_at
           FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
        [userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        id: r.id,
        name: r.name,
        scope: r.scope,
        purpose: r.purpose,
        binding: r.binding_kind !== null ? { kind: r.binding_kind, id: r.binding_id } : null,
        createdAt: r.created_at,
        lastUsedAt: r.last_used_at,
        expiresAt: r.expires_at,
        revokedAt: r.revoked_at,
      }));
    },
  },
  {
    // Agents are the agent tokens. Never `token_hash` or `credential`. An
    // agent token has no scope or last-used time of its own to report.
    key: "agentTokens",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        id: string;
        name: string;
        model: string | null;
        description: string | null;
        created_at: string;
      }>(
        env.DB,
        `SELECT id, name, model, description, created_at FROM agents
          WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?`,
        [userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        id: r.id,
        name: r.name,
        model: r.model,
        description: r.description,
        createdAt: r.created_at,
      }));
    },
  },
  {
    // Editors connected over OAuth (MCP). Never a token hash.
    key: "connectedApplications",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        client_id: string;
        client_name: string | null;
        scope: string | null;
        agent_id: string | null;
        created_at: string;
        last_used_at: string | null;
        revoked_at: string | null;
      }>(
        env.DB,
        `SELECT t.client_id, c.client_name, t.scope, t.agent_id, t.created_at,
                t.last_used_at, t.revoked_at
           FROM oauth_tokens t LEFT JOIN oauth_clients c ON c.id = t.client_id
          WHERE t.user_id = ? ORDER BY t.created_at DESC LIMIT ?`,
        [userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        clientId: r.client_id,
        clientName: r.client_name,
        scope: r.scope,
        agentId: r.agent_id,
        createdAt: r.created_at,
        lastUsedAt: r.last_used_at,
        revokedAt: r.revoked_at,
      }));
    },
  },
  {
    // The connected GitHub account, by login and date. Never its tokens.
    key: "githubConnection",
    read: async ({ env, userId }) => {
      const row = await env.DB.prepare(
        "SELECT github_login, created_at FROM github_user_connections WHERE user_id = ?",
      )
        .bind(userId)
        .first<{ github_login: string; created_at: string }>();
      return row ? { githubLogin: row.github_login, connectedAt: row.created_at } : null;
    },
  },
  {
    // Which change emails are on (SI-344); null when never saved (both off).
    key: "changeNotifications",
    read: async ({ env, userId }) => {
      const row = await env.DB.prepare(
        "SELECT review_blocking, merged, updated_at FROM change_notification_prefs WHERE user_id = ?",
      )
        .bind(userId)
        .first<{ review_blocking: number; merged: number; updated_at: string }>();
      if (row) {
        return {
          reviewBlocking: row.review_blocking === 1,
          merged: row.merged === 1,
          updatedAt: row.updated_at,
        };
      }
      // Saved before the settings moved to D1 (SI-354) and not changed since.
      const legacy = await readLegacyPrefs(env.STATE, userId);
      return legacy ? { ...legacy, updatedAt: null } : null;
    },
  },
  {
    key: "orgs",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        slug: string;
        name: string;
        role: string;
        joined_at: string;
      }>(
        env.DB,
        `SELECT o.slug, o.name, m.role, m.joined_at FROM org_members m
           JOIN orgs o ON o.id = m.org_id
          WHERE m.user_id = ? ORDER BY m.joined_at DESC LIMIT ?`,
        [userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        slug: r.slug,
        name: r.name,
        role: r.role,
        joinedAt: r.joined_at,
      }));
    },
  },
  {
    key: "teams",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        org_slug: string;
        slug: string;
        name: string;
        added_at: string;
      }>(
        env.DB,
        `SELECT o.slug AS org_slug, t.slug, t.name, tm.added_at FROM team_members tm
           JOIN teams t ON t.id = tm.team_id
           JOIN orgs o ON o.id = t.org_id
          WHERE tm.user_id = ? ORDER BY tm.added_at DESC LIMIT ?`,
        [userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        org: r.org_slug,
        slug: r.slug,
        name: r.name,
        addedAt: r.added_at,
      }));
    },
  },
  {
    // The projects this account owns, which live under its own namespace.
    // Never the repository remote: it is an internal address. Read with one
    // project to spare and no more (SI-353), so `truncated` is exact; past the
    // cap the section holds the first projects by name, newest first.
    key: "projects",
    read: async ({ env, userId, username, logger, cap }) => {
      const scanned = await scanProjectsByNamespace(env.STATE, getUserNamespace(username), logger, {
        want: cap + 1,
        keep: (p) => p.ownerType === "user" && p.ownerId === userId,
      });
      if (!scanned.success) throw scanned.error;
      const owned = scanned.data.projects.sort((a, b) =>
        a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
      );
      return mapSection(capped(owned, cap), (p) => ({
        id: p.id,
        namespace: p.namespace,
        slug: p.slug,
        name: p.name,
        visibility: p.visibility ?? null,
        createdAt: p.createdAt,
      }));
    },
  },
  {
    // Changes this account opened, itself or through one of its agents.
    key: "changes",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        id: string;
        project_id: string | null;
        title: string | null;
        status: string;
        created_at: string;
        merged_at: string | null;
      }>(
        env.DB,
        `SELECT id, project_id, title, status, created_at, merged_at FROM changes
          WHERE created_by_user_id = ?
             OR agent_id IN (SELECT id FROM agents WHERE owner_id = ?)
          ORDER BY created_at DESC LIMIT ?`,
        [userId, userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        id: r.id,
        projectId: r.project_id,
        title: r.title,
        status: r.status,
        createdAt: r.created_at,
        mergedAt: r.merged_at,
      }));
    },
  },
  {
    key: "issues",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        id: string;
        project_id: string | null;
        number: number;
        title: string;
        status: string;
        created_at: string;
        updated_at: string;
        closed_at: string | null;
      }>(
        env.DB,
        `SELECT id, project_id, number, title, status, created_at, updated_at, closed_at
           FROM issues WHERE author_type = 'user' AND author_id = ?
          ORDER BY created_at DESC LIMIT ?`,
        [userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        id: r.id,
        projectId: r.project_id,
        number: r.number,
        title: r.title,
        status: r.status,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        closedAt: r.closed_at,
      }));
    },
  },
  {
    // Useful and Wrong marks on AI review findings (SI-263). They live in KV
    // keyed by change, so this is one bounded list of every mark, narrowed to
    // this account's own; a list that could not be read to the end counts as
    // truncated.
    key: "reviewFindingMarks",
    read: async ({ env, userId, cap }) => {
      const { votes, complete } = await listFindingFeedbackSince(env.STATE, "0000-00-00");
      const own = votes
        .filter((v) => v.voter.type === "user" && v.voter.id === userId)
        .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
      const section = capped(own, cap);
      return {
        items: section.items.map((v) => ({
          changeId: v.changeId,
          finding: v.findingKey,
          verdict: v.verdict,
          at: v.at,
        })),
        truncated: section.truncated || !complete,
      };
    },
  },
  {
    // What this account did, by action, subject and time. The detail is left
    // out: it can name other people.
    key: "auditEntries",
    read: async ({ env, userId, cap }) => {
      const rows = await boundedRows<{
        id: string;
        action: string;
        subject: string | null;
        org_id: string | null;
        project_id: string | null;
        created_at: string;
      }>(
        env.DB,
        `SELECT id, action, subject, org_id, project_id, created_at FROM audit_log
          WHERE actor_type = 'user' AND actor_id = ?
          ORDER BY created_at DESC LIMIT ?`,
        [userId],
        cap,
      );
      return mapSection(rows, (r) => ({
        id: r.id,
        action: r.action,
        subject: r.subject,
        orgId: r.org_id,
        projectId: r.project_id,
        createdAt: r.created_at,
      }));
    },
  },
];

/** The section keys, in the order the file writes them. */
export const EXPORT_SECTION_KEYS: readonly string[] = SECTIONS.map((s) => s.key);

/**
 * The export as a stream of JSON text: the header and the account first, then
 * one section per pull, so a large account never sits in memory whole. A read
 * that fails ends the stream with an error rather than writing a file that
 * silently lacks a section.
 */
export function accountExportStream(
  env: Pick<Env, "DB" | "STATE">,
  account: ExportAccount,
  logger: Logger,
  options: { now?: Date; cap?: number; onError?: () => Promise<void> } = {},
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const ctx: SectionContext = {
    env,
    userId: account.id,
    username: account.username,
    logger,
    cap: options.cap ?? EXPORT_SECTION_CAP,
  };
  let next = 0;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const header = {
        format: EXPORT_FORMAT,
        version: EXPORT_FORMAT_VERSION,
        exportedAt: (options.now ?? new Date()).toISOString(),
        sectionLimit: ctx.cap,
        account,
      };
      // The header object without its closing brace; each section adds itself.
      controller.enqueue(encoder.encode(JSON.stringify(header).slice(0, -1)));
    },
    async pull(controller) {
      const section = SECTIONS[next];
      if (section === undefined) {
        controller.enqueue(encoder.encode("}\n"));
        controller.close();
        return;
      }
      next++;
      try {
        const value = await section.read(ctx);
        controller.enqueue(
          encoder.encode(`,${JSON.stringify(section.key)}:${JSON.stringify(value)}`),
        );
      } catch (error) {
        logger.error("Account export section failed", error instanceof Error ? error : undefined, {
          section: section.key,
        });
        await options.onError?.();
        controller.error(new Error(`Account export failed reading ${section.key}`));
      }
    },
  });
}
