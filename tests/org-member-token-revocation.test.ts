/**
 * Removing someone from an org revokes their API tokens bound to that org, in
 * the same batch as the removal, and the removal's audit entry lists them
 * (SI-428). Their other tokens (unbound, bound to another org or to a
 * project), agents and OAuth grants are left alone. Runs the whole Worker
 * over SQLite with the production migrations.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// Their log lines say nothing here.
vi.mock("../src/utils/logger", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/logger")>();
  const silent: import("../src/utils/logger").Logger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    fatal: () => {},
    child: () => silent,
  };
  return { ...actual, createLogger: () => silent };
});

import worker from "../src/index";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { addOrgMember, createOrg, removeOrgMember } from "../src/storage/orgs";
import type { BoundCredentialBinding, Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ component: "org-member-token-revocation" });
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let acme = "";
let globex = "";
/** Each token's plaintext and id, by name. */
const tokens: Record<string, { plaintext: string; id: string }> = {};

function must<T>(result: { success: true; data: T } | { success: false; error: Error }): T {
  if (!result.success) throw result.error;
  return result.data;
}

async function mint(name: string, userId: string, binding?: BoundCredentialBinding) {
  const created = must(
    await createApiToken(env.DB, logger, {
      userId,
      name,
      scope: "read_write",
      ...(binding !== undefined ? { binding } : {}),
    }),
  );
  tokens[name] = { plaintext: created.plaintext, id: created.token.id };
}

