/**
 * Org credentials (SI-439), hardened by SI-443, end to end:
 *
 * - the owner's credentials: only the org's owner may revoke or refuse them.
 *   An admin who is not the owner sees them marked not revocable, gets a 403
 *   from the API and a refusal from the page, and the bulk SSO revoke
 *   (SI-440) skips them and counts them as remaining;
 * - the legacy account key (`users.token_hash`): listed for every live member
 *   as its own kind, refused on the org like any wider credential, audited
 *   and emailed, enforced on REST and git, and a rotated key is a new
 *   credential.
 *
 * Runs the whole Worker (`src/index.ts`) against a real SQLite D1 and a fake
 * KV. `acme` is owned by bob; alice is an admin; dave a member on a write
 * team; carol is in no org. acme has an active SSO connection for
 * `acme.example`, which covers bob, alice and dave (the requirement itself is
 * never turned on, so sessions are untouched).
 */
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { revokeSsoCoveredCredentials } from "../src/services/org-sso-credentials";
import { createApiToken } from "../src/storage/api-tokens";
import { orgCredentialRefusalPrefix } from "../src/storage/org-credential-refusals";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import {
  setSsoConnectionEnabled,
  setSsoDomainsVerified,
  upsertSsoConnection,
} from "../src/storage/sso";
import { setWorkspace } from "../src/storage/state";
import { addTeamMember, createTeam } from "../src/storage/teams";
import { rotateUserToken } from "../src/storage/users";
import { mintWorkspaceGitCredential } from "../src/storage/workspace-git-credentials";
import type { BoundCredentialBinding, Env } from "../src/types";
import { encryptToken, hashToken, SSO_SECRET_SALT } from "../src/utils/crypto";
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
const SSO_SECRET = "test-sso-encryption-secret";

interface SentEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

interface Minted {
  id: string;
  plaintext: string;
}

let env: Env;
let kv: ReturnType<typeof makeFakeKV>;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
const sent: SentEmail[] = [];
let acmeId = "";
const sessions = { alice: "", bob: "", dave: "", carol: "" };
/** Each person's legacy account key, as they would hold it. */
const legacy = { alice: "", bob: "", dave: "", carol: "" };
const creds = {} as Record<"bobWide" | "bobOrg" | "bobSpare" | "daveWide" | "aliceWide", Minted>;

const USERS: Array<[keyof typeof legacy, string]> = [
  ["alice", "alice@acme.example"],
  ["bob", "bob@acme.example"],
  ["dave", "dave@acme.example"],
  ["carol", "carol@elsewhere.example"],
];

async function mintToken(userId: string, binding?: BoundCredentialBinding): Promise<Minted> {
  const minted = await createApiToken(env.DB, logger, {
    userId,
    name: `token of ${userId}${binding ? ` for ${binding.kind}` : ""}`,
    scope: "read_write",
    ...(binding !== undefined ? { binding } : {}),
  });
  if (!minted.success) throw new Error("token setup");
  return { id: minted.data.token.id, plaintext: minted.data.plaintext };
}

