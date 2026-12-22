import { describe, expect, it, vi } from "vitest";
import { breakGlassSessionKey } from "../src/storage/org-sso-required";
import { createOrg } from "../src/storage/orgs";
import {
  createSession,
  deleteAllUserSessions,
  deleteSession,
  deleteSessionByStoredId,
  getSession,
  getUserSessions,
  markSessionSecondFactor,
  refreshSession,
  sessionCreatedAtMs,
} from "../src/storage/sessions";
import { hashToken } from "../src/utils/crypto";
import { NotFoundError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const log = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => log),
} as unknown as Logger;

/** In-memory sessions table keyed by the stored `id` (which should be a hash). */
function makeSessionsD1(): {
  db: D1Database;
  rows: Map<string, { user_id: string; expires_at: string }>;
} {
  const rows = new Map<string, { user_id: string; expires_at: string }>();
  function stmt(sql: string, binds: unknown[] = []) {
    return {
      bind: (...args: unknown[]) => stmt(sql, args),
      run: async () => {
        if (/^INSERT INTO sessions/i.test(sql)) {
          rows.set(binds[0] as string, {
            user_id: binds[1] as string,
            expires_at: binds[2] as string,
          });
        }
        return { success: true, meta: { changes: 1 } };
      },
      first: async <T>() => {
        const m = sql.match(/WHERE (?:s\.)?id = \?/i);
        if (m) {
          const r = rows.get(binds[0] as string);
          return r ? ({ id: binds[0], user_id: r.user_id, expires_at: r.expires_at } as T) : null;
        }
        return null;
      },
      all: async <T>() => ({ results: [] as T[], success: true, meta: {} }),
    };
  }
  return { db: { prepare: (sql: string) => stmt(sql) } as unknown as D1Database, rows };
}

describe("session hashing at rest", () => {
  it("stores the hash of the id (not the raw id) and resolves by the raw cookie", async () => {
    const { db, rows } = makeSessionsD1();
    const created = await createSession(db, "user_1", log);
    expect(created.success).toBe(true);
    if (!created.success) return;

    const rawId = created.data.id;
    // The stored key is the hash, never the raw id that goes in the cookie.
    expect(rows.has(rawId)).toBe(false);
    expect(rows.has(await hashToken(rawId))).toBe(true);

    // getSession resolves the raw cookie id (hashes internally) and returns it.
    const got = await getSession(db, rawId, log);
    expect(got.success && got.data.userId).toBe("user_1");
    expect(got.success && got.data.id).toBe(rawId);

    // Migration behavior: a LEGACY row keyed by the raw plaintext id (as written
    // before hashing-at-rest) must no longer resolve — getSession hashes the
    // incoming id, so the plaintext-keyed row is unreachable.
    const legacyRawId = "sess_legacy_plaintext_0000000000";
    rows.set(legacyRawId, { user_id: "user_legacy", expires_at: "2099-01-01T00:00:00.000Z" });
    const legacyLookup = await getSession(db, legacyRawId, log);
    expect(legacyLookup.success).toBe(false);
  });
});

