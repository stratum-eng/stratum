import { Hono } from "hono";
import { jsx } from "hono/jsx";
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/changes", () => ({ getChange: vi.fn() }));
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
import { getChange } from "../src/storage/changes";
import { type EvalRun, listEvalRuns } from "../src/storage/eval-runs";
import {
  countFindingFeedback,
  findingKey,
  isFindingLine,
  listChangeFeedback,
  parseFindingKey,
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
