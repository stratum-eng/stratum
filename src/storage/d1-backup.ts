import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

/**
 * Every D1 table to back up, in FK-dependency order (parents first) so a restore
 * into fresh tables can run top-to-bottom without dangling references. This is a
 * fixed allow-list — table names are NEVER taken from request input, so the
 * interpolation into SQL below is safe.
 */
export const BACKUP_TABLES: readonly string[] = [
  "users",
  // Which namespaces each account has ever created a project under (migration
  // 046). Small, but it is the record that fixes a username; a restore without
  // it would let an account rename over a namespace its projects still use.
  "namespace_claims",
  // After `users`: the list is FK-ordered and api_tokens.user_id references it.
  // Included rather than excluded (unlike `magic_links`) because a restore that
  // silently invalidated every API credential is a worse failure than holding
  // token hashes a backup already carries on `users.token_hash`.
  "api_tokens",
  // Passkeys and recovery-code hashes (migration 056, #256). Backed up for the
  // same reason as api_tokens: a restore that silently dropped them would turn
  // off every account's second factor with no signal to anyone. Both hold no
  // plaintext secret: a public key, and per-user hashes of ~59-bit recovery
  // codes (HMAC-keyed when RECOVERY_CODE_PEPPER is set, a secret that is NOT
  // in any backup). Without the pepper a stolen backup still allows an offline
  // guess per user, which is why codes are single-use and regenerable.
  "webauthn_credentials",
  "recovery_codes",
  // MCP OAuth (#349), FK-ordered: `oauth_clients` has no parent, and
  // `oauth_tokens` references both it and `users`. Included for the same reason
  // as `api_tokens` — these are live credentials held by editors the user has
  // connected, and a restore that silently disconnected all of them (with no
  // way to tell the user which) is worse than holding their hashes.
  "oauth_clients",
  "oauth_tokens",
  "orgs",
  "agents",
  "teams",
  "org_members",
  "team_members",
  // SSO/SCIM (migration 049): identities references users; scim_members
  // references org_sso_connections, which references orgs — so this order.
  "identities",
  "org_sso_connections",
  "scim_members",
  "sessions",
  "import_jobs",
  "changes",
  "eval_runs",
  // Check runs (migration 074, #414). The merge gate reads these for
  // `merge.requiredChecks`; a restore without them would not open any gate —
  // a missing required check blocks — but would lose every change's CI record
  // and force a re-run of each. `secret_ref` is a secret's NAME, not a key.
  "checks",
  // AI reviews running after the fast gates (migration 098, SI-33). Backed up
  // with `eval_runs` because an advisory job is what fills in its pending row:
  // without it a restored placeholder would read as in progress forever. A
  // restored open job is past its deadline by then, and the sweep fails it.
  "reviewer_jobs",
  "provenance",
  "change_comments",
  "change_reviews",
  // Change email settings and which emails went out (migration 118, SI-354).
  // A restore without the sent rows would email the same revision again.
  "change_notification_prefs",
  "change_notification_sent",
  // The hourly limit on change emails (migration 119, SI-362). Small, and a
  // restore without it could send a second email inside the hour.
  "change_notification_hourly",
  "webhooks",
  "webhook_deliveries",
  "import_metrics",
  "failed_imports",
  "cost_records",
  // The owner-scoped usage aggregate (migration 054). Backed up rather than
  // excluded, and NOT recoverable from `cost_records` above: the project
  // cascade hard-deletes cost rows while this table survives, so replaying the
  // ledger after a restore would rebuild only the usage of projects that still
  // exist and hand everybody else their month back. Declares no foreign keys,
  // so its position here is only to sit beside the ledger it derives from.
  "usage_periods",
  // The operator's AI review spend against its dollar budgets (migration 088).
  // Backed up for the same reason as `usage_periods`: a restore that lost it
  // would hand the instance its month's review budget back.
  "review_spend",
  // The agent reviewer's runs (migration 101, SI-105). What a revision's
  // review found and cost; without it a restored instance would review every
  // promoted revision again and pay for it twice.
  "agent_reviews",
  "events",
  "sync_history",
  "issues",
  // Issue discussion + labels (migration 036) reference issues.id, so they
  // restore after their parent table.
  "issue_comments",
  "issue_labels",
  // GitHub issue import (migration 071). The maps are what make a re-run update
  // rather than duplicate, so a restore without them would turn the next import
  // into a second copy of every issue.
  "github_issue_imports",
  "github_issue_map",
  "github_issue_comment_map",
  "audit_log",
  "deletion_jobs",
  "commit_metrics",
  // Post-merge deployments (migration 047). `project_secrets` holds the
  // encrypted provider credentials and is the only copy that exists — the
  // plaintext was never stored and no route can read one back, so a restore
  // without it means every deploying project is silently broken until each
  // token is re-pasted by hand. Both declare no foreign keys, so order is free.
  //
  // RESTORE DEPENDENCY: these rows are ciphertext only. They are decryptable
  // *solely* by the `DEPLOY_SECRET_KEY` in force when they were written — that
  // key is a Wrangler secret and is NOT in any backup. Restoring these rows
  // into an instance with a different (or missing) key yields rows that look
  // present in the UI but fail every deploy with "Could not decrypt project
  // secret…". Preserve `DEPLOY_SECRET_KEY` alongside the backups, or plan on
  // every project re-entering its secrets after the restore. See
  // `docs/runbooks/backup-restore.md`.
  "project_secrets",
  "deployments",
  // GitHub App installations and their Stratum owner links (migration 059).
  // Not reconstructible: GitHub sends `installation.created` once, and a link
  // can only be made to an installation that is recorded here, so a restore
  // without this table leaves every installation unlinkable short of
  // reinstalling the app — and drops the links projects are pushing through.
  // No foreign keys, so order is free.
  "github_app_installations",
  // Which project is the canonical target of each GitHub repo (migration
  // 060). Re-derivable by re-claiming, but which project wins a repo after a
  // restore should not depend on the order events happen to arrive in.
  "github_repo_links",
  // Push mirror configuration and status (migration 075). The configuration is
  // an admin's decision about where a project is published; a restore that
  // dropped it would silently stop every mirror. A row restored mid-`pushing`
  // heals by itself: its lease has expired by the time anything reads it.
  "push_mirrors",
  // Pull requests brought in from a mirror (migration 080). The link from a
  // change to its pull request, who imported it, and who confirmed the
  // contributor agreement — the last of which is a record a project may be
  // asked to produce, and cannot be rebuilt from GitHub.
  "external_pull_requests",
  // Who may sign up while sign-up is invite-only (migration 106, SI-172). An
  // admin's decisions; a restore that dropped them would lock out everyone
  // invited and not yet signed up. No foreign keys, so order is free.
  "signup_invites",
  // Org admins' invites to teammates (migration 111, SI-239): as above, a
  // restore that dropped them would shut out everyone invited and not yet
  // signed up. No foreign keys, so order is free.
  "org_invites",
  // Merge freezes (migration 114, SI-293). An admin's decision to hold a
  // project still; a restore, which is itself the kind of work a freeze is set
  // for, must not quietly reopen merges. No foreign keys, so order is free.
  "project_merge_freezes",
  // GitHub checks branches (migration 115, SI-301). Which commit was pushed for
  // each change, and which pull request to close once it merges. No foreign
  // keys, so order is free.
  "github_check_branches",
];