beforeAll(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  kv = makeFakeKV();
  env = {
    DB: sqlite.db,
    STATE: kv,
    GIT_PUSH_GATED_ENABLED: "true",
    SSO_ENCRYPTION_SECRET: SSO_SECRET,
    EMAIL: {
      send: vi.fn(async (message: SentEmail) => {
        sent.push(message);
        return { messageId: "m" };
      }),
    },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
  } as unknown as Env;

  for (const [name, email] of USERS) {
    legacy[name] = `stratum_user_legacy_${name}_${crypto.randomUUID().replace(/-/g, "")}`;
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(`usr_${name}`, email, name, await hashToken(legacy[name]))
      .run();
  }
  const acme = await createOrg(env.DB, logger, "usr_bob", "Acme", "acme");
  if (!acme.success) throw new Error("org setup");
  acmeId = acme.data.id;
  await addOrgMember(env.DB, logger, acmeId, "usr_alice", "admin");
  await addOrgMember(env.DB, logger, acmeId, "usr_dave", "member");
  const writers = await createTeam(env.DB, logger, acmeId, "Writers", "writers", "write");
  if (!writers.success) throw new Error("team setup");
  await addTeamMember(env.DB, logger, writers.data.id, "usr_dave");

  for (const p of [
    { id: "proj_app", slug: "app", namespace: "@acme", ownerId: acmeId, ownerType: "org" },
    { id: "proj_notes", slug: "notes", namespace: "@dave", ownerId: "usr_dave", ownerType: "user" },
  ]) {
    await kv.put(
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

  for (const name of ["alice", "bob", "dave", "carol"] as const) {
    const s = await createSession(env.DB, `usr_${name}`, logger, true, {});
    if (!s.success) throw new Error("session setup");
    sessions[name] = `stratum_session=${s.data.id}`;
  }

  creds.bobWide = await mintToken("usr_bob");
  creds.bobOrg = await mintToken("usr_bob", { kind: "org", orgId: acmeId });
  creds.bobSpare = await mintToken("usr_bob");
  creds.daveWide = await mintToken("usr_dave");
  creds.aliceWide = await mintToken("usr_alice");

  const connection = await upsertSsoConnection(env.DB, logger, {
    orgId: acmeId,
    issuer: "https://idp.acme.example",
    clientId: "stratum-client",
    clientSecretCiphertext: await encryptToken("secret", SSO_SECRET, SSO_SECRET_SALT),
    authorizationEndpoint: "https://idp.acme.example/authorize",
    tokenEndpoint: "https://idp.acme.example/token",
    jwksUri: "https://idp.acme.example/jwks",
    emailDomains: ["acme.example"],
  });
  if (!connection.success) throw new Error("connection setup");
  await setSsoDomainsVerified(env.DB, logger, connection.data.connection.id, ["acme.example"]);
  await setSsoConnectionEnabled(env.DB, logger, connection.data.connection.id, true);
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

// --- helpers ------------------------------------------------------------------

async function call(
  path: string,
  opts: { session?: string; bearer?: string; method?: string; form?: string } = {},
): Promise<Response> {
  const headers = new Headers();
  if (opts.session !== undefined) {
    headers.set("Cookie", opts.session);
    headers.set("Origin", ORIGIN);
  }
  if (opts.bearer !== undefined) headers.set("Authorization", `Bearer ${opts.bearer}`);
  if (opts.form !== undefined) headers.set("Content-Type", "application/x-www-form-urlencoded");
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body: opts.form,
      redirect: "manual",
    }),
    env,
  );
}

async function git(path: string, token: string): Promise<Response> {
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      headers: { Authorization: `Basic ${btoa(`x:${token}`)}` },
    }),
    env,
  );
}

function revoke(kind: string, id: string, session: string) {
  return call(`/api/orgs/acme/credentials/${kind}/${encodeURIComponent(id)}`, {
    session,
    method: "DELETE",
  });
}

function pageRevoke(kind: string, id: string, session: string) {
  return call(`/orgs/acme/settings/credentials/${kind}/${encodeURIComponent(id)}/revoke`, {
    session,
    method: "POST",
    form: "",
  });
}

interface ListedCredential {
  kind: string;
  id: string;
  owner: { id: string; username: string };
  name: string;
  scope: string;
  reach: string;
  expiresAt: string | null;
  refusedForOrg: boolean;
  revocable: boolean;
}

async function list(session: string): Promise<ListedCredential[]> {
  const res = await call("/api/orgs/acme/credentials", { session });
  expect(res.status).toBe(200);
  return ((await res.json()) as { credentials: ListedCredential[] }).credentials;
}

async function legacyKeyOf(username: string, session = sessions.bob): Promise<ListedCredential> {
  const found = (await list(session)).find(
    (c) => c.kind === "legacy_key" && c.owner.username === username,
  );
  if (found === undefined) throw new Error(`no legacy key listed for ${username}`);
  return found;
}

function auditRows(): Array<{ detail: string; actor_id: string; subject: string }> {
  return raw
    .prepare(
      "SELECT detail, actor_id, subject FROM audit_log WHERE action = 'org.credential_revoked' ORDER BY rowid",
    )
    .all() as Array<{ detail: string; actor_id: string; subject: string }>;
}

function refusalKeys(): string[] {
  return [...kv.store.keys()].filter((k) => k.startsWith(orgCredentialRefusalPrefix(acmeId)));
}

function tokenHashOf(userId: string): string {
  return (
    raw.prepare("SELECT token_hash FROM users WHERE id = ?").get(userId) as {
      token_hash: string;
    }
  ).token_hash;
}

async function projectStatus(token: string): Promise<number> {
  return (await call("/api/projects/@acme/app", { bearer: token })).status;
}

// --- tests --------------------------------------------------------------------

