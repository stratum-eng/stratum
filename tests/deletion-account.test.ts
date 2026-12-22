import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  legacyChangeNotificationPrefsKey,
  setChangeNotificationPrefs,
} from "../src/services/change-notifications";
import {
  anonymizeUserContributions,
  DELETED_USER_SENTINEL,
  deleteAccountCascade,
} from "../src/storage/deletion";
import { createOrgInvite, getOrgInvite } from "../src/storage/org-invites";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { type ExecutedStatement, makeDoNamespaceStub, makeKvStub } from "./helpers/deletion-stubs";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const mockLogger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => mockLogger),
};

/**
 * Stateful-ish D1 stub for the account cascade: records every statement in
 * order and answers SELECTs from `rowsFor`. Ordering assertions rely on
 * `executed`.
 */
function makeAccountD1(
  rowsFor: (sql: string, bindings: unknown[]) => Record<string, unknown>[] = () => [],
): { db: D1Database; executed: ExecutedStatement[] } {
  const executed: ExecutedStatement[] = [];
  function makeStmt(sql: string, bindings: unknown[]) {
    return {
      bind: (...args: unknown[]) => makeStmt(sql, args),
      run: async () => {
        executed.push({ sql, bindings });
        return { success: true, meta: { changes: 1 } };
      },
      all: async <T>() => {
        executed.push({ sql, bindings });
        return { results: rowsFor(sql, bindings) as T[], success: true, meta: {} };
      },
      first: async <T>() => {
        executed.push({ sql, bindings });
        return (rowsFor(sql, bindings)[0] ?? null) as T | null;
      },
    };
  }
  // A batch runs its statements in order, recorded like any other, and fails
  // whole when one of them throws.
  const batch = async (statements: Array<ReturnType<typeof makeStmt>>) => {
    const results = [];
    for (const stmt of statements) results.push(await stmt.all());
    return results;
  };
  return {
    db: { prepare: (sql: string) => makeStmt(sql, []), batch } as unknown as D1Database,
    executed,
  };
}

