import { Hono } from "hono";
import { jsx } from "hono/jsx";
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/changes", () => ({ getChange: vi.fn(), getChangesByIds: vi.fn() }));
vi.mock("../src/storage/state", () => ({ getProject: vi.fn() }));
vi.mock("../src/storage/eval-runs", () => ({ listEvalRuns: vi.fn() }));
vi.mock("../src/utils/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/authz")>()),
  canReadProject: vi.fn(),
  canWriteProject: vi.fn(),
}));

import { feedbackLines, reportBody, summarizeReviewCosts } from "../src/billing/review-cost-report";
import type { StratumClient } from "../src/mcp/client";
import { buildTools } from "../src/mcp/tools";
import { reviewsRouter } from "../src/routes/reviews";
import { getChange, getChangesByIds } from "../src/storage/changes";
import { type EvalRun, listEvalRuns } from "../src/storage/eval-runs";
import {
  countFindingFeedback,
  findingKey,
  isFindingLine,
  listChangeFeedback,
  listFindingFeedbackSince,
  parseFindingKey,
  readFeedbackNote,
  recordFindingFeedback,
} from "../src/storage/review-feedback";
import { getProject } from "../src/storage/state";
import type { Change, Env, ProjectEntry } from "../src/types";
import { ChangeDetailPage } from "../src/ui/pages/change-detail";
import { canReadProject, canWriteProject } from "../src/utils/authz";
import { makeFakeKV } from "./helpers/fake-kv";

// Useful and Wrong marks on AI review findings (SI-263).

const FINDING =
  "[major] src/a.ts:12 Null dereference: `user` can be undefined here (correctness, confidence 0.9)";
const NOTE = "Not reviewed (no verdict): src/big.ts";

const run: EvalRun = {
  id: "erun_1",
  changeId: "chg_1",
  evaluatorType: "llm",
  score: 0.6,
  passed: true,
  reason: "One finding",
  issues: [NOTE, FINDING],
  ranAt: "2026-12-14T10:00:00.000Z",
  llmModel: "openai/gpt-5.6-luna",
  review: { scope: "full", findings: [FINDING], verified: true },
};

const change = {
  id: "chg_1",
  project: "proj",
  projectId: "pid_1",
  workspace: "ws",
  status: "open",
  createdAt: "2026-12-14T09:00:00.000Z",
};

let env: Env;

function app(vars: { userId?: string; agentId?: string; agentOwnerId?: string }) {
  const a = new Hono<{ Bindings: Env }>();
  a.use("*", async (c, next) => {
    if (vars.userId !== undefined) c.set("userId", vars.userId);
    if (vars.agentId !== undefined) c.set("agentId", vars.agentId);
    if (vars.agentOwnerId !== undefined) c.set("agentOwnerId", vars.agentOwnerId);
    await next();
  });
  a.route("/api", reviewsRouter);
  return a;
}

function mark(
  key: string,
  body: unknown,
  vars: { userId?: string; agentId?: string; agentOwnerId?: string } = { userId: "usr_1" },
) {
  return app(vars).request(
    `/api/changes/chg_1/review-findings/${key}/feedback`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    env,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  env = { DB: {}, STATE: makeFakeKV() } as unknown as Env;
  vi.mocked(getChange).mockResolvedValue({ success: true, data: change as unknown as Change });
  vi.mocked(getProject).mockResolvedValue({
    success: true,
    data: { id: "pid_1" } as unknown as ProjectEntry,
  });
  vi.mocked(canReadProject).mockResolvedValue(true);
  vi.mocked(canWriteProject).mockResolvedValue(true);
  vi.mocked(listEvalRuns).mockResolvedValue({ success: true, data: [run] });
});

