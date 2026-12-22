/**
 * Org maximum API token lifetime (SI-403), end to end.
 *
 * Runs the whole Worker (`src/index.ts`) against a real SQLite D1 and a fake
 * KV. `acme` (owned by bob, alice an admin, dave a plain member) gets a 90-day
 * limit; `other` has none. Each test names the rule it pins: minting, use on
 * an org project over REST, git and MCP, the org's own routes, the audit
 * trail, who may change it, and the affected-token count.
 */
import { renderToString } from "hono/jsx/dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { createApiToken, revokeApiToken } from "../src/storage/api-tokens";
import { issueTokens, registerClient } from "../src/storage/oauth";
import {
  countTokenLifetimeImpact,
  lifetimeWithin,
  orgTokenLifetimeKey,
} from "../src/storage/org-token-lifetime";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { OrgSettingsPage } from "../src/ui/pages/org-settings";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/storage/git-ops", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/git-ops")>()),
  freshRepoToken: vi.fn(async () => ({ success: true, data: "secret?expires=9999999999" })),
}));

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const ORIGIN = "https://stratum.test";

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let acmeId = "";
const sessions = { alice: "", dave: "", carol: "" };
const tokens = {
  /** alice, account-wide, never expires: minted before the limit was set. */
  noExpiry: "",
  /** alice, bound to acme, never expires: minted before the limit was set. */
  orgBoundNoExpiry: "",
  /** alice, account-wide, 365 days. */
  long: "",
  /** alice, account-wide, 30 days. */
  short: "",
  /** carol (not a member), account-wide, never expires. */
  carol: "",
  oauth: "",
};

async function mint(
  userId: string,
  opts: { expiresInDays?: number; binding?: { kind: "org"; orgId: string } } = {},
): Promise<string> {
  const minted = await createApiToken(env.DB, logger, {
    userId,
    name: "t",
    scope: "read_write",
    ...opts,
  });
  if (!minted.success) throw new Error("token setup");
  return minted.data.plaintext;
}

beforeAll(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    GIT_PUSH_GATED_ENABLED: "true",
  } as unknown as Env;

  for (const [id, username] of [
    ["usr_alice", "alice"],
    ["usr_bob", "bob"],
    ["usr_carol", "carol"],
    ["usr_dave", "dave"],
  ]) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const acme = await createOrg(env.DB, logger, "usr_bob", "Acme", "acme");
  const other = await createOrg(env.DB, logger, "usr_bob", "Other", "other");
  if (!acme.success || !other.success) throw new Error("org setup");
  acmeId = acme.data.id;
  await addOrgMember(env.DB, logger, acme.data.id, "usr_alice", "admin");
  await addOrgMember(env.DB, logger, acme.data.id, "usr_dave", "member");
  await addOrgMember(env.DB, logger, other.data.id, "usr_alice", "admin");

  const projects: Array<Record<string, unknown>> = [
    { id: "proj_app", slug: "app", namespace: "@acme", ownerId: acme.data.id, ownerType: "org" },
    {
      id: "proj_tool",
      slug: "tool",
      namespace: "@other",
      ownerId: other.data.id,
      ownerType: "org",
    },
    {
      id: "proj_notes",
      slug: "notes",
      namespace: "@alice",
      ownerId: "usr_alice",
      ownerType: "user",
    },
  ];
  for (const p of projects) {
    await env.STATE.put(
      `project:${p.namespace}:${p.slug}`,
      JSON.stringify({
        name: p.slug,
        visibility: "private",
        remote: `https://acct.artifacts.cloudflare.net/git/x/${p.id}.git`,
        createdAt: new Date().toISOString(),
        ...p,
      }),
    );
  }

  for (const name of ["alice", "dave", "carol"] as const) {
    const s = await createSession(env.DB, `usr_${name}`, logger, true, {});
    if (!s.success) throw new Error("session setup");
    sessions[name] = `stratum_session=${s.data.id}`;
  }

  tokens.noExpiry = await mint("usr_alice");
  tokens.orgBoundNoExpiry = await mint("usr_alice", { binding: { kind: "org", orgId: acmeId } });
  tokens.long = await mint("usr_alice", { expiresInDays: 365 });
  tokens.short = await mint("usr_alice", { expiresInDays: 30 });
  tokens.carol = await mint("usr_carol");

  const client = await registerClient(env.DB, logger, {
    clientName: "Editor",
    redirectUris: ["http://127.0.0.1:9000/cb"],
  });
  if (!client.success) throw new Error("client setup");
  const grant = await issueTokens(env.DB, logger, {
    clientId: client.data.client.id,
    userId: "usr_alice",
    scope: "mcp:read mcp:write",
  });
  if (!grant.success) throw new Error("grant setup");
  tokens.oauth = grant.data.accessToken;
});