describe("listing", () => {
  it("lists every live member's legacy key as its own kind, never any part of its hash", async () => {
    const res = await call("/api/orgs/acme/credentials", { session: sessions.alice });
    expect(res.status).toBe(200);
    const text = await res.text();
    const credentials = (JSON.parse(text) as { credentials: ListedCredential[] }).credentials;
    const keys = credentials.filter((c) => c.kind === "legacy_key");
    expect(keys.map((c) => c.owner.username).sort()).toEqual(["alice", "bob", "dave"]);
    for (const key of keys) {
      expect(key).toMatchObject({
        name: "Legacy API key",
        scope: "read_write",
        reach: "wider",
        expiresAt: null,
        refusedForOrg: false,
      });
    }
    // Neither a key nor its stored hash, nor any slice of the hash a git
    // credential would record, is in the answer.
    for (const name of ["alice", "bob", "dave", "carol"] as const) {
      expect(text).not.toContain(legacy[name]);
      const hash = tokenHashOf(`usr_${name}`);
      expect(text).not.toContain(hash.slice(0, 12));
    }
  });

  it("marks the owner's credentials not revocable for an admin who is not the owner", async () => {
    const credentials = await list(sessions.alice);
    const bobs = credentials.filter((c) => c.owner.id === "usr_bob");
    expect(bobs.map((c) => c.id).sort()).toEqual(
      [creds.bobWide.id, creds.bobOrg.id, creds.bobSpare.id, (await legacyKeyOf("bob")).id].sort(),
    );
    for (const credential of bobs) expect(credential.revocable).toBe(false);
    for (const credential of credentials.filter((c) => c.owner.id !== "usr_bob")) {
      expect(credential.revocable).toBe(true);
    }
  });

  it("marks every credential revocable for the owner", async () => {
    for (const credential of await list(sessions.bob)) expect(credential.revocable).toBe(true);
  });

  it("still tells a member nothing, and a non-member less", async () => {
    const member = await call("/api/orgs/acme/credentials", { session: sessions.dave });
    expect(member.status).toBe(403);
    expect(await member.text()).not.toContain("legacy_key");
    const stranger = await call("/api/orgs/acme/credentials", { session: sessions.carol });
    expect(stranger.status).toBe(404);
    expect(await stranger.text()).not.toContain("usr_bob");
  });
});

describe("the owner's credentials", () => {
  it("are refused to an admin who is not the owner, changing nothing", async () => {
    const bobKey = await legacyKeyOf("bob");
    for (const [kind, id] of [
      ["api_token", creds.bobWide.id],
      ["api_token", creds.bobOrg.id],
      ["legacy_key", bobKey.id],
    ] as const) {
      const res = await revoke(kind, id, sessions.alice);
      expect(res.status).toBe(403);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe("OWNER_CREDENTIAL");
      expect(String(body.error)).toContain("owner");
    }
    expect(auditRows()).toHaveLength(0);
    expect(refusalKeys()).toEqual([]);
    expect(sent).toHaveLength(0);
    expect(await projectStatus(creds.bobWide.plaintext)).toBe(200);
    expect(await projectStatus(creds.bobOrg.plaintext)).toBe(200);
    expect(await projectStatus(legacy.bob)).toBe(200);
  });

  it("are refused from the page's form too, with a clear message", async () => {
    const res = await pageRevoke("api_token", creds.bobWide.id, sessions.alice);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Only the organization&#39;s owner");
    expect(auditRows()).toHaveLength(0);
    expect(refusalKeys()).toEqual([]);
  });

  it("show no revoke button to an admin who is not the owner", async () => {
    const html = await (await call("/orgs/acme/settings", { session: sessions.alice })).text();
    expect(html).not.toContain(`/credentials/api_token/${creds.bobWide.id}/revoke`);
    expect(html).not.toContain(`/credentials/api_token/${creds.bobOrg.id}/revoke`);
    expect(html).toContain(`/credentials/api_token/${creds.daveWide.id}/revoke`);
    expect(html).toContain(">Only the owner can revoke<");
    expect(html).toContain("Legacy API key");
  });

  it("show the owner a revoke button for each", async () => {
    const html = await (await call("/orgs/acme/settings", { session: sessions.bob })).text();
    expect(html).toContain(`/credentials/api_token/${creds.bobWide.id}/revoke`);
    expect(html).not.toContain(">Only the owner can revoke<");
  });

  it("can be revoked by the owner, by the API and the page", async () => {
    const res = await revoke("api_token", creds.bobWide.id, sessions.bob);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "refused_for_org", changed: true });
    expect(await projectStatus(creds.bobWide.plaintext)).toBe(403);

    const page = await pageRevoke("api_token", creds.bobOrg.id, sessions.bob);
    expect(page.status).toBe(303);
    expect(page.headers.get("Location")).toBe("/orgs/acme/settings?credential=revoked#credentials");
    expect(await projectStatus(creds.bobOrg.plaintext)).toBe(401);
    expect(auditRows().map((r) => r.actor_id)).toEqual(["usr_bob", "usr_bob"]);
  });

  it("leaves an admin free to revoke anyone else's, and the owner too", async () => {
    const byAlice = await revoke("api_token", creds.aliceWide.id, sessions.alice);
    expect(byAlice.status).toBe(200);
    const byBob = await revoke("api_token", creds.daveWide.id, sessions.bob);
    expect(byBob.status).toBe(200);
    expect(await projectStatus(creds.daveWide.plaintext)).toBe(403);
  });
});

