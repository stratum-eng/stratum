/**
 * SI-393: `review.findings_posted` is emitted once each time Stratum posts a
 * review that carries findings to a change's pull request, with the count and
 * never a finding's text, file or line.
 */
import type { D1Database, KVNamespace } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/github/repo-authorization", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/repo-authorization")>()),
  allowlistAdmits: vi.fn(async () => true),
  ensureCanonicalProject: vi.fn(async () => ({ success: true, data: true })),
}));

vi.mock("../src/github/client", () => ({
  GitHubClient: vi.fn(),
}));

import { formatFinding, type ReviewFinding } from "../src/evaluation/review-findings";
import { GitHubClient } from "../src/github/client";
import { findingsPosted } from "../src/github/inline-review";
import { announceFindingsPosted, reportEvaluationToGitHub } from "../src/github/sync";
import type { Change, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const project: ProjectEntry = {
  id: "proj_1",
  name: "api",
  slug: "api",
  namespace: "@acme",
  ownerId: "user_1",
  ownerType: "user",
  remote: "https://artifacts.example.com/repos/api",
  createdAt: "2026-01-01T00:00:00.000Z",
  sourceUrl: "https://github.com/acme/api",
  sourceProvider: "github",
};

const change: Change = {
  id: "chg_1",
  project: "@acme/api",
  projectId: "proj_1",
  workspace: "feat-x",
  title: "Fix the <!channel> login",
  status: "promoted",
  createdAt: "2026-01-01T01:00:00.000Z",
  githubOwner: "acme",
  githubRepo: "api",
  githubPrNumber: 12,
  githubPrUrl: "https://github.com/acme/api/pull/12",
  githubHeadSha: "headsha123",
  evaluatedSha: "headsha123",
};

const SECRET_TEXT = "FINDING-TEXT-THAT-MUST-STAY-HOME";

function finding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    file: "src/a.ts",
    line: 3,
    severity: "major",
    category: "correctness",
    title: `Null check missing ${SECRET_TEXT}`,
    body: `user can be undefined here ${SECRET_TEXT}`,
    confidence: 0.9,
    ...overrides,
  };
}

/** One file's patch: lines 1-4 of the new side, line 3 added. */
const PATCH_A = ["@@ -1,3 +1,4 @@", " one", " two", "+three", " four"].join("\n");

function evaluationWith(issues: string[]) {
  return {
    score: 0.5,
    passed: false,
    results: [
      { evaluatorType: "secret_scan", score: 1, passed: true, reason: "No secrets" },
      { evaluatorType: "llm", score: 0.5, passed: false, reason: "Reviewed.", issues },
    ],
  };
}

/** A pull request on a fake GitHub: reviews posted become threads read back next time. */
function fakeGitHub(createReviewOk = true) {
  const login = "stratum-dev[bot]";
  const threads: Array<{ id: string; isResolved: boolean; authorLogin: string; body: string }> = [];
  const reviews: Array<{ user: { login: string }; body: string }> = [];
  const client = {
    postComment: vi.fn().mockResolvedValue({ success: true, id: 999 }),
    updateComment: vi.fn().mockResolvedValue({ success: true, id: 999 }),
    setStatus: vi.fn().mockResolvedValue({ success: true }),
    getIssueCommentAuthor: vi.fn(async () => ({ success: true as const, login })),
    listPullRequestFilesPage: vi.fn(async () => ({
      success: true as const,
      items: [{ filename: "src/a.ts", patch: PATCH_A }],
    })),
    listPullRequestReviewsPage: vi.fn(async () => ({ success: true as const, items: reviews })),
    listReviewThreads: vi.fn(async () => ({
      success: true as const,
      threads: threads.map((t) => ({ ...t })),
      truncated: false,
    })),
    createReview: vi.fn(async (review: { body: string; comments: Array<{ body: string }> }) => {
      if (!createReviewOk) return { success: false as const, status: 500, error: "boom" };
      reviews.push({ user: { login }, body: review.body });
      for (const comment of review.comments) {
        threads.push({
          id: `thread_${threads.length + 1}`,
          isResolved: false,
          authorLogin: "stratum-dev",
          body: comment.body,
        });
      }
      return { success: true as const, id: reviews.length };
    }),
    resolveReviewThread: vi.fn(async () => ({ success: true as const })),
  };
  // biome-ignore lint/complexity/useArrowFunction: Vitest 4 calls a class mock with new, which an arrow function can't take
  vi.mocked(GitHubClient).mockImplementation(function () {
    return client as unknown as InstanceType<typeof GitHubClient>;
  });
  return client;
}