let originalFetch: typeof fetch;
beforeAll(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(
    async () =>
      new Response("PACKDATA", {
        status: 200,
        headers: { "Content-Type": "application/x-git-upload-pack-advertisement" },
      }),
  ) as never;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

async function call(
  path: string,
  opts: { session?: string; bearer?: string; method?: string; json?: unknown } = {},
): Promise<Response> {
  const headers = new Headers();
  if (opts.session !== undefined) {
    headers.set("Cookie", opts.session);
    headers.set("Origin", ORIGIN);
  }
  if (opts.bearer !== undefined) headers.set("Authorization", `Bearer ${opts.bearer}`);
  let body: string | undefined;
  if (opts.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(opts.json);
  }
  return app.fetch(
    new Request(`${ORIGIN}${path}`, { method: opts.method ?? "GET", headers, body }),
    env,
  );
}

function auditRows(action: string): Array<{ detail: string; actor_id: string }> {
  return raw
    .prepare("SELECT detail, actor_id FROM audit_log WHERE action = ? ORDER BY rowid")
    .all(action) as Array<{ detail: string; actor_id: string }>;
}

async function setLimit(maxTokenLifetimeDays: unknown, session = sessions.alice) {
  return call("/api/orgs/acme/security", {
    session,
    method: "PUT",
    json: { maxTokenLifetimeDays },
  });
}

async function expectLifetimeRefusal(res: Response): Promise<void> {
  expect(res.status).toBe(403);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    code: "TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT",
    org: "acme",
    maxTokenLifetimeDays: 90,
  });
  expect(String(body.error)).toContain("90 days");
  expect(String(body.error)).not.toContain("other");
}

describe("setting the limit", () => {
  it("refuses a member who is not an admin", async () => {
    const res = await setLimit(90, sessions.dave);
    expect(res.status).toBe(403);
    expect(await env.STATE.get(orgTokenLifetimeKey(acmeId))).toBeNull();
  });

  it("refuses a non-member with the missing-org 404", async () => {
    expect((await setLimit(90, sessions.carol)).status).toBe(404);
  });

  it.each([120, 0, "90", true, [90]])("refuses %j with a 400", async (value) => {
    const res = await setLimit(value);
    expect(res.status).toBe(400);
    expect(await env.STATE.get(orgTokenLifetimeKey(acmeId))).toBeNull();
  });

  it("stores 90 days in KV and writes exactly one audit entry", async () => {
    const before = auditRows("org.token_lifetime_changed").length;
    const res = await setLimit(90);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ maxTokenLifetimeDays: 90 });
    const rows = auditRows("org.token_lifetime_changed");
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)?.actor_id).toBe("usr_alice");
    expect(JSON.parse(rows.at(-1)?.detail ?? "{}")).toMatchObject({
      slug: "acme",
      maxTokenLifetimeDays: 90,
      previous: null,
      via: "api",
    });

    // Saving the same value again changes nothing and audits nothing.
    expect((await setLimit(90)).status).toBe(200);
    expect(auditRows("org.token_lifetime_changed").length).toBe(before + 1);
  });

  it("lets any member read the limit", async () => {
    const res = await call("/api/orgs/acme/security", { session: sessions.dave });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.maxTokenLifetimeDays).toBe(90);
    // The count describes other members' tokens: admins only.
    expect(body).not.toHaveProperty("tokenLifetimeImpact");
  });
});

