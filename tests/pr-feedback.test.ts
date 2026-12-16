/**
 * A promoted change's pull request feedback, over the API and MCP (SI-238).
 *
 * The whole Worker against a real SQLite D1. GitHub is faked at HTTP: the
 * pull request, its reviews, review comments and conversation comments come
 * from a stubbed `fetch` to api.github.com. Credential resolution has its own
 * suites, so it is stubbed here, and each test asserts what was asked of it:
 * a token for the one linked repository, narrowed to `pull_requests: read`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/github/app-auth", async (importActual) => {
  const actual = await importActual<typeof import("../src/github/app-auth")>();
  return { ...actual, resolveGitHubToken: vi.fn() };
});

import { resolveGitHubToken } from "../src/github/app-auth";
import { MAX_FEEDBACK_BODY } from "../src/github/pr-feedback";
import worker from "../src/index";
import { createChange, updateChangeStatus } from "../src/storage/changes";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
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
const TOKEN = fakeCredential("stratum_user_", "1".repeat(32));
const OUTSIDER_TOKEN = fakeCredential("stratum_user_", "2".repeat(32));
const AGENT_TOKEN = fakeCredential("stratum_agent_", "feedbackagent0000000000");
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const INSTALLATION_TOKEN = fakeCredential("ghs_", "feedback0000000000000000000000000000");

const PROJECT: ProjectEntry = {
  id: "prj_app",
  name: "app",
  slug: "app",
  namespace: "@owner",
  ownerId: "usr_owner",
  ownerType: "user",
  remote: "https://acct.artifacts.cloudflare.net/git/x/prj-app.git",
  createdAt: "2026-01-01T00:00:00.000Z",
  visibility: "private",
  sourceProvider: "github",
  sourceUrl: "https://github.com/acme/app",
};

const PROMOTED_AT = "2026-03-01T12:00:00.000Z";
const BEFORE = "2026-03-01T11:00:00Z";
const AFTER = "2026-03-01T13:00:00Z";
const HEAD = "a".repeat(40);
const OLD_HEAD = "b".repeat(40);

let env: Env;
let promoted: string;
let unpromoted: string;
/** Every GitHub request path the stubbed fetch saw, with its Authorization. */
let githubCalls: Array<{ path: string; authorization: string | null }>;
/** GitHub's answers, by path without the query. */
let github: Record<string, unknown>;

function request(method: string, path: string, body?: unknown, headers = AUTH): Request {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function api<T>(path: string, headers = AUTH) {
  const res = await worker.fetch(request("GET", path, undefined, headers), env);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}

async function mcp(changeId: string, headers = AUTH) {
  const res = await worker.fetch(
    request(
      "POST",
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "stratum_get_pr_feedback", arguments: { change_id: changeId } },
      },
      headers,
    ),
    env,
  );
  const reply = (await res.json()) as {
    result?: { content?: Array<{ text: string }>; isError?: boolean };
  };
  const text = reply.result?.content?.[0]?.text ?? "";
  return { isError: reply.result?.isError === true, text };
}

function user(login: string, type = "User") {
  return { login, type };
}

