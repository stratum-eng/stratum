/**
 * SI-180: an audit_log retention window (off unless AUDIT_LOG_RETENTION_DAYS
 * is set) and removal of IPs from an erased account's refused-address rows.
 * Runs against the real schema and triggers (node:sqlite applies every
 * migration), so what the database allows and refuses is exercised, not
 * asserted about a stub.
 */
import { describe, expect, it, vi } from "vitest";
import { recordAudit } from "../src/storage/audit";
import {
  AUDIT_PURGE_BATCH,
  auditRetentionDays,
  purgeExpiredAuditLog,
} from "../src/storage/audit-retention";
import {
  DELETED_USER_SENTINEL,
  deleteAccountCascade,
  scrubErasedUserIps,
} from "../src/storage/deletion";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeKvStub } from "./helpers/deletion-stubs";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();

function insertRow(raw: Raw, id: string, createdAt: string): void {
  raw
    .prepare(
      "INSERT INTO audit_log (id, action, actor_type, actor_id, subject, detail, created_at) VALUES (?, 'token.created', 'user', 'usr_a', 'x', '{}', ?)",
    )
    .run(id, createdAt);
}

function ids(raw: Raw): string[] {
  return (raw.prepare("SELECT id FROM audit_log ORDER BY id").all() as { id: string }[]).map(
    (row) => row.id,
  );
}

describe("auditRetentionDays", () => {
  it("is off when unset or blank", () => {
    expect(auditRetentionDays(undefined, logger)).toBeNull();
    expect(auditRetentionDays("  ", logger)).toBeNull();
  });

  it("accepts a whole number of days from 90 to 100 years", () => {
    expect(auditRetentionDays("90", logger)).toBe(90);
    expect(auditRetentionDays("36500", logger)).toBe(36_500);
    expect(auditRetentionDays(" 400 ", logger)).toBe(400);
  });

  it("turns retention off for a value below 90 or not a whole number", () => {
    for (const value of ["89", "0", "-400", "400.5", "1e3", "a year", "36501", "9".repeat(400)]) {
      expect(auditRetentionDays(value, logger)).toBeNull();
    }
  });
});

describe("purgeExpiredAuditLog", () => {
  it("deletes nothing when retention is off", async () => {
    const { db, raw } = makeSqliteD1();
    insertRow(raw, "old", daysAgo(1000));
    const result = await purgeExpiredAuditLog(db, undefined, logger);
    expect(result).toEqual({ success: true, data: { deleted: 0, days: null } });
    expect(ids(raw)).toEqual(["old"]);
  });

  it("deletes rows past the window and keeps the rest", async () => {
    const { db, raw } = makeSqliteD1();
    insertRow(raw, "a-old", daysAgo(500));
    insertRow(raw, "b-edge", daysAgo(399));
    insertRow(raw, "c-new", daysAgo(10));
    const result = await purgeExpiredAuditLog(db, "400", logger);
    expect(result.success && result.data.deleted).toBe(1);
    expect(ids(raw)).toEqual(["b-edge", "c-new"]);
    // The cutoff is cleared again, so nothing else can delete with it.
    expect(raw.prepare("SELECT purge_before FROM audit_log_purge").get()).toEqual({
      purge_before: null,
    });
  });

  it("deletes at most one batch a run", async () => {
    const { db, raw } = makeSqliteD1();
    const insert = raw.prepare(
      "INSERT INTO audit_log (id, action, actor_type, detail, created_at) VALUES (?, 'x', 'system', '{}', ?)",
    );
    raw.exec("BEGIN");
    for (let i = 0; i < AUDIT_PURGE_BATCH + 3; i++) insert.run(`r${i}`, daysAgo(800));
    raw.exec("COMMIT");
    const first = await purgeExpiredAuditLog(db, "400", logger);
    expect(first.success && first.data.deleted).toBe(AUDIT_PURGE_BATCH);
    const second = await purgeExpiredAuditLog(db, "400", logger);
    expect(second.success && second.data.deleted).toBe(3);
  });
});