describe("POST /api/changes/:id/review-findings/:key/feedback", () => {
  const key = findingKey("erun_1", 1);

  it("records a writer's vote, and a second vote replaces the first", async () => {
    const first = await mark(key, { verdict: "useful" });
    expect(first.status).toBe(200);
    const body = (await first.json()) as { feedback: { verdict: string; finding: string } };
    expect(body.feedback).toMatchObject({ verdict: "useful", finding: FINDING });

    const second = await mark(key, { verdict: "wrong", note: "  `user` is   checked above  " });
    expect(second.status).toBe(200);
    const votes = await listChangeFeedback(env.STATE, "chg_1");
    expect(votes).toHaveLength(1);
    expect(votes[0]).toMatchObject({
      findingKey: key,
      voter: { type: "user", id: "usr_1" },
      verdict: "wrong",
    });
    const stored = [...(env.STATE as unknown as { store: Map<string, string> }).store.values()];
    expect(JSON.parse(stored[0] as string)).toMatchObject({
      verdict: "wrong",
      note: "`user` is checked above",
    });
  });

  it("refuses a reader, and hides the change from someone who can't read it", async () => {
    vi.mocked(canWriteProject).mockResolvedValue(false);
    expect((await mark(key, { verdict: "wrong" })).status).toBe(403);
    vi.mocked(canReadProject).mockResolvedValue(false);
    expect((await mark(key, { verdict: "wrong" })).status).toBe(404);
    expect(await listChangeFeedback(env.STATE, "chg_1")).toEqual([]);
    expect((await mark(key, { verdict: "wrong" }, {})).status).toBe(401);
  });

  it("records an agent's vote as the agent", async () => {
    const res = await mark(key, { verdict: "wrong" }, { agentId: "agt_1", agentOwnerId: "usr_1" });
    expect(res.status).toBe(200);
    const votes = await listChangeFeedback(env.STATE, "chg_1");
    expect(votes.map((vote) => vote.voter)).toEqual([{ type: "agent", id: "agt_1" }]);
  });

  it("takes only a finding of this change, and a verdict it knows", async () => {
    // A note in the same list is not a finding.
    expect((await mark(findingKey("erun_1", 0), { verdict: "useful" })).status).toBe(404);
    expect((await mark(findingKey("erun_1", 9), { verdict: "useful" })).status).toBe(404);
    expect((await mark(findingKey("erun_other", 1), { verdict: "useful" })).status).toBe(404);
    expect((await mark("not-a-key", { verdict: "useful" })).status).toBe(404);
    expect((await mark(key, { verdict: "maybe" })).status).toBe(400);
    expect((await mark(key, { verdict: "useful", note: "why" })).status).toBe(400);
    // One finding, one key: a leading zero would be a second vote on it.
    expect((await mark("erun_1.01", { verdict: "useful" })).status).toBe(404);
    expect(await listChangeFeedback(env.STATE, "chg_1")).toEqual([]);
  });

  it("takes no mark on another evaluator's lines", async () => {
    vi.mocked(listEvalRuns).mockResolvedValue({
      success: true,
      data: [{ ...run, evaluatorType: "diff" }],
    });
    expect((await mark(key, { verdict: "useful" })).status).toBe(404);
  });

  it("answers 400, not an error, for a JSON body that is null", async () => {
    expect((await mark(key, null)).status).toBe(400);
  });

  it("accepts the page's form post, under the size cap", async () => {
    const post = (body: string) =>
      app({ userId: "usr_1" }).request(
        `/api/changes/chg_1/review-findings/${key}/feedback`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body,
        },
        env,
      );
    const res = await post("verdict=useful");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`/changes/chg_1#finding-${key}`);
    expect((await post(`verdict=wrong&note=${"x".repeat(20_000)}`)).status).toBe(413);
  });
});