function project(overrides: Partial<ProjectEntry>): ProjectEntry {
  return {
    id: "proj_x",
    name: "x",
    slug: "x",
    namespace: "@alice",
    ownerId: "usr_1",
    ownerType: "user",
    remote: "https://acct.artifacts.cloudflare.net/git/@alice/x.git",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function sqlIndex(executed: ExecutedStatement[], fragment: string): number {
  return executed.findIndex((s) => s.sql.includes(fragment));
}

function makeEnv(db: D1Database, kv: KVNamespace, usageMeter?: DurableObjectNamespace): Env {
  return {
    DB: db,
    STATE: kv,
    ARTIFACTS: { delete: async () => true } as unknown as Env["ARTIFACTS"],
    USAGE_METER: usageMeter,
  } as Env;
}

describe("anonymizeUserContributions", () => {
  it("rewrites every identity column to the shared sentinel (no deletes)", async () => {
    const { db, executed } = makeAccountD1();
    const result = await anonymizeUserContributions(db, "usr_1", mockLogger);
    expect(result.success).toBe(true);

    const updates = executed.filter(
      (s) => s.sql.startsWith("UPDATE") && !s.sql.includes("promotion_waiting"),
    );
    expect(updates.length).toBe(16);
    for (const stmt of updates) {
      expect(stmt.sql).toMatch(/^UPDATE \w+ SET \w+ = \? WHERE \w+ = \?$/);
      expect(stmt.bindings).toEqual([DELETED_USER_SENTINEL, "usr_1"]);
    }
    // Never a DELETE against an identity table — contributions stay, author goes.
    expect(executed.some((s) => s.sql.startsWith("DELETE"))).toBe(false);
    const cols = updates.map((s) => s.sql);
    expect(cols).toContain("UPDATE audit_log SET actor_id = ? WHERE actor_id = ?");
    expect(cols).toContain("UPDATE change_reviews SET reviewer_id = ? WHERE reviewer_id = ?");
    expect(cols).toContain("UPDATE webhooks SET created_by = ? WHERE created_by = ?");
    expect(cols).toContain("UPDATE project_secrets SET updated_by = ? WHERE updated_by = ?");
    expect(cols).toContain("UPDATE project_merge_freezes SET frozen_by = ? WHERE frozen_by = ?");
    expect(cols).toContain("UPDATE deployments SET approved_by = ? WHERE approved_by = ?");
    // A cost row survives an erasure whenever its project is org- or
    // agent-owned, and the agent it named is deleted outright — so without this
    // the row keeps a bare account id that nothing can resolve or erase.
    expect(cols).toContain("UPDATE cost_records SET owner_id = ? WHERE owner_id = ?");
    expect(cols).toContain(
      "UPDATE github_issue_imports SET initiated_by = ? WHERE initiated_by = ?",
    );
    // An org-owned project keeps its pull request records after an erasure.
    expect(cols).toContain(
      "UPDATE external_pull_requests SET imported_by = ? WHERE imported_by = ?",
    );
    expect(cols).toContain(
      "UPDATE external_pull_requests SET agreement_confirmed_by = ? WHERE agreement_confirmed_by = ?",
    );
  });

  it("drops a promotion-waiting record that names the erased person (SI-54)", async () => {
    const { db, executed } = makeAccountD1();
    await anonymizeUserContributions(db, "usr_1", mockLogger);
    const cleared = executed.filter((s) => s.sql.includes("promotion_waiting_user_id = NULL"));
    expect(cleared).toHaveLength(1);
    expect(cleared[0]?.sql).toContain("WHERE promotion_waiting_user_id = ?");
    expect(cleared[0]?.sql).toContain("promotion_notified_at = NULL");
    expect(cleared[0]?.bindings).toEqual(["usr_1"]);
  });
});

describe("deleteAccountCascade", () => {
  beforeEach(() => vi.clearAllMocks());

  it("erases the user's private-project charge index, and nobody else's", async () => {
    const kv = makeKvStub(2);
    for (const slug of ["a", "b", "c"]) kv.store.set(`gauge-charge:usr_1:@acme:${slug}`, slug);
    kv.store.set("gauge-charge:usr_2:@acme:d", "d");
    const { db } = makeAccountD1(() => []);

    const result = await deleteAccountCascade(makeEnv(db, kv.kv), "usr_1", mockLogger);

    expect(result.success).toBe(true);
    expect([...kv.store.keys()].filter((k) => k.startsWith("gauge-charge:"))).toEqual([
      "gauge-charge:usr_2:@acme:d",
    ]);
  });

  it("deletes owned projects BEFORE anonymizing, and the user row LAST", async () => {
    const kv = makeKvStub(50);
    kv.store.set(
      "project:@alice:x",
      JSON.stringify(project({ id: "proj_x", name: "x", slug: "x" })),
    );
    // A project owned by someone else must be left untouched. Distinct name/slug
    // so it doesn't trip the (correct) cross-tenant name-collision guard.
    kv.store.set(
      "project:@bob:y",
      JSON.stringify(
        project({ id: "proj_y", name: "y", slug: "y", namespace: "@bob", ownerId: "usr_2" }),
      ),
    );
    const { db, executed } = makeAccountD1(() => []);
    const result = await deleteAccountCascade(makeEnv(db, kv.kv), "usr_1", mockLogger);
    expect(result.success).toBe(true);

    // Owned project's KV entry was deleted; the other user's was not.
    expect(kv.deletedKeys).toContain("project:@alice:x");
    expect(kv.deletedKeys).not.toContain("project:@bob:y");

    // Ordering: a project-scoped cascade delete precedes the anonymize UPDATE,
    // which precedes the users-row delete.
    const cascadeDelete = sqlIndex(executed, "DELETE FROM provenance");
    const anonymize = sqlIndex(executed, "UPDATE audit_log SET actor_id");
    const userDelete = sqlIndex(executed, "DELETE FROM users WHERE id = ?");
    expect(cascadeDelete).toBeGreaterThanOrEqual(0);
    expect(anonymize).toBeGreaterThan(cascadeDelete);
    expect(userDelete).toBeGreaterThan(anonymize);

    // Memberships + agents + sessions are cleared.
    expect(sqlIndex(executed, "DELETE FROM agents WHERE owner_id = ?")).toBeGreaterThanOrEqual(0);
    expect(sqlIndex(executed, "DELETE FROM org_members WHERE user_id = ?")).toBeGreaterThanOrEqual(
      0,
    );
    expect(sqlIndex(executed, "DELETE FROM team_members WHERE user_id = ?")).toBeGreaterThanOrEqual(
      0,
    );
  });

  it("erases the account's email from mirrored pull requests' commit authors (SI-184)", async () => {
    const kv = makeKvStub(50);
    const { db, executed } = makeAccountD1((sql) => {
      if (sql.includes("SELECT email FROM users WHERE id = ?"))
        return [{ email: "jane@example.com" }];
      if (sql.includes("FROM external_pull_requests")) {
        return [
          {
            project_id: "proj_org",
            pr_number: 7,
            commit_authors: JSON.stringify([
              { name: "Jane", email: "jane@example.com" },
              { name: "Bob", email: "bob@example.com" },
            ]),
          },
        ];
      }
      return [];
    });

    const result = await deleteAccountCascade(makeEnv(db, kv.kv), "usr_1", mockLogger);

    expect(result.success).toBe(true);
    const rewrite = executed.find((s) =>
      s.sql.includes("UPDATE external_pull_requests SET commit_authors"),
    );
    expect(rewrite?.bindings[0]).toBe(JSON.stringify([{ name: "Bob", email: "bob@example.com" }]));
    expect(sqlIndex(executed, "UPDATE external_pull_requests SET commit_authors")).toBeLessThan(
      sqlIndex(executed, "DELETE FROM users WHERE id = ?"),
    );
  });

  it("withdraws the invites the account sent, audited in the same batch, after its memberships go (SI-274, SI-280)", async () => {
    const kv = makeKvStub(50);
    const { db, executed } = makeAccountD1();
    const result = await deleteAccountCascade(makeEnv(db, kv.kv), "usr_1", mockLogger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.residuals).not.toContain("account:org-invites");

    const audit = executed.find(
      (s) => s.sql.includes("INSERT INTO audit_log") && s.sql.includes("FROM org_invites"),
    );
    const withdraw = executed.find((s) => s.sql.includes("UPDATE org_invites SET withdrawn_at"));
    expect(withdraw?.sql).toContain("WHERE invited_by = ?");
    expect(withdraw?.sql).toContain("accepted_at IS NULL AND withdrawn_at IS NULL");
    expect(withdraw?.bindings[1]).toBe("usr_1");
    // The audit rows are selected by the very predicate the update uses, and
    // written first, while those invites are still unwithdrawn.
    const predicate = (sql: string | undefined) =>
      sql?.slice(sql.indexOf("invited_by = ?")).split("RETURNING")[0]?.trim();
    expect(predicate(audit?.sql)).toBe(predicate(withdraw?.sql));
    expect(audit?.sql).toContain("'org_invite.withdrawn'");
    expect(audit?.bindings).toEqual([
      "system",
      null,
      "via",
      "account.deleted",
      withdraw?.bindings[0],
      "usr_1",
    ]);
    expect(audit && executed.indexOf(audit)).toBeLessThan(
      withdraw ? executed.indexOf(withdraw) : -1,
    );
    // After the memberships go (SI-280): a new invite needs its sender in the
    // org, so none can land after this, and one that raced it is caught here.
    expect(sqlIndex(executed, "UPDATE org_invites SET withdrawn_at")).toBeGreaterThan(
      sqlIndex(executed, "DELETE FROM org_members WHERE user_id = ?"),
    );
  });

  it("keeps the user row for a re-drive when the invites can't be withdrawn (SI-274)", async () => {
    const kv = makeKvStub(50);
    const { db, executed } = makeAccountD1((sql) => {
      if (sql.includes("UPDATE org_invites SET withdrawn_at")) throw new Error("D1 is down");
      return [];
    });
    const result = await deleteAccountCascade(makeEnv(db, kv.kv), "usr_1", mockLogger);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.residuals).toContain("account:org-invites");
    expect(executed.some((s) => s.sql.includes("DELETE FROM users WHERE id = ?"))).toBe(false);
  });

  it("RETAINS the user row when a project sub-cascade leaves residuals", async () => {
    // A stranded PII row + a deleted user is the worst outcome; erasure must not
    // delete the user until residuals are clear (a re-drive finishes it).
    const kv = makeKvStub(50);
    kv.store.set("project:@alice:x", JSON.stringify(project({ id: "proj_x", slug: "x" })));
    const { db, executed } = makeAccountD1(() => []);
    const failingArtifacts = {
      DB: db,
      STATE: kv.kv,
      ARTIFACTS: {
        delete: async () => {
          throw new Error("artifacts down");
        },
      } as unknown as Env["ARTIFACTS"],
    } as Env;

    const result = await deleteAccountCascade(failingArtifacts, "usr_1", mockLogger);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.residuals.length).toBeGreaterThan(0);
    expect(result.data.residuals).toContain("account:user-row-retained-pending-residuals");
    // The users-row delete must NOT have run while residuals remain.
    expect(executed.some((s) => s.sql.includes("DELETE FROM users WHERE id = ?"))).toBe(false);
  });

  it("promotes the lowest-user_id admin for a sole-owner org", async () => {
    const kv = makeKvStub(50);
    const { db, executed } = makeAccountD1((sql) => {
      if (sql.includes("SELECT id, owner_id FROM orgs WHERE owner_id")) {
        return [{ id: "org_1", owner_id: "usr_1" }];
      }
      if (sql.includes("role = 'admin' AND user_id != ?")) {
        return [{ user_id: "usr_admin_low" }];
      }
      return [];
    });
    const result = await deleteAccountCascade(makeEnv(db, kv.kv), "usr_1", mockLogger);
    expect(result.success).toBe(true);

    const promote = executed.find((s) => s.sql.includes("UPDATE orgs SET owner_id = ?"));
    expect(promote).toBeDefined();
    expect(promote?.bindings).toEqual(["usr_admin_low", "org_1"]);
    // No admin -> member fallback query needed since an admin was found.
    expect(executed.some((s) => s.sql.includes("DELETE FROM orgs WHERE id = ?"))).toBe(false);
  });

  it("promotes a plain member when no other admin remains", async () => {
    const kv = makeKvStub(50);
    const { db, executed } = makeAccountD1((sql) => {
      if (sql.includes("SELECT id, owner_id FROM orgs WHERE owner_id")) {
        return [{ id: "org_1", owner_id: "usr_1" }];
      }
      if (sql.includes("role = 'admin' AND user_id != ?")) return [];
      if (sql.includes("WHERE org_id = ? AND user_id != ?")) {
        return [{ user_id: "usr_member" }];
      }
      return [];
    });
    const result = await deleteAccountCascade(makeEnv(db, kv.kv), "usr_1", mockLogger);
    expect(result.success).toBe(true);

    const promote = executed.find((s) => s.sql.includes("UPDATE orgs SET owner_id = ?"));
    expect(promote?.bindings).toEqual(["usr_member", "org_1"]);
    expect(executed.some((s) => s.sql.includes("DELETE FROM orgs WHERE id = ?"))).toBe(false);
  });

  it("deletes the empty org (and its rows) when no other members remain", async () => {
    const kv = makeKvStub(50);
    const { db, executed } = makeAccountD1((sql) => {
      if (sql.includes("SELECT id, owner_id FROM orgs WHERE owner_id")) {
        return [{ id: "org_1", owner_id: "usr_1" }];
      }
      // No admin, no member.
      return [];
    });
    const result = await deleteAccountCascade(makeEnv(db, kv.kv), "usr_1", mockLogger);
    expect(result.success).toBe(true);

    expect(executed.some((s) => s.sql.includes("UPDATE orgs SET owner_id = ?"))).toBe(false);
    expect(executed.some((s) => s.sql.includes("DELETE FROM orgs WHERE id = ?"))).toBe(true);
    expect(executed.some((s) => s.sql.includes("DELETE FROM teams WHERE org_id = ?"))).toBe(true);
    expect(executed.some((s) => s.sql.includes("DELETE FROM org_members WHERE org_id = ?"))).toBe(
      true,
    );
  });

  it("completes (frees the user uniques) even with an owned org present", async () => {
    const kv = makeKvStub(50);
    const { db, executed } = makeAccountD1((sql) => {
      if (sql.includes("SELECT id, owner_id FROM orgs WHERE owner_id")) {
        return [{ id: "org_1", owner_id: "usr_1" }];
      }
      if (sql.includes("role = 'admin' AND user_id != ?")) return [{ user_id: "usr_2" }];
      return [];
    });
    const result = await deleteAccountCascade(makeEnv(db, kv.kv), "usr_1", mockLogger);
    expect(result.success).toBe(true);
    expect(result.success && result.data.residuals).toEqual([]);
    // The user row is deleted last — this frees email/username/token_hash/github_id.
    expect(executed.some((s) => s.sql.includes("DELETE FROM users WHERE id = ?"))).toBe(true);
  });
});

