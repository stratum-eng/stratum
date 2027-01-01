/**
 * This month's AI review count and cost on a project's settings page
 * (SI-220): what is read, how it is shown, and that only people who can write
 * to the project see it.
 */
import { renderToString } from "hono/jsx/dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
  getProjectReviewCosts,
  projectReviewCostView,
  reviewCostMonth,
} from "../src/storage/costs";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { ProjectSettingsPage, type ReviewCostView } from "../src/ui/pages/project-settings";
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

const PROJECT_ID = "prj_review_cost";
const OTHER_PROJECT_ID = "prj_other";
const NOW = new Date("2026-12-15T12:00:00.000Z");

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

function seedChange(raw: Raw, id: string, projectId: string): void {
  raw
    .prepare("INSERT INTO changes (id, project, workspace, project_id) VALUES (?, ?, ?, ?)")
    .run(id, "@ana/api", `ws-${id}`, projectId);
}

let runSeq = 0;
function seedRun(
  raw: Raw,
  changeId: string,
  run: {
    type?: string;
    usdMicros: number | null;
    tokens: number | null;
    ranAt?: string;
    review?: string | null;
    model?: string | null;
  },
): void {
  runSeq += 1;
  raw
    .prepare(
      `INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at,
         usd_micros, llm_tokens, llm_model, review)
       VALUES (?, ?, ?, 1, 1, 'ok', ?, ?, ?, ?, ?)`,
    )
    .run(
      `evl_${runSeq}`,
      changeId,
      run.type ?? "llm",
      run.ranAt ?? "2026-12-10T09:00:00.000Z",
      run.usdMicros,
      run.tokens,
      run.model === undefined ? "gpt-5.6-luna" : run.model,
      run.review === undefined ? '{"scope":"full"}' : run.review,
    );
}

/** Three priced reviews this month, plus every kind of row the figures must leave out. */
function seedMonth(raw: Raw): void {
  seedChange(raw, "chg_a", PROJECT_ID);
  seedChange(raw, "chg_b", PROJECT_ID);
  seedChange(raw, "chg_other", OTHER_PROJECT_ID);
  seedRun(raw, "chg_a", { usdMicros: 20_000, tokens: 9_000 });
  seedRun(raw, "chg_a", { usdMicros: 40_000, tokens: 18_000, ranAt: "2026-12-01 00:00:01" });
  seedRun(raw, "chg_b", { usdMicros: 100_000, tokens: 40_000 });
  // A review on a model with no price, or the project's own key: no dollars.
  seedRun(raw, "chg_b", { usdMicros: null, tokens: 12_000, model: "some-unpriced-model" });
  // A skip that needed no model call: $0 and no tokens. Not a review.
  seedRun(raw, "chg_b", { usdMicros: 0, tokens: null });
  // Reviews still in progress: nothing recorded yet, or tokens with no coverage.
  seedRun(raw, "chg_b", { usdMicros: null, tokens: null, review: null });
  seedRun(raw, "chg_b", { usdMicros: null, tokens: 7_000, review: null });
  // A refusal before any model call: $0, no tokens, no coverage. Not a review.
  seedRun(raw, "chg_b", { usdMicros: 0, tokens: null, review: null });
  // Not AI review, last month, and another project's change.
  seedRun(raw, "chg_a", { type: "secret_scan", usdMicros: 5_000_000, tokens: 1 });
  seedRun(raw, "chg_a", { usdMicros: 900_000, tokens: 1, ranAt: "2026-11-30T23:59:59.000Z" });
  seedRun(raw, "chg_other", { usdMicros: 900_000, tokens: 1 });
}

describe("reading a project's AI review cost", () => {
  it("covers the calendar month so far, in UTC", () => {
    expect(reviewCostMonth(NOW)).toEqual({ start: "2026-12-01", end: "2027-01-01" });
    expect(reviewCostMonth(new Date("2027-01-31T23:59:59.000Z"))).toEqual({
      start: "2027-01-01",
      end: "2027-02-01",
    });
  });

  it("counts this month's priced reviews of the project, with total and median", async () => {
    const { db, raw } = makeSqliteD1();
    seedMonth(raw);
    const result = await getProjectReviewCosts(db, logger, PROJECT_ID, "2026-12-01", "2027-01-01");
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.reviews).toBe(3);
    expect(result.data.totalUsd).toBeCloseTo(0.16, 10);
    expect(result.data.medianUsd).toBeCloseTo(0.04, 10);
    expect(result.data.notPriced).toBe(1);
  });

  it("takes the mean of the middle two for an even count, and counts every row", async () => {
    const { db, raw } = makeSqliteD1();
    seedChange(raw, "chg_a", PROJECT_ID);
    // 60,001 priced reviews: more than any one read used to return.
    const insert = raw.prepare(
      `INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at,
         usd_micros, llm_tokens, llm_model, review)
       VALUES (?, 'chg_a', 'llm', 1, 1, 'ok', '2026-12-05T00:00:00.000Z', ?, 100, 'm', '{}')`,
    );
    raw.exec("BEGIN");
    for (let i = 0; i < 60_001; i += 1) insert.run(`evl_bulk_${i}`, 1_000 + i);
    raw.exec("COMMIT");
    const odd = await getProjectReviewCosts(db, logger, PROJECT_ID, "2026-12-01", "2027-01-01");
    expect(odd.success && odd.data.reviews).toBe(60_001);
    expect(odd.success && odd.data.medianUsd).toBeCloseTo(0.031, 10);

    insert.run("evl_bulk_extra", 1_000_000);
    const even = await getProjectReviewCosts(db, logger, PROJECT_ID, "2026-12-01", "2027-01-01");
    expect(even.success && even.data.reviews).toBe(60_002);
    // Middle two: 31,000 and 31,001 micros.
    expect(even.success && even.data.medianUsd).toBeCloseTo(0.0310005, 10);
  });

  it("has no median when nothing priced ran", async () => {
    const { db, raw } = makeSqliteD1();
    seedChange(raw, "chg_a", PROJECT_ID);
    seedRun(raw, "chg_a", { usdMicros: null, tokens: 3_000 });
    const view = await projectReviewCostView(db, logger, PROJECT_ID, NOW);
    expect(view).toEqual({
      state: "read",
      reviews: 0,
      totalUsd: 0,
      medianUsd: null,
      notPriced: 1,
    });
  });

  it("tells a failed read apart from no reviews", async () => {
    const failing = {
      prepare: () => {
        throw new Error("d1 down");
      },
    } as unknown as D1Database;
    expect(await projectReviewCostView(failing, logger, PROJECT_ID, NOW)).toEqual({
      state: "unavailable",
    });
  });
});