/**
 * D1 tables intentionally NOT backed up, with the reason each is safe to omit.
 * Every table created by a migration must be in `BACKUP_TABLES` or here —
 * `tests/backup-coverage.test.ts` enforces that so a new table holding real
 * user data can't be silently dropped from every backup.
 */
export const BACKUP_EXCLUDED_TABLES: readonly string[] = [
  // Ephemeral, single-use, short-TTL login tokens (stored hashed). They expire
  // in minutes, so a backup would only ever hold dead rows — nothing to restore.
  "magic_links",
  // A project's sync claim (migration 120, SI-377). It lives at most 30 minutes
  // and says a sync is running now; a restored one would hold up the project's
  // next sync for a sync that is not running.
  "sync_claims",
  // The audit retention purge's cutoff (migration 109, SI-180). It is set and
  // cleared inside one batch, so a backup only ever sees it empty.
  "audit_log_purge",
  // Same story for OIDC login state (migration 049): single-use, 10-minute-TTL
  // rows consumed at callback time; a backup would only ever hold dead rows.
  "oidc_login_states",
  // The backup orchestrator's own per-repo rotation cursor. It describes backup
  // progress, not user data; restoring it into a fresh DB would be meaningless.
  "backup_state",
  // In-flight OAuth authorization codes (#349): single-use and 60 seconds long.
  // Every row in a backup is already dead by the time it is written, and a
  // restored one could not be redeemed even if it weren't. Same reasoning as
  // `magic_links` above.
  "oauth_auth_codes",
  // Agent-initiated signups (migration 058): a pending request lives 30 minutes
  // and holds no credential, only the hash of the agent's poll secret. The
  // account it creates is a normal `users` row, backed up as such.
  "agent_signups",
  // The CSRF state of an installation-link round trip to GitHub, and the
  // display-only list of what GitHub last said a session could link (migration
  // 082). Both live ten minutes; a restored row is expired, and a restored
  // state names a session hash no restored cookie would be trusted with.
  "github_app_link_states",
  "github_app_access_snapshots",
  // People's stored GitHub authorizations (migration 086). Left out on two
  // counts. A backup is copied and kept in more places than the database is,
  // and these are credentials for people's GitHub accounts, encrypted or not.
  // And a restored row would not work: the access token lasts eight hours and
  // each refresh replaces the refresh token, so a backup holds a pair GitHub
  // has since retired. After a restore people connect again from Settings.
  "github_user_connections",
  // The files each change's evaluated diff touches (migration 097, SI-59).
  // Derived from the diff: the change's next evaluation writes it again.
  "change_paths",
  // How long each evaluation run waited on the queue (migration 103, SI-122).
  // Operational telemetry kept 14 days; nothing to restore.
  "evaluation_queue_waits",
  // Parts of large diffs and bundles on their way into a commit (migration
  // 104, SI-138). They live an hour; a restored part would only expire.
  "commit_upload_parts",
  // Marks of workspaces being deleted (migration 105, SI-147). Each counts for
  // 15 minutes while a delete runs; a restored mark would already have lapsed.
  "workspace_deletions",
];

