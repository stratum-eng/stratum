/**
 * What a public project's changes, project record and org show to someone who
 * cannot write to them, through the real application (auth middleware,
 * routers, SQLite with every migration, an in-memory KV).
 *
 * - A change's cost (tokens, dollars, sandbox time), the paid model that
 *   reviewed it and who was emailed about it are for writers.
 * - The project's storage remote (an internal address naming the Cloudflare
 *   account) is for writers; readers clone from `/<ns>/<slug>.git`.
 * - An org's IP allowlist is for its admins, not every member.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { createChange } from "../src/storage/changes";
import { recordCosts } from "../src/storage/costs";
import { recordEvalRuns } from "../src/storage/eval-runs";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import type { Env, ProjectEntry } from "../src/types";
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

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const STORAGE_REMOTE = "https://acct123.artifacts.cloudflare.net/git/stratum-prod/proj_alice.git";
const MODEL = "operator-paid-model";

let env: Env;
let changeId = "";
const cookies = { owner: "", outsider: "", member: "", admin: "" };

beforeAll(async () => {
  const { db } = makeSqliteD1();
  env = { DB: db, STATE: makeFakeKV() } as unknown as Env;

  for (const [id, username] of [
    ["usr_alice", "alice"],
    ["usr_carol", "carol"],
    ["usr_dave", "dave"],
    ["usr_erin", "erin"],
  ]) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }

  const project: ProjectEntry = {
    id: "proj_alice",
    name: "api",
    slug: "api",
    namespace: "@alice",
    ownerId: "usr_alice",
    ownerType: "user",
    remote: STORAGE_REMOTE,
    createdAt: new Date().toISOString(),
    visibility: "public",
  };
  await env.STATE.put(`project:${project.namespace}:${project.slug}`, JSON.stringify(project));

  const change = await createChange(db, logger, {
    project: "@alice/api",
    projectId: project.id,
    workspace: "fix-retries",
    title: "Fix retries",
    createdByUserId: "usr_alice",
  });
  if (!change.success) throw change.error;
  changeId = change.data.id;
  await db
    .prepare(
      `UPDATE changes SET status = 'accepted', evaluated_sha = ?, promotion_waiting_since = ?,
         promotion_waiting_reason = 'github_workflows', promotion_waiting_sha = ?,
         promotion_waiting_user_id = 'usr_alice', promotion_notified_at = ?
       WHERE id = ?`,
    )
    .bind(
      "a".repeat(40),
      new Date().toISOString(),
      "a".repeat(40),
      new Date().toISOString(),
      changeId,
    )
    .run();

  const runs = await recordEvalRuns(db, logger, changeId, [
    {
      evaluatorType: "llm",
      result: {
        score: 1,
        passed: true,
        reason: "No issues found.",
        costs: [{ kind: "llm_tokens", quantity: 7036 }],
        usdMicros: 2100,
        llmModel: MODEL,
      } as never,
    },
  ]);
  if (!runs.success) throw runs.error;
  const costs = await recordCosts(
    db,
    logger,
    { project: "@alice/api", projectId: project.id, changeId },
    [{ kind: "llm_tokens", quantity: 7036 }],
  );
  if (!costs.success) throw costs.error;

  // An org with one plain member and one admin, for the IP allowlist.
  const org = await createOrg(db, logger, "usr_alice", "acme", "acme");
  if (!org.success) throw org.error;
  // `createOrg` records the owner but no membership row; the org route adds it.
  await addOrgMember(db, logger, org.data.id, "usr_alice", "admin");
  await addOrgMember(db, logger, org.data.id, "usr_dave", "member");
  await addOrgMember(db, logger, org.data.id, "usr_erin", "admin");
  await db
    .prepare("UPDATE orgs SET ip_allowlist = ? WHERE id = ?")
    .bind(JSON.stringify(["203.0.113.0/24"]), org.data.id)
    .run();

  for (const [key, userId] of [
    ["owner", "usr_alice"],
    ["outsider", "usr_carol"],
    ["member", "usr_dave"],
    ["admin", "usr_erin"],
  ] as const) {
    const session = await createSession(db, userId, logger);
    if (!session.success) throw session.error;
    cookies[key] = `stratum_session=${session.data.id}`;
  }
});

async function get(path: string, cookie = ""): Promise<Response> {
  // Inside the org's allowlist, so the allowlist middleware lets members in.
  const headers: Record<string, string> = { "CF-Connecting-IP": "203.0.113.7" };
  if (cookie) headers.Cookie = cookie;
  return await app.fetch(new Request(`http://localhost${path}`, { headers }), env, ctx);
}

const readers = [
  ["signed out", () => ""],
  ["an outsider", () => cookies.outsider],
] as const;

describe("A change on a public project", () => {
  for (const [who, cookie] of readers) {
    it(`shows ${who} the verdict without its cost, model or who was emailed`, async () => {
      const res = await get(`/api/changes/${changeId}`, cookie());
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        change: { promotionWaiting?: Record<string, unknown> };
        evalRuns: Array<Record<string, unknown>>;
        costs: unknown[];
      };
      expect(body.evalRuns[0]).toMatchObject({ passed: true, reason: "No issues found." });
      expect(body.evalRuns[0]).not.toHaveProperty("usdMicros");
      expect(body.evalRuns[0]).not.toHaveProperty("llmTokens");
      expect(body.evalRuns[0]).not.toHaveProperty("llmModel");
      expect(body.costs).toEqual([]);
      expect(body.change.promotionWaiting).toMatchObject({ reason: "github_workflows" });
      expect(body.change.promotionWaiting).not.toHaveProperty("userId");
    });

    it(`does not list who was emailed in the changes list for ${who}`, async () => {
      const res = await get("/api/projects/@alice/api/changes", cookie());
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain('usr_alice","notifiedAt');
    });

    it(`does not show ${who} the resource usage card, cost or action buttons`, async () => {
      const res = await get(`/changes/${changeId}`, cookie());
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("No issues found.");
      expect(html).not.toContain("Resource usage");
      expect(html).not.toContain("7,036");
      expect(html).not.toContain("Reject change");
      expect(html).not.toContain("Promote to GitHub");
      expect(html).not.toContain("@alice was emailed");
    });
  }

  it("gives the owner the cost, model, who was emailed and the actions", async () => {
    const body = (await (await get(`/api/changes/${changeId}`, cookies.owner)).json()) as {
      change: { promotionWaiting?: Record<string, unknown> };
      evalRuns: Array<Record<string, unknown>>;
      costs: unknown[];
    };
    expect(body.evalRuns[0]).toMatchObject({ usdMicros: 2100, llmTokens: 7036, llmModel: MODEL });
    expect(body.costs).not.toEqual([]);
    expect(body.change.promotionWaiting).toMatchObject({ userId: "usr_alice" });

    const html = await (await get(`/changes/${changeId}`, cookies.owner)).text();
    expect(html).toContain("Resource usage");
    expect(html).toContain("Reject change");
  });
});

describe("An evaluator that could not run, on a public project", () => {
  const DETAIL =
    "project secret OPENAI_KEY cannot be decrypted because the operator has not configured DEPLOY_SECRET_KEY";

  async function brokenChange(): Promise<string> {
    const created = await createChange(env.DB, logger, {
      project: "@alice/api",
      projectId: "proj_alice",
      workspace: "broken-review",
      createdByUserId: "usr_alice",
    });
    if (!created.success) throw created.error;
    const id = created.data.id;
    await env.DB.prepare(
      "UPDATE changes SET status = 'needs_changes', eval_passed = 0, eval_reason = ? WHERE id = ?",
    )
      .bind(`llm unavailable: ${DETAIL}`, id)
      .run();
    const runs = await recordEvalRuns(env.DB, logger, id, [
      {
        evaluatorType: "llm",
        result: { score: 0, passed: false, reason: `llm unavailable: ${DETAIL}` },
      },
    ]);
    if (!runs.success) throw runs.error;
    return id;
  }

  it("keeps its detail from readers on the API and the page, and gives it to the owner", async () => {
    const id = await brokenChange();
    for (const [, cookie] of readers) {
      const api = await (await get(`/api/changes/${id}`, cookie())).text();
      expect(api).not.toContain("DEPLOY_SECRET_KEY");
      expect(api).toContain("the details are shown to the project's writers.");
      const page = await (await get(`/changes/${id}`, cookie())).text();
      expect(page).not.toContain("DEPLOY_SECRET_KEY");
      expect(page).not.toContain("OPENAI_KEY");
    }
    const owner = await (await get(`/api/changes/${id}`, cookies.owner)).text();
    expect(owner).toContain("DEPLOY_SECRET_KEY");
  });
});

describe("The project record on a public project", () => {
  for (const [who, cookie] of readers) {
    it(`leaves the storage remote out for ${who}`, async () => {
      const res = await get("/api/projects/@alice/api", cookie());
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toContain("artifacts.cloudflare.net");
      expect(JSON.parse(body)).not.toHaveProperty("remote");
    });
  }

  it("gives the owner the storage remote", async () => {
    const body = (await (await get("/api/projects/@alice/api", cookies.owner)).json()) as {
      remote?: string;
    };
    expect(body.remote).toBe(STORAGE_REMOTE);
  });
});

describe("An org's IP allowlist", () => {
  it("is left out for a plain member", async () => {
    const res = await get("/api/orgs/acme", cookies.member);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { org: Record<string, unknown> };
    expect(body.org.slug).toBe("acme");
    expect(body.org).not.toHaveProperty("ipAllowlist");
  });

  it("is shown to an admin and the owner", async () => {
    for (const cookie of [cookies.admin, cookies.owner]) {
      const body = (await (await get("/api/orgs/acme", cookie)).json()) as {
        org: Record<string, unknown>;
      };
      expect(body.org.ipAllowlist).toEqual(["203.0.113.0/24"]);
    }
  });
});