describe("storing a vote", () => {
  // SI-265: the note limit holds for any caller, and any voter id is listed back.
  it("keeps a note given to the storage directly to one line of 200 characters", async () => {
    const kv = makeFakeKV();
    const note = Array.from({ length: 10 }, (_, i) => `line ${i} ${"y".repeat(42)}`)
      .join("\n")
      .padEnd(500, "z");
    expect(note.length).toBe(500);
    expect(note).toContain("\n");
    await recordFindingFeedback(kv, {
      changeId: "chg_1",
      findingKey: "erun_1.1",
      voter: { type: "user", id: "usr_1" },
      verdict: "wrong",
      note,
      model: null,
      verify: false,
    });
    const stored = [...kv.store.values()];
    const saved = JSON.parse(stored[0] as string) as { note: string };
    expect(saved.note).not.toMatch(/[\r\n]/);
    expect(saved.note).toHaveLength(200);
    expect(saved.note.endsWith("…")).toBe(true);
  });

  it("stores no note when the note is only whitespace", async () => {
    const kv = makeFakeKV();
    await recordFindingFeedback(kv, {
      changeId: "chg_1",
      findingKey: "erun_1.1",
      voter: { type: "user", id: "usr_1" },
      verdict: "wrong",
      note: " \n\t ",
      model: null,
      verify: false,
    });
    const stored = [...kv.store.values()];
    expect(JSON.parse(stored[0] as string)).not.toHaveProperty("note");
  });

  it("lists a vote whose voter id holds a colon", async () => {
    const kv = makeFakeKV();
    const id = `agt:${crypto.randomUUID()}:x`;
    await recordFindingFeedback(kv, {
      changeId: "chg_1",
      findingKey: "erun_1.1",
      voter: { type: "agent", id },
      verdict: "useful",
      model: null,
      verify: false,
    });
    await recordFindingFeedback(kv, {
      changeId: "chg_1",
      findingKey: "erun_1.1",
      voter: { type: "user", id: "usr_1" },
      verdict: "wrong",
      model: null,
      verify: false,
    });
    const votes = await listChangeFeedback(kv, "chg_1");
    expect(votes).toHaveLength(2);
    expect(votes).toContainEqual(
      expect.objectContaining({
        findingKey: "erun_1.1",
        voter: { type: "agent", id },
        verdict: "useful",
      }),
    );
    expect(votes).toContainEqual(
      expect.objectContaining({ findingKey: "erun_1.1", voter: { type: "user", id: "usr_1" } }),
    );
  });

  it("refuses a vote with an empty finding key or voter id, storing nothing", async () => {
    const kv = makeFakeKV();
    const base = {
      changeId: "chg_1",
      verdict: "wrong" as const,
      model: null,
      verify: false,
    };
    expect(
      await recordFindingFeedback(kv, {
        ...base,
        findingKey: "",
        voter: { type: "user", id: "usr_1" },
      }),
    ).toBeNull();
    expect(
      await recordFindingFeedback(kv, {
        ...base,
        findingKey: "erun_1.1",
        voter: { type: "agent", id: "" },
      }),
    ).toBeNull();
    expect(kv.store.size).toBe(0);
    expect(await listChangeFeedback(kv, "chg_1")).toEqual([]);
  });
});

describe("the finding key", () => {
  it("is the same on two renders of the same review", () => {
    const render = () =>
      renderToString(
        jsx(ChangeDetailPage, {
          change: { ...change, status: "open" },
          evalRuns: [run],
          provenance: null,
          user: null,
          canReview: true,
          findingMarks: {},
        }),
      );
    const actions = (html: string) =>
      [...html.matchAll(/action="(\/api\/changes\/chg_1\/review-findings\/[^"]+)"/g)].map(
        (m) => m[1],
      );
    const first = actions(render());
    expect(first.length).toBeGreaterThan(0);
    expect(new Set(first)).toEqual(
      new Set([`/api/changes/chg_1/review-findings/${findingKey("erun_1", 1)}/feedback`]),
    );
    expect(actions(render())).toEqual(first);
    expect(parseFindingKey(findingKey("erun_1", 1))).toEqual({ runId: "erun_1", index: 1 });
    expect(isFindingLine(NOTE)).toBe(false);
    expect(isFindingLine(FINDING)).toBe(true);
  });

  it("shows no buttons to a reader", () => {
    const html = renderToString(
      jsx(ChangeDetailPage, {
        change: { ...change, status: "open" },
        evalRuns: [run],
        provenance: null,
        user: null,
        canReview: false,
      }),
    );
    expect(html).not.toContain("review-findings");
  });
});

describe("stratum_mark_review_finding", () => {
  it("sends the verdict for the finding", async () => {
    const markReviewFinding = vi.fn(async () => ({ feedback: {} }));
    const client = { markReviewFinding } as unknown as StratumClient;
    const tool = buildTools(client).find((t) => t.name === "stratum_mark_review_finding");
    const result = await tool?.handler({
      change_id: "chg_1",
      finding_key: "erun_1.1",
      verdict: "wrong",
      note: "checked above",
    });
    expect(result?.isError).toBeFalsy();
    expect(markReviewFinding).toHaveBeenCalledWith("chg_1", "erun_1.1", {
      verdict: "wrong",
      note: "checked above",
    });
  });
});