describe("creating a token under a 90-day limit", () => {
  async function create(json: Record<string, unknown>): Promise<Response> {
    return call("/api/users/me/tokens", {
      session: sessions.alice,
      method: "POST",
      json: { name: "new", ...json },
    });
  }

  it("creates an org-bound token that expires in 30 days", async () => {
    expect((await create({ org: "acme", expiresInDays: 30 })).status).toBe(201);
  });

  it("creates one at exactly the limit", async () => {
    expect((await create({ org: "acme", expiresInDays: 90 })).status).toBe(201);
  });

  it.each([
    ["no expiry", {}],
    ["120 days", { expiresInDays: 120 }],
  ])("refuses an org-bound token with %s, naming the org and the limit", async (_l, extra) => {
    const res = await create({ org: "acme", ...extra });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      code: "TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT",
      org: "acme",
      maxTokenLifetimeDays: 90,
    });
    expect(String(body.error)).toContain("'acme'");
    expect(String(body.error)).toContain("90 days");
  });

  it("refuses a token bound to one of the org's projects with no expiry", async () => {
    const res = await create({ project: "@acme/app" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT" });
  });

  it("leaves personal tokens alone: bound to a personal project, or account-wide", async () => {
    expect((await create({ project: "@alice/notes" })).status).toBe(201);
    expect((await create({})).status).toBe(201);
    expect((await create({ org: "other" })).status).toBe(201);
  });

  it("refuses the same on the settings form, on the expiry field", async () => {
    const res = await app.fetch(
      new Request(`${ORIGIN}/settings/tokens`, {
        method: "POST",
        headers: {
          Cookie: sessions.alice,
          Origin: ORIGIN,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ name: "form", scope: "read", org: "acme" }).toString(),
      }),
      env,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("expire within 90 days");
  });

  it("refuses with a 503 and mints nothing while the org's limit can't be read", async () => {
    const key = orgTokenLifetimeKey(acmeId);
    const stored = await env.STATE.get(key);
    const countTokens = () =>
      (
        raw.prepare("SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?").get("usr_alice") as {
          n: number;
        }
      ).n;
    const before = countTokens();
    await env.STATE.put(key, "not a record this code wrote");
    try {
      const res = await create({ org: "acme", expiresInDays: 30 });
      expect(res.status).toBe(503);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        code: "TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT",
        org: "acme",
        maxTokenLifetimeDays: null,
      });
      expect(String(body.error)).toContain("could not be checked");
      expect(body).not.toHaveProperty("plaintext");
      // A token reaching no org is not held up by the unreadable limit.
      expect((await create({ project: "@alice/notes", expiresInDays: 30 })).status).toBe(201);
      expect(countTokens()).toBe(before + 1);
    } finally {
      if (stored === null) await env.STATE.delete(key);
      else await env.STATE.put(key, stored);
    }
  });
});

