/**
 * Creating an organization from Settings (SI-269): the card is always there,
 * and its form goes through the same creation as `POST /api/orgs` (slug rules,
 * namespace checks, rate limit, audit row), for a browser session only.
 *
 * These run the whole Worker against a real SQLite D1, as
 * tests/org-invites-page.test.tsx does for the org pages.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const ORIGIN = "https://stratum.test";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let cookie = "";

async function get(path: string, sessionCookie = cookie): Promise<Response> {
  const headers = new Headers({ Accept: "text/html" });
  if (sessionCookie) headers.set("Cookie", sessionCookie);
  return worker.fetch(new Request(`${ORIGIN}${path}`, { headers }), env, ctx);
}

async function submit(
  form: Record<string, string> | string,
  opts: { cookie?: string; origin?: string | null; bearer?: string } = {},
): Promise<Response> {
  const headers = new Headers({
    Accept: "text/html",
    "Content-Type": "application/x-www-form-urlencoded",
  });
  const sessionCookie = opts.cookie ?? cookie;
  if (sessionCookie) headers.set("Cookie", sessionCookie);
  if (opts.origin !== null) headers.set("Origin", opts.origin ?? ORIGIN);
  if (opts.bearer) headers.set("Authorization", `Bearer ${opts.bearer}`);
  return worker.fetch(
    new Request(`${ORIGIN}/api/orgs`, {
      method: "POST",
      headers,
      body: typeof form === "string" ? form : new URLSearchParams(form).toString(),
      redirect: "manual",
    }),
    env,
    ctx,
  );
}

function orgRows(): { id: string; slug: string; name: string; owner_id: string }[] {
  return raw.prepare("SELECT id, slug, name, owner_id FROM orgs ORDER BY slug").all() as {
    id: string;
    slug: string;
    name: string;
    owner_id: string;
  }[];
}

function auditRows(): { action: string; actor_id: string; org_id: string; subject: string }[] {
  return raw.prepare("SELECT action, actor_id, org_id, subject FROM audit_log").all() as {
    action: string;
    actor_id: string;
    org_id: string;
    subject: string;
  }[];
}

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = { DB: sqlite.db, STATE: makeFakeKV() } as unknown as Env;
  for (const [id, username] of [
    ["usr_lead", "lena"],
    ["usr_other", "otto"],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const s = await createSession(env.DB, "usr_lead", logger, true, {});
  if (!s.success) throw s.error;
  cookie = `stratum_session=${s.data.id}`;
});

describe("the Organizations card in Settings", () => {
  it("is shown, with the create form, to someone with no organization", async () => {
    const res = await get("/settings");
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('id="organizations"');
    expect(page).toContain("You don&#39;t administer an organization yet.");
    expect(page).toContain("Create an organization");
    expect(page).toContain('action="/api/orgs"');
    expect(page).toContain('name="slug"');
    expect(page).toContain('name="name"');
  });

  it("still lists the orgs someone administers, above the form", async () => {
    const org = await createOrg(env.DB, logger, "usr_lead", "Acme", "acme");
    if (!org.success) throw org.error;
    await addOrgMember(env.DB, logger, org.data.id, "usr_lead", "admin");
    const page = await (await get("/settings")).text();
    expect(page).toContain('href="/orgs/acme/members"');
    expect(page).not.toContain("You don&#39;t administer an organization yet.");
    expect(page).toContain('action="/api/orgs"');
  });
});

describe("creating an organization from the form", () => {
  it("creates it, makes the person its admin and owner, audits it, and opens its members page", async () => {
    const res = await submit({ slug: "acme", name: "Acme Inc" });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/orgs/acme/members");

    const orgs = orgRows();
    expect(orgs).toMatchObject([{ slug: "acme", name: "Acme Inc", owner_id: "usr_lead" }]);
    const orgId = orgs[0]?.id ?? "";
    const member = raw
      .prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = ?")
      .get(orgId, "usr_lead") as { role: string } | undefined;
    expect(member?.role).toBe("admin");
    expect(auditRows()).toEqual([
      { action: "org.created", actor_id: "usr_lead", org_id: orgId, subject: orgId },
    ]);

    const members = await get("/orgs/acme/members");
    expect(members.status).toBe(200);
    expect(await members.text()).toContain("Members of Acme Inc");
  });

  it("refuses an invalid slug inline and keeps what was typed, escaped", async () => {
    const res = await submit({ slug: "acme corp", name: '<b>"Acme"</b>' });
    expect(res.status).toBe(400);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const page = await res.text();
    expect(page).toContain("Use 1 to 64 letters, numbers, hyphens or underscores");
    expect(page).toContain('value="acme corp"');
    expect(page).toContain("&lt;b&gt;&quot;Acme&quot;&lt;/b&gt;");
    expect(page).not.toContain('<b>"Acme"</b>');
    expect(page).toContain('aria-invalid="true"');
    expect(orgRows()).toHaveLength(0);
    expect(auditRows()).toHaveLength(0);
  });

  it("refuses a missing display name inline and keeps the slug", async () => {
    const res = await submit({ slug: "acme", name: "   " });
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toContain("Enter a display name.");
    expect(page).toContain('value="acme"');
    expect(orgRows()).toHaveLength(0);
  });

  it("refuses a slug that is someone's username, as the API does", async () => {
    const res = await submit({ slug: "otto", name: "Otto's org" });
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toContain("That slug is someone&#39;s username");
    expect(page).toContain('value="otto"');
    expect(orgRows()).toHaveLength(0);
  });

  it("refuses a slug another organization has, and keeps the values", async () => {
    const taken = await createOrg(env.DB, logger, "usr_other", "Taken", "acme");
    if (!taken.success) throw taken.error;
    const res = await submit({ slug: "acme", name: "Mine" });
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toContain("That slug is already taken. Choose another.");
    expect(page).toContain('value="acme"');
    expect(page).toContain('value="Mine"');
    expect(orgRows()).toHaveLength(1);
    expect(auditRows()).toHaveLength(0);
  });

  it("refuses an oversized body with a 413 and creates nothing", async () => {
    const body = new URLSearchParams({ slug: "acme", name: "x".repeat(9 * 1024) }).toString();
    const res = await submit(body);
    expect(res.status).toBe(413);
    expect(orgRows()).toHaveLength(0);
  });

  it("is rate limited by the same limiter as the API", async () => {
    env = {
      ...env,
      RATE_LIMIT_AUTH: { limit: vi.fn(async () => ({ success: false })) },
    } as unknown as Env;
    const res = await submit({ slug: "acme", name: "Acme" });
    expect(res.status).toBe(429);
    expect(orgRows()).toHaveLength(0);
  });
});

describe("who can use the form", () => {
  it("refuses a post with no Origin or Referer", async () => {
    const res = await submit({ slug: "acme", name: "Acme" }, { origin: null });
    expect(res.status).toBe(403);
    expect(orgRows()).toHaveLength(0);
  });

  it("refuses a post from another site", async () => {
    const res = await submit({ slug: "acme", name: "Acme" }, { origin: "https://evil.test" });
    expect(res.status).toBe(403);
    expect(orgRows()).toHaveLength(0);
  });

  it("refuses an agent credential", async () => {
    const agent = await createAgent(env.DB, "usr_lead", "bot", logger);
    if (!agent.success) throw agent.error;
    const res = await submit(
      { slug: "acme", name: "Acme" },
      { cookie: "", origin: null, bearer: agent.data.plaintext },
    );
    expect(res.status).toBe(403);
    expect(orgRows()).toHaveLength(0);
  });

  it("refuses an API token", async () => {
    const token = await createApiToken(env.DB, logger, {
      userId: "usr_lead",
      name: "ci",
      scope: "read_write",
    });
    if (!token.success) throw token.error;
    const res = await submit(
      { slug: "acme", name: "Acme" },
      { cookie: "", origin: null, bearer: token.data.plaintext },
    );
    expect(res.status).toBe(403);
    expect(orgRows()).toHaveLength(0);
  });

  it("refuses a signed-out visitor", async () => {
    const res = await submit({ slug: "acme", name: "Acme" }, { cookie: "" });
    expect(res.status).toBe(401);
    expect(orgRows()).toHaveLength(0);
  });

  it("leaves the API's JSON route as it was for a token", async () => {
    const token = await createApiToken(env.DB, logger, {
      userId: "usr_lead",
      name: "ci",
      scope: "read_write",
    });
    if (!token.success) throw token.error;
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/orgs`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.data.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ slug: "acme", name: "Acme" }),
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(201);
    expect(orgRows()).toMatchObject([{ slug: "acme", owner_id: "usr_lead" }]);
    expect(auditRows().map((row) => row.action)).toEqual(["org.created"]);
  });
});
