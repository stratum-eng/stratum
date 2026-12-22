/**
 * SI-388: where an org's default policy is set — the API, the org's settings
 * page and the MCP tool — and where its changes show, the org activity page.
 * Only an org admin, as a person, can set it: a plain member gets a 403, a
 * non-member the missing-org 404, and an agent credential a 403 before
 * anything is looked up. An admin of one org can't set another's.
 */
import { Hono } from "hono";
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { StratumClient } from "../src/mcp/client";
import { buildTools } from "../src/mcp/tools";
import { orgDefaultPolicyRouter } from "../src/routes/org-default-policy";
import { queryAuditLog } from "../src/storage/audit";
import { getOrgDefaultPolicy, orgDefaultPolicyKey } from "../src/storage/org-default-policy";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { OrgActivityPage } from "../src/ui/pages/org-activity";
import { OrgSettingsPage } from "../src/ui/pages/org-settings";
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

const POLICY = "evaluators:\n  - type: diff\n    maxFiles: 9\n";

let env: Env;
let acmeId: string;
let globexId: string;
const cookies = { admin: "", member: "", outsider: "", globexAdmin: "" };

async function session(userId: string): Promise<string> {
  const s = await createSession(env.DB, userId, logger, true, {});
  if (!s.success) throw s.error;
  return `stratum_session=${s.data.id}`;
}

async function call(
  method: string,
  path: string,
  cookie: string,
  body?: unknown,
  accept = "application/json",
): Promise<Response> {
  const headers = new Headers({ Accept: accept, Origin: ORIGIN });
  if (cookie) headers.set("Cookie", cookie);
  let payload: BodyInit | undefined;
  if (body instanceof URLSearchParams) {
    headers.set("Content-Type", "application/x-www-form-urlencoded");
    payload = body;
  } else if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    payload = JSON.stringify(body);
  }
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, ...(payload ? { body: payload } : {}) }),
    env,
    ctx,
  );
}

async function auditFor(orgId: string) {
  const page = await queryAuditLog(env.DB, logger, {
    orgId,
    action: "org.default_policy_changed",
  });
  if (!page.success) throw page.error;
  return page.data.entries;
}

const stored = () => (env.STATE as unknown as { store: Map<string, string> }).store;
/** The default-policy keys in KV, whatever else the request stored there. */
const policyKeys = () =>
  [...stored().keys()].filter((key) => key.startsWith("org-default-policy:"));

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  env = { DB: sqlite.db, STATE: makeFakeKV() } as unknown as Env;
  for (const [id, username] of [
    ["usr_admin", "ari"],
    ["usr_member", "mo"],
    ["usr_outsider", "otto"],
    ["usr_globex", "gus"],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const acme = await createOrg(env.DB, logger, "usr_admin", "Acme", "acme");
  if (!acme.success) throw acme.error;
  acmeId = acme.data.id;
  await addOrgMember(env.DB, logger, acmeId, "usr_admin", "admin");
  await addOrgMember(env.DB, logger, acmeId, "usr_member", "member");
  const globex = await createOrg(env.DB, logger, "usr_globex", "Globex", "globex");
  if (!globex.success) throw globex.error;
  globexId = globex.data.id;
  await addOrgMember(env.DB, logger, globexId, "usr_globex", "admin");
  // Acme's admin is a plain member of Globex.
  await addOrgMember(env.DB, logger, globexId, "usr_admin", "member");

  cookies.admin = await session("usr_admin");
  cookies.member = await session("usr_member");
  cookies.outsider = await session("usr_outsider");
  cookies.globexAdmin = await session("usr_globex");
});

