/**
 * Org admins see and revoke the credentials that reach the org's projects
 * (SI-439), end to end.
 *
 * Runs the whole Worker (`src/index.ts`) against a real SQLite D1 and a fake
 * KV. `acme` is owned by bob, alice is an admin and dave a member on a write
 * team; carol is in no org; erin owns `other`, where dave is a member too.
 * Each test names the rule it pins: what is listed, who may list and revoke,
 * what revoking does to each kind of credential on every transport, the audit
 * entry and the email, and that no answer carries a secret.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { createAgent } from "../src/storage/agents";
import { createApiToken, revokeApiToken } from "../src/storage/api-tokens";
import { issueTokens, registerClient } from "../src/storage/oauth";
import { orgCredentialRefusalPrefix } from "../src/storage/org-credential-refusals";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import { setWorkspace } from "../src/storage/state";
import { addTeamMember, createTeam } from "../src/storage/teams";
import { mintWorkspaceGitCredential } from "../src/storage/workspace-git-credentials";
import type { BoundCredentialBinding, Env } from "../src/types";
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

interface SentEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

let env: Env;
let kv: ReturnType<typeof makeFakeKV>;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
const sent: SentEmail[] = [];
let acmeId = "";
let otherId = "";
const sessions = { alice: "", bob: "", dave: "", carol: "", erin: "" };

interface Minted {
  id: string;
  plaintext: string;
}
const creds = {} as Record<
  | "daveOrg"
  | "daveProject"
  | "daveWide"
  | "davePersonal"
  | "daveOtherOrg"
  | "daveRevoked"
  | "daveAgent"
  | "daveGrant"
  | "bobWide"
  | "carolWide"
  | "erinWide"
  | "aliceWide",
  Minted
>;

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
    EMAIL: {
      send: vi.fn(async (message: SentEmail) => {
        sent.push(message);
        return { messageId: "m" };
      }),
    },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
  } as unknown as Env;

  for (const name of ["alice", "bob", "carol", "dave", "erin"]) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(`usr_${name}`, `${name}@example.com`, name, await hashToken(`legacy-${name}`))
      .run();
  }
  const acme = await createOrg(env.DB, logger, "usr_bob", "Acme", "acme");
  const other = await createOrg(env.DB, logger, "usr_erin", "Other", "other");
  if (!acme.success || !other.success) throw new Error("org setup");
  acmeId = acme.data.id;
  otherId = other.data.id;
  await addOrgMember(env.DB, logger, acmeId, "usr_alice", "admin");
  await addOrgMember(env.DB, logger, acmeId, "usr_dave", "member");
  await addOrgMember(env.DB, logger, otherId, "usr_dave", "member");
  const writers = await createTeam(env.DB, logger, acmeId, "Writers", "writers", "write");
  if (!writers.success) throw new Error("team setup");
  await addTeamMember(env.DB, logger, writers.data.id, "usr_dave");

  const projects: Array<Record<string, string>> = [
    { id: "proj_app", slug: "app", namespace: "@acme", ownerId: acmeId, ownerType: "org" },
    { id: "proj_lib", slug: "lib", namespace: "@acme", ownerId: acmeId, ownerType: "org" },
    { id: "proj_tool", slug: "tool", namespace: "@other", ownerId: otherId, ownerType: "org" },
    { id: "proj_notes", slug: "notes", namespace: "@dave", ownerId: "usr_dave", ownerType: "user" },
  ];
  for (const p of projects) {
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

  for (const name of ["alice", "bob", "dave", "carol", "erin"] as const) {
    const s = await createSession(env.DB, `usr_${name}`, logger, true, {});
    if (!s.success) throw new Error("session setup");
    sessions[name] = `stratum_session=${s.data.id}`;
  }

  creds.daveOrg = await mintToken("usr_dave", { kind: "org", orgId: acmeId });
  creds.daveProject = await mintToken("usr_dave", { kind: "project", projectId: "proj_app" });
  creds.daveWide = await mintToken("usr_dave");
  creds.davePersonal = await mintToken("usr_dave", { kind: "project", projectId: "proj_notes" });
  creds.daveOtherOrg = await mintToken("usr_dave", { kind: "org", orgId: otherId });
  creds.daveRevoked = await mintToken("usr_dave");
  await revokeApiToken(env.DB, logger, { userId: "usr_dave", tokenId: creds.daveRevoked.id });
  creds.bobWide = await mintToken("usr_bob");
  creds.carolWide = await mintToken("usr_carol");
  creds.erinWide = await mintToken("usr_erin");
  creds.aliceWide = await mintToken("usr_alice");

  const agent = await createAgent(env.DB, "usr_dave", "dave-bot", logger);
  if (!agent.success) throw new Error("agent setup");
  creds.daveAgent = { id: agent.data.agent.id, plaintext: agent.data.plaintext };

  const client = await registerClient(env.DB, logger, {
    clientName: "Editor",
    redirectUris: ["http://127.0.0.1:9000/cb"],
  });
  if (!client.success) throw new Error("client setup");
  const grant = await issueTokens(env.DB, logger, {
    clientId: client.data.client.id,
    userId: "usr_dave",
    scope: "mcp:read mcp:write",
  });
  if (!grant.success) throw new Error("grant setup");
  const grantRow = raw
    .prepare("SELECT id FROM oauth_tokens WHERE user_id = 'usr_dave' LIMIT 1")
    .get() as { id: string };
  creds.daveGrant = { id: grantRow.id, plaintext: grant.data.accessToken };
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

function revoke(kind: string, id: string, session = sessions.alice, slug = "acme") {
  return call(`/api/orgs/${slug}/credentials/${kind}/${id}`, { session, method: "DELETE" });
}

function auditRows(): Array<{ detail: string; actor_id: string; subject: string }> {
  return raw
    .prepare(
      "SELECT detail, actor_id, subject FROM audit_log WHERE action = 'org.credential_revoked' ORDER BY rowid",
    )
    .all() as Array<{ detail: string; actor_id: string; subject: string }>;
}

async function expectRefused(res: Response): Promise<void> {
  expect(res.status).toBe(403);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body).toMatchObject({ code: "CREDENTIAL_REFUSED_BY_ORG", org: "acme" });
  expect(String(body.error)).toContain("'acme'");
}

/** Every secret and secret fragment the fixture holds, none of which may appear in an answer. */
function secrets(): string[] {
  const hashes = raw
    .prepare(
      "SELECT token_hash AS h, token_prefix AS p FROM api_tokens UNION ALL SELECT token_hash, '' FROM agents",
    )
    .all() as Array<{ h: string; p: string }>;
  return [
    ...Object.values(creds).map((c) => c.plaintext),
    ...hashes.flatMap((row) => [row.h, ...(row.p ? [row.p] : [])]),
  ];
}