describe("the legacy account key", () => {
  it("reaches the org's projects until refused", async () => {
    expect(await projectStatus(legacy.dave)).toBe(200);
    expect(
      (await git("/@acme/app.git/info/refs?service=git-upload-pack", legacy.dave)).status,
    ).toBe(200);
  });

  it("is refused on the org only, audited and emailed, by an admin", async () => {
    // A workspace git credential minted from the legacy key, before the refusal.
    const workspaceCreatedAt = new Date().toISOString();
    await setWorkspace(
      kv,
      "proj_app",
      {
        name: "ws-dave",
        remote: "https://acct.artifacts.cloudflare.net/git/x/proj_app-ws-dave.git",
        parent: "proj_app",
        createdAt: workspaceCreatedAt,
        createdByUserId: "usr_dave",
      },
      logger,
    );
    const remote = await mintWorkspaceGitCredential(env.DB, logger, {
      userId: "usr_dave",
      minter: { kind: "legacy_token" },
      projectId: "proj_app",
      projectRef: "@acme/app",
      workspaceName: "ws-dave",
      workspaceCreatedAt,
      ttlMinutes: 10,
    });
    if (!remote.success) throw new Error("workspace remote setup");
    const wsPath = "/@acme/app/workspaces/ws-dave.git/info/refs?service=git-upload-pack";
    expect((await git(wsPath, remote.data.plaintext)).status).toBe(200);

    const sentBefore = sent.length;
    const auditsBefore = auditRows().length;
    const key = await legacyKeyOf("dave", sessions.alice);
    expect(key.revocable).toBe(true);
    const res = await revoke("legacy_key", key.id, sessions.alice);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(legacy.dave);
    expect(JSON.parse(text)).toMatchObject({
      outcome: "refused_for_org",
      changed: true,
      credential: { kind: "legacy_key", id: key.id, refusedForOrg: true },
    });

    // Refused on acme, on REST and git, with the explicit answer naming acme.
    const refused = await call("/api/projects/@acme/app", { bearer: legacy.dave });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "CREDENTIAL_REFUSED_BY_ORG", org: "acme" });
    expect(
      (await git("/@acme/app.git/info/refs?service=git-upload-pack", legacy.dave)).status,
    ).toBe(403);
    expect((await git(wsPath, remote.data.plaintext)).status).toBe(403);
    // Still the account's key everywhere else.
    expect((await call("/api/users/me", { bearer: legacy.dave })).status).toBe(200);
    expect((await call("/api/projects/@dave/notes", { bearer: legacy.dave })).status).toBe(200);

    const rows = auditRows().slice(auditsBefore);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_id).toBe("usr_alice");
    expect(rows[0]?.subject).toBe(key.id);
    expect(JSON.parse(rows[0]?.detail ?? "{}")).toMatchObject({
      kind: "legacy_key",
      userId: "usr_dave",
      outcome: "refused_for_org",
      via: "api",
    });
    const mails = sent.slice(sentBefore);
    expect(mails.map((m) => m.to)).toEqual(["dave@acme.example"]);
    expect(mails[0]?.text).toContain("Legacy API key");
    expect(mails[0]?.text).not.toContain(legacy.dave);

    // The listing shows it refused; a second revoke changes nothing.
    expect((await legacyKeyOf("dave")).refusedForOrg).toBe(true);
    const again = await revoke("legacy_key", key.id, sessions.alice);
    expect(await again.json()).toMatchObject({ outcome: "unchanged", changed: false });
    expect(auditRows().length).toBe(auditsBefore + 1);
    expect(sent.length).toBe(sentBefore + 1);
  });

  it("is a new credential once rotated, and the old id is no longer found", async () => {
    const old = await legacyKeyOf("dave");
    const rotated = await rotateUserToken(env.DB, "usr_dave", logger);
    if (!rotated.success) throw new Error("rotate");
    expect(await projectStatus(rotated.data)).toBe(200);
    const fresh = await legacyKeyOf("dave");
    expect(fresh.id).not.toBe(old.id);
    expect(fresh.refusedForOrg).toBe(false);
    expect((await revoke("legacy_key", old.id, sessions.alice)).status).toBe(404);
    legacy.dave = rotated.data;
  });

  it("answers 404 for a legacy key that does not reach the org, or a made-up id", async () => {
    const carolsOwn = (await legacyKeyOf("dave")).id.replace("usr_dave", "usr_carol");
    for (const id of [carolsOwn, "lk_0000000000000000_usr_dave", "usr_dave", "lk_"]) {
      expect((await revoke("legacy_key", id, sessions.alice)).status).toBe(404);
    }
  });

  it("is refused from the page's form, audited as via the page", async () => {
    const key = await legacyKeyOf("alice");
    const res = await pageRevoke("legacy_key", key.id, sessions.bob);
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(
      "/orgs/acme/settings?credential=refused_for_org#credentials",
    );
    expect(await projectStatus(legacy.alice)).toBe(403);
    const last = auditRows().at(-1);
    expect(JSON.parse(last?.detail ?? "{}")).toMatchObject({ kind: "legacy_key", via: "page" });
    // The org's activity page shows it to admins like any other revocation.
    const activity = await (await call("/orgs/acme/activity", { session: sessions.bob })).text();
    expect(activity).toContain("legacy key &quot;Legacy API key&quot;");
  });
});