beforeEach(async () => {
  vi.clearAllMocks();
  const sqlite = makeSqliteD1();
  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    ARTIFACTS: {} as Env["ARTIFACTS"],
    DEPLOY_SECRET_KEY: fakeCredential("test-deploy-secret-key-", "0123456789abcdef"),
    APP_URL: ORIGIN,
  } as unknown as Env;

  for (const [id, username, token] of [
    ["usr_owner", "owner", TOKEN],
    ["usr_outsider", "outsider", OUTSIDER_TOKEN],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(token))
      .run();
  }
  await env.DB.prepare(
    "INSERT INTO agents (id, name, owner_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind("agent_1", "builder", "usr_owner", await hashToken(AGENT_TOKEN), PROMOTED_AT)
    .run();
  const stored = await setProject(env.STATE, PROJECT, logger);
  if (!stored.success) throw stored.error;

  const a = await createChange(env.DB, logger, {
    project: "@owner/app",
    projectId: PROJECT.id,
    workspace: "fix",
    title: "Fix login",
  });
  if (!a.success) throw a.error;
  promoted = a.data.id;
  const updated = await updateChangeStatus(env.DB, logger, promoted, "promoted", {
    githubOwner: "acme",
    githubRepo: "app",
    githubBranch: `stratum/${promoted}`,
    githubPrNumber: 7,
    githubPrUrl: "https://github.com/acme/app/pull/7",
    githubPrState: "open",
    githubPrDraft: false,
    githubHeadSha: HEAD,
    promotedAt: PROMOTED_AT,
  });
  if (!updated.success) throw updated.error;
  const b = await createChange(env.DB, logger, {
    project: "@owner/app",
    projectId: PROJECT.id,
    workspace: "draft",
  });
  if (!b.success) throw b.error;
  unpromoted = b.data.id;

  vi.mocked(resolveGitHubToken).mockResolvedValue({
    success: true,
    data: { token: INSTALLATION_TOKEN, source: "app" },
  });

  github = {
    "/repos/acme/app/pulls/7": {
      number: 7,
      state: "open",
      draft: false,
      merged_at: null,
      html_url: "https://github.com/acme/app/pull/7",
      head: { ref: `stratum/${promoted}`, sha: HEAD },
      base: { ref: "main", sha: "c".repeat(40) },
    },
    "/repos/acme/app/pulls/7/reviews": [
      {
        id: 11,
        user: user("dana"),
        state: "CHANGES_REQUESTED",
        body: "Please handle the empty case.",
        submitted_at: BEFORE,
        commit_id: OLD_HEAD,
        html_url: "https://github.com/acme/app/pull/7#pullrequestreview-11",
      },
      {
        id: 12,
        user: user("stratum-review[bot]", "Bot"),
        state: "APPROVED",
        body: "Nothing to flag.",
        submitted_at: AFTER,
        commit_id: HEAD,
        html_url: "https://github.com/acme/app/pull/7#pullrequestreview-12",
      },
      { id: 13, user: user("dana"), state: "PENDING", body: "draft", commit_id: HEAD },
    ],
    "/repos/acme/app/pulls/7/comments": [
      {
        id: 21,
        user: user("dana"),
        path: "src/login.ts",
        line: null,
        original_line: 14,
        body: "This throws on an empty password.",
        in_reply_to_id: undefined,
        commit_id: OLD_HEAD,
        created_at: BEFORE,
        html_url: "https://github.com/acme/app/pull/7#discussion_r21",
      },
      {
        id: 22,
        user: user("dana"),
        path: "src/login.ts",
        line: 16,
        body: "Still one more case.",
        in_reply_to_id: 21,
        commit_id: HEAD,
        created_at: AFTER,
        html_url: "https://github.com/acme/app/pull/7#discussion_r22",
      },
    ],
    "/repos/acme/app/issues/7/comments": [
      {
        id: 31,
        user: user("stratum-eng[bot]", "Bot"),
        body: "Evaluation passed.",
        created_at: BEFORE,
        html_url: "https://github.com/acme/app/pull/7#issuecomment-31",
      },
      {
        id: 32,
        user: user("lee"),
        body: "x".repeat(MAX_FEEDBACK_BODY + 5),
        created_at: AFTER,
        html_url: "https://github.com/acme/app/pull/7#issuecomment-32",
      },
    ],
  };
  githubCalls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.hostname !== "api.github.com") throw new Error(`Unexpected fetch to ${url.host}`);
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      githubCalls.push({ path: url.pathname, authorization: headers.get("authorization") });
      const page = Number(url.searchParams.get("page") ?? "1");
      const answer = github[url.pathname];
      if (answer === "forbidden") {
        return Response.json(
          { message: "Resource not accessible by integration" },
          { status: 403 },
        );
      }
      if (answer === undefined) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      return Response.json(Array.isArray(answer) && page > 1 ? [] : answer);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Feedback {
  pullRequest: { number: number; url: string; state: string; headSha: string };
  lastPromotedAt: string | null;
  reviews: Array<{
    id: number;
    author: { login: string; bot: boolean } | null;
    state: string;
    body: string;
    commitId: string | null;
    newSincePromotion: boolean;
  }>;
  reviewComments: Array<{
    id: number;
    path: string;
    line: number | null;
    inReplyTo: number | null;
    onCurrentHead: boolean;
    newSincePromotion: boolean;
  }>;
  comments: Array<{
    id: number;
    author: { login: string; bot: boolean } | null;
    body: string;
    bodyTruncated?: boolean;
    newSincePromotion: boolean;
  }>;
}

describe("GET /api/changes/:id/pr-feedback", () => {
  it("returns reviews, review comments and conversation comments, marked new since the last promotion", async () => {
    const res = await api<Feedback>(`/api/changes/${promoted}/pr-feedback`);
    expect(res.status).toBe(200);
    const body = res.body;

    expect(body.pullRequest).toEqual({
      number: 7,
      url: "https://github.com/acme/app/pull/7",
      state: "open",
      headSha: HEAD,
    });
    expect(body.lastPromotedAt).toBe(PROMOTED_AT);

    // A pending review is its author's own draft, so it is left out.
    expect(body.reviews.map((r) => [r.id, r.state, r.newSincePromotion])).toEqual([
      [11, "CHANGES_REQUESTED", false],
      [12, "APPROVED", true],
    ]);
    expect(body.reviews[0]).toMatchObject({
      author: { login: "dana", bot: false },
      body: "Please handle the empty case.",
      commitId: OLD_HEAD,
    });
    expect(body.reviews[1]?.author).toEqual({ login: "stratum-review[bot]", bot: true });

    expect(body.reviewComments).toMatchObject([
      {
        id: 21,
        path: "src/login.ts",
        line: 14,
        inReplyTo: null,
        onCurrentHead: false,
        newSincePromotion: false,
      },
      {
        id: 22,
        path: "src/login.ts",
        line: 16,
        inReplyTo: 21,
        onCurrentHead: true,
        newSincePromotion: true,
      },
    ]);

    expect(body.comments.map((c) => [c.id, c.author?.bot, c.newSincePromotion])).toEqual([
      [31, true, false],
      [32, false, true],
    ]);
    expect(body.comments[1]?.body).toHaveLength(MAX_FEEDBACK_BODY);
    expect(body.comments[1]?.bodyTruncated).toBe(true);
  });

  it("reads with a token narrowed to the linked repository and never returns it", async () => {
    const res = await api<Feedback>(`/api/changes/${promoted}/pr-feedback`);
    expect(res.status).toBe(200);

    expect(resolveGitHubToken).toHaveBeenCalledTimes(1);
    const target = vi.mocked(resolveGitHubToken).mock.calls[0]?.[1];
    expect(target).toMatchObject({
      owner: "acme",
      repo: "app",
      principal: { type: "user", id: "usr_owner" },
      repoScope: {
        permissions: { pull_requests: "read" },
        optionalPermissions: { issues: "read" },
      },
    });
    expect(target?.project?.id).toBe(PROJECT.id);

    expect(githubCalls.length).toBeGreaterThan(0);
    for (const call of githubCalls) {
      expect(call.path.startsWith("/repos/acme/app/")).toBe(true);
      expect(call.authorization).toContain(INSTALLATION_TOKEN);
    }
    expect(JSON.stringify(res.body)).not.toContain(INSTALLATION_TOKEN);
  });

  it("answers 404 with a clear message for a change never promoted, without calling GitHub", async () => {
    const res = await api<{ error: string; code: string }>(
      `/api/changes/${unpromoted}/pr-feedback`,
    );
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_PROMOTED");
    expect(res.body.error).toMatch(/has not been promoted to a pull request/);
    expect(resolveGitHubToken).not.toHaveBeenCalled();
    expect(githubCalls).toEqual([]);
  });

  it("tells a project without a covering installation how to connect GitHub", async () => {
    for (const code of [
      "GITHUB_APP_NOT_INSTALLED",
      "GITHUB_APP_NOT_AUTHORIZED",
      "GITHUB_APP_NOT_CONFIGURED",
    ]) {
      vi.mocked(resolveGitHubToken).mockResolvedValueOnce({
        success: false,
        error: new AppError("refused", code, 404),
      });
      const res = await api<{ error: string; code: string }>(
        `/api/changes/${promoted}/pr-feedback`,
      );
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("GITHUB_NOT_CONNECTED");
      expect(res.body.error).toMatch(/Install the Stratum GitHub App on the repository/);
    }
    expect(githubCalls).toEqual([]);
  });

  it("reads nothing for a pull request on a repository the project is not linked to", async () => {
    await updateChangeStatus(env.DB, logger, promoted, "promoted", {
      githubOwner: "someone-else",
      githubRepo: "app",
    });
    const res = await api<{ code: string }>(`/api/changes/${promoted}/pr-feedback`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PR_NOT_ON_LINKED_REPO");
    expect(resolveGitHubToken).not.toHaveBeenCalled();
    expect(githubCalls).toEqual([]);
  });

  it("gives a reader of another project the same 404 as a missing change", async () => {
    const res = await api<{ error: string }>(`/api/changes/${promoted}/pr-feedback`, {
      Authorization: `Bearer ${OUTSIDER_TOKEN}`,
    });
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain("acme");
    expect((await api("/api/changes/chg_missing/pr-feedback")).status).toBe(404);
    expect(resolveGitHubToken).not.toHaveBeenCalled();
  });

  it("still returns the reviews when GitHub refuses the conversation comments", async () => {
    github["/repos/acme/app/issues/7/comments"] = "forbidden";
    const res = await api<Feedback & { commentsUnavailable?: string }>(
      `/api/changes/${promoted}/pr-feedback`,
    );
    expect(res.status).toBe(200);
    expect(res.body.reviews.map((r) => r.id)).toEqual([11, 12]);
    expect(res.body.reviewComments.map((c) => c.id)).toEqual([21, 22]);
    expect(res.body.comments).toEqual([]);
    expect(res.body.commentsUnavailable).toMatch(/Issues \(read\) permission/);
  });

  it("fails the read when GitHub refuses the reviews", async () => {
    github["/repos/acme/app/pulls/7/reviews"] = "forbidden";
    const res = await api<{ code: string }>(`/api/changes/${promoted}/pr-feedback`);
    expect(res.status).toBe(502);
    expect(res.body.code).toBe("GITHUB_ERROR");
  });

  it("reports a merged pull request as merged", async () => {
    github["/repos/acme/app/pulls/7"] = {
      ...(github["/repos/acme/app/pulls/7"] as object),
      state: "closed",
      merged_at: AFTER,
    };
    const res = await api<Feedback>(`/api/changes/${promoted}/pr-feedback`);
    expect(res.body.pullRequest.state).toBe("merged");
  });
});

describe("stratum_get_pr_feedback", () => {
  it("returns the same feedback to a user connection", async () => {
    const res = await mcp(promoted);
    expect(res.isError).toBe(false);
    const body = JSON.parse(res.text) as Feedback;
    expect(body.pullRequest.number).toBe(7);
    expect(body.reviews.map((r) => r.id)).toEqual([11, 12]);
    expect(body.reviewComments.map((c) => [c.id, c.newSincePromotion])).toEqual([
      [21, false],
      [22, true],
    ]);
    expect(body.comments.map((c) => c.id)).toEqual([31, 32]);
  });

  it("works on an agent token", async () => {
    const res = await mcp(promoted, { Authorization: `Bearer ${AGENT_TOKEN}` });
    expect(res.isError).toBe(false);
    expect((JSON.parse(res.text) as Feedback).reviews).toHaveLength(2);
  });

  it("refuses a change never promoted, and an outsider, as the API does", async () => {
    const notPromoted = await mcp(unpromoted);
    expect(notPromoted.isError).toBe(true);
    expect(notPromoted.text).toMatch(/has not been promoted to a pull request/);

    const outsider = await mcp(promoted, { Authorization: `Bearer ${OUTSIDER_TOKEN}` });
    expect(outsider.isError).toBe(true);
    expect(outsider.text.toLowerCase()).toContain("not found");
  });
});
