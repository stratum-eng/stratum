/**
 * The org usage page and API (SI-258): an org's AI review count, total and
 * median this month, and one line per project, for org admins only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { getOrgReviewCosts, getProjectReviewCosts } from "../src/storage/costs";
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

// The pages read "this month", so the runs are dated now.
const thisMonth = (day: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day, 9)).toISOString();
};
const start = thisMonth(1).slice(0, 10);
const end = (() => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
    .toISOString()
    .slice(0, 10);
})();

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let orgId: string;
const cookies = { admin: "", member: "", outsider: "" };

async function session(userId: string): Promise<string> {
  const s = await createSession(env.DB, userId, logger, true, {});
  if (!s.success) throw s.error;
  return `stratum_session=${s.data.id}`;
}

async function get(path: string, cookie = "", accept = "text/html"): Promise<Response> {
  const headers = new Headers({ Accept: accept });
  if (cookie) headers.set("Cookie", cookie);
  return worker.fetch(new Request(`${ORIGIN}${path}`, { headers }), env, ctx);
}

let runSeq = 0;
function seedRun(changeId: string, usdMicros: number | null, tokens: number | null): void {
  runSeq += 1;
  raw
    .prepare(
      `INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at,
         usd_micros, llm_tokens, llm_model, review)
       VALUES (?, ?, 'llm', 1, 1, 'ok', ?, ?, ?, 'some-model', '{"scope":"full"}')`,
    )
    .run(`evl_${runSeq}`, changeId, thisMonth(2), usdMicros, tokens);
}

async function addProject(id: string, slug: string, ownerId: string, ownerType = "org") {
  const namespace = ownerType === "org" ? "@acme" : "@otto";
  await env.STATE.put(
    `project:${namespace}:${slug}`,
    JSON.stringify({
      id,
      name: slug,
      slug,
      namespace,
      ownerId,
      ownerType,
      visibility: "private",
      remote: `https://acct.artifacts.cloudflare.net/git/x/${slug}.git`,
      createdAt: "2026-11-01T00:00:00.000Z",
    }),
  );
  raw
    .prepare("INSERT INTO changes (id, project, workspace, project_id) VALUES (?, ?, ?, ?)")
    .run(`chg_${id}`, `${namespace}/${slug}`, `ws-${id}`, id);
}

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = { DB: sqlite.db, STATE: makeFakeKV() } as unknown as Env;
  for (const [id, username] of [
    ["usr_admin", "ari"],
    ["usr_member", "mo"],
    ["usr_outsider", "otto"],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const org = await createOrg(env.DB, logger, "usr_admin", "Acme", "acme");
  if (!org.success) throw org.error;
  orgId = org.data.id;
  await addOrgMember(env.DB, logger, orgId, "usr_admin", "admin");
  await addOrgMember(env.DB, logger, orgId, "usr_member", "member");

  // api: two priced reviews ($0.02, $0.10). web: one ($0.30) and one on an
  // unpriced model. docs: none. Another account's project is left out.
  await addProject("prj_api", "api", orgId);
  await addProject("prj_web", "web", orgId);
  await addProject("prj_docs", "docs", orgId);
  await addProject("prj_otto", "side", "usr_outsider", "user");
  seedRun("chg_prj_api", 20_000, 9_000);
  seedRun("chg_prj_api", 100_000, 30_000);
  seedRun("chg_prj_web", 300_000, 90_000);
  seedRun("chg_prj_web", null, 12_000);
  seedRun("chg_prj_otto", 5_000_000, 1);

  cookies.admin = await session("usr_admin");
  cookies.member = await session("usr_member");
  cookies.outsider = await session("usr_outsider");
});

describe("the org's figures", () => {
  it("adds up to the sum of its projects, sorted by total", async () => {
    const ids = ["prj_api", "prj_web", "prj_docs"];
    const result = await getOrgReviewCosts(env.DB, logger, ids, start, end);
    if (!result.success) throw result.error;
    const { org, projects } = result.data;
    expect(projects.map((p) => p.projectId)).toEqual(["prj_web", "prj_api", "prj_docs"]);

    let reviews = 0;
    let totalUsd = 0;
    let notPriced = 0;
    for (const id of ids) {
      const one = await getProjectReviewCosts(env.DB, logger, id, start, end);
      if (!one.success) throw one.error;
      expect(projects.find((p) => p.projectId === id)).toMatchObject(one.data);
      reviews += one.data.reviews;
      totalUsd += one.data.totalUsd;
      notPriced += one.data.notPriced;
    }
    expect(org.reviews).toBe(reviews);
    expect(org.totalUsd).toBeCloseTo(totalUsd, 10);
    expect(org.notPriced).toBe(notPriced);
    expect(org).toEqual({ reviews: 3, totalUsd: 0.42, medianUsd: 0.1, notPriced: 1 });
  });

  it("keeps an unpriced review out of the median", async () => {
    const result = await getOrgReviewCosts(env.DB, logger, ["prj_web"], start, end);
    if (!result.success) throw result.error;
    expect(result.data.org).toEqual({ reviews: 1, totalUsd: 0.3, medianUsd: 0.3, notPriced: 1 });
  });
});

describe("the org usage page", () => {
  it("shows an org admin the month's figures and each project", async () => {
    const res = await get("/orgs/acme/usage", cookies.admin);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("AI review usage of Acme");
    expect(html).toContain("3 reviews, $0.42 in");
    expect(html).toContain("Median $0.10 per review");
    expect(html).toContain("1 review not priced");
    // web ($0.30) before api ($0.12) before docs ($0.00); not the outsider's project.
    const web = html.indexOf(">web<");
    const api = html.indexOf(">api<");
    const docs = html.indexOf(">docs<");
    expect(web).toBeGreaterThan(-1);
    expect(web).toBeLessThan(api);
    expect(api).toBeLessThan(docs);
    expect(html).not.toContain(">side<");
  });

  it("is a 404 for a member who is not an admin, an outsider and nobody signed in", async () => {
    for (const cookie of [cookies.member, cookies.outsider, ""]) {
      const res = await get("/orgs/acme/usage", cookie);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("in total");
    }
  });

  it("is linked from Settings beside Members and Invites", async () => {
    const res = await get("/settings", cookies.admin);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('href="/orgs/acme/usage"');
  });
});

describe("GET /api/orgs/:slug/usage", () => {
  it("answers an org admin with the same numbers", async () => {
    const res = await get("/api/orgs/acme/usage", cookies.admin, "application/json");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      org: unknown;
      projects: Array<{ project: string; totalUsd: number }>;
    };
    expect(body.org).toEqual({ reviews: 3, totalUsd: 0.42, medianUsd: 0.1, notPriced: 1 });
    expect(body.projects.map((p) => p.project)).toEqual(["@acme/web", "@acme/api", "@acme/docs"]);
  });

  it("is a 404 for a member who is not an admin and for an outsider", async () => {
    for (const cookie of [cookies.member, cookies.outsider]) {
      const res = await get("/api/orgs/acme/usage", cookie, "application/json");
      expect(res.status).toBe(404);
    }
  });
});