describe("Session Storage Functions", () => {
  // Note: These are unit tests for the storage functions
  // Integration tests would require a real D1 database

  describe("createSession", () => {
    it("should be defined", () => {
      expect(createSession).toBeDefined();
      expect(typeof createSession).toBe("function");
    });

    it("should accept rememberMe parameter", () => {
      // Verify function signature accepts rememberMe
      const fn = createSession;
      expect(fn.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe("refreshSession", () => {
    it("should be defined", () => {
      expect(refreshSession).toBeDefined();
      expect(typeof refreshSession).toBe("function");
    });

    it("takes the caller's user id, the rememberMe flag and the KV for break-glass", () => {
      const fn = refreshSession;
      expect(fn.length).toBe(6);
    });
  });

  describe("deleteAllUserSessions", () => {
    it("should be defined", () => {
      expect(deleteAllUserSessions).toBeDefined();
      expect(typeof deleteAllUserSessions).toBe("function");
    });
  });

  describe("getUserSessions", () => {
    it("should be defined", () => {
      expect(getUserSessions).toBeDefined();
      expect(typeof getUserSessions).toBe("function");
    });
  });

  describe("deleteSession", () => {
    it("should be defined", () => {
      expect(deleteSession).toBeDefined();
      expect(typeof deleteSession).toBe("function");
    });
  });
});

describe("Session Router", () => {
  it("should have session router defined", async () => {
    const { sessionRouter } = await import("../src/routes/sessions");
    expect(sessionRouter).toBeDefined();
  });

  it("should export session router", async () => {
    const { sessionRouter } = await import("../src/routes/sessions");
    expect(sessionRouter).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// SI-364: the storage layer against a real SQLite D1, plus its failure paths.
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A D1 whose every statement rejects with `error` once executed. `error` is a
 * plain string in some tests, to show a non-Error rejection is handled too.
 */
function brokenD1(error: unknown = new Error("D1 unavailable")): D1Database {
  const fail = async (): Promise<never> => {
    throw error;
  };
  const stmt = (): D1PreparedStatement =>
    ({ bind: () => stmt(), run: fail, first: fail, all: fail }) as unknown as D1PreparedStatement;
  return { prepare: () => stmt() } as unknown as D1Database;
}

/** A D1 that accepts every statement but reports no `meta` and no `results`. */
function sparseD1(): D1Database {
  const stmt = (): D1PreparedStatement =>
    ({
      bind: () => stmt(),
      run: async () => ({ success: true }),
      first: async () => null,
      all: async () => ({ success: true }),
    }) as unknown as D1PreparedStatement;
  return { prepare: () => stmt() } as unknown as D1Database;
}

/** A D1 that answers reads normally but rejects UPDATE statements. */
function updatesFail(db: D1Database, error: unknown = new Error("D1 unavailable")): D1Database {
  return {
    prepare: (sql: string) => {
      if (!/^UPDATE/.test(sql)) return db.prepare(sql);
      const fail = async (): Promise<never> => {
        throw error;
      };
      const stmt = (): D1PreparedStatement =>
        ({ bind: () => stmt(), run: fail }) as unknown as D1PreparedStatement;
      return stmt();
    },
  } as unknown as D1Database;
}

async function seededD1(): Promise<{
  db: D1Database;
  raw: ReturnType<typeof makeSqliteD1>["raw"];
}> {
  const { db, raw } = makeSqliteD1();
  for (const [id, username] of [
    ["usr_alice", "alice"],
    ["usr_bob", "bob"],
  ]) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(
        id as string,
        `${username}@test`,
        username as string,
        await hashToken(crypto.randomUUID()),
      );
  }
  return { db, raw };
}

async function mustCreate(
  db: D1Database,
  userId: string,
  rememberMe = true,
  factors: Parameters<typeof createSession>[4] = {},
): Promise<string> {
  const created = await createSession(db, userId, log, rememberMe, factors);
  if (!created.success) throw new Error("session setup");
  return created.data.id;
}

describe("sessionCreatedAtMs", () => {
  it("reads SQLite's datetime('now') format as UTC", () => {
    expect(sessionCreatedAtMs("2026-12-01 10:30:00")).toBe(Date.UTC(2026, 11, 1, 10, 30, 0));
  });

  it("reads an ISO timestamp", () => {
    expect(sessionCreatedAtMs("2026-12-01T10:30:00.000Z")).toBe(Date.UTC(2026, 11, 1, 10, 30, 0));
  });

  it("answers null for a missing or unreadable value", () => {
    expect(sessionCreatedAtMs(undefined)).toBeNull();
    expect(sessionCreatedAtMs("")).toBeNull();
    expect(sessionCreatedAtMs("not a date")).toBeNull();
  });
});

describe("createSession (SQLite)", () => {
  it("lasts 30 days with remember-me and one day without", async () => {
    const { db } = await seededD1();
    const long = await createSession(db, "usr_alice", log);
    const short = await createSession(db, "usr_alice", log, false);
    if (!long.success || !short.success) throw new Error("create failed");

    const longLeft = Date.parse(long.data.expiresAt) - Date.now();
    const shortLeft = Date.parse(short.data.expiresAt) - Date.now();
    expect(longLeft).toBeGreaterThan(29 * DAY_MS);
    expect(longLeft).toBeLessThanOrEqual(30 * DAY_MS);
    expect(shortLeft).toBeGreaterThan(DAY_MS - 60_000);
    expect(shortLeft).toBeLessThanOrEqual(DAY_MS);
    // Nothing about factors is claimed when none were passed.
    expect(long.data).not.toHaveProperty("secondFactor");
    expect(long.data).not.toHaveProperty("ssoOrgId");
  });

  it("records how the session was authenticated", async () => {
    const { db, raw } = await seededD1();
    const created = await createSession(db, "usr_alice", log, true, {
      secondFactor: "passkey",
      ssoOrgId: "org_sso",
    });
    if (!created.success) throw new Error("create failed");
    expect(created.data).toMatchObject({ secondFactor: "passkey", ssoOrgId: "org_sso" });

    const row = raw
      .prepare("SELECT second_factor, sso_org_id FROM sessions WHERE id = ?")
      .get(await hashToken(created.data.id));
    expect(row).toEqual({ second_factor: "passkey", sso_org_id: "org_sso" });
  });

  it.each([
    ["an Error", new Error("D1 unavailable")],
    ["a non-Error value", "D1 unavailable"],
  ])("returns a storage error when the insert rejects with %s", async (_label, error) => {
    const result = await createSession(brokenD1(error), "usr_alice", log);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
  });
});

describe("getSession (SQLite)", () => {
  it("returns the session with its factors and creation time", async () => {
    const { db } = await seededD1();
    const id = await mustCreate(db, "usr_alice", true, {
      secondFactor: "recovery_code",
      ssoOrgId: "org_sso",
    });
    const got = await getSession(db, id, log);
    if (!got.success) throw new Error("lookup failed");
    expect(got.data).toMatchObject({
      id,
      userId: "usr_alice",
      secondFactor: "recovery_code",
      ssoOrgId: "org_sso",
    });
    expect(sessionCreatedAtMs(got.data.createdAt)).not.toBeNull();
    expect(got.data).not.toHaveProperty("unmetSecondFactorOrgs");
  });

  it("reports orgs whose second-factor policy the session does not meet", async () => {
    const { db, raw } = await seededD1();
    const org = await createOrg(db, log, "usr_alice", "Acme", "acme");
    if (!org.success) throw new Error("org setup");
    raw.prepare("UPDATE orgs SET require_second_factor = 1 WHERE id = ?").run(org.data.id);

    const plain = await getSession(db, await mustCreate(db, "usr_alice"), log);
    const verified = await getSession(
      db,
      await mustCreate(db, "usr_alice", true, { secondFactor: "passkey" }),
      log,
    );
    if (!plain.success || !verified.success) throw new Error("lookup failed");
    expect(plain.data.unmetSecondFactorOrgs).toEqual([{ id: org.data.id, slug: "acme" }]);
    expect(verified.data).not.toHaveProperty("unmetSecondFactorOrgs");
  });

  it("reads an unknown stored factor as no factor", async () => {
    const { db, raw } = await seededD1();
    const id = await mustCreate(db, "usr_alice");
    raw.prepare("UPDATE sessions SET second_factor = 'sms' WHERE id = ?").run(await hashToken(id));
    const got = await getSession(db, id, log);
    if (!got.success) throw new Error("lookup failed");
    expect(got.data.secondFactor).toBeUndefined();
  });

  it("returns an expired session for the caller to judge", async () => {
    const { db, raw } = await seededD1();
    const id = await mustCreate(db, "usr_alice");
    const past = new Date(Date.now() - DAY_MS).toISOString();
    raw.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").run(past, await hashToken(id));
    const got = await getSession(db, id, log);
    expect(got.success && got.data.expiresAt).toBe(past);
  });

  it("answers not found for an unknown id and for a revoked session", async () => {
    const { db } = await seededD1();
    const unknown = await getSession(db, "sess_unknown", log);
    expect(unknown.success).toBe(false);
    if (!unknown.success) expect(unknown.error).toBeInstanceOf(NotFoundError);

    const id = await mustCreate(db, "usr_alice");
    expect((await deleteSession(db, id, "usr_alice", log)).success).toBe(true);
    const revoked = await getSession(db, id, log);
    expect(revoked.success).toBe(false);
    if (!revoked.success) expect(revoked.error).toBeInstanceOf(NotFoundError);
  });

  it.each([
    ["an Error", new Error("D1 unavailable")],
    ["a non-Error value", "D1 unavailable"],
  ])("fails closed when the read rejects with %s", async (_label, error) => {
    const got = await getSession(brokenD1(error), "sess_any", log);
    expect(got.success).toBe(false);
    if (!got.success) {
      expect(got.error).not.toBeInstanceOf(NotFoundError);
      expect(got.error.code).toBe("STORAGE_ERROR");
    }
  });
});

describe("deleteSession (SQLite)", () => {
  it("deletes the owner's session by its raw id", async () => {
    const { db, raw } = await seededD1();
    const id = await mustCreate(db, "usr_alice");
    expect(await deleteSession(db, id, "usr_alice", log)).toEqual({ success: true, data: true });
    expect(raw.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  it("does not delete a session that belongs to someone else", async () => {
    const { db, raw } = await seededD1();
    const id = await mustCreate(db, "usr_bob");
    expect(await deleteSession(db, id, "usr_alice", log)).toEqual({ success: true, data: false });
    expect(raw.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 });
  });

  it("reads a missing change count as nothing deleted", async () => {
    expect(await deleteSession(sparseD1(), "sess_any", "usr_alice", log)).toEqual({
      success: true,
      data: false,
    });
  });

  it.each([
    ["an Error", new Error("D1 unavailable")],
    ["a non-Error value", "D1 unavailable"],
  ])("returns a storage error when the delete rejects with %s", async (_label, error) => {
    const result = await deleteSession(brokenD1(error), "sess_any", "usr_alice", log);
    expect(result.success).toBe(false);
  });
});

describe("deleteSessionByStoredId (SQLite)", () => {
  it("deletes by the stored handle, not by the raw id", async () => {
    const { db } = await seededD1();
    const id = await mustCreate(db, "usr_alice");
    expect(await deleteSessionByStoredId(db, id, "usr_alice", log)).toEqual({
      success: true,
      data: false,
    });
    expect(await deleteSessionByStoredId(db, await hashToken(id), "usr_alice", log)).toEqual({
      success: true,
      data: true,
    });
    expect((await getSession(db, id, log)).success).toBe(false);
  });

  it("does not delete a session that belongs to someone else", async () => {
    const { db } = await seededD1();
    const id = await mustCreate(db, "usr_bob");
    expect(await deleteSessionByStoredId(db, await hashToken(id), "usr_alice", log)).toEqual({
      success: true,
      data: false,
    });
    expect((await getSession(db, id, log)).success).toBe(true);
  });

  it("reads a missing change count as nothing deleted", async () => {
    expect(await deleteSessionByStoredId(sparseD1(), "x", "usr_alice", log)).toEqual({
      success: true,
      data: false,
    });
  });

  it.each([
    ["an Error", new Error("D1 unavailable")],
    ["a non-Error value", "D1 unavailable"],
  ])("returns a storage error when the delete rejects with %s", async (_label, error) => {
    const result = await deleteSessionByStoredId(brokenD1(error), "x", "usr_alice", log);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
  });
});

describe("markSessionSecondFactor (SQLite)", () => {
  it("records the factor on an existing session", async () => {
    const { db } = await seededD1();
    const id = await mustCreate(db, "usr_alice");
    expect(await markSessionSecondFactor(db, id, "passkey", log)).toEqual({
      success: true,
      data: true,
    });
    const got = await getSession(db, id, log);
    expect(got.success && got.data.secondFactor).toBe("passkey");
  });

  it("answers false for an unknown session", async () => {
    const { db } = await seededD1();
    expect(await markSessionSecondFactor(db, "sess_unknown", "passkey", log)).toEqual({
      success: true,
      data: false,
    });
    expect(await markSessionSecondFactor(sparseD1(), "sess_unknown", "passkey", log)).toEqual({
      success: true,
      data: false,
    });
  });

  it.each([
    ["an Error", new Error("D1 unavailable")],
    ["a non-Error value", "D1 unavailable"],
  ])("returns a storage error when the update rejects with %s", async (_label, error) => {
    const result = await markSessionSecondFactor(brokenD1(error), "sess_any", "passkey", log);
    expect(result.success).toBe(false);
  });
});

describe("refreshSession (SQLite)", () => {
  it("extends a live session by 30 days, or one day without remember-me", async () => {
    const { db, raw } = await seededD1();
    const id = await mustCreate(db, "usr_alice", false);

    const long = await refreshSession(db, id, "usr_alice", true, log, makeFakeKV());
    if (!long.success) throw new Error("refresh failed");
    expect(long.data.id).toBe(id);
    expect(Date.parse(long.data.expiresAt) - Date.now()).toBeGreaterThan(29 * DAY_MS);
    const stored = raw
      .prepare("SELECT expires_at FROM sessions WHERE id = ?")
      .get(await hashToken(id)) as { expires_at: string };
    expect(stored.expires_at).toBe(long.data.expiresAt);

    const short = await refreshSession(db, id, "usr_alice", false, log, makeFakeKV());
    if (!short.success) throw new Error("refresh failed");
    const shortLeft = Date.parse(short.data.expiresAt) - Date.now();
    expect(shortLeft).toBeGreaterThan(DAY_MS - 60_000);
    expect(shortLeft).toBeLessThanOrEqual(DAY_MS);
  });

  it("does not extend an expired session", async () => {
    const { db, raw } = await seededD1();
    const id = await mustCreate(db, "usr_alice");
    const past = new Date(Date.now() - 1000).toISOString();
    raw.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").run(past, await hashToken(id));

    const result = await refreshSession(db, id, "usr_alice", true, log, makeFakeKV());
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("SESSION_EXPIRED");
    const stored = raw
      .prepare("SELECT expires_at FROM sessions WHERE id = ?")
      .get(await hashToken(id)) as { expires_at: string };
    expect(stored.expires_at).toBe(past);
  });

  it("answers not found for an unknown session", async () => {
    const { db } = await seededD1();
    const result = await refreshSession(db, "sess_unknown", "usr_alice", true, log, makeFakeKV());
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBeInstanceOf(NotFoundError);
  });

  it("answers not found for another user's session and leaves it unchanged (SI-375)", async () => {
    const { db, raw } = await seededD1();
    const bob = await mustCreate(db, "usr_bob", false);
    const before = raw
      .prepare("SELECT expires_at FROM sessions WHERE id = ?")
      .get(await hashToken(bob)) as { expires_at: string };

    const result = await refreshSession(db, bob, "usr_alice", true, log, makeFakeKV());
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBeInstanceOf(NotFoundError);
    const after = raw
      .prepare("SELECT expires_at FROM sessions WHERE id = ?")
      .get(await hashToken(bob)) as { expires_at: string };
    expect(after.expires_at).toBe(before.expires_at);
  });

  it("answers not found, not expired, for another user's expired session", async () => {
    const { db, raw } = await seededD1();
    const bob = await mustCreate(db, "usr_bob");
    const past = new Date(Date.now() - 1000).toISOString();
    raw.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").run(past, await hashToken(bob));

    const result = await refreshSession(db, bob, "usr_alice", true, log, makeFakeKV());
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBeInstanceOf(NotFoundError);
  });

  it("answers not found when the session goes away before the write", async () => {
    const { db, raw } = await seededD1();
    const id = await mustCreate(db, "usr_alice");
    const stored = await hashToken(id);
    const racing = {
      prepare: (sql: string) => {
        if (/^UPDATE sessions SET expires_at/.test(sql)) {
          raw.prepare("DELETE FROM sessions WHERE id = ?").run(stored);
        }
        return db.prepare(sql);
      },
    } as unknown as D1Database;

    const result = await refreshSession(racing, id, "usr_alice", true, log, makeFakeKV());
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBeInstanceOf(NotFoundError);
  });

  it("reads a missing change count from the write as not found", async () => {
    const { db } = await seededD1();
    const id = await mustCreate(db, "usr_alice");
    const sparseWrite = {
      prepare: (sql: string) => {
        if (!/^UPDATE sessions SET expires_at/.test(sql)) return db.prepare(sql);
        const stmt = (): D1PreparedStatement =>
          ({
            bind: () => stmt(),
            run: async () => ({ success: true }),
          }) as unknown as D1PreparedStatement;
        return stmt();
      },
    } as unknown as D1Database;

    const result = await refreshSession(sparseWrite, id, "usr_alice", true, log, makeFakeKV());
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBeInstanceOf(NotFoundError);
  });

  it("returns a storage error when the session cannot be read", async () => {
    const result = await refreshSession(
      brokenD1(),
      "sess_any",
      "usr_alice",
      true,
      log,
      makeFakeKV(),
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
  });

  it.each([
    ["an Error", new Error("D1 unavailable")],
    ["a non-Error value", "D1 unavailable"],
  ])(
    "returns a storage error when writing the new expiry rejects with %s",
    async (_label, error) => {
      const { db } = await seededD1();
      const id = await mustCreate(db, "usr_alice");
      const result = await refreshSession(
        updatesFail(db, error),
        id,
        "usr_alice",
        true,
        log,
        makeFakeKV(),
      );
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    },
  );
});

describe("break-glass sessions (SI-411)", () => {
  it("creates a session with an explicit lifetime, whatever remember-me said", async () => {
    const { db } = await seededD1();
    const made = await createSession(db, "usr_alice", log, true, {}, 12 * 60 * 60 * 1000);
    if (!made.success) throw new Error("create failed");
    const left = Date.parse(made.data.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(12 * 60 * 60 * 1000 - 60_000);
    expect(left).toBeLessThanOrEqual(12 * 60 * 60 * 1000);
  });

  it("refuses to extend a marked break-glass session, with or without remember-me", async () => {
    const { db, raw } = await seededD1();
    const made = await createSession(db, "usr_alice", log, true, {}, 12 * 60 * 60 * 1000);
    if (!made.success) throw new Error("create failed");
    const id = made.data.id;
    const kv = makeFakeKV();
    await kv.put(
      breakGlassSessionKey(await hashToken(id)),
      JSON.stringify({ orgId: "org_1", userId: "usr_alice" }),
    );
    for (const rememberMe of [true, false]) {
      const result = await refreshSession(db, id, "usr_alice", rememberMe, log, kv);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.code).toBe("SESSION_NOT_EXTENDABLE");
    }
    const stored = raw
      .prepare("SELECT expires_at FROM sessions WHERE id = ?")
      .get(await hashToken(id)) as { expires_at: string };
    expect(stored.expires_at).toBe(made.data.expiresAt);
  });

  it("extends nothing when the marker can't be read", async () => {
    const { db } = await seededD1();
    const id = await mustCreate(db, "usr_alice");
    const kv = makeFakeKV();
    kv.get = (async () => {
      throw new Error("KV down");
    }) as unknown as KVNamespace["get"];
    const result = await refreshSession(db, id, "usr_alice", true, log, kv);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("SESSION_CHECK_UNAVAILABLE");
  });

  it("extends an unmarked session as before", async () => {
    const { db } = await seededD1();
    const id = await mustCreate(db, "usr_alice", false);
    const result = await refreshSession(db, id, "usr_alice", true, log, makeFakeKV());
    expect(result.success).toBe(true);
  });
});

describe("deleteAllUserSessions (SQLite)", () => {
  it("deletes every session of one user and no one else's", async () => {
    const { db } = await seededD1();
    const alice = [await mustCreate(db, "usr_alice"), await mustCreate(db, "usr_alice", false)];
    const bob = await mustCreate(db, "usr_bob");

    expect(await deleteAllUserSessions(db, "usr_alice", log)).toEqual({ success: true, data: 2 });
    for (const id of alice) expect((await getSession(db, id, log)).success).toBe(false);
    expect((await getSession(db, bob, log)).success).toBe(true);
    expect(await deleteAllUserSessions(db, "usr_alice", log)).toEqual({ success: true, data: 0 });
  });

  it("reads a missing change count as zero", async () => {
    expect(await deleteAllUserSessions(sparseD1(), "usr_alice", log)).toEqual({
      success: true,
      data: 0,
    });
  });

  it.each([
    ["an Error", new Error("D1 unavailable")],
    ["a non-Error value", "D1 unavailable"],
  ])("returns a storage error when the delete rejects with %s", async (_label, error) => {
    const result = await deleteAllUserSessions(brokenD1(error), "usr_alice", log);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
  });
});

describe("getUserSessions (SQLite)", () => {
  it("lists one user's sessions by stored handle, latest expiry first", async () => {
    const { db } = await seededD1();
    const short = await mustCreate(db, "usr_alice", false);
    const long = await mustCreate(db, "usr_alice", true);
    await mustCreate(db, "usr_bob");

    const result = await getUserSessions(db, "usr_alice", log);
    if (!result.success) throw new Error("list failed");
    expect(result.data.map((s) => s.id)).toEqual([await hashToken(long), await hashToken(short)]);
    expect(result.data.every((s) => s.userId === "usr_alice")).toBe(true);
  });

  it("answers an empty list when there are none", async () => {
    const { db } = await seededD1();
    expect(await getUserSessions(db, "usr_alice", log)).toEqual({ success: true, data: [] });
    expect(await getUserSessions(sparseD1(), "usr_alice", log)).toEqual({
      success: true,
      data: [],
    });
  });

  it.each([
    ["an Error", new Error("D1 unavailable")],
    ["a non-Error value", "D1 unavailable"],
  ])("returns a storage error when the read rejects with %s", async (_label, error) => {
    const result = await getUserSessions(brokenD1(error), "usr_alice", log);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
  });
});
