/**
 * Edge cases for src/storage/sso.ts that the main storage suite doesn't
 * reach: connection rows with missing or extra fields, a domain claimed by two
 * orgs, disabled connections at every resolver, D1 results with no `meta`,
 * and every storage call's failure path (thrown Error and thrown non-Error).
 */
import { describe, expect, it, vi } from "vitest";
import {
  consumeOidcLoginState,
  createOidcLoginState,
  deleteSsoConnection,
  deprovisionUser,
  ensureScimMember,
  findVerifiedDomainConflicts,
  getScimMember,
  getScimScopedUser,
  getSsoConnectionById,
  getSsoConnectionByOrgId,
  getSsoConnectionByOrgSlug,
  getSsoConnectionByScimTokenHash,
  getSsoConnectionByVerifiedDomain,
  listScimScopedUsers,
  normalizeEmailDomains,
  purgeExpiredOidcStates,
  reactivateUser,
  reenableUsersForConnectionRemoval,
  rotateScimToken,
  type SsoConnection,
  setScimMemberExternalId,
  setSsoConnectionEnabled,
  setSsoDomainsVerified,
  upsertSsoConnection,
} from "../src/storage/sso";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1, makeThrowingD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

/** A D1 whose every call throws a string, not an Error. */
function makeStringThrowingD1(): D1Database {
  return {
    prepare: () => {
      throw "string failure";
    },
    batch: () => {
      throw "string failure";
    },
  } as unknown as D1Database;
}

interface StubResults {
  run?: unknown;
  first?: unknown;
  all?: unknown;
  batch?: unknown;
}

/** A D1 that answers every statement with fixed results (D1 shapes the helper never yields). */
function makeStubD1(results: StubResults): D1Database {
  const stmt = {
    bind: () => stmt,
    run: async () => results.run ?? {},
    first: async () => results.first ?? null,
    all: async () => results.all ?? { results: [] },
  };
  return {
    prepare: () => stmt,
    batch: async () => results.batch ?? [],
  } as unknown as D1Database;
}

type Rule = { match: RegExp; fail?: "error" | "string"; first?: unknown };

/**
 * A real SQLite D1 where statements whose SQL matches a rule fail (or return a
 * fixed row) instead — for failing one step of a multi-step operation.
 */
function withRules(db: D1Database, rules: Rule[]): D1Database {
  return {
    prepare: (sql: string) => {
      const rule = rules.find((r) => r.match.test(sql));
      if (!rule) return db.prepare(sql);
      const fail = () => {
        if (rule.fail === "error") throw new Error("injected");
        throw "injected";
      };
      const stmt = {
        bind: () => stmt,
        run: async () => (rule.fail ? fail() : { meta: { changes: 0 } }),
        first: async () => (rule.fail ? fail() : (rule.first ?? null)),
        all: async () => (rule.fail ? fail() : { results: [] }),
      };
      return stmt;
    },
    batch: (stmts: D1PreparedStatement[]) => db.batch(stmts),
  } as unknown as D1Database;
}

const BASE_INPUT = {
  issuer: "https://idp.example.com",
  clientId: "client-123",
  clientSecretCiphertext: "ciphertext",
  authorizationEndpoint: "https://idp.example.com/authorize",
  tokenEndpoint: "https://idp.example.com/token",
  jwksUri: "https://idp.example.com/jwks",
};

function seedUser(raw: Raw, id: string, email = `${id}@corp.example.com`): void {
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run(id, email, id.replace(/_/g, "-"), `hash_${id}`);
}