describe("the default policy API", () => {
  it("lets an org admin set, read, change and remove it, auditing each", async () => {
    const empty = await call("GET", "/api/orgs/acme/default-policy", cookies.admin);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ defaultPolicy: null });

    const set = await call("PUT", "/api/orgs/acme/default-policy", cookies.admin, {
      content: POLICY,
    });
    expect(set.status).toBe(200);
    const body = (await set.json()) as {
      changed: boolean;
      defaultPolicy: { content: string; setBy: string; setAt: string };
    };
    expect(body.changed).toBe(true);
    expect(body.defaultPolicy).toMatchObject({ content: POLICY, setBy: "usr_admin" });
    expect(stored().has(orgDefaultPolicyKey(acmeId))).toBe(true);
    expect(await auditFor(acmeId)).toHaveLength(1);

    const read = await call("GET", "/api/orgs/acme/default-policy", cookies.admin);
    expect(
      ((await read.json()) as { defaultPolicy: { content: string } }).defaultPolicy.content,
    ).toBe(POLICY);

    const same = await call("PUT", "/api/orgs/acme/default-policy", cookies.admin, {
      content: POLICY,
    });
    expect(((await same.json()) as { changed: boolean }).changed).toBe(false);
    expect(await auditFor(acmeId)).toHaveLength(1);

    const changed = await call("PUT", "/api/orgs/acme/default-policy", cookies.admin, {
      content: `${POLICY}minScore: 0.8\n`,
    });
    expect(changed.status).toBe(200);
    const afterChange = await auditFor(acmeId);
    expect(afterChange).toHaveLength(2);
    expect(afterChange[0]?.detail).toMatchObject({ change: "changed", via: "api" });

    const removed = await call("DELETE", "/api/orgs/acme/default-policy", cookies.admin);
    expect(await removed.json()).toEqual({ defaultPolicy: null, changed: true });
    expect(stored().has(orgDefaultPolicyKey(acmeId))).toBe(false);
    expect(await auditFor(acmeId)).toHaveLength(3);

    const again = await call("DELETE", "/api/orgs/acme/default-policy", cookies.admin);
    expect(await again.json()).toEqual({ defaultPolicy: null, changed: false });
    expect(await auditFor(acmeId)).toHaveLength(3);
  });

  it("refuses an invalid policy with the loader's message, storing nothing", async () => {
    const res = await call("PUT", "/api/orgs/acme/default-policy", cookies.admin, {
      content: "evaluators:\n  - type: nope\n",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe("POLICY_INVALID");
    expect(body.error).toContain("Unknown evaluator type 'nope'");
    expect(stored().has(orgDefaultPolicyKey(acmeId))).toBe(false);
    expect(await auditFor(acmeId)).toHaveLength(0);
  });

  it("refuses a missing content and an oversized one", async () => {
    expect((await call("PUT", "/api/orgs/acme/default-policy", cookies.admin, {})).status).toBe(
      400,
    );
    expect(
      (await call("PUT", "/api/orgs/acme/default-policy", cookies.admin, { content: 7 })).status,
    ).toBe(400);
    const big = `${POLICY}#${"x".repeat(64 * 1024)}\n`;
    const res = await call("PUT", "/api/orgs/acme/default-policy", cookies.admin, { content: big });
    expect(res.status).toBe(413);
    expect(stored().has(orgDefaultPolicyKey(acmeId))).toBe(false);
  });

  it("refuses a plain member with a 403 and a non-member with a 404", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const body = method === "PUT" ? { content: POLICY } : undefined;
      const member = await call(method, "/api/orgs/acme/default-policy", cookies.member, body);
      expect(member.status).toBe(403);
      const outsider = await call(method, "/api/orgs/acme/default-policy", cookies.outsider, body);
      expect(outsider.status).toBe(404);
    }
    expect(stored().has(orgDefaultPolicyKey(acmeId))).toBe(false);
    expect(await auditFor(acmeId)).toHaveLength(0);
  });

  it("doesn't let an admin of one org set another org's default", async () => {
    // Acme's admin is only a member of Globex.
    const asMember = await call("PUT", "/api/orgs/globex/default-policy", cookies.admin, {
      content: POLICY,
    });
    expect(asMember.status).toBe(403);
    // Globex's admin is not in Acme at all.
    const asOutsider = await call("PUT", "/api/orgs/acme/default-policy", cookies.globexAdmin, {
      content: POLICY,
    });
    expect(asOutsider.status).toBe(404);
    expect(policyKeys()).toEqual([]);

    // Each admin's own org is theirs.
    await call("PUT", "/api/orgs/globex/default-policy", cookies.globexAdmin, { content: POLICY });
    expect(stored().has(orgDefaultPolicyKey(globexId))).toBe(true);
    expect(stored().has(orgDefaultPolicyKey(acmeId))).toBe(false);
  });

  it("refuses an unauthenticated caller", async () => {
    const res = await call("PUT", "/api/orgs/acme/default-policy", "", { content: POLICY });
    expect(res.status).toBe(401);
  });
});

