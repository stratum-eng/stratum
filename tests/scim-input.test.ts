/**
 * SCIM 2.0 input handling (SI-367): malformed and oversized bodies, unknown
 * schemas and attributes, invalid or out-of-order PATCH operations, filter
 * quoting, pagination edges, credential revocation on deprovision, and
 * cross-org isolation — plus every storage failure mapping to a SCIM 500.
 *
 * Same harness as scim.test.ts (real routers, middleware, and SQLite D1);
 * the storage modules are passthrough spies so a test can fail one call.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authMiddleware } from "../src/middleware/auth";
import { csrfMiddleware } from "../src/middleware/csrf";
import { rateLimitMiddleware } from "../src/middleware/rate-limit";
import { scimRouter } from "../src/routes/scim";
import { findAvailableUsername } from "../src/services/sso-usernames";
import { createAgent } from "../src/storage/agents";
import { addOrgMember, ensureOrgMember } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import {
  claimSignupInvite,
  createSignupInvite,
  findSignupInvite,
} from "../src/storage/signup-invites";
import {
  deprovisionUser,
  ensureScimMember,
  getScimMember,
  getScimScopedUser,
  listScimScopedUsers,
  reactivateUser,
  rotateScimToken,
  setScimMemberExternalId,
  setSsoConnectionEnabled,
  setSsoDomainsVerified,
  upsertSsoConnection,
} from "../src/storage/sso";
import { createUser } from "../src/storage/users";
import type { Env } from "../src/types";
import { AppError, ConflictError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { err } from "../src/utils/result";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

// Every exported function of these modules becomes a spy that calls the real
// implementation, so one call can be failed with mockImplementationOnce.
const passthrough = vi.hoisted(
  () =>
    (actual: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(actual).map(([key, value]) => [
          key,
          typeof value === "function" && /^[a-z]/.test(key)
            ? vi.fn(value as (...args: unknown[]) => unknown)
            : value,
        ]),
      ),
);
vi.mock("../src/storage/sso", async (importOriginal) =>
  passthrough(await importOriginal<Record<string, unknown>>()),
);
vi.mock("../src/storage/users", async (importOriginal) =>
  passthrough(await importOriginal<Record<string, unknown>>()),
);
vi.mock("../src/storage/orgs", async (importOriginal) =>
  passthrough(await importOriginal<Record<string, unknown>>()),
);
vi.mock("../src/storage/signup-invites", async (importOriginal) =>
  passthrough(await importOriginal<Record<string, unknown>>()),
);
vi.mock("../src/services/sso-usernames", async (importOriginal) =>
  passthrough(await importOriginal<Record<string, unknown>>()),
);

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const BASE = "https://stratum.test";
const DOMAIN = "corp.example.com";
const OTHER_DOMAIN = "globex.example.com";
const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const ENTERPRISE_SCHEMA = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
const MAX_BODY = 256 * 1024;

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

interface ScimResource {
  id: string;
  userName: string;
  externalId?: string;
  active: boolean;
}

interface ListResponse {
  totalResults: number;
  startIndex: number;
  itemsPerPage: number;
  Resources: ScimResource[];
}

interface ScimErrorBody {
  schemas: string[];
  status: string;
  detail: string;
  scimType?: string;
}

const storageError = () => err(new AppError("injected", "STORAGE_ERROR", 500));

let db: D1Database;
let raw: Raw;
let env: Env;
let app: Hono<{ Bindings: Env }>;
let connectionId: string;
let scimToken: string;

async function makeConnection(
  orgId: string,
  slug: string,
  ownerId: string,
  domain: string,
): Promise<string> {
  raw
    .prepare("INSERT INTO orgs (id, name, slug, owner_id) VALUES (?, ?, ?, ?)")
    .run(orgId, slug, slug, ownerId);
  const upserted = await upsertSsoConnection(db, logger, {
    orgId,
    issuer: `https://idp.${slug}.example.com`,
    clientId: "client-id",
    clientSecretCiphertext: "ciphertext",
    authorizationEndpoint: `https://idp.${slug}.example.com/authorize`,
    tokenEndpoint: `https://idp.${slug}.example.com/token`,
    jwksUri: `https://idp.${slug}.example.com/jwks`,
    emailDomains: [domain],
  });
  if (!upserted.success) throw new Error("seed: upsertSsoConnection failed");
  const id = upserted.data.connection.id;
  if (!(await setSsoDomainsVerified(db, logger, id, [domain])).success) {
    throw new Error("seed: verify failed");
  }
  if (!(await setSsoConnectionEnabled(db, logger, id, true)).success) {
    throw new Error("seed: enable failed");
  }
  return id;
}

function buildApp(): Hono<{ Bindings: Env }> {
  const built = new Hono<{ Bindings: Env }>();
  built.use("*", authMiddleware);
  built.use("*", csrfMiddleware);
  built.use("*", rateLimitMiddleware());
  built.route("/scim/v2", scimRouter);
  built.get("/api/whoami", (c) =>
    c.json({ userId: c.get("userId") ?? null, agentId: c.get("agentId") ?? null }),
  );
  return built;
}

beforeEach(async () => {
  vi.clearAllMocks();
  for (const fn of [
    createUser,
    ensureOrgMember,
    findAvailableUsername,
    findSignupInvite,
    claimSignupInvite,
    deprovisionUser,
    ensureScimMember,
    getScimMember,
    getScimScopedUser,
    listScimScopedUsers,
    reactivateUser,
    setScimMemberExternalId,
  ]) {
    // Restores the real implementation and drops any queued *Once.
    vi.mocked(fn).mockReset();
  }

  ({ db, raw } = makeSqliteD1());
  env = { ARTIFACTS: {} as Env["ARTIFACTS"], STATE: makeFakeKV(), DB: db };
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run("usr_owner", `owner@${DOMAIN}`, "owner", "hash_owner");
  connectionId = await makeConnection("org_1", "acme", "usr_owner", DOMAIN);
  const rotated = await rotateScimToken(db, logger, connectionId);
  if (!rotated.success) throw new Error("seed: rotateScimToken failed");
  scimToken = rotated.data;
  app = buildApp();
});

function scimFetch(
  method: string,
  path: string,
  opts: { body?: unknown; rawBody?: string; token?: string | null } = {},
): Promise<Response> {
  const token = opts.token === undefined ? scimToken : opts.token;
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const body = opts.rawBody ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined);
  if (body !== undefined) headers["Content-Type"] = "application/scim+json";
  return Promise.resolve(
    app.fetch(
      new Request(`${BASE}${path}`, { method, headers, ...(body !== undefined ? { body } : {}) }),
      env,
    ),
  );
}

async function provision(
  email: string,
  extra: Record<string, unknown> = {},
  token = scimToken,
): Promise<ScimResource> {
  const res = await scimFetch("POST", "/scim/v2/Users", {
    body: { schemas: [USER_SCHEMA], userName: email, ...extra },
    token,
  });
  if (res.status !== 201) throw new Error(`provision failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as ScimResource;
}

async function expectScimError(
  res: Response,
  status: number,
  scimType?: string,
): Promise<ScimErrorBody> {
  expect(res.status).toBe(status);
  expect(res.headers.get("Content-Type")).toBe("application/scim+json");
  const body = (await res.json()) as ScimErrorBody;
  expect(body.schemas).toEqual([ERROR_SCHEMA]);
  expect(body.status).toBe(String(status));
  if (scimType !== undefined) expect(body.scimType).toBe(scimType);
  return body;
}

function patchOps(userId: string, operations: unknown): Promise<Response> {
  return scimFetch("PATCH", `/scim/v2/Users/${userId}`, { body: { Operations: operations } });
}

function disabledAtOf(userId: string): string | null {
  const row = raw.prepare("SELECT disabled_at FROM users WHERE id = ?").get(userId) as {
    disabled_at: string | null;
  };
  return row.disabled_at;
}

function scimRowOf(connId: string, userId: string) {
  return raw
    .prepare(
      "SELECT scim_external_id, active FROM scim_members WHERE connection_id = ? AND user_id = ?",
    )
    .get(connId, userId) as { scim_external_id: string | null; active: number } | undefined;
}

function roleOf(orgId: string, userId: string): string | undefined {
  const row = raw
    .prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = ?")
    .get(orgId, userId) as { role: string } | undefined;
  return row?.role;
}

/** A user in org_1's domain who is an org member but not yet managed. */
async function seedMember(local: string, role: "member" | "admin" = "member"): Promise<string> {
  const created = await createUser(db, `${local}@${DOMAIN}`, logger);
  if (!created.success) throw new Error("seed: createUser failed");
  await addOrgMember(db, logger, "org_1", created.data.user.id, role);
  return created.data.user.id;
}