describe("the bulk SSO revoke (SI-440)", () => {
  it("skips the owner's credentials for an admin who is not the owner, counting them as remaining", async () => {
    // Covered and still reaching acme: bob's spare wide token and legacy key,
    // and dave's rotated legacy key. Alice's legacy key is refused already.
    const sentBefore = sent.length;
    const res = await call("/api/orgs/acme/security/sso-credentials/revoke", {
      session: sessions.alice,
      method: "POST",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // dave's rotated legacy key is the only covered credential alice may
    // revoke; bob's spare token and legacy key are left for bob.
    expect(body).toMatchObject({
      revoked: { apiTokens: 0, agents: 0, oauthGrants: 0, legacyKeys: 1 },
      remaining: { apiTokens: 1, agents: 0, oauthGrants: 0, legacyKeys: 1 },
      ownerOnly: { apiTokens: 1, agents: 0, oauthGrants: 0, legacyKeys: 1 },
      complete: false,
    });
    expect(await projectStatus(creds.bobSpare.plaintext)).toBe(200);
    expect(await projectStatus(legacy.bob)).toBe(200);
    expect(await projectStatus(legacy.dave)).toBe(403);
    expect(sent.slice(sentBefore).map((m) => m.to)).toEqual(["dave@acme.example"]);
  });

  it("says so on the page instead of asking to revoke again", async () => {
    const res = await call("/orgs/acme/settings/sso-credentials/revoke", {
      session: sessions.alice,
      method: "POST",
      form: "",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(
      "/orgs/acme/settings?ssoCredentials=owner_only#sso-required",
    );
    const html = await (
      await call("/orgs/acme/settings?ssoCredentials=owner_only", { session: sessions.alice })
    ).text();
    expect(html).toContain("only the owner can revoke");
  });

  it("revokes the owner's too when the owner asks", async () => {
    const mini = new Hono<{ Bindings: Env }>();
    mini.get("/", async (c) =>
      c.json(
        await revokeSsoCoveredCredentials(c, logger, {
          org: { id: acmeId, slug: "acme", ownerId: "usr_bob" },
          actorId: "usr_bob",
          via: "api",
        }),
      ),
    );
    const result = (await (await mini.fetch(new Request(`${ORIGIN}/`), env)).json()) as Record<
      string,
      unknown
    >;
    expect(result).toMatchObject({
      outcome: "done",
      revoked: { apiTokens: 1, agents: 0, oauthGrants: 0, legacyKeys: 1 },
      remaining: { apiTokens: 0, agents: 0, oauthGrants: 0, legacyKeys: 0 },
    });
    expect(result.ownerOnly).toBeUndefined();
    expect(await projectStatus(creds.bobSpare.plaintext)).toBe(403);
    expect(await projectStatus(legacy.bob)).toBe(403);
  });
});
