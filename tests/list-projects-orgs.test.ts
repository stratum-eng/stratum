/**
 * An agent can find its team's projects (SI-285): `GET /api/projects` lists
 * the caller's own namespace and the projects of every org they belong to and
 * can read, and `whoami` names those orgs with the caller's role.
 */
import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";
import app from "../src/index";
import { StratumClient } from "../src/mcp/client";
import { usersRouter } from "../src/routes/users";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import type { CredentialBinding, Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
};
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const INSIDE = "203.0.113.7";
const OUTSIDE = "198.51.100.9";

let env: Env;
const ids = { acme: "", walled: "", initech: "" };
const tokens = { alice: "", agent: "", orgBound: "" };

function project(overrides: Partial<ProjectEntry> & { id: string; slug: string }): ProjectEntry {
  return {
    name: overrides.slug,
    namespace: "@alice",
    ownerId: "usr_alice",
    ownerType: "user",
    remote: `https://acct.artifacts.cloudflare.net/git/x/${overrides.id}.git`,
    createdAt: new Date().toISOString(),
    visibility: "private",
    ...overrides,
  };
}

beforeAll(async () => {
  const { db, raw } = makeSqliteD1();
  env = { DB: db, STATE: makeFakeKV() } as unknown as Env;
  for (const [id, username] of [
    ["usr_alice", "alice"],
    ["usr_bob", "bob"],
  ]) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }
  // Alice is a member of acme and of walled (which has an IP allowlist), and
  // not of initech, which is Bob's.
  for (const [key, owner, slug] of [
    ["acme", "usr_bob", "acme"],
    ["walled", "usr_bob", "walled"],
    ["initech", "usr_bob", "initech"],
  ] as const) {
    const org = await createOrg(db, logger, owner, slug, slug);
    if (!org.success) throw org.error;
    ids[key] = org.data.id;
    await addOrgMember(db, logger, org.data.id, "usr_bob", "admin");
  }
  await addOrgMember(db, logger, ids.acme, "usr_alice", "member");
  await addOrgMember(db, logger, ids.walled, "usr_alice", "admin");
  raw
    .prepare("UPDATE orgs SET ip_allowlist = ? WHERE id = ?")
    .run(JSON.stringify(["203.0.113.0/24"]), ids.walled);

  const entries = [
    project({ id: "proj_mine", slug: "mine" }),
    project({ id: "proj_bobs", slug: "bobs", namespace: "@bob", ownerId: "usr_bob" }),
    project({
      id: "proj_bob_public",
      slug: "open",
      namespace: "@bob",
      ownerId: "usr_bob",
      visibility: "public",
    }),
    project({
      id: "proj_acme",
      slug: "app",
      namespace: "@acme",
      ownerId: ids.acme,
      ownerType: "org",
    }),
    project({
      id: "proj_walled",
      slug: "vault",
      namespace: "@walled",
      ownerId: ids.walled,
      ownerType: "org",
    }),
    project({
      id: "proj_initech",
      slug: "tps",
      namespace: "@initech",
      ownerId: ids.initech,
      ownerType: "org",
    }),
  ];
  for (const entry of entries) {
    await env.STATE.put(`project:${entry.namespace}:${entry.slug}`, JSON.stringify(entry));
  }

  const minted = await createApiToken(db, logger, {
    userId: "usr_alice",
    name: "alice",
    scope: "read_write",
  });
  if (!minted.success) throw minted.error;
  tokens.alice = minted.data.plaintext;
  const bound = await createApiToken(db, logger, {
    userId: "usr_alice",
    name: "acme only",
    scope: "read_write",
    binding: { kind: "org", orgId: ids.acme },
  });
  if (!bound.success) throw bound.error;
  tokens.orgBound = bound.data.plaintext;
  const agent = await createAgent(db, "usr_alice", "helper", logger);
  if (!agent.success) throw agent.error;
  tokens.agent = agent.data.plaintext;
});

