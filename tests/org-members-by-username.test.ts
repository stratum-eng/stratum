/**
 * Adding and removing org members by username, not only by internal user id
 * (SI-240): over the API, through the MCP tools and from the members page.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { StratumClient } from "../src/mcp/client";
import { buildTools } from "../src/mcp/tools";
import { authMiddleware } from "../src/middleware/auth";
import { orgsRouter } from "../src/routes/orgs";
import { createAgent } from "../src/storage/agents";
import { getOrgMemberRole } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ component: "Test" });
const ORIGIN = "https://stratum.test";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const USERS = ["alice", "bob", "carol", "sam"] as const;
type Who = (typeof USERS)[number];
const tokenOf = (who: Who) => `stratum_user_${who}_token`;

let raw: ReturnType<typeof makeSqliteD1>["raw"];
let env: Env;
let app: Hono<{ Bindings: Env }>;
let orgId: string;

function call(who: Who | string, method: string, path: string, body?: unknown) {
  const token = (USERS as readonly string[]).includes(who) ? tokenOf(who as Who) : who;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return Promise.resolve(
    app.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    ),
  );
}

async function roleOf(userId: string): Promise<string | null> {
  const role = await getOrgMemberRole(env.DB, logger, orgId, userId);
  if (!role.success) throw role.error;
  return role.data;
}

function audits(action: string): Array<Record<string, unknown>> {
  return (
    raw
      .prepare("SELECT detail FROM audit_log WHERE action = ? ORDER BY rowid")
      .all(action) as Array<{ detail: string }>
  ).map((row) => JSON.parse(row.detail) as Record<string, unknown>);
}

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = { ARTIFACTS: {} as Env["ARTIFACTS"], STATE: makeFakeKV(), DB: sqlite.db };
  for (const who of USERS) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(`usr_${who}`, `${who}@example.com`, who, await hashToken(tokenOf(who)));
  }
  app = new Hono<{ Bindings: Env }>();
  app.use("*", authMiddleware);
  app.route("/api/orgs", orgsRouter);
  const res = await call("alice", "POST", "/api/orgs", { name: "Acme", slug: "acme" });
  expect(res.status).toBe(201);
  orgId = ((await res.json()) as { org: { id: string } }).org.id;
  expect(
    (await call("alice", "POST", "/api/orgs/acme/members", { userId: "usr_bob" })).status,
  ).toBe(200);
});

describe("POST /api/orgs/:slug/members by username", () => {
  it("adds by username, with or without the @, and audits it", async () => {
    const plain = await call("alice", "POST", "/api/orgs/acme/members", { username: "carol" });
    expect(plain.status).toBe(200);
    expect(await plain.json()).toMatchObject({
      added: true,
      userId: "usr_carol",
      username: "carol",
      role: "member",
    });
    const at = await call("alice", "POST", "/api/orgs/acme/members", {
      username: " @Sam ",
      role: "admin",
    });
    expect(at.status).toBe(200);
    expect(await roleOf("usr_carol")).toBe("member");
    expect(await roleOf("usr_sam")).toBe("admin");
    expect(audits("org.member.added")).toEqual(
      expect.arrayContaining([
        { userId: "usr_carol", role: "member" },
        { userId: "usr_sam", role: "admin" },
      ]),
    );
  });

  it("answers 404 for a username no account has, saying nothing about email", async () => {
    const res = await call("alice", "POST", "/api/orgs/acme/members", { username: "nobody" });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; code: string };
    expect(body).toEqual({
      error: "No Stratum account with that username",
      code: "USER_NOT_FOUND",
    });
    // An email in the username field is not a username, and is not looked up.
    const email = await call("alice", "POST", "/api/orgs/acme/members", {
      username: "carol@example.com",
    });
    expect(email.status).toBe(400);
    expect(await roleOf("usr_carol")).toBeNull();
  });

  it("refuses both or neither of userId and username", async () => {
    const both = await call("alice", "POST", "/api/orgs/acme/members", {
      userId: "usr_carol",
      username: "carol",
    });
    expect(both.status).toBe(400);
    const neither = await call("alice", "POST", "/api/orgs/acme/members", { role: "member" });
    expect(neither.status).toBe(400);
    expect(await roleOf("usr_carol")).toBeNull();
  });

  it("refuses a plain member and an agent credential", async () => {
    expect(
      (await call("bob", "POST", "/api/orgs/acme/members", { username: "carol" })).status,
    ).toBe(403);
    const agent = await createAgent(env.DB, "usr_alice", "bot", logger);
    if (!agent.success) throw agent.error;
    expect(
      (await call(agent.data.plaintext, "POST", "/api/orgs/acme/members", { username: "carol" }))
        .status,
    ).toBe(401);
    expect(await roleOf("usr_carol")).toBeNull();
  });
});

describe("DELETE /api/orgs/:slug/members/by-username/:username", () => {
  it("lets an admin remove a member by username, with or without the @", async () => {
    await call("alice", "POST", "/api/orgs/acme/members", { username: "carol" });
    const res = await call("alice", "DELETE", "/api/orgs/acme/members/by-username/bob");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ removed: true, userId: "usr_bob" });
    expect(await roleOf("usr_bob")).toBeNull();
    const at = await call("alice", "DELETE", "/api/orgs/acme/members/by-username/%40carol");
    expect(at.status).toBe(200);
    expect(await roleOf("usr_carol")).toBeNull();
    expect(audits("org.member.removed").map((d) => d.userId)).toEqual(["usr_bob", "usr_carol"]);
  });

  it("lets a member leave by their own username, and refuses removing someone else", async () => {
    await call("alice", "POST", "/api/orgs/acme/members", { username: "carol" });
    expect((await call("bob", "DELETE", "/api/orgs/acme/members/by-username/carol")).status).toBe(
      403,
    );
    expect(await roleOf("usr_carol")).toBe("member");
    expect((await call("bob", "DELETE", "/api/orgs/acme/members/by-username/bob")).status).toBe(
      200,
    );
    expect(await roleOf("usr_bob")).toBeNull();
  });

  it("is a 404 for a stranger before any name is looked up, and for an unknown name", async () => {
    // Sam isn't in the org: the org answers as if it weren't there.
    const stranger = await call("sam", "DELETE", "/api/orgs/acme/members/by-username/bob");
    expect(stranger.status).toBe(404);
    expect(((await stranger.json()) as { error: string }).error).not.toContain("username");
    expect(await roleOf("usr_bob")).toBe("member");
    const unknown = await call("alice", "DELETE", "/api/orgs/acme/members/by-username/nobody");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ code: "USER_NOT_FOUND" });
  });
});

describe("the MCP tools", () => {
  function tools(who: Who) {
    const client = new StratumClient("http://localhost", `Bearer ${tokenOf(who)}`, (request) =>
      Promise.resolve(app.fetch(request, env)),
    );
    const all = buildTools(client);
    const find = (name: string) => {
      const found = all.find((t) => t.name === name);
      if (!found) throw new Error(`no tool ${name}`);
      return found;
    };
    return { add: find("stratum_add_org_member"), remove: find("stratum_remove_org_member") };
  }

  it("stratum_add_org_member and stratum_remove_org_member take a username", async () => {
    const { add, remove } = tools("alice");
    const added = await add.handler({ org: "acme", username: "@carol", role: "admin" });
    expect(added.isError).not.toBe(true);
    expect(await roleOf("usr_carol")).toBe("admin");
    const removed = await remove.handler({ org: "acme", username: "@carol" });
    expect(removed.isError).not.toBe(true);
    expect(await roleOf("usr_carol")).toBeNull();
    // user_id still works.
    expect((await add.handler({ org: "acme", user_id: "usr_sam" })).isError).not.toBe(true);
    expect(await roleOf("usr_sam")).toBe("member");
  });

  it("refuses both or neither, as an argument error", async () => {
    const { add, remove } = tools("alice");
    for (const result of [
      await add.handler({ org: "acme", username: "carol", user_id: "usr_carol" }),
      await add.handler({ org: "acme" }),
      await remove.handler({ org: "acme" }),
    ]) {
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("exactly one of username or user_id");
    }
    expect(await roleOf("usr_carol")).toBeNull();
  });
});

describe("the members page's Add member form", () => {
  async function session(userId: string): Promise<string> {
    const s = await createSession(env.DB, userId, logger, true, {});
    if (!s.success) throw s.error;
    return `stratum_session=${s.data.id}`;
  }

  function page(method: string, path: string, cookie: string, form?: Record<string, string>) {
    const headers = new Headers({ Accept: "text/html", Cookie: cookie });
    if (method === "POST") {
      headers.set("Origin", ORIGIN);
      headers.set("Content-Type", "application/x-www-form-urlencoded");
    }
    return worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        ...(form !== undefined ? { body: new URLSearchParams(form).toString() } : {}),
        redirect: "manual",
      }),
      env,
      ctx,
    );
  }

  it("is shown to admins only", async () => {
    const html = await (await page("GET", "/orgs/acme/members", await session("usr_alice"))).text();
    expect(html).toContain('action="/orgs/acme/members/add"');
    expect(html).toContain("@bob");
    const member = await session("usr_bob");
    expect((await page("GET", "/orgs/acme/members", member)).status).toBe(404);
    expect(
      (await page("POST", "/orgs/acme/members/add", member, { username: "carol" })).status,
    ).toBe(404);
    expect(await roleOf("usr_carol")).toBeNull();
  });

  it("adds by username, says so, and audits it as from the page", async () => {
    const admin = await session("usr_alice");
    const res = await page("POST", "/orgs/acme/members/add", admin, {
      username: "@carol",
      role: "admin",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/orgs/acme/members?added=carol");
    expect(await roleOf("usr_carol")).toBe("admin");
    expect(audits("org.member.added").at(-1)).toEqual({
      userId: "usr_carol",
      role: "admin",
      via: "page",
    });
    const after = await (await page("GET", "/orgs/acme/members?added=carol", admin)).text();
    expect(after).toContain("@carol joined as an admin.");
    // A crafted link for someone not in the org shows nothing.
    const crafted = await (await page("GET", "/orgs/acme/members?added=sam", admin)).text();
    expect(crafted).not.toContain("joined as");
  });

  it("refuses an unknown name and someone already in, keeping what was typed", async () => {
    const admin = await session("usr_alice");
    const unknown = await page("POST", "/orgs/acme/members/add", admin, { username: "nobody" });
    expect(unknown.status).toBe(404);
    const html = await unknown.text();
    expect(html).toContain("No Stratum account with that username.");
    expect(html).toContain('value="nobody"');

    const already = await page("POST", "/orgs/acme/members/add", admin, {
      username: "bob",
      role: "admin",
    });
    expect(already.status).toBe(409);
    expect(await already.text()).toContain("@bob is already in this organization.");
    // The add never changes an existing member's role.
    expect(await roleOf("usr_bob")).toBe("member");
  });
});