function expectNoSecrets(text: string): void {
  for (const secret of secrets()) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/stratum_(user|agent|mcp|git)_/);
}

describe("listing", () => {
  it("lists exactly the credentials that can reach the org's projects", async () => {
    const res = await call("/api/orgs/acme/credentials", { session: sessions.alice });
    expect(res.status).toBe(200);
    const text = await res.text();
    expectNoSecrets(text);
    const body = JSON.parse(text) as {
      org: string;
      credentials: Array<Record<string, unknown> & { id: string; owner: { username: string } }>;
    };
    expect(body.org).toBe("acme");
    // Every live member's legacy key is listed too (SI-443; pinned in
    // org-credentials-owner-legacy.test.ts): carol's and erin's are not.
    expect(
      body.credentials
        .filter((c) => c.kind === "legacy_key")
        .map((c) => c.owner.username)
        .sort(),
    ).toEqual(["alice", "bob", "dave"]);
    const ids = body.credentials
      .filter((c) => c.kind !== "legacy_key")
      .map((c) => c.id)
      .sort();
    expect(ids).toEqual(
      [
        creds.daveOrg.id,
        creds.daveProject.id,
        creds.daveWide.id,
        creds.bobWide.id,
        creds.aliceWide.id,
        creds.daveAgent.id,
        creds.daveGrant.id,
      ].sort(),
    );
    // Not listed: dave's personal and other-org tokens, his revoked one,
    // carol's (not a member) and erin's (another org's admin).
    for (const absent of [
      creds.davePersonal,
      creds.daveOtherOrg,
      creds.daveRevoked,
      creds.carolWide,
      creds.erinWide,
    ]) {
      expect(ids).not.toContain(absent.id);
    }
    const byId = new Map(body.credentials.map((c) => [c.id, c]));
    expect(byId.get(creds.daveOrg.id)).toMatchObject({
      kind: "api_token",
      owner: { id: "usr_dave", username: "dave" },
      scope: "read_write",
      reach: "org",
      limitedTo: { kind: "org" },
      refusedForOrg: false,
      expiresAt: null,
      lastUsedAt: null,
    });
    expect(byId.get(creds.daveProject.id)).toMatchObject({
      reach: "org",
      limitedTo: { kind: "project", projectId: "proj_app" },
    });
    expect(byId.get(creds.daveWide.id)).toMatchObject({ reach: "wider" });
    expect(byId.get(creds.daveAgent.id)).toMatchObject({
      kind: "agent",
      name: "dave-bot",
      reach: "wider",
    });
    expect(byId.get(creds.daveGrant.id)).toMatchObject({
      kind: "oauth_grant",
      name: "Editor",
      scope: "read_write",
      reach: "wider",
    });
    expect(typeof byId.get(creds.daveGrant.id)?.expiresAt).toBe("string");
    for (const credential of body.credentials) expect(typeof credential.createdAt).toBe("string");
  });

  it("lists a grant whose refresh token has expired while its access token still works", async () => {
    const row = raw
      .prepare("SELECT access_expires_at, refresh_expires_at FROM oauth_tokens WHERE id = ?")
      .get(creds.daveGrant.id) as { access_expires_at: string; refresh_expires_at: string | null };
    raw
      .prepare("UPDATE oauth_tokens SET access_expires_at = ?, refresh_expires_at = ? WHERE id = ?")
      .run(
        new Date(Date.now() + 3_600_000).toISOString(),
        new Date(Date.now() - 60_000).toISOString(),
        creds.daveGrant.id,
      );
    try {
      const res = await call("/api/orgs/acme/credentials", { session: sessions.alice });
      const body = (await res.json()) as { credentials: Array<{ id: string }> };
      expect(body.credentials.map((c) => c.id)).toContain(creds.daveGrant.id);
    } finally {
      raw
        .prepare(
          "UPDATE oauth_tokens SET access_expires_at = ?, refresh_expires_at = ? WHERE id = ?",
        )
        .run(row.access_expires_at, row.refresh_expires_at, creds.daveGrant.id);
    }
  });

  it("lets the owner list them", async () => {
    expect((await call("/api/orgs/acme/credentials", { session: sessions.bob })).status).toBe(200);
  });

  it("gives a member who is not an admin a 403", async () => {
    const res = await call("/api/orgs/acme/credentials", { session: sessions.dave });
    expect(res.status).toBe(403);
    expectNoSecrets(await res.text());
  });

  it("gives a non-member, and another org's admin, the missing-org 404", async () => {
    for (const session of [sessions.carol, sessions.erin]) {
      const res = await call("/api/orgs/acme/credentials", { session });
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("usr_dave");
    }
  });

  it("refuses agent credentials: user credentials only", async () => {
    const res = await call("/api/orgs/acme/credentials", { bearer: creds.daveAgent.plaintext });
    expect(res.status).toBe(401);
  });
});