async function listed(token: string, query = "", ip = INSIDE): Promise<string[]> {
  const res = await app.fetch(
    new Request(`http://localhost/api/projects${query}`, {
      headers: { Authorization: `Bearer ${token}`, "CF-Connecting-IP": ip },
    }),
    env,
    ctx,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { projects: Array<{ path: string; namespace: string }> };
  for (const p of body.projects) expect(p.path.startsWith(`/${p.namespace}/`)).toBe(true);
  return body.projects.map((p) => p.path).sort();
}

describe("GET /api/projects (SI-285)", () => {
  it("lists a member's own projects and their orgs' projects, with namespaces", async () => {
    expect(await listed(tokens.alice)).toEqual(["/@acme/app", "/@alice/mine", "/@walled/vault"]);
  });

  it("leaves out an org the caller isn't in, and other people's projects, public ones too", async () => {
    const paths = await listed(tokens.alice);
    expect(paths).not.toContain("/@initech/tps");
    expect(paths).not.toContain("/@bob/bobs");
    expect(paths).not.toContain("/@bob/open");
  });

  it("leaves out an org whose IP allowlist refuses this request", async () => {
    expect(await listed(tokens.alice, "", OUTSIDE)).toEqual(["/@acme/app", "/@alice/mine"]);
  });

  it("lists its owner's projects for an agent, never more than the owner sees", async () => {
    expect(await listed(tokens.agent)).toEqual(["/@acme/app", "/@alice/mine", "/@walled/vault"]);
    expect(await listed(tokens.agent, "", OUTSIDE)).toEqual(["/@acme/app", "/@alice/mine"]);
  });

  it("filters by ?namespace=, with or without the @", async () => {
    expect(await listed(tokens.alice, "?namespace=@acme")).toEqual(["/@acme/app"]);
    expect(await listed(tokens.alice, "?namespace=alice")).toEqual(["/@alice/mine"]);
    expect(await listed(tokens.alice, "?namespace=%40initech")).toEqual([]);
    expect(await listed(tokens.alice, "?namespace=bob")).toEqual([]);
    expect(await listed(tokens.alice, "?namespace=..%2Fx")).toEqual([]);
  });

  it("keeps an org-bound token to its org", async () => {
    expect(await listed(tokens.orgBound)).toEqual(["/@acme/app"]);
  });
});

describe("whoami's orgs (SI-285)", () => {
  /** `GET /api/users/me` with the identity the auth middleware would set. */
  async function whoami(vars: {
    userId?: string;
    agentId?: string;
    agentOwnerId?: string;
    oauthGrantId?: string;
    credentialBinding?: CredentialBinding;
  }) {
    const router = new Hono<{ Bindings: Env }>();
    router.use("*", async (c, next) => {
      for (const [key, value] of Object.entries(vars)) c.set(key as never, value as never);
      await next();
    });
    router.route("/api/users", usersRouter);
    const res = await router.fetch(new Request("http://localhost/api/users/me"), env, ctx);
    expect(res.status).toBe(200);
    return (await res.json()) as { orgs?: Array<{ slug: string; role: string }> };
  }

  it("names the user's orgs with their role", async () => {
    expect((await whoami({ userId: "usr_alice" })).orgs).toEqual([
      { slug: "acme", role: "member" },
      { slug: "walled", role: "admin" },
    ]);
  });

  it("names the owner's orgs for a connection bound to an agent", async () => {
    const agent = await createAgent(env.DB, "usr_alice", "bound", logger);
    if (!agent.success) throw agent.error;
    expect(
      (
        await whoami({
          agentId: agent.data.agent.id,
          agentOwnerId: "usr_alice",
          oauthGrantId: "grant_1",
        })
      ).orgs,
    ).toEqual([
      { slug: "acme", role: "member" },
      { slug: "walled", role: "admin" },
    ]);
  });

  it("names only the bound org for an org-bound token, and none for a project-bound one", async () => {
    expect(
      (await whoami({ userId: "usr_alice", credentialBinding: { kind: "org", orgId: ids.acme } }))
        .orgs,
    ).toEqual([{ slug: "acme", role: "member" }]);
    expect(
      (
        await whoami({
          userId: "usr_alice",
          credentialBinding: { kind: "project", projectId: "proj_mine" },
        })
      ).orgs,
    ).toEqual([]);
  });

  it("gives an empty list to someone in no org", async () => {
    const { db } = makeSqliteD1();
    const saved = env;
    env = { ...env, DB: db };
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind("usr_solo", "solo@test", "solo", "hash")
      .run();
    try {
      expect((await whoami({ userId: "usr_solo" })).orgs).toEqual([]);
    } finally {
      env = saved;
    }
  });
});

describe("the MCP client's namespace filter (SI-285)", () => {
  async function urlFor(namespace?: string): Promise<string> {
    let seen = "";
    const client = new StratumClient("https://stratum.test", "Bearer t", async (req) => {
      seen = req.url;
      return new Response(JSON.stringify({ projects: [] }), { status: 200 });
    });
    await client.listProjects(namespace);
    return seen;
  }

  it("sends the filter when one is given, even an empty one, and none when it isn't", async () => {
    expect(await urlFor()).toBe("https://stratum.test/api/projects");
    expect(await urlFor("@acme")).toBe("https://stratum.test/api/projects?namespace=%40acme");
    expect(await urlFor("")).toBe("https://stratum.test/api/projects?namespace=");
  });
});
