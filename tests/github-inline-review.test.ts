import type { D1Database, KVNamespace } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ReviewFinding, formatFinding } from "../src/evaluation/review-findings";
import type { ReviewThreadSummary } from "../src/github/client";
import {
  AGENT_REVIEW_VOICE,
  type InlineReviewClient,
  MAX_INLINE_COMMENTS,
  anchorLine,
  commentableLines,
  findingFingerprint,
  inertText,
  inlineCommentBody,
  markedFingerprints,
  parseFindingLine,
  postInlineReview,
  reviewWasComplete,
} from "../src/github/inline-review";
import type { EvaluationReport } from "../src/github/sync";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

beforeEach(() => {
  vi.clearAllMocks();
});

function finding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    file: "src/a.ts",
    line: 3,
    severity: "major",
    category: "correctness",
    title: "Null check missing",
    body: "user can be undefined here",
    confidence: 0.9,
    ...overrides,
  };
}

/** One file's patch: lines 1-4 of the new side, line 3 added. */
const PATCH_A = ["@@ -1,3 +1,4 @@", " one", " two", "+three", " four"].join("\n");

function report(
  issues: string[],
  run: Partial<{ passed: boolean; reason: string }> = {},
): EvaluationReport {
  return {
    score: 0.5,
    passed: false,
    results: [
      { evaluatorType: "secret_scan", score: 1, passed: true, reason: "No secrets" },
      {
        evaluatorType: "llm",
        score: 0.5,
        passed: run.passed ?? issues.length === 0,
        reason: run.reason ?? "Reviewed the change.",
        ...(issues.length > 0 ? { issues } : {}),
      },
    ],
  };
}

/**
 * A pull request on a fake GitHub: reviews posted through `createReview`
 * become threads and review bodies that the next run reads back.
 */
function fakeGitHub(
  opts: {
    files?: Array<{ filename: string; patch?: string }>;
    login?: string;
    threads?: ReviewThreadSummary[];
    reviews?: Array<{ user: { login: string }; body: string }>;
  } = {},
) {
  const login = opts.login ?? "stratum-dev[bot]";
  const threads: ReviewThreadSummary[] = [...(opts.threads ?? [])];
  const reviews = [...(opts.reviews ?? [])];
  let nextThread = 1;
  const client = {
    getIssueCommentAuthor: vi.fn(async () => ({ success: true as const, login })),
    listPullRequestFilesPage: vi.fn(async () => ({
      success: true as const,
      items: opts.files ?? [{ filename: "src/a.ts", patch: PATCH_A }],
    })),
    listPullRequestReviewsPage: vi.fn(async () => ({ success: true as const, items: reviews })),
    listReviewThreads: vi.fn(async () => ({
      success: true as const,
      threads: threads.map((t) => ({ ...t })),
      truncated: false,
    })),
    createReview: vi.fn(
      async (review: {
        body: string;
        comments: Array<{ path: string; line: number; body: string }>;
      }) => {
        reviews.push({ user: { login }, body: review.body });
        for (const comment of review.comments) {
          threads.push({
            id: `thread_${nextThread++}`,
            isResolved: false,
            // GraphQL names an app without "[bot]".
            authorLogin: login.replace(/\[bot\]$/, ""),
            body: comment.body,
          });
        }
        return { success: true as const, id: reviews.length };
      },
    ),
    resolveReviewThread: vi.fn(async (id: string) => {
      const thread = threads.find((t) => t.id === id);
      if (thread) thread.isResolved = true;
      return { success: true as const };
    }),
  };
  return { client, threads, reviews };
}

function run(client: InlineReviewClient, evaluation: EvaluationReport) {
  return postInlineReview(
    {
      client,
      owner: "acme",
      repo: "api",
      pullNumber: 12,
      commitSha: "headsha1234567",
      evaluation,
      summaryCommentId: 999,
    },
    logger,
  );
}