describe("the delete trigger after migration 109", () => {
  it("refuses a delete with no cutoff set, however old the row", () => {
    const { raw } = makeSqliteD1();
    insertRow(raw, "old", daysAgo(1000));
    expect(() => raw.prepare("DELETE FROM audit_log WHERE id = 'old'").run()).toThrow(
      /append-only/,
    );
  });

  it("refuses a row inside the 90-day floor even with a later cutoff", () => {
    const { raw } = makeSqliteD1();
    insertRow(raw, "recent", daysAgo(30));
    insertRow(raw, "old", daysAgo(200));
    raw
      .prepare("INSERT INTO audit_log_purge (id, purge_before) VALUES (1, ?)")
      .run(new Date(Date.now() + DAY).toISOString().slice(0, 10));
    expect(() => raw.prepare("DELETE FROM audit_log WHERE id = 'recent'").run()).toThrow(
      /append-only/,
    );
    raw.prepare("DELETE FROM audit_log WHERE id = 'old'").run();
    expect(ids(raw)).toEqual(["recent"]);
  });

  it("refuses a row newer than the cutoff", () => {
    const { raw } = makeSqliteD1();
    insertRow(raw, "kept", daysAgo(300));
    raw
      .prepare("INSERT INTO audit_log_purge (id, purge_before) VALUES (1, ?)")
      .run(daysAgo(400).slice(0, 10));
    expect(() => raw.prepare("DELETE FROM audit_log WHERE id = 'kept'").run()).toThrow(
      /append-only/,
    );
  });
});

const GONE = "usr_gone";

function seedUser(raw: Raw, id: string, deleting = false): void {
  raw
    .prepare(
      "INSERT INTO users (id, email, username, token_hash, deleting_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(
      id,
      `${id}@example.com`,
      id.replace(/_/g, "-"),
      `hash_${id}`,
      deleting ? daysAgo(1) : null,
    );
}

async function denial(db: D1Database, actorType: "user" | "agent", actorId: string, ip: string) {
  await recordAudit(db, logger, {
    action: "org.ip_access_denied",
    actorType,
    actorId,
    subject: "org_a",
    orgId: "org_a",
    detail: { slug: "acme", ip, method: "GET", path: "/api/orgs/acme", sampledWindowSeconds: 600 },
  });
}

function details(raw: Raw, actorId: string): Record<string, unknown>[] {
  return (
    raw
      .prepare(
        "SELECT detail FROM audit_log WHERE action = 'org.ip_access_denied' AND actor_id = ?",
      )
      .all(actorId) as { detail: string }[]
  ).map((row) => JSON.parse(row.detail));
}