describe("an agent credential", () => {
  function app(vars: Record<string, string>) {
    const hono = new Hono<{ Bindings: Env }>();
    hono.use("*", async (c, next) => {
      for (const [key, value] of Object.entries(vars)) c.set(key as never, value as never);
      await next();
    });
    hono.route("/api/orgs", orgDefaultPolicyRouter);
    return hono;
  }

  it("is refused before anything is looked up, even when its owner is the admin", async () => {
    const credentials: Array<Record<string, string>> = [
      { agentId: "agt_1", agentOwnerId: "usr_admin" },
      // An OAuth connection bound to an agent carries the user too.
      { agentId: "agt_1", agentOwnerId: "usr_admin", userId: "usr_admin" },
    ];
    for (const vars of credentials) {
      for (const method of ["GET", "PUT", "DELETE"]) {
        const res = await app(vars).fetch(
          new Request(`${ORIGIN}/api/orgs/acme/default-policy`, {
            method,
            headers: { "Content-Type": "application/json" },
            ...(method === "PUT" ? { body: JSON.stringify({ content: POLICY }) } : {}),
          }),
          env,
        );
        expect(res.status).toBe(403);
        expect(((await res.json()) as { code: string }).code).toBe("AGENT_CANNOT_SET_POLICY");
      }
    }
    expect(policyKeys()).toEqual([]);
  });

  it("lets a person's own credential through the same router", async () => {
    const res = await app({ userId: "usr_admin" }).fetch(
      new Request(`${ORIGIN}/api/orgs/acme/default-policy`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: POLICY }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect((await getOrgDefaultPolicy(env.STATE, acmeId, logger)).success).toBe(true);
  });
});

describe("the org settings page", () => {
  it("shows an admin the default policy form, and everyone else a 404", async () => {
    const page = await call("GET", "/orgs/acme/settings", cookies.admin, undefined, "text/html");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Default policy");
    expect(html).toContain("No default policy is set");
    expect(html).toContain('action="/orgs/acme/settings/default-policy"');
    for (const cookie of [cookies.member, cookies.outsider, ""]) {
      const res = await call("GET", "/orgs/acme/settings", cookie, undefined, "text/html");
      expect(res.status).toBe(404);
    }
  });

  it("saves a policy from the form, then removes it, auditing both", async () => {
    const save = await call(
      "POST",
      "/orgs/acme/settings/default-policy",
      cookies.admin,
      new URLSearchParams({ content: POLICY.replaceAll("\n", "\r\n"), action: "save" }),
      "text/html",
    );
    expect(save.status).toBe(303);
    expect(save.headers.get("Location")).toBe("/orgs/acme/settings?policy=set#default-policy");
    const saved = await getOrgDefaultPolicy(env.STATE, acmeId, logger);
    if (!saved.success || saved.data === null) throw new Error("not saved");
    // A browser posts CRLF; it is stored as the YAML the admin typed.
    expect(saved.data.content).toBe(POLICY);

    const page = await call(
      "GET",
      "/orgs/acme/settings?policy=set",
      cookies.admin,
      undefined,
      "text/html",
    );
    const html = await page.text();
    expect(html).toContain("Default policy saved");
    expect(html).toContain("Set by @ari on");
    expect(html).toContain("maxFiles: 9");
    expect(html).toContain("Remove default policy");

    const remove = await call(
      "POST",
      "/orgs/acme/settings/default-policy",
      cookies.admin,
      new URLSearchParams({ action: "remove" }),
      "text/html",
    );
    expect(remove.headers.get("Location")).toBe(
      "/orgs/acme/settings?policy=removed#default-policy",
    );
    expect(stored().has(orgDefaultPolicyKey(acmeId))).toBe(false);
    const entries = await auditFor(acmeId);
    expect(entries.map((entry) => entry.detail.change)).toEqual(["removed", "set"]);
    expect(entries.every((entry) => entry.detail.via === "page")).toBe(true);
  });

  it("shows an invalid policy's reason, keeps what was typed and stores nothing", async () => {
    const res = await call(
      "POST",
      "/orgs/acme/settings/default-policy",
      cookies.admin,
      new URLSearchParams({ content: "evaluators:\n  - type: nope\n", action: "save" }),
      "text/html",
    );
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("Unknown evaluator type");
    expect(html).toContain("type: nope");
    expect(stored().has(orgDefaultPolicyKey(acmeId))).toBe(false);

    const blank = await call(
      "POST",
      "/orgs/acme/settings/default-policy",
      cookies.admin,
      new URLSearchParams({ content: "  ", action: "save" }),
      "text/html",
    );
    expect(blank.status).toBe(400);
    expect(await auditFor(acmeId)).toHaveLength(0);
  });

  it("refuses a plain member's post with a 404 and stores nothing", async () => {
    const res = await call(
      "POST",
      "/orgs/acme/settings/default-policy",
      cookies.member,
      new URLSearchParams({ content: POLICY, action: "save" }),
      "text/html",
    );
    expect(res.status).toBe(404);
    expect(policyKeys()).toEqual([]);
  });

  it("renders the policy as text, never markup", () => {
    const html = renderToString(
      <OrgSettingsPage
        user={{ id: "usr_admin", email: "ari@test", username: "ari" }}
        org={{ slug: "acme", name: "Acme" }}
        defaultPolicy={{
          content: "evaluators:\n  - type: diff\n# </textarea><script>alert(1)</script>\n",
          setAt: "2026-12-22T10:00:00.000Z",
        }}
        notice={{ kind: "error", message: "<img src=x onerror=alert(1)>" }}
      />,
    );
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;/textarea&gt;&lt;script&gt;");
    expect(html).not.toContain("<img src=x");
  });

  it("shows only its own words for a crafted notice in the link", async () => {
    const res = await call(
      "GET",
      "/orgs/acme/settings?policy=<b>hi</b>",
      cookies.admin,
      undefined,
      "text/html",
    );
    const html = await res.text();
    expect(html).not.toContain("<b>hi</b>");
    expect(html).not.toContain("Default policy saved");
  });

  it("says when the stored default can't be read", () => {
    const html = renderToString(
      <OrgSettingsPage
        user={{ id: "usr_admin", email: "ari@test", username: "ari" }}
        org={{ slug: "acme", name: "Acme" }}
        defaultPolicy="unavailable"
      />,
    );
    expect(html).toContain("could not be read just now");
  });
});

describe("the org activity page", () => {
  it("lists the latest default policy changes, with who and what but no text", async () => {
    await call("PUT", "/api/orgs/acme/default-policy", cookies.admin, { content: POLICY });
    await call("DELETE", "/api/orgs/acme/default-policy", cookies.admin);
    const res = await call("GET", "/orgs/acme/activity", cookies.member, undefined, "text/html");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="default-policy-changes"');
    expect(html).toContain("@ari");
    expect(html).toContain("set the default policy");
    expect(html).toContain("removed the default policy");
    expect(html).not.toContain("maxFiles");
    // The settings link is an admin's.
    expect(html).not.toContain("/orgs/acme/settings");

    const admin = await call("GET", "/orgs/acme/activity", cookies.admin, undefined, "text/html");
    expect(await admin.text()).toContain("/orgs/acme/settings");
  });

  it("shows no card for an org whose default never changed, nor another org's changes", async () => {
    await call("PUT", "/api/orgs/globex/default-policy", cookies.globexAdmin, { content: POLICY });
    const res = await call("GET", "/orgs/acme/activity", cookies.admin, undefined, "text/html");
    expect(await res.text()).not.toContain('id="default-policy-changes"');
  });

  it("renders a change by an account that is gone as an unknown user", () => {
    const html = renderToString(
      <OrgActivityPage
        user={{ id: "usr_admin", email: "ari@test", username: "ari" }}
        org={{ slug: "acme", name: "Acme" }}
        isAdmin={false}
        projects={[]}
        types={[]}
        filters={{}}
        events={[]}
        paged={false}
        policyChanges={[{ change: "changed", actorId: "usr_gone", at: "2026-12-22T10:00:00Z" }]}
      />,
    );
    expect(html).toContain("unknown user");
    expect(html).toContain("changed the default policy");
  });
});

describe("stratum_set_org_default_policy", () => {
  function tool(client: Partial<StratumClient>) {
    const found = buildTools(client as StratumClient).find(
      (t) => t.name === "stratum_set_org_default_policy",
    );
    if (!found) throw new Error("tool missing");
    return found;
  }

  it("sets with content and removes with remove: true, through the API", async () => {
    const setOrgDefaultPolicy = vi.fn(async () => ({ changed: true }));
    const removeOrgDefaultPolicy = vi.fn(async () => ({ changed: true }));
    const t = tool({ setOrgDefaultPolicy, removeOrgDefaultPolicy });
    await t.handler({ org: "@acme", content: POLICY });
    expect(setOrgDefaultPolicy).toHaveBeenCalledWith("@acme", POLICY);
    await t.handler({ org: "acme", remove: true });
    expect(removeOrgDefaultPolicy).toHaveBeenCalledWith("acme");
  });

  it("refuses neither or both of content and remove", async () => {
    const setOrgDefaultPolicy = vi.fn();
    const removeOrgDefaultPolicy = vi.fn();
    const t = tool({ setOrgDefaultPolicy, removeOrgDefaultPolicy });
    for (const args of [{ org: "acme" }, { org: "acme", content: POLICY, remove: true }]) {
      const result = await t.handler(args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("exactly one of content or remove");
    }
    expect(setOrgDefaultPolicy).not.toHaveBeenCalled();
    expect(removeOrgDefaultPolicy).not.toHaveBeenCalled();
  });

  it("says it is for org admins and refuses agents", () => {
    const t = tool({});
    expect(t.description).toContain("Org admins only");
    expect(t.description).toContain("AGENT_CANNOT_SET_POLICY");
  });
});