async function emitted(db: D1Database) {
  const rows = await db
    .prepare(
      "SELECT type, project, project_id, actor_type, payload FROM events WHERE type = 'review.findings_posted' ORDER BY rowid",
    )
    .all<{
      type: string;
      project: string;
      project_id: string;
      actor_type: string;
      payload: string;
    }>();
  return rows.results;
}

describe("review.findings_posted (SI-393)", () => {
  // No GITHUB_APP_* here, so the app path (the only KV reader) never runs.
  const unusedKv = {} as KVNamespace;
  let db: D1Database;

  beforeEach(() => {
    vi.clearAllMocks();
    ({ db } = makeSqliteD1());
  });

  const report = (issues: string[]) =>
    reportEvaluationToGitHub(
      { DB: db, STATE: unusedKv, GITHUB_TOKEN: "instance-token" },
      change,
      project,
      evaluationWith(issues),
      logger,
    );

  it("is emitted once when a review with findings is posted, with the count and no finding text", async () => {
    const client = fakeGitHub();
    await report([
      formatFinding(finding()),
      formatFinding(finding({ line: 99, title: `Elsewhere ${SECRET_TEXT}` })),
      formatFinding(finding({ severity: "nit", title: `Wording ${SECRET_TEXT}` })),
    ]);

    expect(client.createReview).toHaveBeenCalledTimes(1);
    const rows = await emitted(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: "review.findings_posted",
      project: "@acme/api",
      project_id: "proj_1",
      actor_type: "system",
    });
    expect(JSON.parse(rows[0]?.payload ?? "{}")).toEqual({
      changeId: "chg_1",
      pullRequestNumber: 12,
      // One inline, one in the body (its line is not in the diff), one minor listed.
      count: 3,
      reviewer: "stratum_review",
      title: "Fix the <!channel> login",
    });
    expect(rows[0]?.payload).not.toContain(SECRET_TEXT);
    expect(rows[0]?.payload).not.toContain("src/a.ts");
    expect(rows[0]?.payload).not.toContain("instance-token");
  });

  it("is not emitted again when the same findings are reported again", async () => {
    fakeGitHub();
    const issues = [formatFinding(finding())];
    await report(issues);
    await report(issues);
    expect(await emitted(db)).toHaveLength(1);
  });

  it("is not emitted when the review has no findings", async () => {
    const client = fakeGitHub();
    await report([]);
    expect(client.createReview).not.toHaveBeenCalled();
    expect(await emitted(db)).toHaveLength(0);
  });

  it("is not emitted when GitHub refuses the review", async () => {
    const client = fakeGitHub(false);
    await report([formatFinding(finding())]);
    expect(client.createReview).toHaveBeenCalled();
    expect(await emitted(db)).toHaveLength(0);
  });

  it("is not emitted for a change with no pull request", async () => {
    fakeGitHub();
    await reportEvaluationToGitHub(
      { DB: db, STATE: unusedKv, GITHUB_TOKEN: "instance-token" },
      { ...change, githubPrNumber: undefined },
      project,
      evaluationWith([formatFinding(finding())]),
      logger,
    );
    expect(await emitted(db)).toHaveLength(0);
  });

  it("counts every finding the review carried, and only those", () => {
    expect(
      findingsPosted({ posted: 2, unplaced: 1, listed: 4, skippedDuplicates: 9, resolved: 3 }),
    ).toBe(7);
    expect(
      findingsPosted({ posted: 0, unplaced: 0, listed: 0, skippedDuplicates: 2, resolved: 1 }),
    ).toBe(0);
  });

  it("announces the agent reviewer's findings under its own name, and leaves out a title it lacks", async () => {
    await announceFindingsPosted({ DB: db }, logger, {
      change: { id: "chg_2", project: "@acme/api", projectId: "proj_1" },
      project,
      pullRequestNumber: 7,
      count: 2,
      reviewer: "agent_review",
    });
    await announceFindingsPosted({ DB: db }, logger, {
      change: { id: "chg_3", project: "@acme/api", projectId: "proj_1" },
      project,
      pullRequestNumber: 8,
      count: 0,
      reviewer: "agent_review",
    });
    const rows = await emitted(db);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.payload ?? "{}")).toEqual({
      changeId: "chg_2",
      pullRequestNumber: 7,
      count: 2,
      reviewer: "agent_review",
    });
  });

  it("nudges the events queue when one is bound", async () => {
    const send = vi.fn(async () => undefined);
    await announceFindingsPosted({ DB: db, EVENTS_QUEUE: { send } as never }, logger, {
      change,
      project,
      pullRequestNumber: 12,
      count: 1,
      reviewer: "stratum_review",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls[0])).not.toContain("Fix the");
  });
});
