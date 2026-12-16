/// <reference types="vite/client" />
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

/**
 * Migration safety net. D1 migrations are forward-only and are applied straight
 * against staging/production at deploy time, so a syntax error, bad ordering, or
 * schema drift is otherwise caught only in prod. These tests apply every
 * migration from an empty database to a real SQLite engine (node:sqlite) — the
 * engine family D1 is built on. This proves the SQL is well-formed SQLite and
 * the schema is coherent; it approximates but does not perfectly replicate D1's
 * exact dialect.
 *
 * SQL is loaded via Vite's raw glob (not node:fs) so the test type-checks under
 * the Workers tsconfig; node:sqlite is typed by @types/node,
 * which the toolchain installs (miniflare depends on @types/ws, which depends on it).
 */
const migrationModules = import.meta.glob("../migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

// Basename → SQL, sorted byte-wise by filename to mirror wrangler/D1's apply
// order (a scalar filename sort, not locale collation).
const migrations = Object.entries(migrationModules)
  .map(([path, sql]) => [path.split("/").pop() ?? path, sql] as const)
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

// Load-bearing tables that must exist after a full migration run. A missing one
// means the schema is broken (a missing `events` outbox was the #118 incident).
const EXPECTED_CORE_TABLES = [
  "users",
  "sessions",
  "changes",
  "events",
  "issues",
  "orgs",
  "teams",
  "webhooks",
  "audit_log",
  "identities",
  "org_sso_connections",
  "scim_members",
  "oidc_login_states",
  "webauthn_credentials",
  "recovery_codes",
];

// 024 was duplicated historically and is already applied to production under
// both names, so it cannot be renamed. We freeze the exact pair (not just the
// number) so a THIRD file reusing 024 — or any other collision — still fails.
const FROZEN_DUPLICATES: [string, string[]][] = [
  ["024", ["024_backup_state.sql", "024_change_workspace_head_sha.sql"]],
];

// Numbers that were never used, or were abandoned before anything shipped them.
// Frozen like the 024 pair: a new gap (taking 105 while 101 is free) fails, and
// so does a file that fills one of these. A backfilled low number is the worse
// case: production applies it after every migration it already has, while a
// fresh database applies it in filename order, so the two schemas are built in
// different orders (SI-134).
const FROZEN_GAPS = ["006", "061", "062", "064", "066", "073", "076", "078", "079"];

const NEXT_NUMBER_FIX =
  "Rebuild on fresh main and number the migration one past the newest file in migrations/.";

function applyAllMigrations(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const [, sql] of migrations) db.exec(sql);
  return db;
}

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
    name: string;
  }[];
  return new Set(rows.map((r) => r.name));
}