const PAGE_SIZE = 500;
const ROWID = "__rowid";

type Row = Record<string, unknown>;

/** A serialized value in NDJSON must round-trip; reject anything that wouldn't. */
function assertSerializable(table: string, row: Row): void {
  for (const [col, value] of Object.entries(row)) {
    if (value === null) continue;
    const t = typeof value;
    if (t !== "string" && t !== "number" && t !== "boolean") {
      // Catches BLOB/ArrayBuffer columns added to an allow-listed table later —
      // fail loudly rather than silently serialize them to `{}`.
      throw new AppError(
        `Column ${table}.${col} has a non-JSON-serializable type; backup cannot represent it`,
        "BACKUP_ERROR",
        500,
      );
    }
  }
}

export interface TableDump {
  ndjson: Uint8Array;
  rowCount: number;
  columns: string[];
}

/**
 * Export a table to NDJSON (one JSON object per line), reading in keyset-paginated
 * pages by rowid so a single query never trips D1's result-size cap. The first
 * line of the returned blob is a header: `{"__table":name,"__columns":[...]}`.
 */
export async function exportTable(
  db: D1Database,
  table: string,
  logger: Logger,
): Promise<Result<TableDump, AppError>> {
  try {
    const lines: string[] = [];
    let columns: string[] = [];
    let lastRowid = 0;
    let rowCount = 0;

    while (true) {
      const page = await db
        .prepare(`SELECT rowid AS ${ROWID}, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`)
        .bind(lastRowid, PAGE_SIZE)
        .all<Row>();
      const rows = page.results ?? [];
      if (rows.length === 0) break;

      for (const row of rows) {
        lastRowid = row[ROWID] as number;
        const { [ROWID]: _omit, ...data } = row;
        if (columns.length === 0) columns = Object.keys(data);
        assertSerializable(table, data);
        lines.push(JSON.stringify(data));
        rowCount++;
      }
      if (rows.length < PAGE_SIZE) break;
    }

    const header = JSON.stringify({ __table: table, __columns: columns });
    const ndjson = new TextEncoder().encode([header, ...lines].join("\n"));
    logger.debug("Exported table", { table, rowCount });
    return ok({ ndjson, rowCount, columns });
  } catch (error) {
    if (error instanceof AppError) return err(error);
    logger.error("Failed to export table", error instanceof Error ? error : undefined, { table });
    return err(new AppError(`Failed to export table ${table}`, "DATABASE_ERROR", 500));
  }
}

