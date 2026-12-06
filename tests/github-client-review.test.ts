import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubClient, resetCircuitBreakersForTests } from "../src/github/client";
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

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => resetCircuitBreakersForTests());
afterEach(() => vi.unstubAllGlobals());

describe("GitHubClient review methods (SI-35)", () => {
  it("reads review threads with their first comment, passing coordinates as variables", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: true },
                nodes: [
                  {
                    id: "T1",
                    isResolved: false,
                    comments: { nodes: [{ author: { login: "stratum-dev" }, body: "hi" }] },
                  },
                  { id: "T2", isResolved: true, comments: { nodes: [{ author: null, body: 3 }] } },
                  { isResolved: false },
                ],
              },
            },
          },
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await new GitHubClient("tok", logger).listReviewThreads("acme", "api", 7);

    expect(result).toEqual({
      success: true,
      truncated: true,
      threads: [
        { id: "T1", isResolved: false, authorLogin: "stratum-dev", body: "hi" },
        { id: "T2", isResolved: true, authorLogin: null, body: "" },
      ],
    });
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as {
      query: string;
      variables: unknown;
    };
    expect(sent.variables).toEqual({ owner: "acme", repo: "api", number: 7 });
    expect(sent.query).not.toContain("acme");
  });

  it("reports a GraphQL refusal as a failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(json({ errors: [{ message: "Resource not accessible" }] })),
    );
    const result = await new GitHubClient("tok", logger).listReviewThreads("acme", "api", 7);
    expect(result).toEqual({ success: false, error: "Resource not accessible" });
  });

  it("creates a review in one attempt, never retrying a POST GitHub may have taken", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("boom", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await new GitHubClient("tok", logger).createReview({
      owner: "acme",
      repo: "api",
      pull_number: 7,
      commit_id: "abc",
      body: "b",
      event: "COMMENT",
      comments: [{ path: "a.ts", line: 1, side: "RIGHT", body: "c" }],
    });

    expect(result).toMatchObject({ success: false, status: 502 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/acme/api/pulls/7/reviews");
    expect(JSON.parse(String(init.body))).toMatchObject({ event: "COMMENT", commit_id: "abc" });
  });

  it("resolves a thread and checks GitHub says so", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          json({ data: { resolveReviewThread: { thread: { isResolved: true } } } }),
        )
        .mockResolvedValueOnce(
          json({ data: { resolveReviewThread: { thread: { isResolved: false } } } }),
        ),
    );
    const client = new GitHubClient("tok", logger);
    expect(await client.resolveReviewThread("T1")).toEqual({ success: true });
    expect(await client.resolveReviewThread("T1")).toMatchObject({ success: false });
  });

  it("reads a comment's author", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(json({ user: { login: "stratum-dev[bot]" } }))
        .mockResolvedValueOnce(json({ user: null })),
    );
    const client = new GitHubClient("tok", logger);
    expect(await client.getIssueCommentAuthor("acme", "api", 9)).toEqual({
      success: true,
      login: "stratum-dev[bot]",
    });
    expect(await client.getIssueCommentAuthor("acme", "api", 9)).toMatchObject({ success: false });
  });
});
