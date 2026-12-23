/**
 * SI-429: the token and account routes in `src/routes/users.ts`, end to end.
 *
 * Driven through the whole Worker (`src/index.ts`): the real auth middleware,
 * real SQLite with every migration applied, an in-memory KV for projects and
 * org settings, and a recording email binding. The properties that matter here
 * are about credentials changing state — a revoked or rotated credential
 * stops at once, someone else's token cannot be touched, an erased account's
 * sessions and tokens die with it — and each is only observable with the whole
 * request path in place, so every test checks the credential by USING it.
 *
 * Storage failures are produced on the real database (a trigger that aborts a
 * write, a dropped table, a statement that throws), never by mocking the
 * storage layer, so the route's answer is checked against what SQLite did.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { securityNoticeLimitKey } from "../src/services/security-notices";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { createDeletionJob } from "../src/storage/deletion-jobs";
import { orgTokenLifetimeKey } from "../src/storage/org-token-lifetime";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import { rotateUserToken } from "../src/storage/users";
import type { BoundCredentialBinding, Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const ORIGIN = "http://localhost";
const FROM = "noreply@stratum.test";

interface SentEmail {
  to: string;
  subject: string;
  text: string;
}

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

/** One isolated instance: database, KV, mailbox and the ids the tests use. */
interface World {
  env: Env;
  raw: Raw;
  kv: ReturnType<typeof makeFakeKV>;
  sent: SentEmail[];
  /** Background work (`waitUntil`) the last requests scheduled. */
  pending: Promise<unknown>[];
  orgs: { acme: string; solo: string; limited: string; initech: string };
  /** The owner's legacy key, revealed by a rotation at setup. */
  legacy: string;
  /** A browser session cookie per user. */
  sessions: Record<"owner" | "bob" | "carol" | "other", string>;
}

let w: World;

function project(overrides: Partial<ProjectEntry> & { id: string; slug: string }): ProjectEntry {
  return {
    name: overrides.slug,
    namespace: "@owner",
    ownerId: "usr_owner",
    ownerType: "user",
    remote: `https://acct.artifacts.cloudflare.net/git/x/${overrides.id}.git`,
    createdAt: new Date().toISOString(),
    visibility: "private",
    ...overrides,
  };
}