describe("IPs in refused-address rows on erasure", () => {
  it("removes the IP and path from the account's and its agents' rows only", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, GONE);
    seedUser(raw, "usr_other");
    raw
      .prepare(
        "INSERT INTO agents (id, name, owner_id, token_hash) VALUES ('agt_gone', 'bot', ?, 'h1')",
      )
      .run(GONE);
    await denial(db, "user", GONE, "203.0.113.7");
    await denial(db, "agent", "agt_gone", "203.0.113.8");
    await denial(db, "user", "usr_other", "198.51.100.1");

    const result = await scrubErasedUserIps(db, GONE, logger);
    expect(result).toEqual({ success: true, data: { scrubbed: 2 } });
    const expected = { slug: "acme", method: "GET", sampledWindowSeconds: 600 };
    expect(details(raw, GONE)).toEqual([expected]);
    expect(details(raw, "agt_gone")).toEqual([expected]);
    expect(details(raw, "usr_other")[0]?.ip).toBe("198.51.100.1");

    // A re-drive finds nothing left to do.
    expect(await scrubErasedUserIps(db, GONE, logger)).toEqual({
      success: true,
      data: { scrubbed: 0 },
    });
  });

  it("strips the IP and path from a refused request written after the account is marked", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, GONE, true);
    seedUser(raw, "usr_other");
    raw
      .prepare(
        "INSERT INTO agents (id, name, owner_id, token_hash) VALUES ('agt_gone', 'bot', ?, 'h1')",
      )
      .run(GONE);
    // A request that passed authentication just before the account was marked.
    await denial(db, "user", GONE, "203.0.113.7");
    await denial(db, "agent", "agt_gone", "203.0.113.8");
    await denial(db, "user", "usr_other", "198.51.100.1");
    const expected = { slug: "acme", method: "GET", sampledWindowSeconds: 600 };
    expect(details(raw, GONE)).toEqual([expected]);
    expect(details(raw, "agt_gone")).toEqual([expected]);
    expect(details(raw, "usr_other")[0]?.ip).toBe("198.51.100.1");
  });

  it("is refused by the trigger for an account that is not being erased", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_live");
    await denial(db, "user", "usr_live", "198.51.100.9");
    expect(() =>
      raw.prepare("UPDATE audit_log SET detail = json_remove(detail, '$.ip', '$.path')").run(),
    ).toThrow(/append-only/);
  });

  it("refuses any other edit of a deleting account's refused-address row", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, GONE, true);
    await denial(db, "user", GONE, "203.0.113.7");
    // Removing another key too, or rewriting the IP instead of removing it.
    expect(() =>
      raw
        .prepare("UPDATE audit_log SET detail = json_remove(detail, '$.ip', '$.path', '$.method')")
        .run(),
    ).toThrow(/append-only/);
    expect(() =>
      raw.prepare("UPDATE audit_log SET detail = json_set(detail, '$.ip', '10.0.0.1')").run(),
    ).toThrow(/append-only/);
    // The same edit on another action is refused.
    await recordAudit(db, logger, {
      action: "token.created",
      actorType: "user",
      actorId: GONE,
      detail: { ip: "203.0.113.7" },
    });
    expect(() =>
      raw
        .prepare(
          "UPDATE audit_log SET detail = json_remove(detail, '$.ip', '$.path') WHERE action = 'token.created'",
        )
        .run(),
    ).toThrow(/append-only/);
  });

  it("stops the deletion before anything else when the scrub fails, keeping the agents", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, GONE);
    raw
      .prepare(
        "INSERT INTO agents (id, name, owner_id, token_hash) VALUES ('agt_gone', 'bot', ?, 'h1')",
      )
      .run(GONE);
    await denial(db, "agent", "agt_gone", "203.0.113.8");
    // The scrub's UPDATE fails, as on any database error.
    const failing = {
      ...db,
      prepare: (sql: string) => {
        if (sql.includes("json_remove")) throw new Error("D1 unavailable");
        return db.prepare(sql);
      },
    } as D1Database;
    const env = {
      DB: failing,
      STATE: makeKvStub(50).kv,
      ARTIFACTS: { delete: async () => true } as unknown as Env["ARTIFACTS"],
    } as Env;
    const result = await deleteAccountCascade(env, GONE, logger);
    expect(result.success && result.data.residuals).toEqual([
      expect.stringMatching(/^account:audit-ips:/),
      "account:user-row-retained-pending-residuals",
    ]);
    expect(raw.prepare("SELECT id FROM agents").all()).toEqual([{ id: "agt_gone" }]);
    expect(raw.prepare("SELECT id FROM users WHERE id = ?").get(GONE)).toEqual({ id: GONE });
    const row = raw
      .prepare("SELECT actor_id FROM audit_log WHERE action = 'org.ip_access_denied'")
      .get() as { actor_id: string };
    expect(row.actor_id).toBe("agt_gone");
  });

  it("runs as part of account deletion, before the actor is anonymized", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, GONE);
    await denial(db, "user", GONE, "203.0.113.7");
    const env = {
      DB: db,
      STATE: makeKvStub(50).kv,
      ARTIFACTS: { delete: async () => true } as unknown as Env["ARTIFACTS"],
    } as Env;
    const result = await deleteAccountCascade(env, GONE, logger);
    expect(result.success && result.data.residuals).toEqual([]);
    const row = raw
      .prepare("SELECT actor_id, detail FROM audit_log WHERE action = 'org.ip_access_denied'")
      .get() as { actor_id: string; detail: string };
    expect(row.actor_id).toBe(DELETED_USER_SENTINEL);
    expect(JSON.parse(row.detail)).toEqual({
      slug: "acme",
      method: "GET",
      sampledWindowSeconds: 600,
    });
  });
});