describe("deleteAccountCascade and PostHog (SI-185)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  function posthogEnv(db: D1Database, kv: KVNamespace): Env {
    return {
      ...makeEnv(db, kv),
      POSTHOG_PERSONAL_API_KEY: "phx_test",
      POSTHOG_PROJECT_ID: "12345",
    } as Env;
  }

  it("asks PostHog to delete the person and still completes", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const { db, executed } = makeAccountD1(() => []);
    const result = await deleteAccountCascade(
      posthogEnv(db, makeKvStub(2).kv),
      "usr_1",
      mockLogger,
    );
    expect(result.success && result.data.residuals).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(executed.some((s) => s.sql.includes("DELETE FROM users WHERE id = ?"))).toBe(true);
  });

  it("retains the user row for a re-drive when PostHog is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 503 })),
    );
    const { db, executed } = makeAccountD1(() => []);
    const result = await deleteAccountCascade(
      posthogEnv(db, makeKvStub(2).kv),
      "usr_1",
      mockLogger,
    );
    expect(result.success && result.data.residuals).toContain("account:posthog-person");
    expect(executed.some((s) => s.sql.includes("DELETE FROM users WHERE id = ?"))).toBe(false);
  });

  it("does not hold the erasure back when PostHog refuses the key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 401 })),
    );
    const { db } = makeAccountD1(() => []);
    const result = await deleteAccountCascade(
      posthogEnv(db, makeKvStub(2).kv),
      "usr_1",
      mockLogger,
    );
    expect(result.success && result.data.residuals).toEqual([]);
  });
});