describe("using a token under a 90-day limit", () => {
  it("refuses an existing no-expiry token on an org project", async () => {
    await expectLifetimeRefusal(await call("/api/projects/@acme/app", { bearer: tokens.noExpiry }));
    await expectLifetimeRefusal(
      await call("/api/projects/@acme/app", { bearer: tokens.orgBoundNoExpiry }),
    );
  });

  it("refuses a token whose expiry is further out than the limit", async () => {
    await expectLifetimeRefusal(await call("/api/projects/@acme/app", { bearer: tokens.long }));
  });

  it("lets a token within the limit through", async () => {
    expect((await call("/api/projects/@acme/app", { bearer: tokens.short })).status).toBe(200);
  });

  it("keeps the refused token working on the owner's personal project and other orgs", async () => {
    expect((await call("/api/projects/@alice/notes", { bearer: tokens.noExpiry })).status).toBe(
      200,
    );
    expect((await call("/api/projects/@other/tool", { bearer: tokens.noExpiry })).status).toBe(200);
  });

  it("leaves the org's projects out of a refused token's listing", async () => {
    const res = await call("/api/projects", { bearer: tokens.noExpiry });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("proj_app");
    expect(text).toContain("proj_notes");
  });

  it("leaves OAuth grants alone", async () => {
    expect((await call("/api/projects/@acme/app", { bearer: tokens.oauth })).status).toBe(200);
  });

  it("refuses the org's own routes too, but leaves reading the policy open", async () => {
    await expectLifetimeRefusal(await call("/api/orgs/acme", { bearer: tokens.noExpiry }));
    expect((await call("/api/orgs/acme", { bearer: tokens.short })).status).toBe(200);
    const policy = await call("/api/orgs/acme/security", { bearer: tokens.noExpiry });
    expect(policy.status).toBe(200);
    expect(await policy.json()).toMatchObject({ maxTokenLifetimeDays: 90 });
  });

  it("tells a non-member nothing: the usual 404", async () => {
    for (const path of ["/api/orgs/acme", "/api/projects/@acme/app"]) {
      const res = await call(path, { bearer: tokens.carol });
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("TOKEN_LIFETIME");
    }
  });

  it("refuses git over HTTPS with the token as the password", async () => {
    const git = (path: string, token: string) =>
      app.fetch(
        new Request(`${ORIGIN}${path}`, {
          headers: { Authorization: `Basic ${btoa(`x:${token}`)}` },
        }),
        env,
      );
    const res = await git("/@acme/app.git/info/refs?service=git-upload-pack", tokens.noExpiry);
    expect(res.status).toBe(403);
    expect(res.headers.get("X-Stratum-Error-Code")).toBe("TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT");
    expect(await res.text()).toContain("90 days");
    expect(
      (await git("/@alice/notes.git/info/refs?service=git-upload-pack", tokens.noExpiry)).status,
    ).toBe(200);
    expect(
      (await git("/@acme/app.git/info/refs?service=git-upload-pack", tokens.short)).status,
    ).toBe(200);
  });

  it("refuses an MCP tool call made with the token", async () => {
    const res = await app.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.noExpiry}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "stratum_get_project", arguments: { project: "@acme/app" } },
        }),
      }),
      env,
    );
    const reply = (await res.json()) as { result?: { content?: Array<{ text: string }> } };
    const text = reply.result?.content?.map((p) => p.text).join("\n") ?? "";
    expect(text).not.toContain("proj_app");
    expect(text).toContain("expire within 90 days");
  });
});

describe("the affected-token count", () => {
  it("counts live member tokens that reach the org and break the limit, and nothing else", async () => {
    // Alice so far: noExpiry, orgBoundNoExpiry, long, and the account-wide
    // no-expiry token from "leaves personal tokens alone". Not counted: her
    // short token, the acme tokens minted within the limit, the ones bound to
    // her personal project or to `other`, and carol's (not a member).
    const start = (await (
      await call("/api/orgs/acme/security", { session: sessions.alice })
    ).json()) as { tokenLifetimeImpact: { apiTokens: number; members: number } };
    expect(start.tokenLifetimeImpact).toEqual({ apiTokens: 4, members: 1 });

    // Counted: bob's (the owner, no member row) and dave's 365-day token.
    // Not counted: dave's 60-day token, bob's token bound to another org, and
    // a revoked one.

    await mint("usr_bob");
    await mint("usr_dave", { expiresInDays: 365 });
    await mint("usr_dave", { expiresInDays: 60 });
    await mint("usr_bob", { binding: { kind: "org", orgId: "org_elsewhere" } });
    const revoked = await createApiToken(env.DB, logger, {
      userId: "usr_alice",
      name: "gone",
      scope: "read",
    });
    if (!revoked.success) throw new Error("setup");
    await revokeApiToken(env.DB, logger, { userId: "usr_alice", tokenId: revoked.data.token.id });

    const res = await call("/api/orgs/acme/security", { session: sessions.alice });
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tokenLifetimeImpact).toEqual({ apiTokens: 6, members: 3 });
    // Counts only: no names, ids or prefixes.
    expect(JSON.stringify(body)).not.toMatch(/usr_|tok_|stratum_user_/);
  });

  it("shows the count and the setting on the org settings page", async () => {
    const res = await call("/orgs/acme/settings", { session: sessions.alice });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Maximum API token lifetime");
    expect(html).toContain("6 tokens held by 3 members");
  });
});