describe("the weekly review cost report", () => {
  it("counts votes in the week per model and verifier setting", async () => {
    const kv = makeFakeKV();
    const at = (day: string) => new Date(`${day}T12:00:00.000Z`);
    const vote = (
      key: string,
      voter: string,
      verdict: "useful" | "wrong",
      model: string | null,
      verify: boolean,
      day: string,
    ) =>
      recordFindingFeedback(kv, {
        changeId: "chg_1",
        findingKey: key,
        voter: { type: "user", id: voter },
        verdict,
        model,
        verify,
        now: at(day),
      });
    await vote("erun_1.1", "usr_1", "useful", "openai/gpt-5.6-luna", true, "2026-12-08");
    await vote("erun_1.2", "usr_1", "wrong", "openai/gpt-5.6-luna", true, "2026-12-09");
    await vote("erun_1.2", "usr_2", "wrong", "openai/gpt-5.6-luna", false, "2026-12-10");
    await vote("erun_2.0", "usr_1", "useful", null, false, "2026-12-14");
    // Outside the week: before it, and on the Monday the report runs.
    await vote("erun_3.0", "usr_1", "wrong", "openai/gpt-5.6-luna", true, "2026-12-07");
    await vote("erun_3.1", "usr_1", "wrong", "openai/gpt-5.6-luna", true, "2026-12-15");

    const counts = await countFindingFeedback(kv, "2026-12-08", "2026-12-15");
    expect(counts.complete).toBe(true);
    expect(counts.rows).toEqual([
      { model: "openai/gpt-5.6-luna", verify: true, useful: 1, wrong: 1 },
      { model: null, verify: false, useful: 1, wrong: 0 },
      { model: "openai/gpt-5.6-luna", verify: false, useful: 0, wrong: 1 },
    ]);

    const body = reportBody(summarizeReviewCosts([]), counts);
    expect(body).toContain("**Findings marked by reviewers:** 2 useful, 2 wrong");
    expect(body).toContain("| `openai/gpt-5.6-luna` | on | 1 | 1 | 50% |");
    expect(body).toContain("| `openai/gpt-5.6-luna` | off | 0 | 1 | 100% |");
    expect(body).toContain("| Not recorded | off | 1 | 0 | 0% |");
    expect(feedbackLines(null)).toContain(
      "- **Findings marked by reviewers:** could not be read this week",
    );
    expect(feedbackLines({ rows: [], complete: true })).toContain(
      "- **Findings marked by reviewers:** none this week",
    );
  });
});