describe("deleteAccountCascade and the UsageMeter Durable Object", () => {
  // The counter is keyed on the ENFORCEMENT subject (PRD §4a): a person's own
  // instance, or an org's when the org is positively known to be paid. Erasure
  // therefore has to reach exactly one of those and never the other.

  it("purges the counter named for the erased user", async () => {
    const kv = makeKvStub(50);
    const { db } = makeAccountD1(() => []);
    const meter = makeDoNamespaceStub();

    const result = await deleteAccountCascade(makeEnv(db, kv.kv, meter.ns), "usr_1", mockLogger);

    expect(result.success && result.data.residuals).toEqual([]);
    expect(meter.purged).toEqual(["user:usr_1"]);
  });

  it("purges an empty org's counter, and nothing belonging to a person", async () => {
    const kv = makeKvStub(50);
    const { db } = makeAccountD1((sql) => {
      if (sql.includes("SELECT id, owner_id FROM orgs WHERE owner_id")) {
        return [{ id: "org_1", owner_id: "usr_1" }];
      }
      // No admin, no member: the org is empty and goes with the account.
      return [];
    });
    const meter = makeDoNamespaceStub();

    await deleteAccountCascade(makeEnv(db, kv.kv, meter.ns), "usr_1", mockLogger);

    // Both, and only these two: the org's own counter and the erased user's.
    // A bare id would have made these one instance, so deleting an org would
    // have erased the allowance of everyone who ever spent inside it — people
    // whose usage is charged to `user:<id>` precisely so an org cannot be used
    // to reset it.
    expect(meter.purged.sort()).toEqual(["org:org_1", "user:usr_1"]);
  });

  it("leaves a surviving org's counter alone when ownership is only transferred", async () => {
    const kv = makeKvStub(50);
    const { db } = makeAccountD1((sql) => {
      if (sql.includes("SELECT id, owner_id FROM orgs WHERE owner_id")) {
        return [{ id: "org_1", owner_id: "usr_1" }];
      }
      if (sql.includes("role = 'admin' AND user_id != ?")) return [{ user_id: "usr_2" }];
      return [];
    });
    const meter = makeDoNamespaceStub();

    await deleteAccountCascade(makeEnv(db, kv.kv, meter.ns), "usr_1", mockLogger);

    // The org survives with a new owner, so its consumption must survive too —
    // a change of owner is not a fresh monthly allowance. Only the departing
    // user's own counter goes.
    expect(meter.purged).toEqual(["user:usr_1"]);
  });

  it("reports a failed purge as a residual and retains the user row", async () => {
    const kv = makeKvStub(50);
    const { db, executed } = makeAccountD1(() => []);
    const failing = {
      idFromName: (name: string) => ({ name }),
      get: () => ({
        purge: async () => {
          throw new Error("durable object unavailable");
        },
      }),
    } as unknown as DurableObjectNamespace;

    const result = await deleteAccountCascade(makeEnv(db, kv.kv, failing), "usr_1", mockLogger);

    expect(result.success).toBe(true);
    expect(result.success && result.data.residuals).toContain("do:UsageMeter:user:usr_1");
    // A counter stranded under a deleted account is not erasure; the row stays
    // so a re-drive can finish the job.
    expect(executed.some((s) => s.sql.includes("DELETE FROM users WHERE id = ?"))).toBe(false);
  });

  it("retains the org row when its counter could not be purged", async () => {
    const kv = makeKvStub(50);
    const { db, executed } = makeAccountD1((sql) => {
      if (sql.includes("SELECT id, owner_id FROM orgs WHERE owner_id")) {
        return [{ id: "org_1", owner_id: "usr_1" }];
      }
      return [];
    });
    const failing = {
      idFromName: (name: string) => ({ name }),
      get: (id: { name: string }) => ({
        purge: async () => {
          if (id.name === "org:org_1") throw new Error("durable object unavailable");
        },
      }),
    } as unknown as DurableObjectNamespace;

    const result = await deleteAccountCascade(makeEnv(db, kv.kv, failing), "usr_1", mockLogger);

    expect(result.success && result.data.residuals).toContain("do:UsageMeter:org:org_1");
    // The orgs row is how step 4 finds this org again (`WHERE owner_id = ?`),
    // so dropping it would leave `org:org_1` with nothing that can ever name it
    // and a residual no re-drive could clear.
    expect(executed.some((s) => s.sql.includes("DELETE FROM orgs WHERE id = ?"))).toBe(false);
  });

  it("completes without the binding, as a minimal deployment has none", async () => {
    const kv = makeKvStub(50);
    const { db } = makeAccountD1(() => []);

    const result = await deleteAccountCascade(makeEnv(db, kv.kv), "usr_1", mockLogger);

    expect(result.success && result.data.residuals).toEqual([]);
  });
});