describe("the settings page shows this month's AI review cost", () => {
  const render = (reviewCost: ReviewCostView | undefined) =>
    renderToString(
      <ProjectSettingsPage
        project={{ name: "api", namespace: "@ana", slug: "api", createdAt: "2026-11-01T00:00:00Z" }}
        isOwner={true}
        {...(reviewCost ? { reviewCost } : {})}
        user={{ id: "usr_1", email: "ana@example.com", username: "ana" }}
      />,
    );

  it("shows the count, the total and the median per review", () => {
    const html = render({
      state: "read",
      reviews: 3,
      totalUsd: 0.16,
      medianUsd: 0.04,
      notPriced: 0,
    });
    expect(html).toContain("AI review this month");
    expect(html).toContain("3 reviews, $0.16 in total");
    expect(html).toContain("Median $0.04 per review, this calendar month (UTC).");
    expect(html).not.toContain("not priced");
  });

  it("keeps a fraction of a cent from reading as $0.00", () => {
    const html = render({
      state: "read",
      reviews: 1,
      totalUsd: 0.0042,
      medianUsd: 0.0042,
      notPriced: 0,
    });
    expect(html).toContain("1 review, $0.0042 in total");
    expect(html).toContain("Median $0.0042 per review");
  });

  it("says which reviews are not priced and that they are out of the median", () => {
    const html = render({
      state: "read",
      reviews: 3,
      totalUsd: 0.16,
      medianUsd: 0.04,
      notPriced: 1,
    });
    expect(html).toContain(
      "1 review not priced, run on the project&#39;s own key or on a model with no price. It is left out of the total and the median.",
    );
  });

  it("says so when no review ran, and when only unpriced ones did", () => {
    expect(
      render({ state: "read", reviews: 0, totalUsd: 0, medianUsd: null, notPriced: 0 }),
    ).toContain("No AI reviews this month.");
    const html = render({ state: "read", reviews: 0, totalUsd: 0, medianUsd: null, notPriced: 2 });
    expect(html).toContain("2 reviews not priced");
    expect(html).toContain("They are left out of the total and the median.");
    expect(html).not.toContain("Median");
  });

  it("says what a failed read means, and leaves the row out without figures", () => {
    expect(render({ state: "unavailable" })).toContain(
      "This month&#39;s AI review cost could not be read just now.",
    );
    expect(render(undefined)).not.toContain("AI review this month");
  });
});

describe("who sees the cost", () => {
  const ORIGIN = "https://stratum.test";
  const ctx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  let env: Env;
  const cookies = { writer: "", reader: "" };

  async function session(userId: string): Promise<string> {
    const s = await createSession(env.DB, userId, logger, true, {});
    if (!s.success) throw s.error;
    return `stratum_session=${s.data.id}`;
  }

  async function page(cookie: string): Promise<Response> {
    const headers = new Headers({ Cookie: cookie, Origin: ORIGIN });
    return worker.fetch(new Request(`${ORIGIN}/@ana/api/settings`, { headers }), env, ctx);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(async () => {
    // The page reads "this month" from the clock, and the seeded reviews are in
    // December 2026, so the clock is pinned there.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const sqlite = makeSqliteD1();
    env = { DB: sqlite.db, STATE: makeFakeKV() } as unknown as Env;
    for (const [id, username] of [
      ["usr_writer", "ana"],
      ["usr_reader", "reader"],
    ] as const) {
      await env.DB.prepare(
        "INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)",
      )
        .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
        .run();
    }
    // A public project: anyone signed in can read it, only its owner can write.
    await env.STATE.put(
      "project:@ana:api",
      JSON.stringify({
        id: PROJECT_ID,
        name: "api",
        slug: "api",
        namespace: "@ana",
        ownerId: "usr_writer",
        ownerType: "user",
        visibility: "public",
        remote: "https://acct.artifacts.cloudflare.net/git/x/ana__api.git",
        createdAt: "2026-11-01T00:00:00.000Z",
      }),
    );
    seedMonth(sqlite.raw);
    cookies.writer = await session("usr_writer");
    cookies.reader = await session("usr_reader");
  });

  it("shows a writer this month's figures", async () => {
    const res = await page(cookies.writer);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("AI review this month");
    expect(html).toMatch(/3 reviews, \$0\.\d{2} in total/);
  });

  it("shows a reader without write access no cost", async () => {
    const res = await page(cookies.reader);
    expect(res.status).not.toBe(200);
    const html = await res.text();
    expect(html).not.toContain("AI review this month");
    expect(html).not.toContain("in total");
  });
});