async function call(token: string, method: string, path: string): Promise<Response> {
  return worker.fetch(
    new Request(`https://stratum.test${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
    }),
    env,
    ctx,
  );
}

function revokedAt(name: string): string | null {
  const id = tokens[name]?.id ?? "";
  return (
    raw.prepare("SELECT revoked_at FROM api_tokens WHERE id = ?").get(id) as {
      revoked_at: string | null;
    }
  ).revoked_at;
}

function auditRows(action: string): Array<{ actor_id: string; subject: string; detail: unknown }> {
  return (
    raw
      .prepare("SELECT actor_id, subject, detail FROM audit_log WHERE action = ? ORDER BY rowid")
      .all(action) as Array<{ actor_id: string; subject: string; detail: string }>
  ).map((row) => ({ ...row, detail: JSON.parse(row.detail) as unknown }));
}

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = { DB: sqlite.db, STATE: makeFakeKV(), ARTIFACTS: {} } as unknown as Env;
  for (const who of ["olive", "ada", "max", "otto"]) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(`usr_${who}`, `${who}@example.com`, who, await hashToken(`legacy-${who}`));
  }
  // olive owns both orgs; ada is acme's second admin; max is in both.
  acme = must(await createOrg(env.DB, logger, "usr_olive", "Acme", "acme")).id;
  globex = must(await createOrg(env.DB, logger, "usr_olive", "Globex", "globex")).id;
  await addOrgMember(env.DB, logger, acme, "usr_olive", "admin");
  await addOrgMember(env.DB, logger, acme, "usr_ada", "admin");
  await addOrgMember(env.DB, logger, acme, "usr_max", "member");
  await addOrgMember(env.DB, logger, globex, "usr_olive", "admin");
  await addOrgMember(env.DB, logger, globex, "usr_max", "member");

  await mint("ada", "usr_ada");
  await mint("olive acme", "usr_olive", { kind: "org", orgId: acme });
  await mint("max acme", "usr_max", { kind: "org", orgId: acme });
  await mint("max acme 2", "usr_max", { kind: "org", orgId: acme });
  await mint("max globex", "usr_max", { kind: "org", orgId: globex });
  await mint("max unbound", "usr_max");
  await mint("max project", "usr_max", {
    kind: "project",
    projectId: "0f8fad5b-d9cb-469f-a165-70867728950e",
  });
  // Already revoked before the removal: not revoked again, not listed.
  await mint("max acme old", "usr_max", { kind: "org", orgId: acme });
  raw
    .prepare("UPDATE api_tokens SET revoked_at = '2026-12-01T00:00:00.000Z' WHERE id = ?")
    .run(tokens["max acme old"]?.id ?? "");
});

describe("removing a member from an org", () => {
  it("revokes their tokens bound to that org and lists them in the audit entry", async () => {
    const res = await call(tokens.ada?.plaintext ?? "", "DELETE", "/api/orgs/acme/members/usr_max");
    expect(res.status).toBe(200);

    expect(revokedAt("max acme")).not.toBeNull();
    expect(revokedAt("max acme 2")).not.toBeNull();
    expect(revokedAt("max acme old")).toBe("2026-12-01T00:00:00.000Z");
    // Their other tokens stay live.
    expect(revokedAt("max globex")).toBeNull();
    expect(revokedAt("max unbound")).toBeNull();
    expect(revokedAt("max project")).toBeNull();

    const expected = [tokens["max acme"]?.id, tokens["max acme 2"]?.id].sort();
    expect(auditRows("org.member.removed")).toEqual([
      {
        actor_id: "usr_ada",
        subject: acme,
        detail: { userId: "usr_max", previousRole: "member", revokedTokenIds: expected },
      },
    ]);

    // The revoked token is refused at sign-in; the one bound to the other org
    // still signs in.
    expect((await call(tokens["max acme"]?.plaintext ?? "", "GET", "/api/orgs/acme")).status).toBe(
      401,
    );
    expect(
      (await call(tokens["max globex"]?.plaintext ?? "", "GET", "/api/orgs/globex")).status,
    ).not.toBe(401);
  });

  it("records an empty list when they held no token bound to the org", async () => {
    await addOrgMember(env.DB, logger, acme, "usr_otto", "member");
    const res = await call(
      tokens.ada?.plaintext ?? "",
      "DELETE",
      "/api/orgs/acme/members/by-username/otto",
    );
    expect(res.status).toBe(200);
    expect(auditRows("org.member.removed")).toEqual([
      {
        actor_id: "usr_ada",
        subject: acme,
        detail: { userId: "usr_otto", previousRole: "member", revokedTokenIds: [] },
      },
    ]);
  });

  it("revokes them when the member leaves on their own", async () => {
    const res = await call(
      tokens["max unbound"]?.plaintext ?? "",
      "DELETE",
      "/api/orgs/acme/members/usr_max",
    );
    expect(res.status).toBe(200);
    expect(revokedAt("max acme")).not.toBeNull();
    expect(revokedAt("max globex")).toBeNull();
    expect(revokedAt("max unbound")).toBeNull();
  });

  it("leaves the agents and OAuth grants alone", async () => {
    const agent = must(await createAgent(env.DB, "usr_max", "max-bot", logger));
    const result = must(
      await removeOrgMember(env.DB, logger, acme, "usr_max", {
        actorType: "user",
        actorId: "usr_ada",
        detail: { via: "member_removed", invitedBy: "usr_max" },
      }),
    );
    expect(result.outcome).toBe("removed");
    expect(result.revokedTokenIds).toEqual(
      [tokens["max acme"]?.id, tokens["max acme 2"]?.id].sort(),
    );
    expect(
      (
        raw.prepare("SELECT COUNT(*) AS n FROM agents WHERE id = ?").get(agent.agent.id) as {
          n: number;
        }
      ).n,
    ).toBe(1);
  });

  it("revokes nothing when the removal is refused", async () => {
    // The owner can't be removed: their token bound to the org stays live.
    const res = await call(
      tokens.ada?.plaintext ?? "",
      "DELETE",
      "/api/orgs/acme/members/usr_olive",
    );
    expect(res.status).toBe(409);
    expect(revokedAt("olive acme")).toBeNull();
    const refused = must(
      await removeOrgMember(env.DB, logger, acme, "usr_olive", {
        actorType: "user",
        actorId: "usr_ada",
        detail: { via: "member_removed", invitedBy: "usr_olive" },
      }),
    );
    expect(refused).toMatchObject({ outcome: "owner", revokedTokenIds: [] });
    expect(revokedAt("olive acme")).toBeNull();
    expect(auditRows("org.member.removed")).toEqual([]);
  });

  it("revokes a non-member's leftover token bound to the org, with a token entry", async () => {
    // otto is not in acme but holds a live token bound to it, as a member
    // removed before removals revoked them would.
    await mint("otto acme", "usr_otto", { kind: "org", orgId: acme });
    const res = await call(
      tokens.ada?.plaintext ?? "",
      "DELETE",
      "/api/orgs/acme/members/usr_otto",
    );
    expect(res.status).toBe(200);
    expect(revokedAt("otto acme")).not.toBeNull();
    expect(auditRows("org.member.removed")).toEqual([]);
    expect(auditRows("token.revoked")).toEqual([
      {
        actor_id: "usr_ada",
        subject: tokens["otto acme"]?.id,
        detail: { userId: "usr_otto", via: "org_member_removed" },
      },
    ]);
  });
});