// ---------------------------------------------------------------------------

describe("router gate without the auth middleware", () => {
  function bareApp(connection?: string): Hono<{ Bindings: Env }> {
    const bare = new Hono<{ Bindings: Env }>();
    bare.use("*", async (c, next) => {
      if (connection !== undefined) c.set("scimConnectionId", connection);
      await next();
    });
    bare.route("/scim/v2", scimRouter);
    return bare;
  }

  const routes: Array<[string, string]> = [
    ["GET", "/scim/v2/ServiceProviderConfig"],
    ["GET", "/scim/v2/ResourceTypes"],
    ["GET", "/scim/v2/Schemas"],
    ["GET", "/scim/v2/Users"],
    ["GET", "/scim/v2/Users/usr_owner"],
    ["POST", "/scim/v2/Users"],
    ["PUT", "/scim/v2/Users/usr_owner"],
    ["PATCH", "/scim/v2/Users/usr_owner"],
    ["DELETE", "/scim/v2/Users/usr_owner"],
  ];

  async function callAll(target: Hono<{ Bindings: Env }>): Promise<Response[]> {
    return Promise.all(
      routes.map(([method, path]) =>
        target.fetch(
          new Request(`${BASE}${path}`, {
            method,
            ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
          }),
          env,
        ),
      ),
    );
  }

  it("every route fails closed with no SCIM connection on the request", async () => {
    for (const res of await callAll(bareApp())) {
      const body = await expectScimError(res, 401);
      expect(body.detail).toContain("SCIM bearer token");
    }
  });

  it("every route refuses a connection that no longer exists", async () => {
    for (const res of await callAll(bareApp("ssoc_deleted"))) {
      const body = await expectScimError(res, 401);
      expect(body.detail).toBe("SCIM connection is no longer available");
    }
  });

  it("a connection disabled after authentication is refused", async () => {
    raw.prepare("UPDATE org_sso_connections SET enabled = 0 WHERE id = ?").run(connectionId);
    for (const res of await callAll(bareApp(connectionId))) await expectScimError(res, 401);
    expect(disabledAtOf("usr_owner")).toBeNull();
  });

  it("an enabled connection whose domains are no longer verified is refused", async () => {
    raw
      .prepare("UPDATE org_sso_connections SET domains_verified_at = NULL WHERE id = ?")
      .run(connectionId);
    for (const res of await callAll(bareApp(connectionId))) await expectScimError(res, 401);
  });
});

describe("malformed and oversized bodies", () => {
  const malformed = ["{not json", "", '{"userName": ', "null", "[]", '"a string"', "42", "true"];

  it("POST rejects anything but a JSON object with 400 invalidSyntax", async () => {
    for (const rawBody of malformed) {
      const res = await scimFetch("POST", "/scim/v2/Users", { rawBody });
      await expectScimError(res, 400, "invalidSyntax");
    }
    const users = raw.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
    expect(users.n).toBe(1);
  });

  it("PUT and PATCH reject malformed bodies without adopting the user", async () => {
    const userId = await seedMember("bodyless");
    for (const method of ["PUT", "PATCH"]) {
      for (const rawBody of malformed) {
        const res = await scimFetch(method, `/scim/v2/Users/${userId}`, { rawBody });
        await expectScimError(res, 400, "invalidSyntax");
      }
    }
    expect(scimRowOf(connectionId, userId)).toBeUndefined();
  });

  it("an oversized body is a SCIM-shaped 413 on every write verb", async () => {
    const userId = await seedMember("bulky");
    const padding = "x".repeat(MAX_BODY + 1);
    const post = await scimFetch("POST", "/scim/v2/Users", {
      body: { schemas: [USER_SCHEMA], userName: `big@${DOMAIN}`, padding },
    });
    const postBody = await expectScimError(post, 413);
    expect(postBody.detail).toBe("Request body too large");
    expect(raw.prepare("SELECT id FROM users WHERE email = ?").get(`big@${DOMAIN}`)).toBe(
      undefined,
    );

    const put = await scimFetch("PUT", `/scim/v2/Users/${userId}`, {
      body: { userName: `bulky@${DOMAIN}`, active: false, padding },
    });
    await expectScimError(put, 413);
    const patch = await scimFetch("PATCH", `/scim/v2/Users/${userId}`, {
      body: { Operations: [{ op: "replace", path: "active", value: false }], padding },
    });
    await expectScimError(patch, 413);
    expect(disabledAtOf(userId)).toBeNull();
    expect(scimRowOf(connectionId, userId)).toBeUndefined();
  });

  it("a body just under the cap is accepted", async () => {
    const padding = "x".repeat(MAX_BODY - 200);
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { schemas: [USER_SCHEMA], userName: `fits@${DOMAIN}`, padding },
    });
    expect(res.status).toBe(201);
  });
});