describe("parseFindingLine", () => {
  it("reads back what formatFinding writes", () => {
    const parsed = parseFindingLine(formatFinding(finding({ line: 10, endLine: 14 })));
    expect(parsed).toEqual({
      severity: "major",
      path: "src/a.ts",
      line: 10,
      endLine: 14,
      title: "Null check missing",
      body: "user can be undefined here",
      category: "correctness",
      confidence: 0.9,
    });
  });

  it("reads a finding with no body", () => {
    const parsed = parseFindingLine(formatFinding(finding({ body: "" })));
    expect(parsed?.title).toBe("Null check missing");
    expect(parsed?.body).toBe("");
  });

  it("reads a finding that names no line, which is never placed on one", () => {
    const { line: _line, ...noLine } = finding();
    const parsed = parseFindingLine(formatFinding(noLine));
    expect(parsed).toMatchObject({ path: "src/a.ts", title: "Null check missing" });
    expect(parsed?.line).toBeUndefined();
    expect(anchorLine(parsed as NonNullable<typeof parsed>, new Set([1, 2, 3]))).toBe(null);
  });

  it("skips a finding with no file to place it in", () => {
    expect(parseFindingLine(formatFinding(finding({ file: "(unknown file)" })))).toBe(null);
  });

  it("is not fooled by lines that are not findings", () => {
    expect(parseFindingLine("Diff truncated for review: evaluated first 100 of 200 chars")).toBe(
      null,
    );
    expect(parseFindingLine("the code has [major] src/a.ts:3 x (y, confidence 1)")).toBe(null);
    expect(parseFindingLine("[major] src/a.ts:0 Zero line (c, confidence 1)")).toBe(null);
  });
});

describe("commentableLines and anchorLine", () => {
  it("lists the new side's added and context lines, never removed ones", () => {
    const patch = [
      "@@ -10,3 +20,3 @@",
      " a",
      "-gone",
      "+new",
      " b",
      "\\ No newline at end of file",
    ].join("\n");
    expect([...commentableLines(patch)]).toEqual([20, 21, 22]);
  });

  it("follows several hunks", () => {
    const patch = ["@@ -1 +1 @@", "+x", "@@ -9,0 +40,2 @@", "+y", "+z"].join("\n");
    expect([...commentableLines(patch)]).toEqual([1, 40, 41]);
  });

  it("anchors to the first shown line of a finding's range", () => {
    const lines = new Set([5, 6]);
    expect(anchorLine({ ...parsed(), line: 3, endLine: 6 }, lines)).toBe(5);
    expect(anchorLine({ ...parsed(), line: 3 }, lines)).toBe(null);
    expect(anchorLine({ ...parsed(), line: 5 }, undefined)).toBe(null);
  });
});

function parsed() {
  const value = parseFindingLine(formatFinding(finding()));
  if (!value) throw new Error("fixture did not parse");
  return value;
}