async function makeWorld(): Promise<World> {
  const { db, raw } = makeSqliteD1();
  const kv = makeFakeKV();
  const sent: SentEmail[] = [];
  const env = {
    DB: db,
    STATE: kv,
    // The account cascade asks Artifacts to delete owned repos; none exist here.
    ARTIFACTS: { delete: async () => true },
    EMAIL: {
      send: vi.fn(async (message: SentEmail) => {
        sent.push(message);
      }),
    },
    EMAIL_FROM_ADDRESS: FROM,
  } as unknown as Env;

  for (const [id, username] of [
    ["usr_owner", "owner"],
    ["usr_bob", "bob"],
    ["usr_carol", "carol"],
    ["usr_other", "other"],
  ] as const) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@example.com`, username, await hashToken(`unseen-${id}`))
      .run();
  }

  const orgs = { acme: "", solo: "", limited: "", initech: "" };
  for (const [key, owner, slug] of [
    ["acme", "usr_owner", "acme"],
    ["solo", "usr_owner", "solo"],
    ["limited", "usr_owner", "limited"],
    ["initech", "usr_other", "initech"],
  ] as const) {
    const org = await createOrg(db, logger, owner, slug, slug);
    if (!org.success) throw org.error;
    orgs[key] = org.data.id;
    // `createOrg` records the owner but no membership row; add it the way the
    // org-creation route does.
    await addOrgMember(db, logger, org.data.id, owner, "admin");
  }
  // acme has other people in it: bob (a member, and the lowest id) and carol
  // (an admin). solo has nobody but its owner.
  await addOrgMember(db, logger, orgs.acme, "usr_bob", "member");
  await addOrgMember(db, logger, orgs.acme, "usr_carol", "admin");
  // limited caps tokens that reach it at 30 days (SI-403).
  await kv.put(
    orgTokenLifetimeKey(orgs.limited),
    JSON.stringify({ maxDays: 30, setBy: "usr_owner", setAt: new Date().toISOString() }),
  );

  for (const entry of [
    project({ id: "proj_mine", slug: "mine" }),
    project({ id: "proj_secret", slug: "secret", namespace: "@other", ownerId: "usr_other" }),
    project({
      id: "proj_limited",
      slug: "app",
      namespace: "@limited",
      ownerId: orgs.limited,
      ownerType: "org",
    }),
  ]) {
    await kv.put(`project:${entry.namespace}:${entry.slug}`, JSON.stringify(entry));
  }

  const rotated = await rotateUserToken(db, "usr_owner", logger);
  if (!rotated.success) throw rotated.error;

  const sessions = { owner: "", bob: "", carol: "", other: "" };
  for (const key of Object.keys(sessions) as Array<keyof typeof sessions>) {
    const session = await createSession(db, `usr_${key}`, logger);
    if (!session.success) throw session.error;
    sessions[key] = `stratum_session=${session.data.id}`;
  }

  return { env, raw, kv, sent, pending: [], orgs, legacy: rotated.data, sessions };
}

let originalFetch: typeof fetch;
beforeAll(() => {
  // Nothing on these routes should reach the network; fail loudly if one does.
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async () => new Response("unexpected", { status: 599 })) as never;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(async () => {
  vi.clearAllMocks();
  w = await makeWorld();
});

type Auth = { session: string } | { bearer: string } | Record<string, never>;

async function call(
  method: string,
  path: string,
  auth: Auth,
  body?: unknown,
  opts: { form?: Record<string, string>; rawBody?: string } = {},
): Promise<Response> {
  const headers = new Headers();
  if ("session" in auth) {
    headers.set("Cookie", auth.session);
    headers.set("Origin", ORIGIN);
  }
  if ("bearer" in auth) headers.set("Authorization", `Bearer ${auth.bearer}`);
  let requestBody: string | undefined;
  if (opts.form !== undefined) {
    headers.set("Content-Type", "application/x-www-form-urlencoded");
    requestBody = new URLSearchParams(opts.form).toString();
  } else if (opts.rawBody !== undefined) {
    headers.set("Content-Type", "application/json");
    requestBody = opts.rawBody;
  } else if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    requestBody = JSON.stringify(body);
  }
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      w.pending.push(promise);
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  return await app.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, body: requestBody }),
    w.env,
    ctx,
  );
}

/** Let everything the requests so far scheduled past their response finish. */
async function settle(): Promise<void> {
  while (w.pending.length > 0) await Promise.allSettled(w.pending.splice(0));
}

const session = (who: keyof World["sessions"] = "owner") => ({ session: w.sessions[who] });
const bearer = (token: string) => ({ bearer: token });

/** Who a credential authenticates as, or its status when it is refused. */
async function whoami(auth: Auth): Promise<string | number> {
  const res = await call("GET", "/api/users/me", auth);
  if (res.status !== 200) return res.status;
  return ((await res.json()) as { id: string }).id;
}

async function mint(body: Record<string, unknown>): Promise<Response> {
  return await call("POST", "/api/users/me/tokens", session(), body);
}

async function mintOk(
  body: Record<string, unknown>,
): Promise<{ id: string; plaintext: string; token: Record<string, unknown> }> {
  const res = await mint(body);
  expect(res.status).toBe(201);
  const json = (await res.json()) as { token: { id: string }; plaintext: string };
  return { id: json.token.id, plaintext: json.plaintext, token: json.token };
}

/** A token minted straight into storage for someone, without a request. */
async function seedToken(
  userId: string,
  opts: { scope?: "read" | "read_write"; binding?: BoundCredentialBinding } = {},
): Promise<{ id: string; plaintext: string }> {
  const created = await createApiToken(w.env.DB, logger, {
    userId,
    name: `seed-${Math.random()}`,
    scope: opts.scope ?? "read_write",
    ...(opts.binding !== undefined ? { binding: opts.binding } : {}),
  });
  if (!created.success) throw created.error;
  return { id: created.data.token.id, plaintext: created.data.plaintext };
}

function tokenRows(userId = "usr_owner"): Array<{ id: string; revoked_at: string | null }> {
  return w.raw
    .prepare("SELECT id, revoked_at FROM api_tokens WHERE user_id = ? ORDER BY id")
    .all(userId) as Array<{ id: string; revoked_at: string | null }>;
}

function legacyHash(userId = "usr_owner"): string {
  return (
    w.raw.prepare("SELECT token_hash FROM users WHERE id = ?").get(userId) as {
      token_hash: string;
    }
  ).token_hash;
}

function auditActions(action: string): Array<{ actor_id: string | null; subject: string | null }> {
  return w.raw
    .prepare("SELECT actor_id, subject FROM audit_log WHERE action = ? ORDER BY rowid")
    .all(action) as Array<{ actor_id: string | null; subject: string | null }>;
}

/** Make every write matching `when` on `table` fail, as a storage error would. */
function failWrites(table: string, when: "INSERT" | "UPDATE" | "DELETE", column?: string): void {
  const of = column !== undefined ? ` OF ${column}` : "";
  w.raw.exec(
    `CREATE TRIGGER fail_${table}_${when.toLowerCase()} BEFORE ${when}${of} ON ${table}
     BEGIN SELECT RAISE(ABORT, 'injected storage failure'); END;`,
  );
}

/** A database whose statements matching `pattern` throw when run, as a D1 outage would. */
function failingStatements(db: D1Database, pattern: RegExp): D1Database {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "prepare") return Reflect.get(target, prop, receiver);
      return (sql: string) => {
        const real = target.prepare(sql);
        if (!pattern.test(sql)) return real;
        const boom = async (): Promise<never> => {
          throw new Error("injected D1 failure");
        };
        const stmt = { bind: () => stmt, run: boom, first: boom, all: boom, raw: boom };
        return stmt;
      };
    },
  });
}

// ---------------------------------------------------------------------------
// POST /api/users/me/tokens
// ---------------------------------------------------------------------------

describe("creating a token", () => {
  it("mints a working read token by default, and a read token cannot write", async () => {
    const { id, plaintext, token } = await mintOk({ name: "  ci  " });
    expect(token).toMatchObject({ name: "ci", scope: "read" });
    expect(token).not.toHaveProperty("binding");
    expect(w.raw.prepare("SELECT scope FROM api_tokens WHERE id = ?").get(id)).toEqual({
      scope: "read",
    });

    expect(await whoami(bearer(plaintext))).toBe("usr_owner");
    const write = await call("POST", "/api/projects/@owner/mine/issues", bearer(plaintext), {
      title: "from a read token",
    });
    expect(write.status).toBe(403);
    expect(await write.json()).toMatchObject({ code: "TOKEN_SCOPE_INSUFFICIENT" });
  });

  it("mints a read_write token that can write", async () => {
    const { plaintext, token } = await mintOk({ name: "deploy", scope: "read_write" });
    expect(token).toMatchObject({ scope: "read_write" });
    const write = await call("POST", "/api/projects/@owner/mine/issues", bearer(plaintext), {
      title: "from a read_write token",
    });
    expect(write.status).toBe(201);
  });

  it("records the expiry it was asked for", async () => {
    const before = Date.now();
    const { token } = await mintOk({ name: "short", expiresInDays: 7 });
    const expiresAt = Date.parse(String(token.expiresAt));
    const sevenDays = 7 * 24 * 60 * 60 * 1000;
    expect(expiresAt).toBeGreaterThanOrEqual(before + sevenDays - 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + sevenDays + 1000);
  });

  it("accepts a 100-character name and refuses a 101-character one, minting nothing", async () => {
    await mintOk({ name: "n".repeat(100) });
    const res = await mint({ name: "n".repeat(101) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("at most 100 characters");
    expect(tokenRows()).toHaveLength(1);
  });

  it.each([
    ["a number", 42],
    ["null", null],
  ])("refuses a name that is %s", async (_label, name) => {
    const res = await mint({ name });
    expect(res.status).toBe(400);
    expect(tokenRows()).toHaveLength(0);
  });

  it("refuses an array body", async () => {
    const res = await call("POST", "/api/users/me/tokens", session(), undefined, {
      rawBody: "[]",
    });
    expect(res.status).toBe(400);
    expect(tokenRows()).toHaveLength(0);
  });

  it("refuses a body over the size limit before reading it as a token", async () => {
    const res = await mint({ name: "ci", padding: "x".repeat(5000) });
    expect(res.status).toBe(413);
    expect(tokenRows()).toHaveLength(0);
  });

  it("emails the owner exactly once, naming the token and what it is limited to", async () => {
    await mintOk({ name: "buildkite", scope: "read_write", project: "@owner/mine" });
    await settle();
    expect(w.sent).toHaveLength(1);
    const [email] = w.sent;
    expect(email?.to).toBe("owner@example.com");
    expect(`${email?.subject}\n${email?.text}`).toContain("buildkite");
    expect(email?.text).toContain("@owner/mine");
    // Not one sent and a second held back by the per-kind window: one notice in all.
    const limiter = JSON.parse(
      (await w.kv.get(securityNoticeLimitKey("api_token", "usr_owner"))) ?? "{}",
    ) as { held?: number };
    expect(limiter.held).toBe(0);
  });

  it("sends no email when the token is refused", async () => {
    await mint({ name: "n".repeat(101) });
    await mint({ name: "x", project: "@other/secret" });
    await settle();
    expect(w.sent).toHaveLength(0);
  });

  describe("bound to a project", () => {
    it("binds to a project the caller can read, and labels it", async () => {
      const { token, plaintext } = await mintOk({ name: "p", project: "@owner/mine" });
      expect(token).toMatchObject({
        binding: { kind: "project", projectId: "proj_mine", label: "@owner/mine" },
      });
      // A project-bound token learns about no organization from whoami.
      const me = await call("GET", "/api/users/me", bearer(plaintext));
      expect(((await me.json()) as { orgs: unknown[] }).orgs).toEqual([]);
    });

    it("refuses a project the caller cannot read exactly as one that does not exist", async () => {
      const hidden = await mint({ name: "x", project: "@other/secret" });
      const missing = await mint({ name: "x", project: "@other/nope" });
      expect(hidden.status).toBe(404);
      expect(missing.status).toBe(404);
      const hiddenBody = (await hidden.json()) as { error: string; code: string };
      const missingBody = (await missing.json()) as { error: string; code: string };
      expect(hiddenBody.code).toBe("NOT_FOUND");
      expect(missingBody.code).toBe("NOT_FOUND");
      // Same wording apart from the path the caller typed: nothing confirms it exists.
      expect(hiddenBody.error.replace("@other/secret", "P")).toBe(
        missingBody.error.replace("@other/nope", "P"),
      );
      expect(tokenRows()).toHaveLength(0);
    });

    it("refuses a malformed project path with a 400", async () => {
      const res = await mint({ name: "x", project: "not-a-path" });
      expect(res.status).toBe(400);
      expect(tokenRows()).toHaveLength(0);
    });

    it("refuses a project and an org at once", async () => {
      const res = await mint({ name: "x", project: "@owner/mine", org: "acme" });
      expect(res.status).toBe(400);
      expect(tokenRows()).toHaveLength(0);
    });

    it("answers 500 and mints nothing when the project record cannot be read", async () => {
      await w.kv.put("project:@owner:mine", "{corrupt");
      const res = await mint({ name: "x", project: "@owner/mine" });
      expect(res.status).toBe(500);
      // The fixed body: nothing about the stored record leaves the server.
      expect(((await res.json()) as { error: string }).error).toBe("Internal error");
      expect(tokenRows()).toHaveLength(0);
    });
  });

  describe("bound to an org", () => {
    it("binds to the caller's own org, and whoami then lists only that org", async () => {
      const { token, plaintext } = await mintOk({ name: "o", org: "acme" });
      expect(token).toMatchObject({ binding: { kind: "org", orgId: w.orgs.acme, label: "@acme" } });
      const me = await call("GET", "/api/users/me", bearer(plaintext));
      expect(me.status).toBe(200);
      expect(((await me.json()) as { orgs: unknown[] }).orgs).toEqual([
        { slug: "acme", role: "admin" },
      ]);
    });

    it("refuses an org the caller is not in as if it did not exist", async () => {
      const res = await mint({ name: "o", org: "initech" });
      expect(res.status).toBe(404);
      expect(tokenRows()).toHaveLength(0);
    });

    describe("over the org's token lifetime limit (SI-403)", () => {
      it.each([
        ["no expiry", {}],
        ["a 90-day expiry", { expiresInDays: 90 }],
      ])("refuses an org binding with %s, naming the limit", async (_label, extra) => {
        const res = await mint({ name: "o", org: "limited", ...extra });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({
          code: "TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT",
          org: "limited",
          maxTokenLifetimeDays: 30,
        });
        expect(tokenRows()).toHaveLength(0);
        await settle();
        expect(w.sent).toHaveLength(0);
      });

      it("refuses a binding to one of the org's projects the same way", async () => {
        const res = await mint({ name: "p", project: "@limited/app" });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: "TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT" });
        expect(tokenRows()).toHaveLength(0);
      });

      it("allows a token that expires within the limit", async () => {
        const { token } = await mintOk({ name: "o", org: "limited", expiresInDays: 30 });
        expect(token).toMatchObject({ binding: { kind: "org", orgId: w.orgs.limited } });
      });

      it("does not refuse an account-wide token at mint time", async () => {
        await mintOk({ name: "everything" });
      });

      it("fails closed with a 503 when the limit cannot be read", async () => {
        await w.kv.put(orgTokenLifetimeKey(w.orgs.limited), "{not json");
        const res = await mint({ name: "o", org: "limited", expiresInDays: 30 });
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({
          code: "TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT",
          org: "limited",
          maxTokenLifetimeDays: null,
        });
        expect(tokenRows()).toHaveLength(0);
      });
    });
  });

  it("answers 500 when the token cannot be stored, and sends no email", async () => {
    failWrites("api_tokens", "INSERT");
    const res = await mint({ name: "ci" });
    expect(res.status).toBe(500);
    await settle();
    expect(w.sent).toHaveLength(0);
  });

  it("is refused to every API token, whatever its scope", async () => {
    const { plaintext } = await seedToken("usr_owner", { scope: "read_write" });
    for (const auth of [bearer(plaintext), bearer(w.legacy)]) {
      const res = await call("POST", "/api/users/me/tokens", auth, { name: "self-issued" });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "SESSION_REQUIRED" });
    }
    expect(tokenRows()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// GET /api/users/me/tokens
// ---------------------------------------------------------------------------

describe("listing tokens", () => {
  it("lists only the caller's tokens, labels bound ones, and never shows a hash", async () => {
    await seedToken("usr_owner", { binding: { kind: "project", projectId: "proj_mine" } });
    await seedToken("usr_owner");
    await seedToken("usr_other");
    const res = await call("GET", "/api/users/me/tokens", session());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/hash/i);
    const { tokens } = JSON.parse(text) as {
      tokens: Array<{ binding?: { label: string } }>;
    };
    expect(tokens).toHaveLength(2);
    expect(tokens.map((t) => t.binding?.label ?? null).sort()).toEqual(["@owner/mine", null]);
  });

  it("answers 500 when the tokens cannot be read", async () => {
    w.raw.exec("DROP TABLE api_tokens");
    const res = await call("GET", "/api/users/me/tokens", session());
    expect(res.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/users/me/tokens/:id
// ---------------------------------------------------------------------------

describe("revoking a token", () => {
  it("revokes the caller's token, which stops working on the very next request", async () => {
    const { id, plaintext } = await mintOk({ name: "laptop", scope: "read_write" });
    expect(await whoami(bearer(plaintext))).toBe("usr_owner");

    const res = await call("DELETE", `/api/users/me/tokens/${id}`, session());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ revoked: id });

    expect(await whoami(bearer(plaintext))).toBe(401);
    // The row is kept, marked revoked, so the audit trail survives.
    expect(tokenRows()).toEqual([{ id, revoked_at: expect.any(String) }]);
    expect(auditActions("token.revoked")).toEqual([{ actor_id: "usr_owner", subject: id }]);
  });

  it("answers 404 for someone else's token and changes nothing", async () => {
    const theirs = await seedToken("usr_other");
    const res = await call("DELETE", `/api/users/me/tokens/${theirs.id}`, session());
    expect(res.status).toBe(404);
    expect(tokenRows("usr_other")).toEqual([{ id: theirs.id, revoked_at: null }]);
    expect(await whoami(bearer(theirs.plaintext))).toBe("usr_other");
    expect(auditActions("token.revoked")).toEqual([]);
  });

  it("answers someone else's token exactly like one that does not exist", async () => {
    const theirs = await seedToken("usr_other");
    const a = await call("DELETE", `/api/users/me/tokens/${theirs.id}`, session());
    const b = await call("DELETE", "/api/users/me/tokens/tok_doesnotexist", session());
    expect(a.status).toBe(b.status);
    const bodyA = (await a.json()) as { error: string };
    const bodyB = (await b.json()) as { error: string };
    expect(bodyA.error.replace(theirs.id, "ID")).toBe(
      bodyB.error.replace("tok_doesnotexist", "ID"),
    );
  });

  it("answers 404 for an already revoked token and keeps the first revocation time", async () => {
    const { id } = await seedToken("usr_owner");
    expect((await call("DELETE", `/api/users/me/tokens/${id}`, session())).status).toBe(200);
    const [first] = tokenRows();
    const again = await call("DELETE", `/api/users/me/tokens/${id}`, session());
    expect(again.status).toBe(404);
    expect(tokenRows()).toEqual([first]);
    expect(auditActions("token.revoked")).toHaveLength(1);
  });

  it("refuses a token revoking itself; once its owner's session revokes it, it stops", async () => {
    // Token management is session-only, so the token cannot act on itself...
    const { id, plaintext } = await seedToken("usr_owner", { scope: "read_write" });
    const self = await call("DELETE", `/api/users/me/tokens/${id}`, bearer(plaintext));
    expect(self.status).toBe(403);
    expect(await self.json()).toMatchObject({ code: "SESSION_REQUIRED" });
    expect(tokenRows()).toEqual([{ id, revoked_at: null }]);
    expect(await whoami(bearer(plaintext))).toBe("usr_owner");

    // ...and the session revoking it ends it at once.
    expect((await call("DELETE", `/api/users/me/tokens/${id}`, session())).status).toBe(200);
    expect(await whoami(bearer(plaintext))).toBe(401);
    const retry = await call("DELETE", `/api/users/me/tokens/${id}`, bearer(plaintext));
    expect(retry.status).toBe(401);
  });

  it("leaves the caller's other tokens working", async () => {
    const a = await seedToken("usr_owner");
    const b = await seedToken("usr_owner");
    await call("DELETE", `/api/users/me/tokens/${a.id}`, session());
    expect(await whoami(bearer(a.plaintext))).toBe(401);
    expect(await whoami(bearer(b.plaintext))).toBe("usr_owner");
    expect(await whoami(bearer(w.legacy))).toBe("usr_owner");
  });

  it("answers 500 when the revocation cannot be written, and the token keeps working", async () => {
    const { id, plaintext } = await seedToken("usr_owner");
    failWrites("api_tokens", "UPDATE", "revoked_at");
    const res = await call("DELETE", `/api/users/me/tokens/${id}`, session());
    expect(res.status).toBe(500);
    expect(tokenRows()).toEqual([{ id, revoked_at: null }]);
    expect(await whoami(bearer(plaintext))).toBe("usr_owner");
  });
});

// ---------------------------------------------------------------------------
// POST /api/users/me/rotate-token
// ---------------------------------------------------------------------------

describe("rotating the legacy key", () => {
  it("with the legacy key itself: the old key stops at once and the new one works", async () => {
    const res = await call("POST", "/api/users/me/rotate-token", bearer(w.legacy));
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    expect(token).not.toBe(w.legacy);

    expect(await whoami(bearer(w.legacy))).toBe(401);
    expect(await whoami(bearer(token))).toBe("usr_owner");
    expect(auditActions("token.rotated")).toEqual([{ actor_id: "usr_owner", subject: null }]);
    await settle();
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]?.to).toBe("owner@example.com");
  });

  it("with a session: the old key stops and the new one works", async () => {
    const res = await call("POST", "/api/users/me/rotate-token", session());
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    expect(await whoami(bearer(w.legacy))).toBe(401);
    expect(await whoami(bearer(token))).toBe("usr_owner");
  });

  it("leaves named tokens working", async () => {
    const named = await seedToken("usr_owner");
    await call("POST", "/api/users/me/rotate-token", session());
    expect(await whoami(bearer(named.plaintext))).toBe("usr_owner");
  });

  it("refuses an agent credential and leaves the owner's key as it was", async () => {
    const agent = await createAgent(w.env.DB, "usr_owner", "bot", logger);
    if (!agent.success) throw agent.error;
    // The agent's token works; it just may not rotate its owner's key.
    expect((await call("GET", "/api/projects", bearer(agent.data.plaintext))).status).toBe(200);
    const before = legacyHash();
    const res = await call("POST", "/api/users/me/rotate-token", bearer(agent.data.plaintext));
    expect(res.status).toBe(401);
    expect(legacyHash()).toBe(before);
    expect(await whoami(bearer(w.legacy))).toBe("usr_owner");
    expect(auditActions("token.rotated")).toEqual([]);
  });

  it("refuses a scoped token with SESSION_REQUIRED and leaves the key as it was", async () => {
    const { plaintext } = await seedToken("usr_owner", { scope: "read_write" });
    const before = legacyHash();
    const res = await call("POST", "/api/users/me/rotate-token", bearer(plaintext));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "SESSION_REQUIRED" });
    expect(legacyHash()).toBe(before);
  });

  it("refuses an unauthenticated caller", async () => {
    const res = await call("POST", "/api/users/me/rotate-token", {});
    expect(res.status).toBe(401);
  });

  it("answers 500 when the new key cannot be stored, and the old one keeps working", async () => {
    failWrites("users", "UPDATE", "token_hash");
    const res = await call("POST", "/api/users/me/rotate-token", session());
    expect(res.status).toBe(500);
    expect(await whoami(bearer(w.legacy))).toBe("usr_owner");
    await settle();
    expect(w.sent).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// POST /api/users/me/legacy-token/disable
// ---------------------------------------------------------------------------

describe("disabling the legacy key", () => {
  it("stops the legacy key at once, and a second disable is harmless", async () => {
    expect(await whoami(bearer(w.legacy))).toBe("usr_owner");

    const first = await call("POST", "/api/users/me/legacy-token/disable", session());
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ disabled: true });
    const afterFirst = legacyHash();
    expect(await whoami(bearer(w.legacy))).toBe(401);

    const second = await call("POST", "/api/users/me/legacy-token/disable", session());
    expect(second.status).toBe(200);
    // Each disable writes a fresh value nobody has seen; the old key stays dead.
    expect(legacyHash()).not.toBe(afterFirst);
    expect(await whoami(bearer(w.legacy))).toBe(401);
    expect(auditActions("token.legacy_disabled")).toHaveLength(2);
  });

  it("leaves named tokens and the session working", async () => {
    const named = await seedToken("usr_owner");
    await call("POST", "/api/users/me/legacy-token/disable", session());
    expect(await whoami(bearer(named.plaintext))).toBe("usr_owner");
    expect(await whoami(session())).toBe("usr_owner");
  });

  it("is refused to the legacy key itself", async () => {
    const res = await call("POST", "/api/users/me/legacy-token/disable", bearer(w.legacy));
    expect(res.status).toBe(403);
    expect(await whoami(bearer(w.legacy))).toBe("usr_owner");
  });

  it("can be undone only by rotating, which mints a new key", async () => {
    await call("POST", "/api/users/me/legacy-token/disable", session());
    const res = await call("POST", "/api/users/me/rotate-token", session());
    const { token } = (await res.json()) as { token: string };
    expect(await whoami(bearer(token))).toBe("usr_owner");
    expect(await whoami(bearer(w.legacy))).toBe(401);
  });

  it("answers 500 when it cannot be written, and the key keeps working", async () => {
    failWrites("users", "UPDATE", "token_hash");
    const res = await call("POST", "/api/users/me/legacy-token/disable", session());
    expect(res.status).toBe(500);
    expect(await whoami(bearer(w.legacy))).toBe("usr_owner");
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/users/me and POST /api/users/me/delete
// ---------------------------------------------------------------------------

describe("deleting the account", () => {
  function deletingAt(userId = "usr_owner"): string | null {
    const row = w.raw.prepare("SELECT deleting_at FROM users WHERE id = ?").get(userId) as
      | { deleting_at: string | null }
      | undefined;
    return row?.deleting_at ?? null;
  }

  function jobs(): Array<{ id: string; state: string }> {
    return w.raw
      .prepare("SELECT id, state FROM deletion_jobs WHERE target_id = ?")
      .all("usr_owner") as Array<{ id: string; state: string }>;
  }

  describe("the confirmation step", () => {
    it.each([
      ["a wrong username", { confirm: "someone-else" }],
      ["a differently cased username", { confirm: "OWNER" }],
      ["no confirmation", {}],
    ])("refuses %s and changes nothing", async (_label, body) => {
      const res = await call("DELETE", "/api/users/me", session(), body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain('"owner"');
      expect(deletingAt()).toBeNull();
      expect(jobs()).toEqual([]);
      expect(await whoami(session())).toBe("usr_owner");
    });

    it("refuses a wrong username on the form route too", async () => {
      const res = await call("POST", "/api/users/me/delete", session(), undefined, {
        form: { confirm: "nope" },
      });
      expect(res.status).toBe(400);
      expect(deletingAt()).toBeNull();
    });

    it("refuses malformed JSON without marking anything", async () => {
      const res = await call("DELETE", "/api/users/me", session(), undefined, {
        rawBody: "{not json",
      });
      expect(res.status).toBe(400);
      expect(deletingAt()).toBeNull();
    });

    it("refuses an unauthenticated caller", async () => {
      const res = await call("DELETE", "/api/users/me", {}, { confirm: "owner" });
      expect(res.status).toBe(401);
    });

    it("refuses a read-only token and a token bound to one project", async () => {
      const read = await seedToken("usr_owner", { scope: "read" });
      const bound = await seedToken("usr_owner", {
        binding: { kind: "project", projectId: "proj_mine" },
      });
      const byRead = await call("DELETE", "/api/users/me", bearer(read.plaintext), {
        confirm: "owner",
      });
      expect(byRead.status).toBe(403);
      expect(await byRead.json()).toMatchObject({ code: "TOKEN_SCOPE_INSUFFICIENT" });
      const byBound = await call("DELETE", "/api/users/me", bearer(bound.plaintext), {
        confirm: "owner",
      });
      expect(byBound.status).toBe(403);
      expect(await byBound.json()).toMatchObject({ code: "TOKEN_BINDING_EXCLUDES_ROUTE" });
      expect(deletingAt()).toBeNull();
    });
  });

  describe("who may delete the account (SI-435)", () => {
    const deleteBody = { confirm: "owner" };

    it("refuses a read_write token without the permission, on both routes, and changes nothing", async () => {
      const plain = await seedToken("usr_owner", { scope: "read_write" });
      const res = await call("DELETE", "/api/users/me", bearer(plain.plaintext), deleteBody);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        code: "ACCOUNT_DELETE_NEEDS_SESSION",
        confirmUrl: "/settings#danger",
      });
      const form = await call("POST", "/api/users/me/delete", bearer(plain.plaintext), undefined, {
        form: deleteBody,
      });
      expect(form.status).toBe(403);
      expect(deletingAt()).toBeNull();
      expect(jobs()).toEqual([]);
      // The token, the session and the legacy key all still work.
      expect(await whoami(bearer(plain.plaintext))).toBe("usr_owner");
      expect(await whoami(session())).toBe("usr_owner");
      expect(await whoami(bearer(w.legacy))).toBe("usr_owner");
    });

    it("refuses the legacy key and an agent token", async () => {
      const byLegacy = await call("DELETE", "/api/users/me", bearer(w.legacy), deleteBody);
      expect(byLegacy.status).toBe(403);
      expect(await byLegacy.json()).toMatchObject({ code: "ACCOUNT_DELETE_NEEDS_SESSION" });
      const agent = await createAgent(w.env.DB, "usr_owner", "bot", logger);
      if (!agent.success) throw agent.error;
      const byAgent = await call(
        "DELETE",
        "/api/users/me",
        bearer(agent.data.plaintext),
        deleteBody,
      );
      expect(byAgent.status).toBe(403);
      expect(deletingAt()).toBeNull();
      expect(await whoami(bearer(w.legacy))).toBe("usr_owner");
    });

    it("lets a token minted in the browser with the permission delete the account", async () => {
      const minted = await mintOk({
        name: "offboarding",
        scope: "read_write",
        canDeleteAccount: true,
      });
      expect(minted.token).toMatchObject({ scope: "read_write", canDeleteAccount: true });
      const listed = (await (await call("GET", "/api/users/me/tokens", session())).json()) as {
        tokens: Array<{ id: string; canDeleteAccount?: boolean }>;
      };
      expect(listed.tokens.find((t) => t.id === minted.id)?.canDeleteAccount).toBe(true);
      expect(auditActions("token.created")).toHaveLength(1);

      // The confirmation is still required.
      const wrong = await call("DELETE", "/api/users/me", bearer(minted.plaintext), {
        confirm: "nope",
      });
      expect(wrong.status).toBe(400);
      expect(deletingAt()).toBeNull();

      const res = await call("DELETE", "/api/users/me", bearer(minted.plaintext), deleteBody);
      expect(res.status).toBe(202);
      expect(deletingAt()).not.toBeNull();
      expect(await whoami(session())).toBe(401);
      await settle();
    });

    it("stops a revoked permission token", async () => {
      const minted = await mintOk({ name: "gone", scope: "read_write", canDeleteAccount: true });
      const revoked = await call("DELETE", `/api/users/me/tokens/${minted.id}`, session());
      expect(revoked.status).toBeLessThan(300);
      const res = await call("DELETE", "/api/users/me", bearer(minted.plaintext), deleteBody);
      expect(res.status).toBe(401);
      expect(deletingAt()).toBeNull();
    });

    it("never hands the permission out by default", async () => {
      const plain = await mintOk({ name: "plain", scope: "read_write" });
      expect(plain.token.canDeleteAccount).toBeUndefined();
      const row = w.raw
        .prepare("SELECT can_delete_account FROM api_tokens WHERE id = ?")
        .get(plain.id) as { can_delete_account: number };
      expect(row.can_delete_account).toBe(0);
    });

    it.each([
      ["a read-only token", { scope: "read", canDeleteAccount: true }],
      ["the default scope", { canDeleteAccount: true }],
      [
        "a token bound to a project",
        { scope: "read_write", canDeleteAccount: true, project: "@owner/mine" },
      ],
      ["a token bound to an org", { scope: "read_write", canDeleteAccount: true, org: "acme" }],
      ["a value that isn't true or false", { scope: "read_write", canDeleteAccount: "yes" }],
    ])("refuses to mint the permission on %s", async (_label, body) => {
      const res = await mint({ name: "nope", ...body });
      expect(res.status).toBe(400);
      expect(tokenRows()).toEqual([]);
    });

    it("can't be minted with an API token, even one that has the permission", async () => {
      const minted = await mintOk({ name: "first", scope: "read_write", canDeleteAccount: true });
      const res = await call("POST", "/api/users/me/tokens", bearer(minted.plaintext), {
        name: "second",
        scope: "read_write",
        canDeleteAccount: true,
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "SESSION_REQUIRED" });
      expect(tokenRows()).toHaveLength(1);
    });

    it("answers 500 and deletes nothing when the permission can't be read", async () => {
      const minted = await mintOk({ name: "x", scope: "read_write", canDeleteAccount: true });
      w.env = { ...w.env, DB: failingStatements(w.env.DB, /SELECT can_delete_account/) };
      const res = await call("DELETE", "/api/users/me", bearer(minted.plaintext), deleteBody);
      expect(res.status).toBe(500);
      expect(deletingAt()).toBeNull();
      expect(jobs()).toEqual([]);
    });
  });

  it("accepts the username, answers 202, and every credential stops on the next request", async () => {
    const named = await seedToken("usr_owner", { scope: "read_write" });
    const agent = await createAgent(w.env.DB, "usr_owner", "bot", logger);
    if (!agent.success) throw agent.error;
    expect(await whoami(bearer(named.plaintext))).toBe("usr_owner");
    expect((await call("GET", "/api/projects", bearer(agent.data.plaintext))).status).toBe(200);

    const res = await call("DELETE", "/api/users/me", session(), { confirm: "owner" });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { status: string; jobId: string };
    expect(body.status).toBe("deleting");
    expect(body.jobId).toMatch(/^del_/);

    // Before the cascade has finished: the mark alone shuts every door.
    expect(await whoami(session())).toBe(401);
    expect(await whoami(bearer(named.plaintext))).toBe(401);
    expect(await whoami(bearer(w.legacy))).toBe(401);
    const agentCall = await call("GET", "/api/projects", bearer(agent.data.plaintext));
    expect(agentCall.status).toBe(401);
    // A second delete with the same session is refused too: the session is dead.
    expect((await call("DELETE", "/api/users/me", session(), { confirm: "owner" })).status).toBe(
      401,
    );

    await settle();
    // After the cascade: the account and its credentials are gone for good.
    expect(w.raw.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'usr_owner'").get()).toEqual({
      n: 0,
    });
    expect(
      w.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'usr_owner'").get(),
    ).toEqual({ n: 0 });
    expect(await whoami(bearer(named.plaintext))).toBe(401);
    expect(auditActions("deletion.requested")).toEqual([
      { actor_id: expect.any(String), subject: body.jobId },
    ]);
    // Other people are untouched.
    expect(await whoami(session("bob"))).toBe("usr_bob");
  });

  it("hands an org with other members to another admin, ahead of a lower-id member", async () => {
    const res = await call("DELETE", "/api/users/me", session(), { confirm: "owner" });
    expect(res.status).toBe(202);
    await settle();

    const acme = w.raw.prepare("SELECT owner_id FROM orgs WHERE id = ?").get(w.orgs.acme) as {
      owner_id: string;
    };
    // carol is an admin; bob, a plain member, has the lower id but is passed over.
    expect(acme.owner_id).toBe("usr_carol");
    const members = w.raw
      .prepare("SELECT user_id, role FROM org_members WHERE org_id = ? ORDER BY user_id")
      .all(w.orgs.acme);
    expect(members).toEqual([
      { user_id: "usr_bob", role: "member" },
      { user_id: "usr_carol", role: "admin" },
    ]);
    // The new owner and the remaining member still reach the org.
    expect((await call("GET", "/api/orgs/acme", session("carol"))).status).toBe(200);
    expect((await call("GET", "/api/orgs/acme", session("bob"))).status).toBe(200);
    // An org with nobody else in it goes with its owner.
    expect(w.raw.prepare("SELECT COUNT(*) AS n FROM orgs WHERE id = ?").get(w.orgs.solo)).toEqual({
      n: 0,
    });
    // Someone else's org is untouched.
    expect(w.raw.prepare("SELECT owner_id FROM orgs WHERE id = ?").get(w.orgs.initech)).toEqual({
      owner_id: "usr_other",
    });
  });

  it("falls back to a plain member when the org has no other admin", async () => {
    w.raw
      .prepare("UPDATE org_members SET role = 'member' WHERE org_id = ? AND user_id = 'usr_carol'")
      .run(w.orgs.acme);
    await call("DELETE", "/api/users/me", session(), { confirm: "owner" });
    await settle();
    expect(w.raw.prepare("SELECT owner_id FROM orgs WHERE id = ?").get(w.orgs.acme)).toEqual({
      owner_id: "usr_bob",
    });
  });

  it("works from the settings form, redirecting home", async () => {
    const res = await call("POST", "/api/users/me/delete", session(), undefined, {
      form: { confirm: "owner" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
    expect(deletingAt()).not.toBeNull();
    expect(await whoami(session())).toBe(401);
    await settle();
  });

  it("returns the deletion already in flight instead of starting a second one", async () => {
    const existing = await createDeletionJob(w.env.DB, logger, {
      kind: "account",
      target: { userId: "usr_owner" },
      targetId: "usr_owner",
    });
    if (!existing.success) throw existing.error;
    const jobId = existing.data.job.id;

    const res = await call("DELETE", "/api/users/me", session(), { confirm: "owner" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ jobId, status: "deleting" });
    expect(jobs()).toHaveLength(1);
    expect(deletingAt()).not.toBeNull();
    expect(await whoami(session())).toBe(401);
    // No second "requested" entry for a deletion already requested.
    expect(auditActions("deletion.requested")).toEqual([]);
  });

  it("redirects the form route home when a deletion is already in flight", async () => {
    await createDeletionJob(w.env.DB, logger, {
      kind: "account",
      target: { userId: "usr_owner" },
      targetId: "usr_owner",
    });
    const res = await call("POST", "/api/users/me/delete", session(), undefined, {
      form: { confirm: "owner" },
    });
    expect(res.status).toBe(302);
    expect(jobs()).toHaveLength(1);
  });

  it("answers 500 and leaves everything working when the account cannot be marked", async () => {
    failWrites("users", "UPDATE", "deleting_at");
    const res = await call("DELETE", "/api/users/me", session(), { confirm: "owner" });
    expect(res.status).toBe(500);
    expect(deletingAt()).toBeNull();
    expect(jobs()).toEqual([]);
    expect(await whoami(session())).toBe("usr_owner");
  });

  it("still shuts every credential when the job cannot be queued (the mark comes first)", async () => {
    failWrites("deletion_jobs", "INSERT");
    const res = await call("DELETE", "/api/users/me", session(), { confirm: "owner" });
    expect(res.status).toBe(500);
    expect(deletingAt()).not.toBeNull();
    expect(await whoami(session())).toBe(401);
    expect(await whoami(bearer(w.legacy))).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// GET /api/users/me
// ---------------------------------------------------------------------------

describe("whoami", () => {
  it("names the user and the orgs they are in", async () => {
    const res = await call("GET", "/api/users/me", session());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      id: string;
      username: string;
      actingAs: string;
      orgs: Array<{ slug: string }>;
    };
    expect(body).toMatchObject({ id: "usr_owner", username: "owner", actingAs: "user" });
    expect(body.orgs.map((o) => o.slug).sort()).toEqual(["acme", "limited", "solo"]);
  });

  it("leaves the orgs out, rather than answering none, when they cannot be read", async () => {
    w.env = { ...w.env, DB: failingStatements(w.env.DB, /FROM org_members m JOIN orgs o/) };
    const res = await call("GET", "/api/users/me", bearer(w.legacy));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).toBe("usr_owner");
    expect(body).not.toHaveProperty("orgs");
  });

  it("refuses an unauthenticated caller", async () => {
    expect(await whoami({})).toBe(401);
  });

  describe("the caller's own credential (SI-448)", () => {
    type Credential = Record<string, unknown>;
    async function credentialOf(auth: Auth): Promise<Credential | undefined> {
      const res = await call("GET", "/api/users/me", auth);
      expect(res.status).toBe(200);
      return ((await res.json()) as { credential?: Credential }).credential;
    }

    it("describes a scoped token: its kind, scope, expiry and binding, never its secret or id", async () => {
      const { id, plaintext } = await mintOk({
        name: "release",
        scope: "read_write",
        expiresInDays: 7,
      });
      const row = w.raw
        .prepare("SELECT expires_at, token_hash FROM api_tokens WHERE id = ?")
        .get(id) as { expires_at: string; token_hash: string };
      const res = await call("GET", "/api/users/me", bearer(plaintext));
      const text = await res.text();
      expect(JSON.parse(text).credential).toEqual({
        kind: "api_token",
        scope: "read_write",
        expiresAt: row.expires_at,
        binding: "unbound",
      });
      expect(text).not.toContain(plaintext);
      expect(text).not.toContain(row.token_hash);
      expect(text).not.toContain(id);
    });

    it("says a token with no expiry never expires, and names a read scope and a binding", async () => {
      const read = await seedToken("usr_owner", { scope: "read" });
      expect(await credentialOf(bearer(read.plaintext))).toEqual({
        kind: "api_token",
        scope: "read",
        expiresAt: null,
        binding: "unbound",
      });
      const bound = await mintOk({ name: "p", project: "@owner/mine", scope: "read_write" });
      expect(await credentialOf(bearer(bound.plaintext))).toMatchObject({
        kind: "api_token",
        binding: "project",
      });
    });

    it("names the legacy key, which never expires, and a browser session", async () => {
      expect(await credentialOf(bearer(w.legacy))).toEqual({
        kind: "legacy_key",
        scope: "read_write",
        expiresAt: null,
      });
      expect(await credentialOf(session())).toEqual({ kind: "session" });
    });

    it("describes only the credential that called, not the account's others", async () => {
      await mintOk({ name: "short", scope: "read_write", expiresInDays: 1 });
      const long = await mintOk({ name: "long", scope: "read", expiresInDays: 90 });
      expect(await credentialOf(bearer(long.plaintext))).toMatchObject({
        scope: "read",
        expiresAt: long.token.expiresAt,
      });
    });

    it("still refuses an agent token, which learns nothing", async () => {
      const agent = await createAgent(w.env.DB, "usr_owner", "bot", logger);
      if (!agent.success) throw agent.error;
      expect(await whoami(bearer(agent.data.plaintext))).toBe(401);
    });
  });
});

// ---------------------------------------------------------------------------
// GET /api/users/me/usage
// ---------------------------------------------------------------------------

describe("usage", () => {
  it("refuses an unauthenticated caller", async () => {
    const res = await call("GET", "/api/users/me/usage", {});
    expect(res.status).toBe(401);
  });

  it("answers 500 with a fixed message when usage cannot be read", async () => {
    w.raw.exec("DROP TABLE usage_periods");
    const res = await call("GET", "/api/users/me/usage", session());
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toBe("Internal error");
  });

  it("answers an agent with its owner's usage", async () => {
    const agent = await createAgent(w.env.DB, "usr_owner", "bot", logger);
    if (!agent.success) throw agent.error;
    const asAgent = await call("GET", "/api/users/me/usage", bearer(agent.data.plaintext));
    const asOwner = await call("GET", "/api/users/me/usage", session());
    expect(asAgent.status).toBe(200);
    expect(asOwner.status).toBe(200);
    expect(await asAgent.json()).toEqual(await asOwner.json());
  });
});

// ---------------------------------------------------------------------------
// GET /api/users/check-username
// ---------------------------------------------------------------------------

describe("checking a username", () => {
  async function check(username?: string): Promise<{ status: number; body: unknown }> {
    const query = username === undefined ? "" : `?username=${encodeURIComponent(username)}`;
    const res = await call("GET", `/api/users/check-username${query}`, {});
    return { status: res.status, body: await res.json() };
  }

  it("needs no sign-in, and calls a free name available", async () => {
    expect(await check("newcomer")).toEqual({
      status: 200,
      body: { available: true, message: "Username is available" },
    });
  });

  it("calls a user's name taken, whatever its case or spacing", async () => {
    expect(await check("  Bob ")).toEqual({
      status: 200,
      body: { available: false, message: "This username is already taken" },
    });
  });

  it("calls an org's name taken, since users and orgs share the namespace", async () => {
    expect(await check("initech")).toMatchObject({ status: 200, body: { available: false } });
  });

  it("calls a name holding projects taken", async () => {
    await w.kv.put(
      "project:@leftover:repo",
      JSON.stringify(project({ id: "proj_left", slug: "repo", namespace: "@leftover" })),
    );
    expect(await check("leftover")).toMatchObject({ status: 200, body: { available: false } });
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["invalid", "-bad-"],
    ["reserved", "admin"],
  ])("refuses a %s name with a 400", async (_label, username) => {
    const { status, body } = await check(username);
    expect(status).toBe(400);
    expect(body).toMatchObject({ available: false });
  });

  it("answers 500, not available, when the namespace cannot be checked", async () => {
    w.raw.exec("DROP TABLE namespace_claims");
    expect(await check("newcomer")).toEqual({
      status: 500,
      body: { available: false, message: "Could not check availability" },
    });
  });

  it("answers 500, not available, when the user lookup throws", async () => {
    w.env = { ...w.env, DB: failingStatements(w.env.DB, /FROM users WHERE username/) };
    expect(await check("newcomer")).toEqual({
      status: 500,
      body: { available: false, message: "Unable to check username availability" },
    });
  });
});