describe("POST value validation", () => {
  it("rejects a non-string or blank userName", async () => {
    for (const userName of [42, null, ["a@corp.example.com"], "   ", { value: "x" }]) {
      const res = await scimFetch("POST", "/scim/v2/Users", { body: { userName } });
      await expectScimError(res, 400, "invalidValue");
    }
  });

  it("rejects a userName with no @ or a look-alike domain", async () => {
    for (const userName of [
      "no-at-sign",
      `${DOMAIN}`,
      `alice@sub.${DOMAIN}`,
      `alice@${DOMAIN}.evil.example`,
      `alice@${OTHER_DOMAIN}`,
    ]) {
      const res = await scimFetch("POST", "/scim/v2/Users", { body: { userName } });
      await expectScimError(res, 400, "invalidValue");
    }
  });

  it("normalizes userName case and whitespace", async () => {
    const user = await provision("  Mixed.Case@CORP.Example.com ");
    expect(user.userName).toBe(`mixed.case@${DOMAIN}`);
  });

  it("rejects an active value that is not a boolean", async () => {
    for (const active of ["yes", 1, 0, null, "", ["true"]]) {
      const res = await scimFetch("POST", "/scim/v2/Users", {
        body: { userName: `bad-active@${DOMAIN}`, active },
      });
      await expectScimError(res, 400, "invalidValue");
    }
    expect(raw.prepare("SELECT id FROM users WHERE email = ?").get(`bad-active@${DOMAIN}`)).toBe(
      undefined,
    );
  });

  it("accepts Entra string booleans in any case", async () => {
    const on = await provision(`on@${DOMAIN}`, { active: " TRUE " });
    expect(on.active).toBe(true);
    const off = await provision(`off@${DOMAIN}`, { active: "False" });
    expect(off.active).toBe(false);
  });

  it("ignores a non-string externalId instead of storing it", async () => {
    const user = await provision(`numeric-ext@${DOMAIN}`, { externalId: 12345 });
    expect(user.externalId).toBeUndefined();
    expect(scimRowOf(connectionId, user.id)?.scim_external_id).toBeNull();
  });

  it("a soft-deleting account with the same email is a 409, not an adoption", async () => {
    const userId = await seedMember("leaving");
    raw
      .prepare("UPDATE users SET deleting_at = ? WHERE id = ?")
      .run("2026-12-01T00:00:00.000Z", userId);
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `leaving@${DOMAIN}` },
    });
    await expectScimError(res, 409, "uniqueness");
    expect(scimRowOf(connectionId, userId)).toBeUndefined();
  });
});