/**
 * Parse + validate a table dump WITHOUT writing anything — the dry-run half of
 * `restoreTable`. Confirms the blob decodes to text, the header names the
 * expected table, and every row line is valid JSON, returning the row count so a
 * caller can cross-check it against the manifest (catches silent truncation).
 * A decrypt/decode failure surfaces upstream in `getBlob`; this sees plaintext.
 */
export function verifyTableDump(
  table: string,
  ndjson: Uint8Array,
): Result<{ table: string; rowCount: number; columns: string[] }, AppError> {
  try {
    const text = new TextDecoder().decode(ndjson).trim();
    if (text === "") return ok({ table, rowCount: 0, columns: [] });
    const [headerLine, ...rowLines] = text.split("\n");
    const header = JSON.parse(headerLine ?? "{}") as { __table?: string; __columns?: string[] };
    if (header.__table !== table) {
      return err(
        new AppError(
          `Dump table mismatch: expected ${table}, got ${header.__table}`,
          "BACKUP_ERROR",
          500,
        ),
      );
    }
    let rowCount = 0;
    for (const line of rowLines) {
      if (line.length === 0) continue;
      JSON.parse(line); // throws on a corrupt/truncated row line
      rowCount++;
    }
    return ok({ table, rowCount, columns: header.__columns ?? [] });
  } catch (error) {
    if (error instanceof AppError) return err(error);
    return err(new AppError(`Failed to verify dump for ${table}`, "BACKUP_ERROR", 500));
  }
}

const MAX_D1_BINDS = 100;

/**
 * Restore a table from its NDJSON dump into a FRESH table (plain INSERT; the
 * caller restores tables in BACKUP_TABLES order so parents land first). Verifies
 * the dump's column set matches the header before inserting.
 */
export async function restoreTable(
  db: D1Database,
  table: string,
  ndjson: Uint8Array,
  logger: Logger,
): Promise<Result<{ inserted: number }, AppError>> {
  try {
    const text = new TextDecoder().decode(ndjson).trim();
    if (text === "") return ok({ inserted: 0 });
    const [headerLine, ...rowLines] = text.split("\n");
    const header = JSON.parse(headerLine ?? "{}") as { __table?: string; __columns?: string[] };
    if (header.__table !== table) {
      return err(
        new AppError(
          `Dump table mismatch: expected ${table}, got ${header.__table}`,
          "BACKUP_ERROR",
          500,
        ),
      );
    }
    const columns = header.__columns ?? [];
    if (columns.length === 0 || rowLines.length === 0) return ok({ inserted: 0 });

    const rowsPerStatement = Math.max(1, Math.floor(MAX_D1_BINDS / columns.length));
    const colList = columns.join(", ");
    let inserted = 0;

    for (let i = 0; i < rowLines.length; i += rowsPerStatement) {
      const chunk = rowLines.slice(i, i + rowsPerStatement).filter((l) => l.length > 0);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => `(${columns.map(() => "?").join(", ")})`).join(", ");
      const binds: unknown[] = [];
      for (const line of chunk) {
        const row = JSON.parse(line) as Row;
        for (const col of columns) binds.push(row[col] ?? null);
      }
      await db
        .prepare(`INSERT INTO ${table} (${colList}) VALUES ${placeholders}`)
        .bind(...binds)
        .run();
      inserted += chunk.length;
    }
    logger.debug("Restored table", { table, inserted });
    return ok({ inserted });
  } catch (error) {
    if (error instanceof AppError) return err(error);
    logger.error("Failed to restore table", error instanceof Error ? error : undefined, { table });
    return err(new AppError(`Failed to restore table ${table}`, "DATABASE_ERROR", 500));
  }
}