describe("revoking", () => {
  it("refuses a member who is not an admin, and a non-member, changing nothing", async () => {
    expect((await revoke("api_token", creds.daveWide.id, sessions.dave)).status).toBe(403);
    expect((await revoke("api_token", creds.daveWide.id, sessions.carol)).status).toBe(404);
    expect((await revoke("api_token", creds.daveWide.id, sessions.erin)).status).toBe(404);
    expect(auditRows()).toHaveLength(0);
    expect([...kv.store.keys()].some((k) => k.startsWith(orgCredentialRefusalPrefix(acmeId)))).toBe(
      false,
    );
  });

  it("answers 404 for a credential that does not reach the org, whoever's it is", async () => {
    for (const credential of [
      creds.carolWide,
      creds.erinWide,
      creds.davePersonal,
      creds.daveOtherOrg,
      creds.daveRevoked,
    ]) {
      expect((await revoke("api_token", credential.id)).status).toBe(404);
    }
    // Another org's admin can't reach acme's credentials through their own org.
    expect((await revoke("api_token", creds.daveOrg.id, sessions.erin, "other")).status).toBe(404);
    // A real id under the wrong kind is not found either.
    expect((await revoke("agent", creds.daveWide.id)).status).toBe(404);
    expect((await revoke("password", creds.daveWide.id)).status).toBe(400);
    expect(auditRows()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("revokes an org-scoped token: it stops on every org project", async () => {
    expect(
      (await call("/api/projects/@acme/lib", { bearer: creds.daveOrg.plaintext })).status,
    ).toBe(200);
    const res = await revoke("api_token", creds.daveOrg.id);
    expect(res.status).toBe(200);
    const text = await res.text();
    expectNoSecrets(text);
    expect(JSON.parse(text)).toMatchObject({
      outcome: "revoked",
      changed: true,
      credential: { id: creds.daveOrg.id, reach: "org" },
    });
    for (const path of ["/api/projects/@acme/app", "/api/projects/@acme/lib"]) {
      expect((await call(path, { bearer: creds.daveOrg.plaintext })).status).toBe(401);
    }
    expect(
      (await git("/@acme/app.git/info/refs?service=git-upload-pack", creds.daveOrg.plaintext))
        .status,
    ).not.toBe(200);
    const row = raw
      .prepare("SELECT revoked_at FROM api_tokens WHERE id = ?")
      .get(creds.daveOrg.id) as { revoked_at: string | null };
    expect(row.revoked_at).not.toBeNull();
  });

  it("revokes a token bound to one of the org's projects", async () => {
    const res = await revoke("api_token", creds.daveProject.id);
    expect(await res.json()).toMatchObject({ outcome: "revoked" });
    expect(
      (await call("/api/projects/@acme/app", { bearer: creds.daveProject.plaintext })).status,
    ).toBe(401);
  });

  it("refuses a wider token on the org only: it keeps working on personal projects and other orgs", async () => {
    // A workspace remote it minted before the refusal.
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
      minter: { kind: "api_token", id: creds.daveWide.id },
      projectId: "proj_app",
      projectRef: "@acme/app",
      workspaceName: "ws-dave",
      workspaceCreatedAt,
      ttlMinutes: 10,
    });
    if (!remote.success) throw new Error("workspace remote setup");
    const wsPath = "/@acme/app/workspaces/ws-dave.git/info/refs?service=git-upload-pack";
    expect((await git(wsPath, remote.data.plaintext)).status).toBe(200);

    const res = await revoke("api_token", creds.daveWide.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      outcome: "refused_for_org",
      changed: true,
      credential: { id: creds.daveWide.id, refusedForOrg: true },
    });

    const token = creds.daveWide.plaintext;
    // Refused on the org: REST, the org's own routes, git, its workspace remote, MCP.
    await expectRefused(await call("/api/projects/@acme/app", { bearer: token }));
    await expectRefused(await call("/api/projects/@acme/lib", { bearer: token }));
    await expectRefused(await call("/api/orgs/acme", { bearer: token }));
    const gitRes = await git("/@acme/app.git/info/refs?service=git-upload-pack", token);
    expect(gitRes.status).toBe(403);
    expect(gitRes.headers.get("X-Stratum-Error-Code")).toBe("CREDENTIAL_REFUSED_BY_ORG");
    const wsRes = await git(wsPath, remote.data.plaintext);
    expect(wsRes.status).toBe(403);
    expect(wsRes.headers.get("X-Stratum-Error-Code")).toBe("CREDENTIAL_REFUSED_BY_ORG");
    const mcp = await app.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "stratum_get_project", arguments: { project: "@acme/app" } },
        }),
      }),
      env,
    );
    const reply = (await mcp.json()) as { result?: { content?: Array<{ text: string }> } };
    const mcpText = reply.result?.content?.map((p) => p.text).join("\n") ?? "";
    expect(mcpText).not.toContain("proj_app");
    expect(mcpText).toContain("stopped this credential");

    // Still working outside the org.
    expect((await call("/api/projects/@dave/notes", { bearer: token })).status).toBe(200);
    expect((await call("/api/projects/@other/tool", { bearer: token })).status).toBe(200);
    expect((await git("/@dave/notes.git/info/refs?service=git-upload-pack", token)).status).toBe(
      200,
    );
    const listing = await call("/api/projects", { bearer: token });
    const listed = await listing.text();
    expect(listed).not.toContain("proj_app");
    expect(listed).toContain("proj_notes");
    // Not deleted.
    const row = raw
      .prepare("SELECT revoked_at FROM api_tokens WHERE id = ?")
      .get(creds.daveWide.id) as { revoked_at: string | null };
    expect(row.revoked_at).toBeNull();
    // Dave's own browser session is not affected.
    expect((await call("/api/projects/@acme/app", { session: sessions.dave })).status).toBe(200);
  });

  it("shows the refusal in the listing, and a second revoke changes nothing", async () => {
    const list = (await (
      await call("/api/orgs/acme/credentials", { session: sessions.alice })
    ).json()) as { credentials: Array<{ id: string; refusedForOrg: boolean }> };
    expect(list.credentials.find((c) => c.id === creds.daveWide.id)?.refusedForOrg).toBe(true);
    expect(list.credentials.find((c) => c.id === creds.bobWide.id)?.refusedForOrg).toBe(false);
    // Revoked tokens no longer reach the org, so they are no longer listed.
    expect(list.credentials.some((c) => c.id === creds.daveOrg.id)).toBe(false);

    const audits = auditRows().length;
    const emails = sent.length;
    const again = await revoke("api_token", creds.daveWide.id);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ outcome: "unchanged", changed: false });
    expect(auditRows()).toHaveLength(audits);
    expect(sent).toHaveLength(emails);
  });

  it("refuses an agent on the org only", async () => {
    const agent = creds.daveAgent.plaintext;
    expect((await call("/api/projects/@acme/app", { bearer: agent })).status).toBe(200);
    expect(await (await revoke("agent", creds.daveAgent.id)).json()).toMatchObject({
      outcome: "refused_for_org",
    });
    await expectRefused(await call("/api/projects/@acme/app", { bearer: agent }));
    expect((await call("/api/projects/@dave/notes", { bearer: agent })).status).toBe(200);
    expect((await git("/@acme/app.git/info/refs?service=git-upload-pack", agent)).status).toBe(403);
  });

  it("refuses an OAuth grant on the org only", async () => {
    const grant = creds.daveGrant.plaintext;
    expect((await call("/api/projects/@acme/app", { bearer: grant })).status).toBe(200);
    expect(await (await revoke("oauth_grant", creds.daveGrant.id)).json()).toMatchObject({
      outcome: "refused_for_org",
    });
    await expectRefused(await call("/api/projects/@acme/app", { bearer: grant }));
    expect((await call("/api/projects/@dave/notes", { bearer: grant })).status).toBe(200);
  });

  it("wrote one audit entry and sent one security email for each revocation", () => {
    const rows = auditRows();
    // daveOrg, daveProject, daveWide, daveAgent, daveGrant.
    expect(rows.map((r) => r.subject)).toEqual([
      creds.daveOrg.id,
      creds.daveProject.id,
      creds.daveWide.id,
      creds.daveAgent.id,
      creds.daveGrant.id,
    ]);
    for (const row of rows) {
      expect(row.actor_id).toBe("usr_alice");
      const detail = JSON.parse(row.detail) as Record<string, unknown>;
      expect(detail).toMatchObject({ slug: "acme", userId: "usr_dave", via: "api" });
      expectNoSecrets(row.detail);
    }
    expect(rows.map((r) => (JSON.parse(r.detail) as { outcome: string }).outcome)).toEqual([
      "revoked",
      "revoked",
      "refused_for_org",
      "refused_for_org",
      "refused_for_org",
    ]);
    expect(sent).toHaveLength(5);
    for (const mail of sent) {
      expect(mail.to).toBe("dave@example.com");
      expectNoSecrets(`${mail.subject}\n${mail.text}\n${mail.html}`);
      expect(mail.text).toContain("acme");
    }
    expect(sent[0]?.subject).toContain("revoked");
    expect(sent[2]?.text).toContain("still works everywhere else");
  });
});