describe("unknown schemas and attributes", () => {
  it("POST ignores unknown schemas, extension attributes, and role claims", async () => {
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: {
        schemas: [USER_SCHEMA, ENTERPRISE_SCHEMA, "urn:example:unknown:1.0"],
        userName: `ext@${DOMAIN}`,
        displayName: "Ext User",
        roles: [{ value: "owner", primary: true }],
        groups: [{ value: "admins" }],
        [ENTERPRISE_SCHEMA]: { manager: { value: "usr_owner" }, department: "Eng" },
        "urn:example:unknown:1.0": { isAdmin: true },
        password: fakeCredential("pw-", "placeholder"),
        meta: { resourceType: "Group" },
        id: "usr_chosen_by_idp",
      },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).not.toBe("usr_chosen_by_idp");
    expect(body.schemas).toEqual([USER_SCHEMA]);
    for (const key of ["roles", "groups", "displayName", "password", ENTERPRISE_SCHEMA]) {
      expect(body).not.toHaveProperty(key);
    }
    expect(roleOf("org_1", body.id as string)).toBe("member");
  });

  it("a POST cannot escalate an existing member's role", async () => {
    const userId = await seedMember("plain");
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `plain@${DOMAIN}`, roles: ["admin"], role: "owner" },
    });
    expect(res.status).toBe(201);
    expect(roleOf("org_1", userId)).toBe("member");
  });

  it("PUT ignores roles and other unstored attributes", async () => {
    const user = await provision(`put-roles@${DOMAIN}`);
    const res = await scimFetch("PUT", `/scim/v2/Users/${user.id}`, {
      body: {
        schemas: [USER_SCHEMA, ENTERPRISE_SCHEMA],
        userName: `put-roles@${DOMAIN}`,
        roles: [{ value: "owner" }],
        name: { givenName: "Put" },
        emails: [{ value: `someone-else@${DOMAIN}`, primary: true }],
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { userName: string; emails: Array<{ value: string }> };
    expect(body.userName).toBe(`put-roles@${DOMAIN}`);
    expect(body.emails[0]?.value).toBe(`put-roles@${DOMAIN}`);
    expect(roleOf("org_1", user.id)).toBe("member");
  });

  it("PATCH ops targeting roles, groups, or emails never change the role or email", async () => {
    const user = await provision(`patch-roles@${DOMAIN}`);
    const res = await patchOps(user.id, [
      { op: "replace", path: "roles", value: [{ value: "owner" }] },
      { op: "add", path: "roles", value: [{ value: "admin" }] },
      { op: "replace", path: "roles[primary eq true].value", value: "owner" },
      { op: "add", path: "groups", value: [{ value: "admins" }] },
      { op: "replace", path: "userName", value: `owner@${DOMAIN}` },
      { op: "replace", path: 'emails[type eq "work"].value', value: `x@${DOMAIN}` },
      { op: "replace", value: { roles: [{ value: "owner" }], userName: `owner@${DOMAIN}` } },
      { op: "remove", path: "members" },
    ]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ScimResource;
    expect(body.userName).toBe(`patch-roles@${DOMAIN}`);
    expect(roleOf("org_1", user.id)).toBe("member");
    expect(roleOf("org_1", "usr_owner")).toBeUndefined();
    const owner = raw.prepare("SELECT owner_id FROM orgs WHERE id = 'org_1'").get() as {
      owner_id: string;
    };
    expect(owner.owner_id).toBe("usr_owner");
  });
});

describe("PUT validation", () => {
  it("rejects a non-string externalId and a malformed active without writing", async () => {
    const userId = await seedMember("put-bad");
    for (const body of [
      { externalId: 7 },
      { externalId: { id: "x" } },
      { active: "nope" },
      { active: 1 },
    ]) {
      const res = await scimFetch("PUT", `/scim/v2/Users/${userId}`, { body });
      await expectScimError(res, 400, "invalidValue");
    }
    expect(scimRowOf(connectionId, userId)).toBeUndefined();
  });

  it("a PUT that repeats the stored externalId does not re-audit it", async () => {
    const user = await provision(`same-ext@${DOMAIN}`, { externalId: "ext-same" });
    const res = await scimFetch("PUT", `/scim/v2/Users/${user.id}`, {
      body: { userName: `same-ext@${DOMAIN}`, externalId: "ext-same" },
    });
    expect(res.status).toBe(200);
    const updates = raw
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'scim.user.updated'")
      .get() as { n: number };
    expect(updates.n).toBe(0);
  });

  it("a PUT can clear the externalId with null", async () => {
    const user = await provision(`clear-ext@${DOMAIN}`, { externalId: "to-clear" });
    const res = await scimFetch("PUT", `/scim/v2/Users/${user.id}`, {
      body: { externalId: null },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ScimResource).externalId).toBeUndefined();
  });

  it("a PUT with a taken externalId is 409 uniqueness", async () => {
    await provision(`holder@${DOMAIN}`, { externalId: "ext-taken" });
    const other = await provision(`taker@${DOMAIN}`);
    const res = await scimFetch("PUT", `/scim/v2/Users/${other.id}`, {
      body: { externalId: "ext-taken" },
    });
    await expectScimError(res, 409, "uniqueness");
  });

  it("PUT active:true on an active user is a no-op; PUT 404s outside scope", async () => {
    const user = await provision(`put-active@${DOMAIN}`);
    const res = await scimFetch("PUT", `/scim/v2/Users/${user.id}`, { body: { active: "true" } });
    expect(res.status).toBe(200);
    expect(vi.mocked(reactivateUser)).not.toHaveBeenCalled();

    const missing = await scimFetch("PUT", "/scim/v2/Users/usr_ghost", { body: {} });
    await expectScimError(missing, 404);
  });
});

describe("PATCH operation validation", () => {
  it("rejects a missing or non-array Operations", async () => {
    const user = await provision(`ops@${DOMAIN}`);
    for (const body of [{}, { Operations: null }, { Operations: "replace" }, { operations: [] }]) {
      const res = await scimFetch("PATCH", `/scim/v2/Users/${user.id}`, { body });
      await expectScimError(res, 400, "invalidSyntax");
    }
  });

  it("rejects an operation that is not an object", async () => {
    const user = await provision(`op-shape@${DOMAIN}`);
    for (const op of [null, "replace", 3, [{ op: "replace" }]]) {
      const res = await patchOps(user.id, [op]);
      const body = await expectScimError(res, 400, "invalidSyntax");
      expect(body.detail).toBe("Each operation must be an object");
    }
  });

  it("rejects a missing or non-string op name", async () => {
    const user = await provision(`op-name@${DOMAIN}`);
    for (const op of [
      { path: "active", value: false },
      { op: 1, path: "active", value: false },
    ]) {
      const res = await patchOps(user.id, [op]);
      await expectScimError(res, 400, "invalidPath");
    }
    expect(disabledAtOf(user.id)).toBeNull();
  });

  it("rejects remove, move, copy, and test ops on stored attributes", async () => {
    const user = await provision(`op-kinds@${DOMAIN}`, { externalId: "keep" });
    for (const op of ["remove", "Remove", "move", "copy", "test"]) {
      for (const path of ["active", "externalId"]) {
        const res = await patchOps(user.id, [{ op, path, value: false }]);
        await expectScimError(res, 400, "invalidPath");
      }
      const noPath = await patchOps(user.id, [{ op, value: { active: false } }]);
      await expectScimError(noPath, 400, "invalidPath");
    }
    expect(scimRowOf(connectionId, user.id)).toEqual({ scim_external_id: "keep", active: 1 });
  });

  it("a no-path op needs an object value", async () => {
    const user = await provision(`no-path@${DOMAIN}`);
    for (const value of [null, undefined, "active", false, [{ active: false }]]) {
      const res = await patchOps(user.id, [{ op: "replace", value }]);
      await expectScimError(res, 400, "invalidValue");
    }
  });

  it("validates values inside a no-path object", async () => {
    const user = await provision(`no-path-values@${DOMAIN}`);
    const badActive = await patchOps(user.id, [{ op: "replace", value: { Active: "maybe" } }]);
    await expectScimError(badActive, 400, "invalidValue");
    const badExternal = await patchOps(user.id, [{ op: "add", value: { externalID: 99 } }]);
    await expectScimError(badExternal, 400, "invalidValue");

    const ok = await patchOps(user.id, [
      { op: "add", value: { externalId: "via-object", ACTIVE: "false", nickName: "x" } },
    ]);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as ScimResource;
    expect(body.externalId).toBe("via-object");
    expect(body.active).toBe(false);

    const cleared = await patchOps(user.id, [{ op: "replace", value: { externalId: null } }]);
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as ScimResource).externalId).toBeUndefined();
  });

  it("rejects a non-string externalId on the externalId path", async () => {
    const user = await provision(`ext-path@${DOMAIN}`);
    for (const value of [1, true, { value: "x" }, ["x"]]) {
      const res = await patchOps(user.id, [{ op: "replace", path: "externalId", value }]);
      await expectScimError(res, 400, "invalidValue");
    }
  });

  it("matches stored paths case-insensitively and ignoring surrounding spaces", async () => {
    const user = await provision(`path-case@${DOMAIN}`);
    const res = await patchOps(user.id, [
      { op: "REPLACE", path: "  ACTIVE ", value: "false" },
      { op: "Add", path: "ExternalId", value: "cased" },
    ]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ScimResource;
    expect(body.active).toBe(false);
    expect(body.externalId).toBe("cased");
  });

  it("a later invalid op rejects the whole request: earlier valid ops are not applied", async () => {
    const userId = await seedMember("atomic");
    const res = await patchOps(userId, [
      { op: "replace", path: "active", value: false },
      { op: "replace", path: "externalId", value: "should-not-stick" },
      { op: "remove", path: "active" },
    ]);
    await expectScimError(res, 400, "invalidPath");
    expect(disabledAtOf(userId)).toBeNull();
    expect(scimRowOf(connectionId, userId)).toBeUndefined();
  });

  it("out-of-order ops on the same attribute: the last one wins", async () => {
    const user = await provision(`order@${DOMAIN}`);
    const res = await patchOps(user.id, [
      { op: "replace", path: "active", value: false },
      { op: "replace", path: "externalId", value: "first" },
      { op: "replace", value: { active: true, externalId: "second" } },
      { op: "replace", path: "externalId", value: "third" },
    ]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ScimResource;
    expect(body.active).toBe(true);
    expect(body.externalId).toBe("third");
    expect(disabledAtOf(user.id)).toBeNull();

    const reversed = await patchOps(user.id, [
      { op: "replace", path: "active", value: true },
      { op: "replace", path: "active", value: "False" },
    ]);
    expect(reversed.status).toBe(200);
    expect(((await reversed.json()) as ScimResource).active).toBe(false);
  });

  it("an empty Operations list adopts the user and changes nothing else", async () => {
    const userId = await seedMember("empty-ops");
    const res = await patchOps(userId, []);
    expect(res.status).toBe(200);
    expect(scimRowOf(connectionId, userId)).toEqual({ scim_external_id: null, active: 1 });
    expect(disabledAtOf(userId)).toBeNull();
  });

  it("PATCH with a taken externalId is 409 uniqueness", async () => {
    await provision(`patch-holder@${DOMAIN}`, { externalId: "patch-taken" });
    const other = await provision(`patch-taker@${DOMAIN}`);
    const res = await patchOps(other.id, [
      { op: "replace", path: "externalId", value: "patch-taken" },
    ]);
    await expectScimError(res, 409, "uniqueness");
  });

  it("PATCH with the stored externalId writes nothing", async () => {
    const user = await provision(`patch-same@${DOMAIN}`, { externalId: "same" });
    const res = await patchOps(user.id, [{ op: "replace", path: "externalId", value: "same" }]);
    expect(res.status).toBe(200);
    expect(vi.mocked(setScimMemberExternalId)).toHaveBeenCalledTimes(1);
  });
});

describe("filters with odd quoting", () => {
  async function listWith(filter: string): Promise<Response> {
    return scimFetch("GET", `/scim/v2/Users?filter=${encodeURIComponent(filter)}`);
  }

  it("rejects unsupported quoting and operators with 501", async () => {
    await provision(`quote@${DOMAIN}`);
    for (const filter of [
      "",
      `userName eq 'quote@${DOMAIN}'`,
      `userName eq quote@${DOMAIN}`,
      `userName eq "quote@${DOMAIN}`,
      `userName eq "a\\"b"`,
      `userName eq "a" or userName eq "b"`,
      `userName eq "quote@${DOMAIN}" and active eq true`,
      `userName co "quote"`,
      `userName sw "quote"`,
      "userName pr",
      `emails[value eq "quote@${DOMAIN}"]`,
      `displayName eq "x"`,
      `userName  eq\t"x" extra`,
      `(userName eq "quote@${DOMAIN}")`,
    ]) {
      const res = await listWith(filter);
      await expectScimError(res, 501);
    }
  });

  it("tolerates case and extra whitespace in a supported filter", async () => {
    const user = await provision(`spacey@${DOMAIN}`, { externalId: "Ext-Case" });
    for (const filter of [
      `  USERNAME   EQ   "spacey@${DOMAIN}"  `,
      `username eq "SPACEY@${DOMAIN.toUpperCase()}"`,
      `externalid EQ "Ext-Case"`,
    ]) {
      const res = await listWith(filter);
      expect(res.status).toBe(200);
      const body = (await res.json()) as ListResponse;
      expect(body.totalResults).toBe(1);
      expect(body.Resources[0]?.id).toBe(user.id);
    }
  });

  it("an empty quoted value matches nothing", async () => {
    await provision(`empty-filter@${DOMAIN}`);
    const res = await listWith('userName eq ""');
    expect(res.status).toBe(200);
    expect(((await res.json()) as ListResponse).totalResults).toBe(0);
  });

  it("filter values are literal: no wildcards and no SQL", async () => {
    await provision(`literal@${DOMAIN}`, { externalId: "ext-literal" });
    for (const filter of [
      `userName eq "%@${DOMAIN}"`,
      `userName eq "_iteral@${DOMAIN}"`,
      `userName eq "x' OR '1'='1"`,
      `externalId eq "ext-%"`,
      `externalId eq "') OR 1=1 --"`,
    ]) {
      const res = await listWith(filter);
      expect(res.status).toBe(200);
      expect(((await res.json()) as ListResponse).totalResults).toBe(0);
    }
  });

  it("an externalId filter does not reach another connection's users", async () => {
    const otherConnection = await makeConnection("org_2", "globex", "usr_owner", OTHER_DOMAIN);
    const rotated = await rotateScimToken(db, logger, otherConnection);
    if (!rotated.success) throw new Error("seed: rotate failed");
    await provision(`bob@${OTHER_DOMAIN}`, { externalId: "shared-ext" }, rotated.data);

    const res = await listWith('externalId eq "shared-ext"');
    expect(res.status).toBe(200);
    expect(((await res.json()) as ListResponse).totalResults).toBe(0);
  });
});

describe("pagination edge cases", () => {
  async function page(query: string): Promise<ListResponse> {
    const res = await scimFetch("GET", `/scim/v2/Users?${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as ListResponse;
  }

  // Three provisioned users; the org owner is not an org member, so out of scope.
  beforeEach(async () => {
    for (const name of ["p1", "p2", "p3"]) await provision(`${name}@${DOMAIN}`);
  });

  it("startIndex below 1, negative, or non-numeric is treated as 1", async () => {
    const first = await page("startIndex=1");
    for (const startIndex of ["0", "-5", "abc", "", "1e3x"]) {
      const body = await page(`startIndex=${startIndex}`);
      expect(body.startIndex).toBe(1);
      expect(body.Resources.map((r) => r.id)).toEqual(first.Resources.map((r) => r.id));
    }
  });

  it("a non-numeric count falls back to the default page size", async () => {
    const body = await page("count=lots");
    expect(body.totalResults).toBe(3);
    expect(body.itemsPerPage).toBe(3);
  });

  it("a negative count returns only the total", async () => {
    const body = await page("count=-3");
    expect(body.totalResults).toBe(3);
    expect(body.itemsPerPage).toBe(0);
    expect(body.Resources).toEqual([]);
  });

  it("a fractional count truncates and a huge count clamps", async () => {
    expect((await page("count=1.9")).itemsPerPage).toBe(1);
    expect((await page("count=99999999999")).itemsPerPage).toBe(3);
  });

  it("a startIndex past the end, or absurdly large, is an empty page with the real total", async () => {
    for (const startIndex of ["4", "1000", "99999999999999999999999"]) {
      const body = await page(`startIndex=${startIndex}&count=2`);
      expect(body.totalResults).toBe(3);
      expect(body.Resources).toEqual([]);
    }
  });

  it("the last partial page holds only the remainder", async () => {
    const body = await page("startIndex=3&count=3");
    expect(body.itemsPerPage).toBe(1);
  });
});

describe("deprovisioning revokes sessions and tokens", () => {
  async function liveCredentials(local: string) {
    const created = await createUser(db, `${local}@${DOMAIN}`, logger);
    if (!created.success) throw new Error("seed failed");
    const userId = created.data.user.id;
    await addOrgMember(db, logger, "org_1", userId, "member");
    const agent = await createAgent(db, userId, `${local}-agent`, logger);
    if (!agent.success) throw new Error("seed failed");
    const session = await createSession(db, userId, logger);
    if (!session.success) throw new Error("seed failed");
    return {
      userId,
      userToken: created.data.plaintext,
      agentToken: agent.data.plaintext,
      cookie: `stratum_session=${session.data.id}`,
    };
  }

  async function whoami(headers: Record<string, string>) {
    const res = await app.fetch(new Request(`${BASE}/api/whoami`, { headers }), env);
    if (res.status !== 200) return { status: res.status, userId: null };
    return { status: 200, userId: ((await res.json()) as { userId: string | null }).userId };
  }

  async function expectRevoked(creds: Awaited<ReturnType<typeof liveCredentials>>) {
    expect(disabledAtOf(creds.userId)).not.toBeNull();
    const sessions = raw
      .prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?")
      .get(creds.userId) as { n: number };
    expect(sessions.n).toBe(0);
    expect((await whoami({ Authorization: `Bearer ${creds.userToken}` })).status).toBe(401);
    expect((await whoami({ Authorization: `Bearer ${creds.agentToken}` })).status).toBe(401);
    expect((await whoami({ Cookie: creds.cookie })).userId).toBeNull();
  }

  it("DELETE revokes every credential", async () => {
    const creds = await liveCredentials("del");
    expect((await whoami({ Cookie: creds.cookie })).userId).toBe(creds.userId);
    const res = await scimFetch("DELETE", `/scim/v2/Users/${creds.userId}`);
    expect(res.status).toBe(204);
    await expectRevoked(creds);
  });

  it("PUT active:false revokes every credential", async () => {
    const creds = await liveCredentials("put-off");
    const res = await scimFetch("PUT", `/scim/v2/Users/${creds.userId}`, {
      body: { userName: `put-off@${DOMAIN}`, active: "False" },
    });
    expect(res.status).toBe(200);
    await expectRevoked(creds);
  });

  it("a POST with active:false adopting a signed-in user revokes every credential", async () => {
    const creds = await liveCredentials("post-off");
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `post-off@${DOMAIN}`, active: false },
    });
    expect(res.status).toBe(201);
    await expectRevoked(creds);
  });

  it("a deprovisioned user cannot use a session created before the deactivation", async () => {
    const creds = await liveCredentials("stale");
    await patchOps(creds.userId, [{ op: "replace", value: { active: false } }]);
    await expectRevoked(creds);
    // A retried DELETE and PATCH keep the account revoked.
    expect((await scimFetch("DELETE", `/scim/v2/Users/${creds.userId}`)).status).toBe(204);
    expect(
      (await patchOps(creds.userId, [{ op: "replace", path: "active", value: false }])).status,
    ).toBe(200);
    await expectRevoked(creds);
  });
});

describe("a token for one org against another org's users", () => {
  let otherToken: string;
  let otherConnection: string;
  let bob: ScimResource;

  beforeEach(async () => {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run("usr_owner2", `owner@${OTHER_DOMAIN}`, "owner2", "hash_owner2");
    otherConnection = await makeConnection("org_2", "globex", "usr_owner2", OTHER_DOMAIN);
    const rotated = await rotateScimToken(db, logger, otherConnection);
    if (!rotated.success) throw new Error("seed: rotate failed");
    otherToken = rotated.data;
    bob = await provision(`bob@${OTHER_DOMAIN}`, { externalId: "bob-ext" }, otherToken);
  });

  it("cannot read, list, or filter the other org's users", async () => {
    await expectScimError(await scimFetch("GET", `/scim/v2/Users/${bob.id}`), 404);
    const list = (await (await scimFetch("GET", "/scim/v2/Users")).json()) as ListResponse;
    expect(list.Resources.map((r) => r.id)).not.toContain(bob.id);
    const filtered = (await (
      await scimFetch(
        "GET",
        `/scim/v2/Users?filter=${encodeURIComponent(`userName eq "bob@${OTHER_DOMAIN}"`)}`,
      )
    ).json()) as ListResponse;
    expect(filtered.totalResults).toBe(0);
  });

  it("cannot modify, deactivate, or adopt the other org's users", async () => {
    await expectScimError(
      await scimFetch("PUT", `/scim/v2/Users/${bob.id}`, { body: { active: false } }),
      404,
    );
    await expectScimError(
      await patchOps(bob.id, [{ op: "replace", path: "active", value: false }]),
      404,
    );
    await expectScimError(await scimFetch("DELETE", `/scim/v2/Users/${bob.id}`), 404);
    await expectScimError(
      await scimFetch("POST", "/scim/v2/Users", { body: { userName: `bob@${OTHER_DOMAIN}` } }),
      400,
      "invalidValue",
    );

    expect(disabledAtOf(bob.id)).toBeNull();
    expect(scimRowOf(connectionId, bob.id)).toBeUndefined();
    expect(scimRowOf(otherConnection, bob.id)).toEqual({ scim_external_id: "bob-ext", active: 1 });
    expect(roleOf("org_1", bob.id)).toBeUndefined();
  });

  it("the other org's token cannot reach this org's users either", async () => {
    const alice = await provision(`alice@${DOMAIN}`);
    await expectScimError(
      await scimFetch("GET", `/scim/v2/Users/${alice.id}`, { token: otherToken }),
      404,
    );
    await expectScimError(
      await scimFetch("DELETE", `/scim/v2/Users/${alice.id}`, { token: otherToken }),
      404,
    );
    expect(disabledAtOf(alice.id)).toBeNull();
  });

  it("a member of this org outside its email domains is out of scope", async () => {
    await addOrgMember(db, logger, "org_1", bob.id, "member");
    await expectScimError(await scimFetch("GET", `/scim/v2/Users/${bob.id}`), 404);
    await expectScimError(await scimFetch("DELETE", `/scim/v2/Users/${bob.id}`), 404);
    expect(disabledAtOf(bob.id)).toBeNull();
  });

  it("a revoked or unknown SCIM token is refused", async () => {
    await expectScimError(
      await scimFetch("GET", "/scim/v2/Users", { token: "stratum_scim_0000" }),
      401,
    );
    await rotateScimToken(db, logger, otherConnection);
    await expectScimError(await scimFetch("GET", "/scim/v2/Users", { token: otherToken }), 401);
  });
});

describe("POST account creation paths", () => {
  it("retries with a fresh username when the first insert loses a username race", async () => {
    vi.mocked(createUser).mockResolvedValueOnce(storageError());
    const res = await scimFetch("POST", "/scim/v2/Users", { body: { userName: `race@${DOMAIN}` } });
    expect(res.status).toBe(201);
    expect(vi.mocked(createUser)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(findAvailableUsername)).toHaveBeenCalledTimes(2);
  });

  it("is a 500 when the retried insert fails too", async () => {
    vi.mocked(createUser)
      .mockResolvedValueOnce(storageError())
      .mockResolvedValueOnce(storageError());
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `race2@${DOMAIN}` },
    });
    await expectScimError(res, 500);
  });

  it("is a 500, creating nothing, when the username lookup throws", async () => {
    vi.mocked(findAvailableUsername).mockRejectedValueOnce(new Error("lookup failed"));
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `nolookup@${DOMAIN}` },
    });
    expect(res.status).toBe(500);
    expect(raw.prepare("SELECT id FROM users WHERE email = ?").get(`nolookup@${DOMAIN}`)).toBe(
      undefined,
    );
  });

  it("a lost email race onto a soft-deleting account is a 409", async () => {
    vi.mocked(createUser).mockImplementationOnce(async (_db, email) => {
      raw
        .prepare(
          "INSERT INTO users (id, email, username, token_hash, deleting_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("usr_racer", email, "racer", "hash_racer", "2026-12-01T00:00:00.000Z");
      return storageError();
    });
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `racer@${DOMAIN}` },
    });
    await expectScimError(res, 409, "uniqueness");
    expect(scimRowOf(connectionId, "usr_racer")).toBeUndefined();
  });
});

describe("POST while sign-up is invite-only", () => {
  beforeEach(() => {
    env = { ...env, SIGNUP_MODE: "invite-only" } as Env;
  });

  function inviteRow(id: string) {
    return raw
      .prepare("SELECT accepted_at, accepted_user_id FROM signup_invites WHERE id = ?")
      .get(id) as { accepted_at: string | null; accepted_user_id: string | null };
  }

  it("refuses a new account with no invite (403) but still adopts existing accounts", async () => {
    const refused = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `uninvited@${DOMAIN}` },
    });
    await expectScimError(refused, 403);
    expect(raw.prepare("SELECT id FROM users WHERE email = ?").get(`uninvited@${DOMAIN}`)).toBe(
      undefined,
    );

    const userId = await seedMember("existing");
    const adopted = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `existing@${DOMAIN}` },
    });
    expect(adopted.status).toBe(201);
    expect(((await adopted.json()) as ScimResource).id).toBe(userId);
  });

  it("consumes an invite for the account it creates", async () => {
    const invite = await createSignupInvite(db, { email: `invited@${DOMAIN}` });
    const user = await provision(`invited@${DOMAIN}`);
    expect(inviteRow(invite.id)).toMatchObject({ accepted_user_id: user.id });
    expect(inviteRow(invite.id).accepted_at).not.toBeNull();

    // The invite admits one account: a second address is refused.
    const second = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `second@${DOMAIN}` },
    });
    await expectScimError(second, 403);
  });

  it("refuses when another provision already claimed the invite", async () => {
    await createSignupInvite(db, { email: `claimed@${DOMAIN}` });
    vi.mocked(claimSignupInvite).mockResolvedValueOnce(false);
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `claimed@${DOMAIN}` },
    });
    await expectScimError(res, 403);
  });

  it("is a 500 when the invite list cannot be read or claimed", async () => {
    await createSignupInvite(db, { email: `flaky@${DOMAIN}` });
    for (const thrown of [new Error("read failed"), "read failed"]) {
      vi.mocked(findSignupInvite).mockRejectedValueOnce(thrown);
      const res = await scimFetch("POST", "/scim/v2/Users", {
        body: { userName: `flaky@${DOMAIN}` },
      });
      await expectScimError(res, 500);
    }
    for (const thrown of [new Error("claim failed"), "claim failed"]) {
      vi.mocked(claimSignupInvite).mockRejectedValueOnce(thrown);
      const res = await scimFetch("POST", "/scim/v2/Users", {
        body: { userName: `flaky@${DOMAIN}` },
      });
      await expectScimError(res, 500);
    }
    expect(raw.prepare("SELECT id FROM users WHERE email = ?").get(`flaky@${DOMAIN}`)).toBe(
      undefined,
    );
  });

  it("gives the invite back when the username lookup throws", async () => {
    const invite = await createSignupInvite(db, { email: `lookup@${DOMAIN}` });
    vi.mocked(findAvailableUsername).mockRejectedValueOnce(new Error("lookup failed"));
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `lookup@${DOMAIN}` },
    });
    expect(res.status).toBe(500);
    expect(inviteRow(invite.id)).toEqual({ accepted_at: null, accepted_user_id: null });
  });

  it("gives the invite back when the account turns out to exist (email race)", async () => {
    const invite = await createSignupInvite(db, { email: `raced@${DOMAIN}` });
    vi.mocked(createUser).mockImplementationOnce(async () => {
      raw
        .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
        .run("usr_raced", `raced@${DOMAIN}`, "raced", "hash_raced");
      return storageError();
    });
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `raced@${DOMAIN}` },
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as ScimResource).id).toBe("usr_raced");
    expect(inviteRow(invite.id)).toEqual({ accepted_at: null, accepted_user_id: null });
  });

  it("records the invite on a retried insert, and gives it back if the retry fails", async () => {
    const invite = await createSignupInvite(db, { email: `retry@${DOMAIN}` });
    vi.mocked(createUser).mockResolvedValueOnce(storageError());
    const user = await provision(`retry@${DOMAIN}`);
    expect(inviteRow(invite.id).accepted_user_id).toBe(user.id);

    const second = await createSignupInvite(db, { email: `retry-fail@${DOMAIN}` });
    vi.mocked(createUser)
      .mockResolvedValueOnce(storageError())
      .mockResolvedValueOnce(storageError());
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `retry-fail@${DOMAIN}` },
    });
    await expectScimError(res, 500);
    expect(inviteRow(second.id)).toEqual({ accepted_at: null, accepted_user_id: null });
  });
});

describe("storage failures answer SCIM 500s", () => {
  it("list and get", async () => {
    vi.mocked(listScimScopedUsers).mockResolvedValueOnce(storageError());
    const list = await expectScimError(await scimFetch("GET", "/scim/v2/Users"), 500);
    expect(list.detail).toBe("Failed to list users");

    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      vi.mocked(getScimScopedUser).mockResolvedValueOnce(storageError());
      const res = await scimFetch(method, "/scim/v2/Users/usr_owner", {
        ...(method === "PUT" || method === "PATCH" ? { body: { Operations: [] } } : {}),
      });
      const body = await expectScimError(res, 500);
      expect(body.detail).toBe("Failed to get user");
    }
  });

  it("POST: each provisioning step", async () => {
    const steps: Array<[string, () => void]> = [
      ["getScimMember", () => vi.mocked(getScimMember).mockResolvedValueOnce(storageError())],
      [
        "ensureOrgMember",
        () => vi.mocked(ensureOrgMember).mockResolvedValueOnce(err(new Error("injected"))),
      ],
      ["ensureScimMember", () => vi.mocked(ensureScimMember).mockResolvedValueOnce(storageError())],
      [
        "setScimMemberExternalId",
        () => vi.mocked(setScimMemberExternalId).mockResolvedValueOnce(storageError()),
      ],
      ["deprovisionUser", () => vi.mocked(deprovisionUser).mockResolvedValueOnce(storageError())],
      [
        "getScimScopedUser",
        () => vi.mocked(getScimScopedUser).mockResolvedValueOnce(storageError()),
      ],
    ];
    // An existing member, so the adopt path (getScimMember) runs.
    await seedMember("steps");
    for (const [name, inject] of steps) {
      inject();
      const res = await scimFetch("POST", "/scim/v2/Users", {
        body: { userName: `steps@${DOMAIN}`, externalId: "steps-ext", active: false },
      });
      const body = await expectScimError(res, 500);
      expect(body.detail, name).toBe("Failed to provision user");
    }
  });

  it("POST: a failed reactivation of a deactivated account", async () => {
    const user = await provision(`revive@${DOMAIN}`, { active: false });
    vi.mocked(reactivateUser).mockResolvedValueOnce(storageError());
    const res = await scimFetch("POST", "/scim/v2/Users", {
      body: { userName: `revive@${DOMAIN}`, active: true },
    });
    await expectScimError(res, 500);
    expect(disabledAtOf(user.id)).not.toBeNull();
  });

  it("PUT: adopt, externalId, active, and reload steps", async () => {
    const user = await provision(`put-steps@${DOMAIN}`);
    const put = (body: Record<string, unknown>) =>
      scimFetch("PUT", `/scim/v2/Users/${user.id}`, { body });

    vi.mocked(ensureScimMember).mockResolvedValueOnce(storageError());
    expect((await expectScimError(await put({}), 500)).detail).toBe("Failed to update user");

    // The adopt succeeds; applyExternalId's own ensure fails.
    vi.mocked(ensureScimMember)
      .mockImplementationOnce(async () => ({ success: true, data: undefined }))
      .mockResolvedValueOnce(storageError());
    await expectScimError(await put({ externalId: "e1" }), 500);

    vi.mocked(setScimMemberExternalId).mockResolvedValueOnce(storageError());
    await expectScimError(await put({ externalId: "e2" }), 500);

    vi.mocked(setScimMemberExternalId).mockResolvedValueOnce(
      err(new ConflictError("externalId is already assigned to another user")),
    );
    await expectScimError(await put({ externalId: "e3" }), 409, "uniqueness");

    vi.mocked(deprovisionUser).mockResolvedValueOnce(storageError());
    expect((await expectScimError(await put({ active: false }), 500)).detail).toBe(
      "Failed to deactivate user",
    );

    const real = vi.mocked(getScimScopedUser).getMockImplementation();
    if (!real) throw new Error("expected a passthrough implementation");
    vi.mocked(getScimScopedUser).mockImplementationOnce(real).mockResolvedValueOnce(storageError());
    expect((await expectScimError(await put({}), 500)).detail).toBe("Failed to get user");
  });

  it("PUT and PATCH: a failed activation", async () => {
    const user = await provision(`wake@${DOMAIN}`, { active: false });
    vi.mocked(reactivateUser).mockResolvedValueOnce(storageError());
    const put = await scimFetch("PUT", `/scim/v2/Users/${user.id}`, { body: { active: true } });
    expect((await expectScimError(put, 500)).detail).toBe("Failed to activate user");

    vi.mocked(reactivateUser).mockResolvedValueOnce(storageError());
    const patch = await patchOps(user.id, [{ op: "replace", path: "active", value: true }]);
    expect((await expectScimError(patch, 500)).detail).toBe("Failed to activate user");
    expect(disabledAtOf(user.id)).not.toBeNull();
  });

  it("PATCH: adopt, externalId, and reload steps", async () => {
    const user = await provision(`patch-steps@${DOMAIN}`);

    vi.mocked(ensureScimMember).mockResolvedValueOnce(storageError());
    const adopt = await patchOps(user.id, []);
    expect((await expectScimError(adopt, 500)).detail).toBe("Failed to update user");

    vi.mocked(setScimMemberExternalId).mockResolvedValueOnce(storageError());
    await expectScimError(
      await patchOps(user.id, [{ op: "replace", path: "externalId", value: "x" }]),
      500,
    );

    const real = vi.mocked(getScimScopedUser).getMockImplementation();
    if (!real) throw new Error("expected a passthrough implementation");
    vi.mocked(getScimScopedUser).mockImplementationOnce(real).mockResolvedValueOnce(storageError());
    const reload = await patchOps(user.id, []);
    expect((await expectScimError(reload, 500)).detail).toBe("Failed to get user");
  });

  it("DELETE: a failed deprovision", async () => {
    const user = await provision(`del-fail@${DOMAIN}`);
    vi.mocked(deprovisionUser).mockResolvedValueOnce(storageError());
    const res = await scimFetch("DELETE", `/scim/v2/Users/${user.id}`);
    expect((await expectScimError(res, 500)).detail).toBe("Failed to deactivate user");
  });
});