describe("findingFingerprint", () => {
  it("survives a reworded title and a moved line", async () => {
    const a = await findingFingerprint({ path: "src/a.ts", title: "Missing null check" });
    const b = await findingFingerprint({ path: "src/a.ts", title: "Null check missing!" });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it("differs by file and by what the finding says", async () => {
    const a = await findingFingerprint({ path: "src/a.ts", title: "Missing null check" });
    expect(await findingFingerprint({ path: "src/b.ts", title: "Missing null check" })).not.toBe(a);
    expect(await findingFingerprint({ path: "src/a.ts", title: "Race on promote" })).not.toBe(a);
  });
});

describe("inertText", () => {
  it("cannot open a suggestion block, close markup or notify anyone", () => {
    const text = inertText("```suggestion\nrm -rf /\n``` <details> @octocat ~~~");
    expect(text).not.toContain("```");
    expect(text).not.toContain("~~~");
    expect(text).not.toContain("\n");
    expect(text).not.toContain("<details>");
    expect(text).not.toMatch(/@octocat/);
  });

  it("keeps a comment body free of committable suggestions", () => {
    const body = inlineCommentBody(
      { ...parsed(), body: "```suggestion\nfixed()\n```" },
      "0123456789abcdef",
    );
    expect(body).not.toContain("```");
    expect(markedFingerprints(body)).toEqual(["0123456789abcdef"]);
  });
});

describe("reviewWasComplete", () => {
  it("counts a pass or a verdict with findings, never a failure without them", () => {
    expect(reviewWasComplete([{ passed: true, reason: "ok" }], [0])).toBe(true);
    expect(reviewWasComplete([{ passed: false, reason: "bugs" }], [2])).toBe(true);
    expect(reviewWasComplete([{ passed: false, reason: "LLM evaluator failed closed" }], [0])).toBe(
      false,
    );
    expect(
      reviewWasComplete([{ passed: false, reason: "Partial review, a person must review" }], [1]),
    ).toBe(false);
    expect(reviewWasComplete([], [])).toBe(false);
    expect(
      reviewWasComplete(
        [
          {
            passed: true,
            reason: "ok",
            issues: ["Diff truncated for review: evaluated first 48000 of 60412 chars"],
          },
        ],
        [0],
      ),
    ).toBe(false);
  });
});

describe("postInlineReview", () => {
  it("posts one commenting review: anchored findings inline, the rest in its body", async () => {
    const { client } = fakeGitHub();
    const outcome = await run(
      client,
      report([
        formatFinding(finding({ line: 3 })),
        formatFinding(finding({ file: "src/other.ts", line: 8, title: "Leaks a handle" })),
        formatFinding({ ...finding({ title: "No line given" }), line: undefined }),
        "Diff truncated for review: evaluated first 100 of 200 chars",
      ]),
    );

    expect(outcome).toMatchObject({ posted: 1, unplaced: 2, resolved: 0 });
    expect(client.createReview).toHaveBeenCalledTimes(1);
    const review = client.createReview.mock.calls[0]?.[0];
    expect(review).toMatchObject({
      owner: "acme",
      repo: "api",
      pull_number: 12,
      commit_id: "headsha1234567",
      event: "COMMENT",
    });
    expect(review?.comments).toEqual([
      expect.objectContaining({ path: "src/a.ts", line: 3, side: "RIGHT" }),
    ]);
    expect(review?.body).toContain("src/other.ts:8");
    expect(review?.body).toContain("Leaks a handle");
    expect(review?.body).toContain("headsha123");
    expect(review?.body).toContain("No line given");
    expect(markedFingerprints(review?.body ?? "")).toHaveLength(2);
  });

  it("acceptance: two seeded bugs, then a fix resolves one thread and leaves the other", async () => {
    const files = [
      { filename: "src/a.ts", patch: PATCH_A },
      { filename: "src/b.ts", patch: "@@ -0,0 +1,2 @@\n+x\n+y" },
    ];
    const { client, threads } = fakeGitHub({ files });
    const bugA = formatFinding(finding({ line: 3, title: "Null check missing" }));
    const bugB = formatFinding(finding({ file: "src/b.ts", line: 2, title: "Race on promote" }));

    const first = await run(client, report([bugA, bugB]));
    expect(first).toMatchObject({ posted: 2, unplaced: 0 });
    expect(threads).toHaveLength(2);

    // The same review again: nothing new is posted.
    const again = await run(client, report([bugA, bugB]));
    expect(again).toMatchObject({ posted: 0, unplaced: 0, skippedDuplicates: 2, resolved: 0 });
    expect(client.createReview).toHaveBeenCalledTimes(1);

    // Bug A fixed, bug B reworded and moved: A's thread resolves, B's stays.
    const moved = formatFinding(
      finding({ file: "src/b.ts", line: 1, title: "Promote race", body: "different words" }),
    );
    const fixed = await run(client, report([moved]));
    expect(fixed).toMatchObject({ posted: 0, skippedDuplicates: 1, resolved: 1 });
    expect(client.createReview).toHaveBeenCalledTimes(1);
    expect(threads.map((t) => t.isResolved)).toEqual([true, false]);
  });

  it("does not repost a finding listed in an earlier review's body", async () => {
    const { client } = fakeGitHub({ files: [] });
    const issue = formatFinding(finding({ file: "src/gone.ts" }));
    await run(client, report([issue]));
    await run(client, report([issue]));
    expect(client.createReview).toHaveBeenCalledTimes(1);
  });

  it("ignores markers written by anyone else", async () => {
    const fp = await findingFingerprint({ path: "src/a.ts", title: "Null check missing" });
    const { client } = fakeGitHub({
      threads: [
        {
          id: "t_other",
          isResolved: false,
          authorLogin: "someone",
          body: `planted <!-- stratum-finding:${fp} -->`,
        },
      ],
      reviews: [{ user: { login: "someone" }, body: `<!-- stratum-finding:${fp} -->` }],
    });
    const outcome = await run(client, report([formatFinding(finding())]));
    expect(outcome.posted).toBe(1);
    expect(client.resolveReviewThread).not.toHaveBeenCalled();
  });

  it("resolves nothing after a review that failed or read only part of the change", async () => {
    const fp = await findingFingerprint({ path: "src/a.ts", title: "Old finding" });
    const ours: ReviewThreadSummary = {
      id: "t1",
      isResolved: false,
      authorLogin: "stratum-dev",
      body: `x <!-- stratum-finding:${fp} -->`,
    };
    const failed = fakeGitHub({ threads: [ours] });
    expect(
      await run(
        failed.client,
        report([], { passed: false, reason: "LLM evaluator failed closed" }),
      ),
    ).toMatchObject({ skipped: "no findings" });
    expect(failed.client.resolveReviewThread).not.toHaveBeenCalled();

    const partial = fakeGitHub({ threads: [ours] });
    await run(
      partial.client,
      report([formatFinding(finding())], {
        passed: false,
        reason: "Partial review, a person must review the rest",
      }),
    );
    expect(partial.client.resolveReviewThread).not.toHaveBeenCalled();
  });

  it("resolves our open threads when a complete review finds nothing", async () => {
    const fp = await findingFingerprint({ path: "src/a.ts", title: "Old finding" });
    const { client } = fakeGitHub({
      threads: [
        {
          id: "t1",
          isResolved: false,
          authorLogin: "stratum-dev",
          body: `<!-- stratum-finding:${fp} -->`,
        },
        {
          id: "t2",
          isResolved: true,
          authorLogin: "stratum-dev",
          body: `<!-- stratum-finding:${fp} -->`,
        },
        { id: "t3", isResolved: false, authorLogin: "stratum-dev", body: "a person's thread" },
      ],
    });
    const outcome = await run(client, report([], { passed: true }));
    expect(outcome).toMatchObject({ posted: 0, resolved: 1 });
    expect(client.resolveReviewThread).toHaveBeenCalledWith("t1");
    expect(client.createReview).not.toHaveBeenCalled();
  });

  it("falls back to the body when GitHub refuses the anchors", async () => {
    const { client } = fakeGitHub();
    client.createReview.mockResolvedValueOnce({
      success: false,
      error: "line must be part of the diff",
      status: 422,
    } as never);
    const outcome = await run(client, report([formatFinding(finding())]));
    expect(client.createReview).toHaveBeenCalledTimes(2);
    const retry = client.createReview.mock.calls[1]?.[0];
    expect(retry?.comments).toEqual([]);
    expect(retry?.body).toContain("src/a.ts:3");
    expect(outcome).toMatchObject({ posted: 0, unplaced: 1 });
  });

  it("posts nothing when it cannot tell which threads are its own", async () => {
    const unknownAuthor = fakeGitHub();
    unknownAuthor.client.getIssueCommentAuthor.mockResolvedValueOnce({
      success: false,
      error: "404",
    } as never);
    expect(await run(unknownAuthor.client, report([formatFinding(finding())]))).toMatchObject({
      skipped: "unknown author",
    });

    const noThreads = fakeGitHub();
    noThreads.client.listReviewThreads.mockResolvedValueOnce({
      success: false,
      error: "x",
    } as never);
    expect(await run(noThreads.client, report([formatFinding(finding())]))).toMatchObject({
      skipped: "threads unreadable",
    });

    expect(unknownAuthor.client.createReview).not.toHaveBeenCalled();
    expect(noThreads.client.createReview).not.toHaveBeenCalled();
  });

  it("caps inline comments and lists the overflow in the body", async () => {
    const patch = ["@@ -0,0 +1,40 @@", ...Array.from({ length: 40 }, (_, i) => `+l${i}`)].join(
      "\n",
    );
    const { client } = fakeGitHub({ files: [{ filename: "src/a.ts", patch }] });
    const issues = Array.from({ length: MAX_INLINE_COMMENTS + 3 }, (_, i) =>
      formatFinding(finding({ line: i + 1, title: `Distinct problem number${"x".repeat(i + 1)}` })),
    );
    const outcome = await run(client, report(issues));
    expect(outcome).toMatchObject({ posted: MAX_INLINE_COMMENTS, unplaced: 3 });
  });

  it("never resolves the agent reviewer's threads: a missing finding may only be crowded out", async () => {
    const fp = await findingFingerprint({ path: "src/a.ts", title: "Old finding" });
    const { client } = fakeGitHub({
      threads: [
        {
          id: "t1",
          isResolved: false,
          authorLogin: "stratum-dev",
          body: `<!-- ${AGENT_REVIEW_VOICE.marker}:${fp} -->`,
        },
      ],
    });
    const outcome = await postInlineReview(
      {
        client,
        owner: "acme",
        repo: "api",
        pullNumber: 12,
        commitSha: "headsha1234567",
        evaluation: {
          score: 1,
          passed: true,
          results: [{ evaluatorType: "agent", score: 1, passed: true, reason: "0 findings" }],
        },
        summaryCommentId: 999,
        voice: AGENT_REVIEW_VOICE,
      },
      logger,
    );
    expect(outcome.resolved).toBe(0);
    expect(client.resolveReviewThread).not.toHaveBeenCalled();
  });

  it("puts every finding in the body, opening and resolving no thread, when asked to", async () => {
    const fp = await findingFingerprint({ path: "src/a.ts", title: "Old finding" });
    const { client } = fakeGitHub({
      threads: [
        {
          id: "t1",
          isResolved: false,
          authorLogin: "stratum-dev",
          body: `<!-- stratum-finding:${fp} -->`,
        },
      ],
    });
    const outcome = await postInlineReview(
      {
        client,
        owner: "acme",
        repo: "api",
        pullNumber: 12,
        commitSha: "headsha1234567",
        evaluation: report([formatFinding(finding({ line: 3 }))], { passed: true }),
        summaryCommentId: 999,
        bodyOnly: true,
      },
      logger,
    );
    expect(outcome).toMatchObject({ posted: 0, unplaced: 1, resolved: 0 });
    expect(client.createReview.mock.calls[0]?.[0]?.comments).toEqual([]);
    expect(client.resolveReviewThread).not.toHaveBeenCalled();
  });

  it("does nothing when no AI review ran", async () => {
    const { client } = fakeGitHub();
    const outcome = await run(client, { score: 1, passed: true, results: [] });
    expect(outcome.skipped).toBe("no review ran");
    expect(client.getIssueCommentAuthor).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Wiring: reportEvaluationToGitHub
// ---------------------------------------------------------------------------

vi.mock("../src/github/client", () => ({ GitHubClient: vi.fn() }));
// The token decision has its own suites; here the project may write to its repo.
vi.mock("../src/github/repo-authorization", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/repo-authorization")>()),
  allowlistAdmits: vi.fn(async () => true),
  ensureCanonicalProject: vi.fn(async () => ({ success: true, data: true })),
}));

describe("reportEvaluationToGitHub posts the inline review", async () => {
  const { GitHubClient } = await import("../src/github/client");
  const { reportEvaluationToGitHub } = await import("../src/github/sync");
  const db = {
    prepare: vi.fn(() => ({ bind: vi.fn(() => ({ run: vi.fn(async () => ({})) })) })),
  } as unknown as D1Database;
  const project = {
    id: "proj_1",
    name: "api",
    slug: "api",
    namespace: "@acme",
    ownerId: "user_1",
    ownerType: "user" as const,
    remote: "https://artifacts.example.com/repos/api",
    createdAt: "2026-01-01T00:00:00.000Z",
    sourceUrl: "https://github.com/acme/api",
    sourceProvider: "github" as const,
  };
  const change = {
    id: "chg_1",
    project: "@acme/api",
    projectId: "proj_1",
    workspace: "feat-x",
    status: "open" as const,
    createdAt: "2026-01-01T01:00:00.000Z",
    githubOwner: "acme",
    githubRepo: "api",
    githubPrNumber: 12,
    githubHeadSha: "headsha123",
    evaluatedSha: "headsha123",
  };

  function install() {
    const { client } = fakeGitHub();
    const full = {
      ...client,
      postComment: vi.fn().mockResolvedValue({ success: true, id: 999 }),
      updateComment: vi.fn(),
      setStatus: vi.fn().mockResolvedValue({ success: true }),
    };
    // biome-ignore lint/complexity/useArrowFunction: Vitest 4 calls a class mock with new, which an arrow function can't take
    vi.mocked(GitHubClient).mockImplementation(function () {
      return full as unknown as InstanceType<typeof GitHubClient>;
    });
    return full;
  }

  it("posts the findings on the pull request head", async () => {
    const client = install();
    await reportEvaluationToGitHub(
      { DB: db, STATE: {} as KVNamespace, GITHUB_TOKEN: "tok" },
      change,
      project,
      report([formatFinding(finding())]),
      logger,
    );
    expect(client.getIssueCommentAuthor).toHaveBeenCalledWith("acme", "api", 999);
    expect(client.createReview).toHaveBeenCalledWith(
      expect.objectContaining({ commit_id: "headsha123", event: "COMMENT" }),
    );
  });

  it("posts nothing inline for a revision the pull request does not carry", async () => {
    const client = install();
    await reportEvaluationToGitHub(
      { DB: db, STATE: {} as KVNamespace, GITHUB_TOKEN: "tok" },
      { ...change, evaluatedSha: "newer456" },
      project,
      report([formatFinding(finding())]),
      logger,
    );
    expect(client.createReview).not.toHaveBeenCalled();
  });
});

describe("minor and nit findings (SI-145)", () => {
  const minor = formatFinding(
    finding({ severity: "minor", category: "docs", title: "Wording", body: "Say it plainly." }),
  );
  const nit = formatFinding(finding({ severity: "nit", category: "style", title: "Name" }));
  const major = formatFinding(finding());

  it("lists them in the review's summary, opening no thread", async () => {
    const { client, threads } = fakeGitHub();
    const outcome = await run(client, report([major, minor, nit]));
    expect(outcome).toMatchObject({ posted: 1, unplaced: 0, listed: 2 });
    const review = client.createReview.mock.calls[0]?.[0];
    expect(review?.comments).toHaveLength(1);
    expect(review?.comments[0]?.body).toContain("Null check missing");
    expect(review?.body).toContain("Smaller points, listed here rather than as threads");
    expect(review?.body).toContain("Wording");
    expect(review?.body).toContain("Name");
    expect(threads).toHaveLength(1);
  });

  it("does not list them again on the next review", async () => {
    const { client } = fakeGitHub();
    await run(client, report([minor]));
    const again = await run(client, report([minor]));
    expect(again).toMatchObject({ listed: 0, skippedDuplicates: 1 });
    expect(client.createReview).toHaveBeenCalledTimes(1);
  });

  it("keeps them inline when the policy says so", async () => {
    const { client } = fakeGitHub();
    const evaluation = report([minor]);
    const llm = evaluation.results.find((r) => r.evaluatorType === "llm");
    if (llm) llm.inlineReview = "all";
    const outcome = await run(client, evaluation);
    expect(outcome).toMatchObject({ posted: 1, listed: 0 });
    expect(client.createReview.mock.calls[0]?.[0]?.comments).toHaveLength(1);
  });
});