describe("deleteAccountCascade withdraws the account's org invites against real SQLite (SI-274)", () => {
  type Raw = ReturnType<typeof makeSqliteD1>["raw"];
  const GONE = "usr_gone";

  function seedUser(raw: Raw, id: string): void {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(id, `${id}@example.com`, id.replace(/_/g, "-"), `hash_${id}`);
  }

  async function seeded() {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, GONE);
    seedUser(raw, "usr_owner");
    const orgIds: string[] = [];
    for (const slug of ["acme", "globex"]) {
      const org = await createOrg(db, mockLogger, "usr_owner", slug, slug);
      if (!org.success) throw org.error;
      await addOrgMember(db, mockLogger, org.data.id, GONE, "admin");
      await addOrgMember(db, mockLogger, org.data.id, "usr_owner", "admin");
      orgIds.push(org.data.id);
    }
    const [acme = "", globex = ""] = orgIds;
    const invite = (orgId: string, invitedBy: string, email: string) =>
      createOrgInvite(db, { orgId, email, role: "member", invitedBy, limit: 10 });
    const sent = [
      await invite(acme, GONE, "a@acme.test"),
      await invite(globex, GONE, "b@globex.test"),
    ];
    const accepted = await invite(acme, GONE, "c@acme.test");
    raw
      .prepare("UPDATE org_invites SET accepted_at = ?, accepted_user_id = ? WHERE id = ?")
      .run(new Date().toISOString(), "usr_owner", accepted.id);
    const bystander = await invite(acme, "usr_owner", "d@acme.test");
    return { db, raw, sent, untouched: [accepted, bystander], orgIds };
  }

  function withdrawalAudits(raw: Raw) {
    return raw
      .prepare(
        `SELECT id, actor_type, actor_id, subject, org_id, project_id, detail, created_at
           FROM audit_log WHERE action = 'org_invite.withdrawn' ORDER BY subject`,
      )
      .all() as Array<Record<string, string | null>>;
  }

  /** Every write to `audit_log` fails, as a full or broken audit table would. */
  function failingAudit(db: D1Database): D1Database {
    return new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) =>
          target.prepare(
            sql.replace(/^\s*INSERT INTO audit_log\b/, "INSERT INTO no_such_audit_log"),
          );
      },
    });
  }

  it("removes the account's change email settings, in D1 and any left in KV (SI-354)", async () => {
    const { db, raw } = await seeded();
    const kv = makeKvStub(50);
    const env = makeEnv(db, kv.kv);
    expect(
      await setChangeNotificationPrefs(
        env,
        GONE,
        { reviewBlocking: true, merged: true },
        mockLogger,
      ),
    ).toBe(true);
    expect(
      await setChangeNotificationPrefs(
        env,
        "usr_owner",
        { reviewBlocking: true, merged: false },
        mockLogger,
      ),
    ).toBe(true);
    await kv.kv.put(legacyChangeNotificationPrefsKey(GONE), "{}");

    const result = await deleteAccountCascade(env, GONE, mockLogger);
    expect(result.success).toBe(true);
    const rows = raw
      .prepare("SELECT user_id FROM change_notification_prefs ORDER BY user_id")
      .all() as Array<{ user_id: string }>;
    expect(rows.map((row) => row.user_id)).toEqual(["usr_owner"]);
    expect(kv.store.has(legacyChangeNotificationPrefsKey(GONE))).toBe(false);
  });

  it("keeps the user row for a re-drive when the old KV settings can't be removed (SI-354)", async () => {
    const { db } = await seeded();
    const kv = makeKvStub(50);
    const failing = {
      ...kv.kv,
      delete: async (key: string) => {
        if (key === legacyChangeNotificationPrefsKey(GONE)) throw new Error("KV unavailable");
        return kv.kv.delete(key);
      },
    } as KVNamespace;
    const result = await deleteAccountCascade(makeEnv(db, failing), GONE, mockLogger);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.residuals).toContain("account:change-notification-settings");
      expect(result.data.residuals).toContain("account:user-row-retained-pending-residuals");
    }
  });

  it("withdraws every unused invite it sent, each with one audit row", async () => {
    const { db, raw, sent, untouched } = await seeded();
    const result = await deleteAccountCascade(makeEnv(db, makeKvStub(50).kv), GONE, mockLogger);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.residuals).not.toContain("account:org-invites");

    for (const invite of sent) {
      expect((await getOrgInvite(db, invite.id))?.withdrawnAt).not.toBeNull();
    }
    for (const invite of untouched) {
      expect((await getOrgInvite(db, invite.id))?.withdrawnAt).toBeNull();
    }
    const audits = withdrawalAudits(raw);
    expect(audits.map((a) => [a.subject, a.org_id])).toEqual(
      sent
        .map((invite) => [invite.id, invite.orgId])
        .sort(([a], [b]) => ((a ?? "") < (b ?? "") ? -1 : 1)),
    );
    for (const audit of audits) {
      expect(audit.id).toMatch(/^aud_[0-9a-f]{32}$/);
      expect(audit.actor_type).toBe("system");
      expect(audit.actor_id).toBeNull();
      expect(audit.project_id).toBeNull();
      expect(JSON.parse(audit.detail ?? "")).toEqual({ via: "account.deleted" });
      expect(audit.created_at).toBe((await getOrgInvite(db, audit.subject ?? ""))?.withdrawnAt);
    }
  });

  it("withdraws nothing when the audit rows can't be written, and the re-drive does both", async () => {
    const { db, raw, sent } = await seeded();
    const first = await deleteAccountCascade(
      makeEnv(failingAudit(db), makeKvStub(50).kv),
      GONE,
      mockLogger,
    );
    expect(first.success).toBe(true);
    if (first.success) expect(first.data.residuals).toContain("account:org-invites");
    for (const invite of sent) {
      expect((await getOrgInvite(db, invite.id))?.withdrawnAt).toBeNull();
    }
    expect(withdrawalAudits(raw)).toEqual([]);
    expect(raw.prepare("SELECT id FROM users WHERE id = ?").get(GONE)).toBeDefined();

    // The re-drive finds them still open, so it withdraws and audits each once.
    const again = await deleteAccountCascade(makeEnv(db, makeKvStub(50).kv), GONE, mockLogger);
    expect(again.success).toBe(true);
    if (again.success) expect(again.data.residuals).not.toContain("account:org-invites");
    for (const invite of sent) {
      expect((await getOrgInvite(db, invite.id))?.withdrawnAt).not.toBeNull();
    }
    expect(
      withdrawalAudits(raw)
        .map((a) => a.subject)
        .sort(),
    ).toEqual(sent.map((invite) => invite.id).sort());
  });
});
