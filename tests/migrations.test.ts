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

  it("produces the load-bearing schema", () => {
    const db = applyAllMigrations();
    const tables = tableNames(db);
    db.close();
    for (const table of EXPECTED_CORE_TABLES) {
      expect(tables, `${table} must exist after all migrations`).toContain(table);
    }
  });
});
