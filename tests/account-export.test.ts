/**
 * SI-343: a person downloads what Stratum holds about their account, from
 * Settings, as one JSON file.
 *
 * The properties that are easy to lose: the file never carries a credential
 * (each one seeded below is searched for in the raw output), it never carries
 * another account's rows, only a browser session gets it, and only once an
 * hour. Runs against the real schema (every migration applied), so a column a
 * query names that does not exist fails here.
 */
import { Hono } from "hono";
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { meExportRouter } from "../src/routes/me-export";
import { legacyChangeNotificationPrefsKey } from "../src/services/change-notifications";
import {
  accountExportStream,
  EXPORT_SECTION_KEYS,
  exportRateLimitKey,
  readExportAccount,
} from "../src/storage/account-export";
import { recordFindingFeedback } from "../src/storage/review-feedback";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { SettingsPage } from "../src/ui/pages/settings";
import { createLogger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const ALICE = "usr_alice";
const BOB = "usr_bob";
const logger = createLogger({ test: "account-export" });

/** Every credential seeded for Alice; none may appear anywhere in her file. */
const SECRETS = {
  legacyKeyHash: fakeCredential("legacyhash_", "a1".repeat(16)),
  githubAccessToken: fakeCredential("gho_", "b2".repeat(18)),
  githubRefreshToken: fakeCredential("ghr_", "c3".repeat(18)),
  sessionId: fakeCredential("sess_", "d4".repeat(16)),
  apiTokenHash: fakeCredential("apihash_", "e5".repeat(16)),
  apiTokenPrefix: fakeCredential("stratum_user_", "f6f6f6f6"),
  agentTokenHash: fakeCredential("agenthash_", "a7".repeat(16)),
  passkeyCredentialId: fakeCredential("credid_", "c9".repeat(16)),
  passkeyPublicKey: fakeCredential("pubkey_", "da".repeat(16)),
  recoveryCodeHash: fakeCredential("recovery_", "eb".repeat(16)),
  oauthAccessHash: fakeCredential("oauthaccess_", "fc".repeat(16)),
  oauthRefreshHash: fakeCredential("oauthrefresh_", "0d".repeat(16)),
  oauthClientSecretHash: fakeCredential("clientsecret_", "1e".repeat(16)),
  connectionAccessToken: fakeCredential("ghu_", "2f".repeat(18)),
  connectionRefreshToken: fakeCredential("ghr_", "3a".repeat(18)),
  webhookSecret: fakeCredential("whsec_", "4b".repeat(16)),
  projectSecretValue: fakeCredential("prjsecret_", "5c".repeat(16)),
};

/** Strings only Bob's rows carry; none may appear in Alice's file. */
const BOB_MARKERS = [
  "bob@example.com",
  "bob-identity@example.com",
  "bob-org",
  "bob-team",
  "Bob's change",
  "Bob's agent's change",
  "Bob's issue",
  "bob-audit-subject",
  "chg_bob",
  "bob-token",
  "bob-agent",
  "bob-passkey",
  "prj_bob",
];

let db: D1Database;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let kv: ReturnType<typeof makeFakeKV>;

function project(overrides: Partial<ProjectEntry>): ProjectEntry {
  return {
    id: "prj_x",
    name: "x",
    slug: "x",
    namespace: "@alice",
    ownerId: ALICE,
    ownerType: "user",
    remote: "https://artifacts.internal/repo-x.git",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function seed(): Promise<void> {
  const run = (sql: string, ...args: (string | number | null)[]) => raw.prepare(sql).run(...args);

  run(
    `INSERT INTO users (id, email, username, display_name, token_hash, created_at,
       github_access_token, github_refresh_token, github_username, terms_version, terms_accepted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ALICE,
    "alice@example.com",
    "alice",
    "Alice A",
    SECRETS.legacyKeyHash,
    "2026-01-01T00:00:00.000Z",
    SECRETS.githubAccessToken,
    SECRETS.githubRefreshToken,
    "alice-gh",
    "2026-12-16",
    "2026-12-17T00:00:00.000Z",
  );
  run(
    "INSERT INTO users (id, email, username, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
    BOB,
    "bob@example.com",
    "bob",
    "bob-legacy-hash",
    "2026-01-02T00:00:00.000Z",
  );

  for (const [user, email, subject] of [
    [ALICE, "alice-google@example.com", "google-sub-alice"],
    [BOB, "bob-identity@example.com", "google-sub-bob"],
  ] as const) {
    run(
      `INSERT INTO identities (id, user_id, provider, issuer, subject, email, created_at)
       VALUES (?, ?, 'google', 'https://accounts.google.com', ?, ?, '2026-02-01T00:00:00.000Z')`,
      `idn_${user}`,
      user,
      subject,
      email,
    );
  }

  run(
    "INSERT INTO sessions (id, user_id, expires_at, created_at, second_factor) VALUES (?, ?, ?, ?, ?)",
    SECRETS.sessionId,
    ALICE,
    "2027-01-01T00:00:00.000Z",
    "2026-12-01T00:00:00.000Z",
    "passkey",
  );
  run(
    "INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    "sess_bob",
    BOB,
    "2027-01-01T00:00:00.000Z",
    "2026-12-01T00:00:00.000Z",
  );

  run(
    `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, counter, name, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    "pk_alice",
    ALICE,
    SECRETS.passkeyCredentialId,
    SECRETS.passkeyPublicKey,
    "Alice laptop",
    "2026-03-01T00:00:00.000Z",
  );
  run(
    `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, counter, name, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    "pk_bob",
    BOB,
    "bob-cred-id",
    "bob-public-key",
    "bob-passkey",
    "2026-03-01T00:00:00.000Z",
  );
  run(
    "INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)",
    "rc_1",
    ALICE,
    SECRETS.recoveryCodeHash,
    "2026-03-01T00:00:00.000Z",
  );

  run(
    `INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scope, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, 'read', ?, ?)`,
    "tok_alice",
    ALICE,
    "ci laptop",
    SECRETS.apiTokenHash,
    SECRETS.apiTokenPrefix,
    "2026-04-01T00:00:00.000Z",
    "2026-12-20T00:00:00.000Z",
  );
  run(
    `INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scope, created_at)
     VALUES (?, ?, ?, ?, ?, 'read', ?)`,
    "tok_bob",
    BOB,
    "bob-token",
    "bob-token-hash",
    "stratum_user_bob",
    "2026-04-01T00:00:00.000Z",
  );

  run(
    `INSERT INTO agents (id, name, owner_id, model, token_hash, credential, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    "agt_alice",
    "claude on laptop",
    ALICE,
    "claude",
    SECRETS.agentTokenHash,
    "token",
    "2026-05-01T00:00:00.000Z",
  );
  run(
    "INSERT INTO agents (id, name, owner_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
    "agt_bob",
    "bob-agent",
    BOB,
    "bob-agent-hash",
    "2026-05-01T00:00:00.000Z",
  );

  run(
    `INSERT INTO oauth_clients (id, client_secret_hash, client_name, redirect_uris, scope,
       token_endpoint_auth_method, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    "mcpc_1",
    SECRETS.oauthClientSecretHash,
    "Some Editor",
    "[]",
    "mcp:read",
    "none",
    "2026-06-01T00:00:00.000Z",
  );
  run(
    `INSERT INTO oauth_tokens (id, access_token_hash, refresh_token_hash, client_id, user_id, scope,
       access_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    "mcpt_1",
    SECRETS.oauthAccessHash,
    SECRETS.oauthRefreshHash,
    "mcpc_1",
    ALICE,
    "mcp:read",
    "2027-01-01T00:00:00.000Z",
    "2026-06-01T00:00:00.000Z",
  );

  run(
    `INSERT INTO github_user_connections (user_id, github_user_id, github_login, access_token,
       refresh_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ALICE,
    "101",
    "alice-gh",
    SECRETS.connectionAccessToken,
    SECRETS.connectionRefreshToken,
    "2026-06-02T00:00:00.000Z",
    "2026-06-02T00:00:00.000Z",
  );

  for (const [user, review, merged] of [
    [ALICE, 1, 0],
    [BOB, 0, 1],
  ] as const) {
    run(
      `INSERT INTO change_notification_prefs (user_id, review_blocking, merged, updated_at)
       VALUES (?, ?, ?, ?)`,
      user,
      review,
      merged,
      "2026-06-03T00:00:00.000Z",
    );
  }

  for (const [id, slug, owner] of [
    ["org_a", "alice-org", ALICE],
    ["org_b", "bob-org", BOB],
  ] as const) {
    run(
      "INSERT INTO orgs (id, name, slug, owner_id, created_at) VALUES (?, ?, ?, ?, ?)",
      id,
      slug,
      slug,
      owner,
      "2026-07-01T00:00:00.000Z",
    );
    run(
      "INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)",
      id,
      owner,
      "2026-07-01T00:00:00.000Z",
    );
    const team = id === "org_a" ? "alice-team" : "bob-team";
    run(
      "INSERT INTO teams (id, org_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)",
      `team_${id}`,
      id,
      team,
      team,
      "2026-07-01T00:00:00.000Z",
    );
    run(
      "INSERT INTO team_members (team_id, user_id, added_at) VALUES (?, ?, ?)",
      `team_${id}`,
      owner,
      "2026-07-02T00:00:00.000Z",
    );
  }

  run(
    `INSERT INTO changes (id, project, project_id, workspace, status, created_by_user_id, title, created_at)
     VALUES (?, 'p', 'prj_alice', 'ws', 'merged', ?, ?, ?)`,
    "chg_alice",
    ALICE,
    "Alice's change",
    "2026-08-01T00:00:00.000Z",
  );
  run(
    `INSERT INTO changes (id, project, project_id, workspace, status, created_by_user_id, title, created_at)
     VALUES (?, 'p', 'prj_bob', 'ws', 'open', ?, ?, ?)`,
    "chg_bob",
    BOB,
    "Bob's change",
    "2026-08-01T00:00:00.000Z",
  );
  for (const [id, agent, title] of [
    ["chg_alice_agent", "agt_alice", "Alice's agent's change"],
    ["chg_bob_agent", "agt_bob", "Bob's agent's change"],
  ] as const) {
    run(
      `INSERT INTO changes (id, project, project_id, workspace, status, agent_id, title, created_at)
       VALUES (?, 'p', 'prj_alice', 'ws', 'open', ?, ?, ?)`,
      id,
      agent,
      title,
      "2026-08-02T00:00:00.000Z",
    );
  }

  run(
    `INSERT INTO project_secrets (id, project_id, name, ciphertext, created_by, updated_by,
       created_at, updated_at) VALUES (?, 'prj_alice', 'DEPLOY_KEY', ?, ?, ?, ?, ?)`,
    "psec_1",
    SECRETS.projectSecretValue,
    ALICE,
    ALICE,
    "2026-08-02T00:00:00.000Z",
    "2026-08-02T00:00:00.000Z",
  );
  run(
    `INSERT INTO webhooks (id, project, project_id, url, secret, events, active, created_by, created_at)
     VALUES (?, 'p', 'prj_alice', 'https://example.com/hook', ?, '[]', 1, ?, ?)`,
    "wh_1",
    SECRETS.webhookSecret,
    ALICE,
    "2026-08-02T00:00:00.000Z",
  );

  for (const [i, author, title] of [
    [1, ALICE, "Alice's first issue"],
    [2, ALICE, "Alice's second issue"],
    [3, ALICE, "Alice's third issue"],
    [4, BOB, "Bob's issue"],
  ] as const) {
    run(
      `INSERT INTO issues (id, project, project_id, number, title, status, author_type, author_id,
         created_at, updated_at) VALUES (?, 'p', 'prj_alice', ?, ?, 'open', 'user', ?, ?, ?)`,
      `iss_${i}`,
      i,
      title,
      author,
      `2026-09-0${i}T00:00:00.000Z`,
      `2026-09-0${i}T00:00:00.000Z`,
    );
  }

  for (const [id, actor, subject] of [
    ["aud_a", ALICE, "tok_alice"],
    ["aud_b", BOB, "bob-audit-subject"],
  ] as const) {
    run(
      `INSERT INTO audit_log (id, action, actor_type, actor_id, subject, detail, created_at)
       VALUES (?, 'token.created', 'user', ?, ?, ?, '2026-10-01T00:00:00.000Z')`,
      id,
      actor,
      subject,
      JSON.stringify({ note: "detail stays out" }),
    );
  }

  await setProject(
    kv,
    project({ id: "prj_alice", slug: "app", name: "app", visibility: "private" }),
    logger,
  );
  // In Alice's namespace but not hers: left out.
  await setProject(
    kv,
    project({ id: "prj_bob", slug: "bobs", name: "bobs", ownerId: BOB }),
    logger,
  );
  await setProject(
    kv,
    project({ id: "prj_bob2", slug: "bob2", name: "bob2", namespace: "@bob", ownerId: BOB }),
    logger,
  );

  for (const [voter, change] of [
    [ALICE, "chg_alice"],
    [BOB, "chg_bob"],
  ] as const) {
    await recordFindingFeedback(kv, {
      changeId: change,
      findingKey: "run1.0",
      voter: { type: "user", id: voter },
      verdict: "useful",
      model: "gpt",
      verify: false,
      now: new Date("2026-11-01T00:00:00.000Z"),
    });
  }
}

type Identity = {
  userId?: string;
  authVia?: "token" | "session";
  agentId?: string;
  agentOwnerId?: string;
};
const SESSION: Identity = { userId: ALICE, authVia: "session" };

function makeApp(identity: Identity) {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", async (c, next) => {
    if (identity.userId) c.set("userId", identity.userId);
    if (identity.authVia) c.set("authVia", identity.authVia);
    if (identity.agentId) c.set("agentId", identity.agentId);
    if (identity.agentOwnerId) c.set("agentOwnerId", identity.agentOwnerId);
    await next();
  });
  app.route("/api/me/export", meExportRouter);
  return app;
}

function env(): Env {
  return { DB: db, STATE: kv } as unknown as Env;
}

async function download(
  identity: Identity = SESSION,
  headers: Record<string, string> = { "Sec-Fetch-Site": "same-origin" },
): Promise<Response> {
  return makeApp(identity).fetch(
    new Request("https://app.example.com/api/me/export", { headers }),
    env(),
  );
}

beforeEach(async () => {
  ({ db, raw } = makeSqliteD1());
  kv = makeFakeKV();
  await seed();
});

describe("GET /api/me/export", () => {
  it("serves every section for the signed-in account as an attachment", async () => {
    const res = await download();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="stratum-data-alice-\d{4}-\d{2}-\d{2}\.json"$/,
    );
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Type")).toContain("application/json");

    const file = (await res.json()) as Record<string, unknown>;
    expect(file.format).toBe("stratum-account-export");
    expect(file.account).toMatchObject({
      id: ALICE,
      username: "alice",
      displayName: "Alice A",
      email: "alice@example.com",
      githubUsername: "alice-gh",
      createdAt: "2026-01-01T00:00:00.000Z",
      termsVersion: "2026-12-16",
      termsAcceptedAt: "2026-12-17T00:00:00.000Z",
    });
    for (const key of EXPORT_SECTION_KEYS) expect(file).toHaveProperty(key);

    const items = (key: string) => (file[key] as { items: Record<string, unknown>[] }).items;
    expect(items("emails")).toEqual([
      {
        provider: "google",
        email: "alice-google@example.com",
        createdAt: "2026-02-01T00:00:00.000Z",
      },
    ]);
    expect(items("sessions")).toEqual([
      {
        createdAt: "2026-12-01T00:00:00.000Z",
        expiresAt: "2027-01-01T00:00:00.000Z",
        secondFactor: "passkey",
        ssoOrgId: null,
      },
    ]);
    expect(items("passkeys")).toMatchObject([{ id: "pk_alice", name: "Alice laptop" }]);
    expect(file.recoveryCodes).toEqual({ total: 1, unused: 1 });
    expect(items("apiTokens")).toMatchObject([
      { id: "tok_alice", name: "ci laptop", scope: "read", lastUsedAt: "2026-12-20T00:00:00.000Z" },
    ]);
    expect(items("agentTokens")).toMatchObject([{ id: "agt_alice", name: "claude on laptop" }]);
    expect(items("connectedApplications")).toMatchObject([
      { clientId: "mcpc_1", clientName: "Some Editor", scope: "mcp:read" },
    ]);
    expect(file.githubConnection).toEqual({
      githubLogin: "alice-gh",
      connectedAt: "2026-06-02T00:00:00.000Z",
    });
    expect(file.changeNotifications).toEqual({
      reviewBlocking: true,
      merged: false,
      updatedAt: "2026-06-03T00:00:00.000Z",
    });
    expect(items("orgs")).toMatchObject([{ slug: "alice-org", role: "owner" }]);
    expect(items("teams")).toMatchObject([{ org: "alice-org", slug: "alice-team" }]);
    expect(items("projects")).toEqual([
      {
        id: "prj_alice",
        namespace: "@alice",
        slug: "app",
        name: "app",
        visibility: "private",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
    expect(items("changes")).toMatchObject([
      { id: "chg_alice_agent", title: "Alice's agent's change", status: "open" },
      { id: "chg_alice", title: "Alice's change", status: "merged", projectId: "prj_alice" },
    ]);
    expect(items("issues").map((i) => i.title)).toEqual([
      "Alice's third issue",
      "Alice's second issue",
      "Alice's first issue",
    ]);
    expect(items("reviewFindingMarks")).toEqual([
      {
        changeId: "chg_alice",
        finding: "run1.0",
        verdict: "useful",
        at: "2026-11-01T00:00:00.000Z",
      },
    ]);
    // This export's own audit row comes first: it is written before the file.
    expect(items("auditEntries")).toMatchObject([
      { action: "user.data_exported" },
      { id: "aud_a", action: "token.created", subject: "tok_alice" },
    ]);
    for (const key of EXPORT_SECTION_KEYS) {
      const section = file[key] as { truncated?: boolean };
      if (section !== null && typeof section === "object" && "truncated" in section) {
        expect(section.truncated).toBe(false);
      }
    }
  });

  it("never writes a credential, hash, key or secret into the file", async () => {
    const text = await (await download()).text();
    for (const [name, value] of Object.entries(SECRETS)) {
      expect(text.includes(value), `${name} leaked`).toBe(false);
    }
    // Audit detail is left out entirely.
    expect(text).not.toContain("detail stays out");
    // The repository remote is an internal address.
    expect(text).not.toContain("artifacts.internal");
  });

  it("never includes another account's data", async () => {
    const text = await (await download()).text();
    for (const marker of BOB_MARKERS) {
      expect(text.includes(marker), `${marker} leaked`).toBe(false);
    }
    expect(text).not.toContain(BOB);
  });

  it("refuses an agent token", async () => {
    const res = await download({ agentId: "agt_alice", agentOwnerId: ALICE, authVia: "token" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "SESSION_REQUIRED" });
    expect(kv.store.has(exportRateLimitKey(ALICE))).toBe(false);
  });

  it("refuses an API token, even the account's own", async () => {
    const res = await download({ userId: ALICE, authVia: "token" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "SESSION_REQUIRED" });
  });

  it("refuses a caller who is not signed in", async () => {
    expect((await download({})).status).toBe(401);
  });

  it("refuses a second export within the hour, in plain words", async () => {
    expect((await download()).status).toBe(200);
    const again = await download();
    expect(again.status).toBe(429);
    expect(again.headers.get("Retry-After")).toBe("3600");
    const body = (await again.json()) as { error: string; code: string };
    expect(body.code).toBe("EXPORT_RATE_LIMITED");
    expect(body.error).toMatch(
      /^You can download your data once an hour\. Try again after \d\d:\d\d UTC\.$/,
    );
  });

  it("refuses a request another site started, without spending the hour", async () => {
    const crossSite = await download(SESSION, { "Sec-Fetch-Site": "cross-site" });
    expect(crossSite.status).toBe(403);
    const foreignOrigin = await download(SESSION, { Origin: "https://evil.example" });
    expect(foreignOrigin.status).toBe(403);
    // Same host, other scheme: still another origin.
    const otherScheme = await download(SESSION, { Origin: "http://app.example.com" });
    expect(otherScheme.status).toBe(403);
    expect(kv.store.has(exportRateLimitKey(ALICE))).toBe(false);
    // A typed address (no initiator) and a same-origin Origin both pass.
    expect((await download(SESSION, { "Sec-Fetch-Site": "none" })).status).toBe(200);
  });

  it("gives the hour back when the file fails partway", async () => {
    raw.exec("DROP TABLE recovery_codes");
    const res = await download(SESSION, { Origin: "https://app.example.com" });
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow();
    expect(kv.store.has(exportRateLimitKey(ALICE))).toBe(false);
  });

  it("records the export in the audit log", async () => {
    await download();
    const row = raw
      .prepare("SELECT actor_id FROM audit_log WHERE action = 'user.data_exported'")
      .get() as { actor_id: string } | undefined;
    expect(row?.actor_id).toBe(ALICE);
  });
});

describe("accountExportStream", () => {
  it("cuts a section over the cap to its newest rows and flags it", async () => {
    const account = await readExportAccount(db, ALICE);
    if (!account) throw new Error("seeded account missing");
    const text = await new Response(accountExportStream(env(), account, logger, { cap: 2 })).text();
    const file = JSON.parse(text) as Record<
      string,
      { items: { title?: string }[]; truncated: boolean }
    >;
    expect(file.issues?.truncated).toBe(true);
    expect(file.issues?.items.map((i) => i.title)).toEqual([
      "Alice's third issue",
      "Alice's second issue",
    ]);
    // A section at or under the cap is whole.
    expect(file.changes?.truncated).toBe(false);
  });

  it("reads an account's projects with one to spare and no more (SI-353)", async () => {
    const account = await readExportAccount(db, ALICE);
    if (!account) throw new Error("seeded account missing");
    for (let i = 0; i < 20; i++) {
      await setProject(
        kv,
        project({
          id: `prj_many_${i}`,
          slug: `many-${String(i).padStart(2, "0")}`,
          name: `many ${i}`,
          createdAt: `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        }),
        logger,
      );
    }
    const reads: string[] = [];
    const get = kv.get.bind(kv);
    kv.get = (async (key: string) => {
      if (key.startsWith("project:@alice:")) reads.push(key);
      return get(key);
    }) as typeof kv.get;
    const text = await new Response(accountExportStream(env(), account, logger, { cap: 3 })).text();
    const file = JSON.parse(text) as Record<
      string,
      { items: { id: string }[]; truncated: boolean }
    >;
    expect(file.projects?.truncated).toBe(true);
    expect(file.projects?.items).toHaveLength(3);
    // Alice owns every project read here but one (Bob's, in her namespace): cap + 1 owned, + Bob's.
    expect(reads.length).toBeLessThanOrEqual(3 + 1 + 1);
  });

  it("ends the stream with an error rather than a file missing a section", async () => {
    const account = await readExportAccount(db, ALICE);
    if (!account) throw new Error("seeded account missing");
    raw.exec("DROP TABLE recovery_codes");
    await expect(new Response(accountExportStream(env(), account, logger)).text()).rejects.toThrow(
      /recoveryCodes/,
    );
  });

  it("includes change email settings still kept in KV from before the move (SI-354)", async () => {
    const account = await readExportAccount(db, ALICE);
    if (!account) throw new Error("seeded account missing");
    raw.prepare("DELETE FROM change_notification_prefs WHERE user_id = ?").run(ALICE);
    await kv.put(
      legacyChangeNotificationPrefsKey(ALICE),
      JSON.stringify({ reviewBlocking: false, merged: true }),
    );
    const file = JSON.parse(
      await new Response(accountExportStream(env(), account, logger)).text(),
    ) as Record<string, unknown>;
    expect(file.changeNotifications).toEqual({
      reviewBlocking: false,
      merged: true,
      updatedAt: null,
    });
    await kv.delete(legacyChangeNotificationPrefsKey(ALICE));
    const none = JSON.parse(
      await new Response(accountExportStream(env(), account, logger)).text(),
    ) as Record<string, unknown>;
    expect(none.changeNotifications).toBeNull();
  });

  it("finds no account that is being deleted", async () => {
    raw.prepare("UPDATE users SET deleting_at = ? WHERE id = ?").run("2026-12-21T00:00:00Z", ALICE);
    expect(await readExportAccount(db, ALICE)).toBeNull();
  });
});

describe("Settings", () => {
  it("offers Download your data under Privacy", () => {
    const html = renderToString(
      SettingsPage({
        user: {
          id: ALICE,
          email: "alice@example.com",
          username: "alice",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        usernameChange: "blocked",
        agents: [],
        apiTokens: [],
        oauthGrants: [],
        oauthGrantsUnavailable: false,
        telemetryOptOut: false,
        nonce: "test-nonce",
      }) as Parameters<typeof renderToString>[0],
    );
    expect(html).toMatch(/<a class="btn" href="\/api\/me\/export">\s*Download your data\s*<\/a>/);
    const privacy = html.slice(html.indexOf('id="privacy"'), html.indexOf('id="tokens"'));
    expect(privacy).toContain("Download your data");
  });
});