describe("the settings page form and the activity page", () => {
  it("turns the limit off from the page, audited, and the refused token works again", async () => {
    const before = auditRows("org.token_lifetime_changed").length;
    const res = await app.fetch(
      new Request(`${ORIGIN}/orgs/acme/settings/token-lifetime`, {
        method: "POST",
        headers: {
          Cookie: sessions.alice,
          Origin: ORIGIN,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "maxDays=off",
      }),
      env,
    );
    expect(res.status).toBe(303);
    const rows = auditRows("org.token_lifetime_changed");
    expect(rows.length).toBe(before + 1);
    expect(JSON.parse(rows.at(-1)?.detail ?? "{}")).toMatchObject({
      maxTokenLifetimeDays: null,
      previous: 90,
      via: "page",
    });
    expect(await env.STATE.get(orgTokenLifetimeKey(acmeId))).toBeNull();
    expect((await call("/api/projects/@acme/app", { bearer: tokens.noExpiry })).status).toBe(200);
  });

  it("refuses a form value that is not a choice", async () => {
    const res = await app.fetch(
      new Request(`${ORIGIN}/orgs/acme/settings/token-lifetime`, {
        method: "POST",
        headers: {
          Cookie: sessions.alice,
          Origin: ORIGIN,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "maxDays=45",
      }),
      env,
    );
    expect(res.status).toBe(400);
  });

  it("lists the changes on the org activity page", async () => {
    const res = await call("/orgs/acme/activity", { session: sessions.dave });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("set the maximum API token lifetime to 90 days");
    expect(html).toContain("turned off the maximum API token lifetime");
  });
});

describe("lifetimeWithin", () => {
  const created = "2026-01-01T00:00:00.000Z";
  it("measures from creation to expiry", () => {
    expect(lifetimeWithin({ createdAt: created, expiresAt: "2026-03-31T00:00:00.000Z" }, 90)).toBe(
      true,
    );
    expect(lifetimeWithin({ createdAt: created, expiresAt: "2026-04-02T00:00:00.000Z" }, 90)).toBe(
      false,
    );
  });
  it("never admits a token without an expiry, or with a time that does not parse", () => {
    expect(lifetimeWithin({ createdAt: created, expiresAt: null }, 365)).toBe(false);
    expect(lifetimeWithin({ createdAt: created, expiresAt: "soon" }, 365)).toBe(false);
  });
});

describe("countTokenLifetimeImpact's row bound", () => {
  let leanId = "";
  let seq = 0;
  async function insertToken(
    userId: string,
    createdAt: string,
    binding: [kind: "org" | "project", id: string] | null,
    expiresAt: string | null = null,
  ): Promise<void> {
    seq += 1;
    await env.DB.prepare(
      `INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scope, expires_at,
                               created_at, binding_kind, binding_id)
       VALUES (?, ?, 'bulk', ?, 'stratum_user_x', 'read', ?, ?, ?, ?)`,
    )
      .bind(
        `tok_bulk_${seq}`,
        userId,
        `hash-bulk-${seq}`,
        expiresAt,
        createdAt,
        binding?.[0] ?? null,
        binding?.[1] ?? null,
      )
      .run();
  }

  beforeAll(async () => {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind("usr_erin", "erin@test", "erin", await hashToken("legacy-usr_erin"))
      .run();
    const lean = await createOrg(env.DB, logger, "usr_erin", "Lean", "lean");
    if (!lean.success) throw new Error("org setup");
    leanId = lean.data.id;
    // Older than everything that counts, so a bound applied before the binding
    // filter would be filled by them: tokens bound to another org's project
    // and to another org.
    for (let i = 0; i < 8; i++) {
      await insertToken("usr_erin", `2020-01-0${i + 1}T00:00:00.000Z`, ["project", "proj_tool"]);
    }
    await insertToken("usr_erin", "2020-02-01T00:00:00.000Z", ["org", "org_elsewhere"]);
    // What reaches lean: an account-wide token and one bound to its project,
    // neither expiring (both break), and one bound to lean within 90 days.
    await insertToken("usr_erin", "2026-01-01T00:00:00.000Z", null);
    await insertToken("usr_erin", "2026-01-02T00:00:00.000Z", ["project", "proj_lean"]);
    await insertToken(
      "usr_erin",
      "2026-12-01T00:00:00.000Z",
      ["org", leanId],
      "2027-02-01T00:00:00.000Z",
    );
  });

  it("counts a breaking token even when more irrelevant tokens than the bound exist", async () => {
    const impact = await countTokenLifetimeImpact(
      env.DB,
      logger,
      leanId,
      new Set(["proj_lean"]),
      90,
      5,
    );
    expect(impact).toEqual({ success: true, data: { apiTokens: 2, members: 1 } });
  });

  it("says the numbers are a floor when the tokens that reach the org fill the bound", async () => {
    const impact = await countTokenLifetimeImpact(
      env.DB,
      logger,
      leanId,
      new Set(["proj_lean"]),
      90,
      2,
    );
    // Oldest first: the account-wide token and the project-bound one.
    expect(impact).toEqual({ success: true, data: { apiTokens: 2, members: 1, truncated: true } });
  });

  it("is not cut short when the tokens that reach the org exactly fill the bound", async () => {
    const impact = await countTokenLifetimeImpact(
      env.DB,
      logger,
      leanId,
      new Set(["proj_lean"]),
      90,
      3,
    );
    expect(impact).toEqual({ success: true, data: { apiTokens: 2, members: 1 } });
  });

  it("binds the project ids as data, never as SQL", async () => {
    const impact = await countTokenLifetimeImpact(
      env.DB,
      logger,
      leanId,
      new Set(["proj_lean') OR 1=1 --", '"]']),
      90,
    );
    // Only the account-wide token reaches lean once its project is not listed.
    expect(impact).toEqual({ success: true, data: { apiTokens: 1, members: 1 } });
  });
});

describe("the settings page's affected-token wording", () => {
  function render(impact: { apiTokens: number; members: number; truncated?: true }): string {
    return renderToString(
      OrgSettingsPage({
        user: { id: "usr_alice", email: "alice@test", username: "alice" },
        org: { slug: "acme", name: "Acme" },
        defaultPolicy: null,
        tokenLifetime: { maxDays: 90, impact },
      }) as Parameters<typeof renderToString>[0],
    );
  }

  it("never says no member holds one when the count was cut short", () => {
    const html = render({ apiTokens: 0, members: 0, truncated: true });
    expect(html).not.toContain("No member holds a token over the limit");
    expect(html).toContain("others may be");
  });

  it("calls a cut-short count a floor", () => {
    expect(render({ apiTokens: 3, members: 2, truncated: true })).toContain(
      "At least 3 tokens held by 2 members",
    );
  });

  it("says no member holds one when every token was checked", () => {
    expect(render({ apiTokens: 0, members: 0 })).toContain(
      "No member holds a token over the limit",
    );
  });
});