describe("migrations", () => {
  it("has migration files to check", () => {
    expect(migrations.length).toBeGreaterThan(0);
  });

  it("all filenames follow the NNN_name.sql convention", () => {
    for (const [name] of migrations) {
      expect(name, `${name} must match NNN_name.sql`).toMatch(/^\d{3}_[a-z0-9_]+\.sql$/);
    }
  });

  it("does not reuse a migration number (only the exact frozen 024 pair)", () => {
    const byNumber = new Map<string, string[]>();
    for (const [name] of migrations) {
      const num = name.slice(0, 3);
      byNumber.set(num, [...(byNumber.get(num) ?? []), name].sort());
    }
    const duplicated = [...byNumber]
      .filter(([, names]) => names.length > 1)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    // Asserting the exact filename pair (not just "024") means a third file
    // reusing the 024 slot fails, and any new collision fails too. Two open
    // changes can each pass this alone and collide once both land, as two
    // changes did with 099 (SI-134); the message says how to fix the second.
    expect(duplicated, `migration numbers must be unique. ${NEXT_NUMBER_FIX}`).toEqual(
      FROZEN_DUPLICATES,
    );
  });

  it("numbers migrations without new gaps or backfilled old ones", () => {
    const numbers = [...new Set(migrations.map(([name]) => Number(name.slice(0, 3))))];
    const newest = Math.max(...numbers);
    const used = new Set(numbers);
    const gaps: string[] = [];
    for (let n = 1; n < newest; n++) {
      if (!used.has(n)) gaps.push(String(n).padStart(3, "0"));
    }
    // The gap scan starts at 001, so 000 needs its own check: it would run
    // first on a fresh database but last on one already migrated.
    expect(
      Math.min(...numbers),
      `migrations/ starts at 001; a 000 file would run first only on a fresh database. ${NEXT_NUMBER_FIX}`,
    ).toBe(1);
    const filled = FROZEN_GAPS.filter((gap) => used.has(Number(gap)));
    expect(
      filled,
      `migrations/ reuses a retired number (${filled.join(", ")}). ${NEXT_NUMBER_FIX}`,
    ).toEqual([]);
    const newGaps = gaps.filter((gap) => !FROZEN_GAPS.includes(gap));
    expect(
      newGaps,
      `migrations/ skips ${newGaps.join(", ")}, so the newest migration is not one past the one before. ${NEXT_NUMBER_FIX}`,
    ).toEqual([]);
  });

  it("applies cleanly from an empty database, in order", () => {
    expect(() => {
      const db = applyAllMigrations();
      db.close();
    }).not.toThrow();
  });

  it("stamps a change already flagged for a request when it adds changes_requested_at (SI-112)", () => {
    const db = new DatabaseSync(":memory:");
    const target = "096_changes_requested_at.sql";
    for (const [name, sql] of migrations) if (name < target) db.exec(sql);
    const insert = db.prepare(
      "INSERT INTO changes (id, project, workspace, status, created_at, changes_requested_during_eval) VALUES (?, 'p', 'ws', 'needs_changes', '2026-01-01T00:00:00.000Z', ?)",
    );
    insert.run("chg_flagged", 1);
    insert.run("chg_clear", 0);

    db.exec(migrations.find(([name]) => name === target)?.[1] ?? "");

    const stamp = (id: string) =>
      (
        db.prepare("SELECT changes_requested_at AS at FROM changes WHERE id = ?").get(id) as {
          at: string | null;
        }
      ).at;
    expect(stamp("chg_flagged")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(stamp("chg_clear")).toBeNull();
    db.close();
  });

  it("rebuilds org_invites for GitHub invites without losing a row (SI-250)", () => {
    const db = new DatabaseSync(":memory:");
    const target = "112_org_invites_github.sql";
    for (const [name, sql] of migrations) if (name < target) db.exec(sql);
    const insert = db.prepare(
      `INSERT INTO org_invites (id, org_id, email, role, invited_by, created_at, expires_at,
         accepted_at, accepted_user_id, withdrawn_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const rows: Array<Array<string | null>> = [
      // Open, accepted, withdrawn and expired, across two orgs.
      [
        "oinv_a",
        "org_1",
        "a@example.com",
        "member",
        "usr_1",
        "2026-12-01T00:00:00.000Z",
        "2026-12-15T00:00:00.000Z",
        null,
        null,
        null,
      ],
      [
        "oinv_b",
        "org_1",
        "b@example.com",
        "admin",
        "usr_1",
        "2026-12-02T00:00:00.000Z",
        "2026-12-16T00:00:00.000Z",
        "2026-12-03T00:00:00.000Z",
        "usr_2",
        null,
      ],
      [
        "oinv_c",
        "org_2",
        "a@example.com",
        "member",
        "usr_3",
        "2026-12-04T00:00:00.000Z",
        "2026-12-18T00:00:00.000Z",
        null,
        null,
        "2026-12-05T00:00:00.000Z",
      ],
      [
        "oinv_d",
        "org_2",
        "d@example.com",
        "member",
        "usr_3",
        "2026-11-01T00:00:00.000Z",
        "2026-11-15T00:00:00.000Z",
        null,
        null,
        null,
      ],
    ];
    for (const row of rows) insert.run(...row);
    const all = () =>
      db
        .prepare(
          `SELECT id, org_id, email, role, invited_by, created_at, expires_at, accepted_at,
             accepted_user_id, withdrawn_at FROM org_invites ORDER BY id`,
        )
        .all();
    const before = all();
    const count = () =>
      (db.prepare("SELECT COUNT(*) AS n FROM org_invites").get() as { n: number }).n;
    expect(count()).toBe(rows.length);

    db.exec(migrations.find(([name]) => name === target)?.[1] ?? "");

    expect(count()).toBe(rows.length);
    expect(all()).toEqual(before);
    const indexes = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'org_invites'")
        .all() as Array<{ name: string }>
    )
      .map((row) => row.name)
      .filter((name) => !name.startsWith("sqlite_"))
      .sort();
    expect(indexes).toEqual([
      "idx_org_invites_email",
      "idx_org_invites_github",
      "idx_org_invites_org",
      "idx_org_invites_unused",
      "idx_org_invites_unused_github",
    ]);
    expect(tableNames(db)).not.toContain("org_invites_new");

    // What the code deployed before it still writes: an email invite.
    insert.run(
      "oinv_e",
      "org_1",
      "e@example.com",
      "member",
      "usr_1",
      "2026-12-06T00:00:00.000Z",
      "2026-12-20T00:00:00.000Z",
      null,
      null,
      null,
    );
    // A GitHub invite, and the rules on one.
    const github = db.prepare(
      `INSERT INTO org_invites (id, org_id, email, github_id, github_login, role, invited_by,
         created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'member', 'usr_1',
         '2026-12-06T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
    );
    github.run("oinv_f", "org_1", null, "583231", "octocat");
    expect(() => github.run("oinv_g", "org_1", null, "583231", "octocat")).toThrow(/UNIQUE/);
    expect(() => github.run("oinv_h", "org_2", null, null, null)).toThrow(/CHECK/);
    expect(() => github.run("oinv_i", "org_2", "x@example.com", "1", "x")).toThrow(/CHECK/);
    github.run("oinv_j", "org_2", null, "583231", "octocat");
    expect(count()).toBe(rows.length + 3);
    db.close();
  });

  it("adds the terms columns to users without touching a row (SI-262)", () => {
    const db = new DatabaseSync(":memory:");
    const target = "113_users_terms_acceptance.sql";
    for (const [name, sql] of migrations) if (name < target) db.exec(sql);
    const insert = db.prepare(
      `INSERT INTO users (id, email, username, token_hash, created_at, telemetry_opt_out,
         display_name, deleting_at, disabled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const rows: Array<Array<string | number | null>> = [
      // Plain, opted out with a display name, deleting, and disabled.
      ["usr_a", "a@example.com", "alice", "hash_a", "2026-01-01 00:00:00", 0, null, null, null],
      ["usr_b", "b@example.com", "bob", "hash_b", "2026-02-01 00:00:00", 1, "Bob B", null, null],
      [
        "usr_c",
        "c@example.com",
        "carol",
        "hash_c",
        "2026-03-01 00:00:00",
        0,
        null,
        "2026-12-01T00:00:00.000Z",
        null,
      ],
      [
        "usr_d",
        "d@example.com",
        "dave",
        "hash_d",
        "2026-04-01 00:00:00",
        0,
        null,
        null,
        "2026-12-02T00:00:00.000Z",
      ],
    ];
    for (const row of rows) insert.run(...row);
    const all = () => db.prepare("SELECT * FROM users ORDER BY id").all();
    const count = () => (db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
    const before = all();
    expect(count()).toBe(rows.length);

    db.exec(migrations.find(([name]) => name === target)?.[1] ?? "");

    expect(count()).toBe(rows.length);
    const after = all() as Array<Record<string, unknown>>;
    // Every existing column keeps its value; the two new ones are NULL.
    expect(after.map(({ terms_version, terms_accepted_at, ...rest }) => rest)).toEqual(before);
    for (const row of after) {
      expect(row.terms_version).toBeNull();
      expect(row.terms_accepted_at).toBeNull();
    }
    const columns = (
      db.prepare("PRAGMA table_info(users)").all() as Array<{
        name: string;
        notnull: number;
        dflt_value: unknown;
      }>
    ).filter((column) => column.name.startsWith("terms_"));
    expect(columns).toEqual([
      expect.objectContaining({ name: "terms_version", notnull: 0, dflt_value: null }),
      expect.objectContaining({ name: "terms_accepted_at", notnull: 0, dflt_value: null }),
    ]);

    // What the code deployed before it still writes: an INSERT without them.
    db.prepare(
      "INSERT INTO users (id, email, username, token_hash, telemetry_opt_out) VALUES (?, ?, ?, ?, ?)",
    ).run("usr_e", "e@example.com", "erin", "hash_e", 0);
    expect(
      db.prepare("SELECT terms_version, terms_accepted_at FROM users WHERE id = 'usr_e'").get(),
    ).toEqual({ terms_version: null, terms_accepted_at: null });
    // And what this change writes.
    db.prepare(
      `INSERT INTO users (id, email, username, token_hash, telemetry_opt_out, terms_version,
         terms_accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("usr_f", "f@example.com", "frank", "hash_f", 0, "2026-12-01", "2026-12-16T00:00:00.000Z");
    expect(count()).toBe(rows.length + 2);
    db.close();
  });

  it("produces the load-bearing schema", () => {
    const db = applyAllMigrations();
    const tables = tableNames(db);
    db.close();
    for (const table of EXPECTED_CORE_TABLES) {
      expect(tables, `${table} must exist after all migrations`).toContain(table);
    }
  });
});