describe("when the refusals can't be read", () => {
  it("fails closed for credentials, and leaves browser sessions alone", async () => {
    const get = kv.get;
    kv.get = (async (key: string, ...rest: unknown[]) => {
      if (key.startsWith(orgCredentialRefusalPrefix(acmeId))) throw new Error("KV down");
      return (get as (k: string, ...r: unknown[]) => Promise<string | null>)(key, ...rest);
    }) as typeof kv.get;
    try {
      const res = await call("/api/projects/@acme/app", { bearer: creds.bobWide.plaintext });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "CREDENTIAL_REFUSED_BY_ORG", org: "acme" });
      expect((await call("/api/projects/@acme/app", { session: sessions.bob })).status).toBe(200);
      // Outside the org, nothing is read and nothing is refused.
      expect(
        (await call("/api/projects/@other/tool", { bearer: creds.daveOtherOrg.plaintext })).status,
      ).toBe(200);
    } finally {
      kv.get = get;
    }
    expect(
      (await call("/api/projects/@acme/app", { bearer: creds.bobWide.plaintext })).status,
    ).toBe(200);
  });
});

describe("the settings page and the activity page", () => {
  it("lists the credentials on the org settings page, without secrets", async () => {
    const res = await call("/orgs/acme/settings", { session: sessions.alice });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="credentials"');
    expect(html).toContain("dave-bot");
    expect(html).toContain("Refused on Acme");
    expect(html).toContain(
      `/orgs/acme/settings/credentials/api_token/${creds.aliceWide.id}/revoke`,
    );
    // The owner's are the owner's to revoke (SI-443): no button for alice.
    expect(html).not.toContain(
      `/orgs/acme/settings/credentials/api_token/${creds.bobWide.id}/revoke`,
    );
    expectNoSecrets(html);
  });

  it("revokes from the page's button, audited as via the page", async () => {
    const res = await call(
      `/orgs/acme/settings/credentials/api_token/${creds.aliceWide.id}/revoke`,
      { session: sessions.alice, method: "POST", form: "" },
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      "/orgs/acme/settings?credential=refused_for_org#credentials",
    );
    const last = auditRows().at(-1);
    expect(last?.subject).toBe(creds.aliceWide.id);
    expect(JSON.parse(last?.detail ?? "{}")).toMatchObject({ via: "page", userId: "usr_alice" });
    const page = await call("/orgs/acme/settings?credential=refused_for_org", {
      session: sessions.alice,
    });
    expect(await page.text()).toContain("keeps working on its owner&#39;s personal projects");
  });

  it("shows the page's button only to an admin: anyone else gets the 404 page", async () => {
    const before = auditRows().length;
    for (const session of [sessions.dave, sessions.carol]) {
      const res = await call(
        `/orgs/acme/settings/credentials/api_token/${creds.bobWide.id}/revoke`,
        { session, method: "POST", form: "" },
      );
      expect(res.status).toBe(404);
    }
    expect(auditRows()).toHaveLength(before);
  });

  it("lists revocations on the org activity page for admins only", async () => {
    const admin = await (await call("/orgs/acme/activity", { session: sessions.alice })).text();
    expect(admin).toContain("Revoked credentials");
    expect(admin).toContain("dave-bot");
    const member = await (await call("/orgs/acme/activity", { session: sessions.dave })).text();
    expect(member).not.toContain("Revoked credentials");
  });
});