describe("GET /api/projects/:namespace/:slug/review-findings/feedback", () => {
  const project = { id: "pid_1", name: "@acme/app", namespace: "@acme", slug: "app" };
  const vote = (
    changeId: string,
    index: number,
    verdict: "useful" | "wrong",
    day: string,
    voter: { type: "user" | "agent"; id: string } = { type: "user", id: "usr_9" },
    note?: string,
  ) =>
    recordFindingFeedback(env.STATE, {
      changeId,
      findingKey: findingKey("erun_1", index),
      voter,
      verdict,
      ...(note !== undefined ? { note } : {}),
      model: "openai/gpt-5.6-luna",
      verify: false,
      now: new Date(`${day}T12:00:00.000Z`),
    });

  function list(
    query = "",
    vars: { userId?: string; agentId?: string; agentOwnerId?: string } = { userId: "usr_1" },
  ) {
    return app(vars).request(
      `/api/projects/acme/app/review-findings/feedback${query}`,
      { method: "GET" },
      env,
    );
  }

  beforeEach(() => {
    vi.mocked(getProject).mockResolvedValue({
      success: true,
      data: project as unknown as ProjectEntry,
    });
    vi.mocked(getChangesByIds).mockImplementation(async (_db, _logger, ids) => ({
      success: true,
      data: ids.map(
        (id) =>
          ({
            id,
            project: id === "chg_legacy" ? "@acme/app" : "other",
            ...(id === "chg_1" ? { projectId: "pid_1" } : {}),
            ...(id === "chg_other" ? { projectId: "pid_2" } : {}),
          }) as unknown as Change,
      ),
    }));
  });

  it("lists the project's marks since a day, oldest first, with notes and no voter ids", async () => {
    await vote("chg_1", 1, "wrong", "2026-12-15", { type: "user", id: "usr_9" }, "checked above");
    await vote("chg_1", 2, "useful", "2026-12-10", { type: "agent", id: "agt_1" });
    await vote("chg_1", 3, "useful", "2026-11-01");
    await vote("chg_legacy", 1, "useful", "2026-12-12");
    await vote("chg_other", 1, "wrong", "2026-12-14", undefined, "another project");

    const res = await list("?since=2026-12-01");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      project: string;
      projectId: string;
      since: string;
      marks: Array<Record<string, unknown>>;
      hasMore: boolean;
      complete: boolean;
    };
    expect(body).toMatchObject({
      project: "@acme/app",
      projectId: "pid_1",
      since: "2026-12-01",
      hasMore: false,
      complete: true,
    });
    expect(body.marks).toEqual([
      {
        changeId: "chg_1",
        findingKey: "erun_1.2",
        verdict: "useful",
        at: "2026-12-10T12:00:00.000Z",
        voterType: "agent",
      },
      {
        changeId: "chg_legacy",
        findingKey: "erun_1.1",
        verdict: "useful",
        at: "2026-12-12T12:00:00.000Z",
        voterType: "user",
      },
      {
        changeId: "chg_1",
        findingKey: "erun_1.1",
        verdict: "wrong",
        at: "2026-12-15T12:00:00.000Z",
        voterType: "user",
        note: "checked above",
      },
    ]);
    expect(JSON.stringify(body)).not.toContain("usr_9");
    expect(JSON.stringify(body)).not.toContain("agt_1");
    expect(vi.mocked(getProject).mock.calls[0]?.[1]).toBe("@acme/app");
  });

  it("lists every mark with no since, and pages by limit", async () => {
    await vote("chg_1", 1, "useful", "2026-11-01");
    await vote("chg_1", 2, "useful", "2026-12-01");
    const all = (await (await list()).json()) as { marks: unknown[]; since: null };
    expect(all.marks).toHaveLength(2);
    expect(all.since).toBeNull();
    const one = (await (await list("?limit=1")).json()) as {
      marks: Array<{ findingKey: string }>;
      hasMore: boolean;
    };
    expect(one.marks.map((m) => m.findingKey)).toEqual(["erun_1.1"]);
    expect(one.hasMore).toBe(true);
  });

  it("refuses a bad since or limit", async () => {
    for (const query of [
      "?since=2026-13-01",
      "?since=yesterday",
      "?limit=0",
      "?limit=201",
      "?limit=x",
    ]) {
      expect((await list(query)).status).toBe(400);
    }
  });

  it("needs a signed-in writer of the project", async () => {
    expect((await list("", {})).status).toBe(401);
    vi.mocked(canWriteProject).mockResolvedValue(false);
    expect((await list()).status).toBe(403);
    vi.mocked(canReadProject).mockResolvedValue(false);
    expect((await list()).status).toBe(404);
    vi.mocked(getProject).mockResolvedValue({
      success: false,
      error: { code: "NOT_FOUND", message: "no" },
    } as never);
    expect((await list()).status).toBe(404);
  });

  it("answers 500 when the project or the changes can't be read", async () => {
    await vote("chg_1", 1, "useful", "2026-12-01");
    vi.mocked(getChangesByIds).mockResolvedValue({
      success: false,
      error: { code: "DATABASE_ERROR", message: "down" },
    } as never);
    expect((await list()).status).toBe(500);
    vi.mocked(getProject).mockResolvedValue({
      success: false,
      error: { code: "DATABASE_ERROR", message: "down" },
    } as never);
    expect((await list()).status).toBe(500);
  });

  it("lets an agent of a writer list", async () => {
    await vote("chg_1", 1, "useful", "2026-12-01");
    const res = await list("", { agentId: "agt_1", agentOwnerId: "usr_1" });
    expect(res.status).toBe(200);
  });

  type Page = {
    marks: Array<{ changeId: string; findingKey: string; voterType: string; at: string }>;
    hasMore: boolean;
    nextCursor: string | null;
  };
  const cursorOf = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

  it("pages with a cursor that continues exactly after the last mark, through marks cast at the same time", async () => {
    // All on one day at the same second, so only the change and finding order them.
    await vote("chg_1", 1, "useful", "2026-12-10");
    await vote("chg_1", 2, "wrong", "2026-12-10", undefined, "fine as it is");
    // Two people on one finding at the same moment: one place in the order.
    await vote("chg_1", 3, "useful", "2026-12-10", { type: "user", id: "usr_8" });
    await vote("chg_1", 3, "useful", "2026-12-10", { type: "agent", id: "agt_2" });
    await vote("chg_1", 4, "useful", "2026-12-10");
    await vote("chg_legacy", 1, "wrong", "2026-12-10");
    await vote("chg_other", 1, "wrong", "2026-12-10");
    await vote("chg_1", 5, "useful", "2026-12-11");

    const all = (await (await list()).json()) as Page;
    expect(all.hasMore).toBe(false);
    expect(all.nextCursor).toBeNull();
    expect(all.marks).toHaveLength(7);

    const first = (await (await list("?limit=2")).json()) as Page;
    expect(first.marks.map((m) => m.findingKey)).toEqual(["erun_1.1", "erun_1.2"]);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(first.nextCursor as string, "base64url").toString())).toEqual({
      at: "2026-12-10T12:00:00.000Z",
      changeId: "chg_1",
      findingKey: "erun_1.2",
    });

    // limit=1 lands inside the two votes on erun_1.3: the page takes both.
    const second = (await (await list(`?limit=1&after=${first.nextCursor}`)).json()) as Page;
    expect(second.marks.map((m) => `${m.findingKey} ${m.voterType}`).sort()).toEqual([
      "erun_1.3 agent",
      "erun_1.3 user",
    ]);
    expect(second.hasMore).toBe(true);

    // Walking every page one mark at a time gives the unpaged listing, once each.
    const walked: Page["marks"] = [];
    let after: string | null = null;
    for (let n = 0; n < 20; n++) {
      const page = (await (
        await list(`?limit=1${after !== null ? `&after=${after}` : ""}`)
      ).json()) as Page;
      walked.push(...page.marks);
      after = page.nextCursor;
      if (!page.hasMore) break;
      expect(after).not.toBeNull();
    }
    expect(after).toBeNull();
    expect(walked).toEqual(all.marks);
    expect(walked.map((m) => m.changeId)).not.toContain("chg_other");
    expect(JSON.stringify(walked)).not.toContain("usr_8");
  });

  it("keeps since and the project's own marks when paging", async () => {
    await vote("chg_1", 1, "useful", "2026-11-20");
    await vote("chg_other", 1, "wrong", "2026-12-05");
    await vote("chg_1", 2, "useful", "2026-12-06");
    // A cursor from before everything still lists only this project's marks since the day.
    const early = cursorOf({
      at: "2026-01-01T00:00:00.000Z",
      changeId: "chg_0",
      findingKey: "x.0",
    });
    const page = (await (await list(`?since=2026-12-01&after=${early}`)).json()) as Page;
    expect(page.marks.map((m) => [m.changeId, m.findingKey])).toEqual([["chg_1", "erun_1.2"]]);
  });

  it("refuses an after that is not a cursor it returned", async () => {
    const good = { at: "2026-12-10T12:00:00.000Z", changeId: "chg_1", findingKey: "erun_1.1" };
    for (const after of [
      "",
      "not%20base64",
      "!!!!",
      "a".repeat(1025),
      Buffer.from("not json").toString("base64url"),
      Buffer.from([0xff, 0xfe, 0x7b]).toString("base64url"),
      cursorOf(null),
      cursorOf([1, 2, 3]),
      cursorOf({ at: good.at, changeId: good.changeId }),
      cursorOf({ ...good, extra: 1 }),
      cursorOf({ ...good, at: 5 }),
      cursorOf({ ...good, at: "yesterday" }),
      cursorOf({ ...good, changeId: "../chg_1" }),
      cursorOf({ ...good, findingKey: "erun_1.01" }),
    ]) {
      const res = await list(`?after=${after}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error?: string }).error).toBe(
        "after must be a cursor this route returned",
      );
    }
    expect((await list(`?after=${cursorOf(good)}`)).status).toBe(200);
  });

  it("checks access before it reads a cursor", async () => {
    const bad = "!!!!";
    expect((await list(`?after=${bad}`, {})).status).toBe(401);
    vi.mocked(canWriteProject).mockResolvedValue(false);
    expect((await list(`?after=${bad}`)).status).toBe(403);
  });
});

describe("listing votes across changes", () => {
  it("skips keys that are not votes, and reads a note back", async () => {
    const kv = makeFakeKV();
    await recordFindingFeedback(kv, {
      changeId: "chg_1",
      findingKey: "erun_1.0",
      voter: { type: "user", id: "usr_1" },
      verdict: "wrong",
      note: "  not   a bug ",
      model: null,
      verify: false,
      now: new Date("2026-12-10T00:00:00.000Z"),
    });
    await kv.put("review-feedback:nochange", "{}", { metadata: { v: "useful", at: "2026-12-10" } });
    await kv.put("review-feedback:chg_2:erun_1.0:robot:x", "{}", {
      metadata: { v: "useful", at: "2026-12-10" },
    });
    await kv.put("review-feedback:chg_3:erun_1.0:user:u", "{}");
    const { votes, complete } = await listFindingFeedbackSince(kv, "2026-12-01");
    expect(complete).toBe(true);
    expect(votes).toEqual([
      {
        changeId: "chg_1",
        findingKey: "erun_1.0",
        voter: { type: "user", id: "usr_1" },
        verdict: "wrong",
        at: "2026-12-10T00:00:00.000Z",
      },
    ]);
    expect(await readFeedbackNote(kv, votes[0] as (typeof votes)[number])).toBe("not a bug");
    expect(
      await readFeedbackNote(kv, {
        changeId: "chg_9",
        findingKey: "erun_1.0",
        voter: { type: "user", id: "usr_1" },
      }),
    ).toBeUndefined();
    await kv.put("review-feedback:chg_4:erun_1.0:user:u", "not json");
    expect(
      await readFeedbackNote(kv, {
        changeId: "chg_4",
        findingKey: "erun_1.0",
        voter: { type: "user", id: "u" },
      }),
    ).toBeUndefined();
    await kv.put("review-feedback:chg_5:erun_1.0:user:u", JSON.stringify({ verdict: "useful" }));
    expect(
      await readFeedbackNote(kv, {
        changeId: "chg_5",
        findingKey: "erun_1.0",
        voter: { type: "user", id: "u" },
      }),
    ).toBeUndefined();
  });
});

describe("a mark's note read after listing (SI-386)", () => {
  it("is left out when the vote was cast again since it was listed", async () => {
    const kv = makeFakeKV() as unknown as KVNamespace;
    const voter = { type: "user" as const, id: "usr_1" };
    const listed = await recordFindingFeedback(kv, {
      changeId: "chg_1",
      findingKey: "erun_1.0",
      voter,
      verdict: "wrong",
      note: "not a bug",
      model: null,
      verify: false,
      now: new Date("2026-12-10T00:00:00.000Z"),
    });
    if (listed === null) throw new Error("expected a vote");
    const asListed = { changeId: "chg_1", ...listed };
    expect(await readFeedbackNote(kv, asListed)).toBe("not a bug");

    await recordFindingFeedback(kv, {
      changeId: "chg_1",
      findingKey: "erun_1.0",
      voter,
      verdict: "useful",
      note: "on second thought",
      model: null,
      verify: false,
      now: new Date("2026-12-11T00:00:00.000Z"),
    });
    expect(await readFeedbackNote(kv, asListed)).toBeUndefined();
    expect(await readFeedbackNote(kv, { ...asListed, verdict: "useful" })).toBeUndefined();
  });
});