function seedOrg(raw: Raw, id: string, slug: string, ownerId: string): void {
  raw
    .prepare("INSERT INTO orgs (id, name, slug, owner_id, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, slug, slug, ownerId, new Date().toISOString());
}

async function seedConnection(
  db: D1Database,
  orgId: string,
  emailDomains: string[] = ["corp.example.com"],
  opts: { verify?: boolean; enable?: boolean } = {},
): Promise<SsoConnection> {
  const result = await upsertSsoConnection(db, logger, { ...BASE_INPUT, orgId, emailDomains });
  if (!result.success) throw new Error("seed: upsert failed");
  const connection = result.data.connection;
  if (opts.verify ?? opts.enable) {
    const verified = await setSsoDomainsVerified(db, logger, connection.id, emailDomains);
    if (!verified.success) throw new Error("seed: verify failed");
  }
  if (opts.enable) {
    const enabled = await setSsoConnectionEnabled(db, logger, connection.id, true);
    if (!enabled.success) throw new Error("seed: enable failed");
  }
  const fetched = await getSsoConnectionById(db, logger, connection.id);
  if (!fetched.success) throw new Error("seed: fetch failed");
  return fetched.data;
}

function setup() {
  const { db, raw } = makeSqliteD1();
  seedUser(raw, "usr_owner", "owner@corp.example.com");
  seedOrg(raw, "org_1", "acme", "usr_owner");
  return { db, raw };
}

describe("normalizeEmailDomains limits", () => {
  it("rejects more than 20 domains", () => {
    const domains = Array.from({ length: 21 }, (_, i) => `d${i}.example.com`);
    const result = normalizeEmailDomains(domains);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("cannot exceed 20");
  });

  it("accepts exactly 20 domains", () => {
    const domains = Array.from({ length: 20 }, (_, i) => `d${i}.example.com`);
    expect(normalizeEmailDomains(domains).success).toBe(true);
  });

  it("rejects a whitespace-only entry", () => {
    expect(normalizeEmailDomains(["   "]).success).toBe(false);
  });
});

describe("connection config with missing or extra fields", () => {
  it("a stored email_domains JSON object (not an array) resolves no domains", async () => {
    const { db, raw } = setup();
    const connection = await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    raw
      .prepare("UPDATE org_sso_connections SET email_domains = ? WHERE id = ?")
      .run('{"corp.example.com":true}', connection.id);

    const fetched = await getSsoConnectionById(db, logger, connection.id);
    expect(fetched.success).toBe(true);
    if (fetched.success) expect(fetched.data.emailDomains).toEqual([]);
    // With no domains, the connection routes no logins.
    const byDomain = await getSsoConnectionByVerifiedDomain(db, logger, "corp.example.com");
    expect(byDomain.success).toBe(false);
  });

  it("non-string entries in the stored domain list are dropped", async () => {
    const { db, raw } = setup();
    const connection = await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    raw
      .prepare("UPDATE org_sso_connections SET email_domains = ? WHERE id = ?")
      .run('["corp.example.com", 42, null, {"d":"x"}, ["nested.example.com"]]', connection.id);

    const fetched = await getSsoConnectionById(db, logger, connection.id);
    expect(fetched.success).toBe(true);
    if (fetched.success) expect(fetched.data.emailDomains).toEqual(["corp.example.com"]);
  });

  it("an empty stored domain list resolves nothing and conflicts with nothing", async () => {
    const { db, raw } = setup();
    const connection = await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    raw
      .prepare("UPDATE org_sso_connections SET email_domains = '[]' WHERE id = ?")
      .run(connection.id);

    const conflicts = await findVerifiedDomainConflicts(
      db,
      logger,
      ["corp.example.com"],
      "ssoc_other",
    );
    expect(conflicts.success).toBe(true);
    if (conflicts.success) expect(conflicts.data).toEqual([]);
  });

  it("extra input fields are not persisted", async () => {
    const { db, raw } = setup();
    const result = await upsertSsoConnection(db, logger, {
      ...BASE_INPUT,
      orgId: "org_1",
      emailDomains: ["corp.example.com"],
      enabled: true,
      domainsVerifiedAt: "2026-01-01T00:00:00.000Z",
      scimTokenHash: "attacker-chosen-hash",
    } as unknown as Parameters<typeof upsertSsoConnection>[2]);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.connection.enabled).toBe(false);
    expect(result.data.connection.domainsVerifiedAt).toBeNull();
    expect(result.data.connection.scimTokenHash).toBeNull();

    const row = raw
      .prepare(
        "SELECT enabled, domains_verified_at, scim_token_hash FROM org_sso_connections WHERE id = ?",
      )
      .get(result.data.connection.id) as Record<string, unknown>;
    expect(row).toEqual({ enabled: 0, domains_verified_at: null, scim_token_hash: null });
  });

  it("replacing with a different number of domains clears verification", async () => {
    const { db } = setup();
    const connection = await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    const replaced = await upsertSsoConnection(db, logger, {
      ...BASE_INPUT,
      orgId: "org_1",
      emailDomains: ["corp.example.com", "more.example.com"],
    });
    expect(replaced.success).toBe(true);
    if (!replaced.success) return;
    expect(replaced.data.connection.id).toBe(connection.id);
    expect(replaced.data.connection.domainsVerifiedAt).toBeNull();
    expect(replaced.data.connection.enabled).toBe(false);
  });

  it("replacing with the same domains in another order keeps verification", async () => {
    const { db } = setup();
    await seedConnection(db, "org_1", ["a.example.com", "b.example.com"], { enable: true });
    const replaced = await upsertSsoConnection(db, logger, {
      ...BASE_INPUT,
      orgId: "org_1",
      emailDomains: ["b.example.com", "a.example.com"],
    });
    expect(replaced.success).toBe(true);
    if (!replaced.success) return;
    expect(replaced.data.connection.domainsVerifiedAt).not.toBeNull();
    expect(replaced.data.connection.enabled).toBe(true);
  });

  it("upsert surfaces a storage failure from the existing-row lookup", async () => {
    const result = await upsertSsoConnection(makeStringThrowingD1(), logger, {
      ...BASE_INPUT,
      orgId: "org_1",
      emailDomains: ["corp.example.com"],
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
  });

  it("upsert fails with STORAGE_ERROR when the insert itself fails", async () => {
    for (const fail of ["error", "string"] as const) {
      const { db, raw } = setup();
      const failing = withRules(db, [{ match: /^\s*INSERT INTO org_sso_connections/, fail }]);
      const result = await upsertSsoConnection(failing, logger, {
        ...BASE_INPUT,
        orgId: "org_1",
        emailDomains: ["corp.example.com"],
      });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
      expect(raw.prepare("SELECT COUNT(*) AS n FROM org_sso_connections").get()).toEqual({ n: 0 });
    }
  });
});

describe("an email domain that matches two orgs", () => {
  function twoOrgs() {
    const { db, raw } = setup();
    seedUser(raw, "usr_other", "owner@globex.example.com");
    seedOrg(raw, "org_2", "globex", "usr_other");
    return { db, raw };
  }

  it("only the verified claim resolves; the unverified one is a conflict to report", async () => {
    const { db } = twoOrgs();
    const verified = await seedConnection(db, "org_1", ["shared.example.com"], { enable: true });
    const unverified = await seedConnection(db, "org_2", ["shared.example.com"]);

    const resolved = await getSsoConnectionByVerifiedDomain(db, logger, "shared.example.com");
    expect(resolved.success).toBe(true);
    if (resolved.success) expect(resolved.data.id).toBe(verified.id);

    const conflicts = await findVerifiedDomainConflicts(
      db,
      logger,
      unverified.emailDomains,
      unverified.id,
    );
    expect(conflicts.success).toBe(true);
    if (conflicts.success) expect(conflicts.data).toEqual(["shared.example.com"]);
  });

  it("a verified but disabled claim does not route logins; admin tooling still sees it", async () => {
    const { db } = twoOrgs();
    const disabled = await seedConnection(db, "org_1", ["shared.example.com"], { verify: true });
    await seedConnection(db, "org_2", ["shared.example.com"]);

    const forLogin = await getSsoConnectionByVerifiedDomain(db, logger, "shared.example.com");
    expect(forLogin.success).toBe(false);
    if (!forLogin.success) expect(forLogin.error.code).toBe("NOT_FOUND");

    const forAdmin = await getSsoConnectionByVerifiedDomain(db, logger, "shared.example.com", {
      requireEnabled: false,
    });
    expect(forAdmin.success).toBe(true);
    if (forAdmin.success) expect(forAdmin.data.id).toBe(disabled.id);
  });

  it("a subdomain of a claimed domain does not match", async () => {
    const { db } = twoOrgs();
    await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    const sub = await getSsoConnectionByVerifiedDomain(db, logger, "eu.corp.example.com");
    expect(sub.success).toBe(false);
    const parent = await getSsoConnectionByVerifiedDomain(db, logger, "example.com");
    expect(parent.success).toBe(false);
  });
});

describe("a disabled connection refuses logins and SCIM", () => {
  it("is not resolvable by verified domain or by SCIM token", async () => {
    const { db } = setup();
    const connection = await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    const rotated = await rotateScimToken(db, logger, connection.id);
    if (!rotated.success) throw new Error("seed: rotate failed");
    const tokenHash = await hashToken(rotated.data);

    expect((await getSsoConnectionByVerifiedDomain(db, logger, "corp.example.com")).success).toBe(
      true,
    );
    expect((await getSsoConnectionByScimTokenHash(db, logger, tokenHash)).success).toBe(true);

    expect((await setSsoConnectionEnabled(db, logger, connection.id, false)).success).toBe(true);

    const byDomain = await getSsoConnectionByVerifiedDomain(db, logger, "corp.example.com");
    expect(byDomain.success).toBe(false);
    const byToken = await getSsoConnectionByScimTokenHash(db, logger, tokenHash);
    expect(byToken.success).toBe(false);
    if (!byToken.success) expect(byToken.error.code).toBe("NOT_FOUND");
  });

  it("an enabled row whose verification was cleared refuses too", async () => {
    const { db, raw } = setup();
    const connection = await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    const rotated = await rotateScimToken(db, logger, connection.id);
    if (!rotated.success) throw new Error("seed: rotate failed");
    raw
      .prepare("UPDATE org_sso_connections SET domains_verified_at = NULL WHERE id = ?")
      .run(connection.id);

    const byDomain = await getSsoConnectionByVerifiedDomain(db, logger, "corp.example.com");
    expect(byDomain.success).toBe(false);
    const byToken = await getSsoConnectionByScimTokenHash(
      db,
      logger,
      await hashToken(rotated.data),
    );
    expect(byToken.success).toBe(false);
  });

  it("an unknown SCIM token hash resolves nothing", async () => {
    const { db } = setup();
    await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    const result = await getSsoConnectionByScimTokenHash(db, logger, "not-a-hash");
    expect(result.success).toBe(false);
  });
});

describe("D1 results without meta", () => {
  it("setSsoDomainsVerified treats a missing change count as no change", async () => {
    const result = await setSsoDomainsVerified(makeStubD1({ run: {} }), logger, "ssoc_x", ["a.b"]);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("NOT_FOUND");
  });

  it("setSsoConnectionEnabled treats a missing change count as no change", async () => {
    const result = await setSsoConnectionEnabled(makeStubD1({ run: {} }), logger, "ssoc_x", true);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("NOT_FOUND");
  });

  it("rotateScimToken reports NOT_FOUND for a missing connection", async () => {
    const stubbed = await rotateScimToken(makeStubD1({ run: {} }), logger, "ssoc_x");
    expect(stubbed.success).toBe(false);
    if (!stubbed.success) expect(stubbed.error.code).toBe("NOT_FOUND");

    const { db } = setup();
    const real = await rotateScimToken(db, logger, "ssoc_missing");
    expect(real.success).toBe(false);
    if (!real.success) expect(real.error.code).toBe("NOT_FOUND");
  });

  it("purgeExpiredOidcStates counts zero when meta is missing", async () => {
    const result = await purgeExpiredOidcStates(makeStubD1({ run: {} }), logger);
    expect(result).toEqual({ success: true, data: 0 });
  });

  it("consumeOidcLoginState returns null when the row vanished after the update", async () => {
    const result = await consumeOidcLoginState(
      makeStubD1({ run: { meta: { changes: 1 } }, first: null }),
      logger,
      "state",
    );
    expect(result).toEqual({ success: true, data: null });
  });

  it("deleteSsoConnection returns no ids when the batch yields nothing", async () => {
    const result = await deleteSsoConnection(makeStubD1({ batch: [] }), logger, "ssoc_x");
    expect(result).toEqual({ success: true, data: [] });
  });

  it("listScimScopedUsers tolerates empty count and page results", async () => {
    const connection = {
      id: "ssoc_x",
      orgId: "org_x",
      emailDomains: ["corp.example.com"],
    } as SsoConnection;
    const countOnly = await listScimScopedUsers(makeStubD1({ first: null }), logger, connection, {
      startIndex: 1,
      count: 0,
    });
    expect(countOnly).toEqual({ success: true, data: { totalResults: 0, users: [] } });

    const emptyBatch = await listScimScopedUsers(makeStubD1({ batch: [] }), logger, connection, {
      startIndex: 1,
      count: 10,
    });
    expect(emptyBatch).toEqual({ success: true, data: { totalResults: 0, users: [] } });

    const noRows = await listScimScopedUsers(
      makeStubD1({ batch: [{ results: [] }, { results: [] }] }),
      logger,
      connection,
      { startIndex: 1, count: 10 },
    );
    expect(noRows).toEqual({ success: true, data: { totalResults: 0, users: [] } });
  });
});

describe("storage failures return STORAGE_ERROR (Error and non-Error throws)", () => {
  const connection = {
    id: "ssoc_x",
    orgId: "org_x",
    emailDomains: ["corp.example.com"],
  } as SsoConnection;

  const calls: Array<[string, (db: D1Database) => Promise<{ success: boolean }>]> = [
    ["getSsoConnectionByOrgId", (db) => getSsoConnectionByOrgId(db, logger, "org_1")],
    ["getSsoConnectionById", (db) => getSsoConnectionById(db, logger, "ssoc_x")],
    ["getSsoConnectionByOrgSlug", (db) => getSsoConnectionByOrgSlug(db, logger, "acme")],
    [
      "getSsoConnectionByVerifiedDomain",
      (db) => getSsoConnectionByVerifiedDomain(db, logger, "corp.example.com"),
    ],
    [
      "findVerifiedDomainConflicts",
      (db) => findVerifiedDomainConflicts(db, logger, ["corp.example.com"], "ssoc_x"),
    ],
    ["setSsoDomainsVerified", (db) => setSsoDomainsVerified(db, logger, "ssoc_x", ["a.b"])],
    ["setSsoConnectionEnabled", (db) => setSsoConnectionEnabled(db, logger, "ssoc_x", false)],
    ["rotateScimToken", (db) => rotateScimToken(db, logger, "ssoc_x")],
    ["getSsoConnectionByScimTokenHash", (db) => getSsoConnectionByScimTokenHash(db, logger, "h")],
    ["ensureScimMember", (db) => ensureScimMember(db, logger, "ssoc_x", "usr_x")],
    [
      "createOidcLoginState",
      (db) =>
        createOidcLoginState(db, logger, {
          connectionId: "ssoc_x",
          nonce: "n",
          codeVerifier: "v",
          redirectTo: null,
        }),
    ],
    ["consumeOidcLoginState", (db) => consumeOidcLoginState(db, logger, "state")],
    ["purgeExpiredOidcStates", (db) => purgeExpiredOidcStates(db, logger)],
    [
      "reenableUsersForConnectionRemoval",
      (db) => reenableUsersForConnectionRemoval(db, logger, "ssoc_x"),
    ],
    ["deleteSsoConnection", (db) => deleteSsoConnection(db, logger, "ssoc_x")],
    [
      "listScimScopedUsers",
      (db) => listScimScopedUsers(db, logger, connection, { startIndex: 1, count: 10 }),
    ],
    ["getScimScopedUser", (db) => getScimScopedUser(db, logger, connection, "usr_x")],
    ["getScimMember", (db) => getScimMember(db, logger, "ssoc_x", "usr_x")],
    ["setScimMemberExternalId", (db) => setScimMemberExternalId(db, logger, "ssoc_x", "u", "e")],
    ["deprovisionUser", (db) => deprovisionUser(db, logger, "ssoc_x", "usr_x")],
    ["reactivateUser", (db) => reactivateUser(db, logger, "ssoc_x", "usr_x")],
  ];

  for (const [name, call] of calls) {
    it(`${name} fails closed on a thrown Error and a thrown string`, async () => {
      for (const db of [makeThrowingD1(), makeStringThrowingD1()]) {
        const result = await call(db);
        expect(result.success).toBe(false);
        if (!result.success) {
          expect((result as unknown as { error: { code: string } }).error.code).toBe(
            "STORAGE_ERROR",
          );
        }
      }
    });
  }

  it("setScimMemberExternalId maps only a UNIQUE violation to CONFLICT", async () => {
    const { db, raw } = setup();
    seedUser(raw, "usr_a");
    seedUser(raw, "usr_b");
    const conn = await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    await ensureScimMember(db, logger, conn.id, "usr_a");
    await ensureScimMember(db, logger, conn.id, "usr_b");
    expect((await setScimMemberExternalId(db, logger, conn.id, "usr_a", "ext-1")).success).toBe(
      true,
    );
    const taken = await setScimMemberExternalId(db, logger, conn.id, "usr_b", "ext-1");
    expect(taken.success).toBe(false);
    if (!taken.success) expect(taken.error.code).toBe("CONFLICT");

    const other = await setScimMemberExternalId(
      makeThrowingD1("database is locked"),
      logger,
      conn.id,
      "usr_b",
      "ext-2",
    );
    expect(other.success).toBe(false);
    if (!other.success) expect(other.error.code).toBe("STORAGE_ERROR");
  });
});

describe("deprovisionUser step failures", () => {
  async function managed() {
    const { db, raw } = setup();
    seedUser(raw, "usr_a");
    const conn = await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    return { db, raw, conn };
  }

  it("fails when the account cannot be disabled", async () => {
    const { db, raw, conn } = await managed();
    const failing = withRules(db, [
      { match: /UPDATE users SET disabled_at = COALESCE/, fail: "error" },
    ]);
    const result = await deprovisionUser(failing, logger, conn.id, "usr_a");
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    const audits = raw
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'scim.user.deactivated'")
      .get();
    expect(audits).toEqual({ n: 0 });
  });

  it("fails when the session purge fails, but the account stays disabled", async () => {
    const { db, raw, conn } = await managed();
    const failing = withRules(db, [{ match: /DELETE FROM sessions/, fail: "error" }]);
    const result = await deprovisionUser(failing, logger, conn.id, "usr_a");
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    const row = raw.prepare("SELECT disabled_at FROM users WHERE id = 'usr_a'").get() as {
      disabled_at: string | null;
    };
    expect(row.disabled_at).not.toBeNull();
  });

  it("still succeeds when the agent listing for the audit detail fails", async () => {
    const { db, raw, conn } = await managed();
    const failing = withRules(db, [{ match: /FROM agents WHERE owner_id/, fail: "error" }]);
    const result = await deprovisionUser(failing, logger, conn.id, "usr_a");
    expect(result.success).toBe(true);
    const audit = raw
      .prepare("SELECT detail FROM audit_log WHERE action = 'scim.user.deactivated'")
      .get() as { detail: string };
    expect(JSON.parse(audit.detail).agentIds).toEqual([]);
  });

  it("records the audit unscoped when the connection's org cannot be read", async () => {
    for (const rule of [
      { match: /SELECT org_id FROM org_sso_connections/, fail: "error" as const },
      { match: /SELECT org_id FROM org_sso_connections/, fail: "string" as const },
      { match: /SELECT org_id FROM org_sso_connections/, first: null },
    ]) {
      const { db, raw, conn } = await managed();
      const result = await deprovisionUser(withRules(db, [rule]), logger, conn.id, "usr_a");
      expect(result.success).toBe(true);
      const audit = raw
        .prepare("SELECT org_id FROM audit_log WHERE action = 'scim.user.deactivated'")
        .get() as { org_id: string | null };
      expect(audit.org_id).toBeNull();
    }
  });
});

describe("reactivateUser step failures", () => {
  async function deactivated() {
    const { db, raw } = setup();
    seedUser(raw, "usr_a");
    const conn = await seedConnection(db, "org_1", ["corp.example.com"], { enable: true });
    const done = await deprovisionUser(db, logger, conn.id, "usr_a");
    if (!done.success) throw new Error("seed: deprovision failed");
    return { db, raw, conn };
  }

  function disabledAt(raw: Raw): string | null {
    return (
      raw.prepare("SELECT disabled_at FROM users WHERE id = 'usr_a'").get() as {
        disabled_at: string | null;
      }
    ).disabled_at;
  }

  it("fails closed when the guard read fails (Error and string)", async () => {
    for (const fail of ["error", "string"] as const) {
      const { db, raw, conn } = await deactivated();
      const failing = withRules(db, [{ match: /SELECT COUNT\(\*\) AS n FROM scim_members/, fail }]);
      const result = await reactivateUser(failing, logger, conn.id, "usr_a");
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
      expect(disabledAt(raw)).not.toBeNull();
    }
  });

  it("treats a missing guard row as no standing deactivation", async () => {
    const { db, raw, conn } = await deactivated();
    const stubbed = withRules(db, [
      { match: /SELECT COUNT\(\*\) AS n FROM scim_members/, first: null },
    ]);
    const result = await reactivateUser(stubbed, logger, conn.id, "usr_a");
    expect(result).toEqual({ success: true, data: { enabled: true } });
    expect(disabledAt(raw)).toBeNull();
  });

  it("fails when the account cannot be re-enabled", async () => {
    const { db, raw, conn } = await deactivated();
    const failing = withRules(db, [
      { match: /UPDATE users SET disabled_at = NULL WHERE id = \?/, fail: "error" },
    ]);
    const result = await reactivateUser(failing, logger, conn.id, "usr_a");
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("STORAGE_ERROR");
    expect(disabledAt(raw)).not.toBeNull();
  });

  it("fails when recording the vote fails, leaving the account disabled", async () => {
    const { db, raw, conn } = await deactivated();
    const failing = withRules(db, [{ match: /INSERT INTO scim_members/, fail: "string" }]);
    const result = await reactivateUser(failing, logger, conn.id, "usr_a");
    expect(result.success).toBe(false);
    expect(disabledAt(raw)).not.toBeNull();
  });
});