describe("the MCP tools", () => {
  async function tool(token: string, name: string, args: Record<string, unknown>) {
    const res = await app.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      env,
    );
    const reply = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    return {
      isError: reply.result?.isError === true,
      text: reply.result?.content?.map((p) => p.text).join("\n") ?? "",
    };
  }

  it("lists the credentials for an admin's token, without secrets", async () => {
    const listed = await tool(creds.bobWide.plaintext, "stratum_list_org_credentials", {
      org: "acme",
    });
    expect(listed.isError).toBe(false);
    expect(listed.text).toContain("dave-bot");
    expectNoSecrets(listed.text);
  });

  it("revokes one for an admin's token", async () => {
    const fresh = await mintToken("usr_dave");
    const revoked = await tool(creds.bobWide.plaintext, "stratum_revoke_org_credential", {
      org: "acme",
      kind: "api_token",
      id: fresh.id,
    });
    expect(revoked.isError).toBe(false);
    expect(revoked.text).toContain("refused_for_org");
    await expectRefused(await call("/api/projects/@acme/app", { bearer: fresh.plaintext }));
  });

  it("refuses a member who is not an admin, and an agent", async () => {
    const fresh = await mintToken("usr_dave");
    const member = await tool(fresh.plaintext, "stratum_list_org_credentials", { org: "acme" });
    expect(member.isError).toBe(true);
    expect(member.text).not.toContain("dave-bot");
    const agent = await createAgent(env.DB, "usr_bob", "bob-bot", logger);
    if (!agent.success) throw new Error("agent setup");
    const byAgent = await tool(agent.data.plaintext, "stratum_list_org_credentials", {
      org: "acme",
    });
    expect(byAgent.isError).toBe(true);
    expect(byAgent.text).not.toContain("dave-bot");
  });
});
