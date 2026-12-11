/**
 * Open changes that edit the same files, end to end (SI-59).
 *
 * The whole Worker against a real SQLite D1. Only the git edges are faked: the
 * diff each workspace gives, the policy file and the workspace tip. Two
 * changes are opened from two workspaces, by the inline path and by the queue
 * consumer, and each must then show the other on its page, in the Changes
 * list, over the API and in `stratum_get_change`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { setProject } from "../src/storage/state";
import type { Env, EvaluationQueueMessage, MessageBatch, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "tok" })),
    getDiffBetweenRepos: vi.fn(),
    readFileFromRepo: vi.fn(),
  };
});

vi.mock("../src/storage/artifacts-reads", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/artifacts-reads")>();
  return { ...actual, getCommitLogPreferNative: vi.fn() };
});

vi.mock("../src/storage/repo-snapshot", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/repo-snapshot")>();
  return { ...actual, readRepoSnapshot: vi.fn(async () => ({ success: true, data: null })) };
});

import { getCommitLogPreferNative } from "../src/storage/artifacts-reads";
import { getDiffBetweenRepos, readFileFromRepo } from "../src/storage/git-ops";
import { fakeCredential } from "./helpers/fake-credential";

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
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const PROJECT_REMOTE = "https://acct.artifacts.cloudflare.net/git/x/prj-app.git";
const remoteOf = (workspace: string) =>
  `https://acct.artifacts.cloudflare.net/git/x/ws-${workspace}.git`;

const PROJECT: ProjectEntry = {
  id: "prj_app",
  name: "app",
  slug: "app",
  namespace: "@owner",
  ownerId: "usr_owner",
  ownerType: "user",
  remote: PROJECT_REMOTE,
  createdAt: "2026-01-01T00:00:00.000Z",
  visibility: "private",
};

/** Each workspace's diff, by workspace name. */
const DIFFS: Record<string, string> = {
  login: [
    "diff --git a/src/auth.ts b/src/auth.ts",
    "--- a/src/auth.ts",
    "+++ b/src/auth.ts",
    "@@ -1 +1 @@",
    "-old",
    "+login",
    "diff --git a/src/login.ts b/src/login.ts",
    "--- a/src/login.ts",
    "+++ b/src/login.ts",
    "@@ -1 +1 @@",
    "-old",
    "+login",
    "",
  ].join("\n"),
  sessions: [
    "diff --git a/src/auth.ts b/src/auth.ts",
    "--- a/src/auth.ts",
    "+++ b/src/auth.ts",
    "@@ -1 +1 @@",
    "-old",
    "+sessions",
    "",
  ].join("\n"),
  docs: [
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1 +1 @@",
    "-old",
    "+docs",
    "",
  ].join("\n"),
};

let env: Env;

function request(method: string, path: string, body?: unknown, headers = AUTH): Request {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function api<T>(method: string, path: string, body?: unknown, headers = AUTH) {
  const res = await worker.fetch(request(method, path, body, headers), env);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}

function queueBatch(body: EvaluationQueueMessage) {
  return {
    queue: "stratum-evaluations",
    messages: [
      { id: "msg_1", body, attempts: 1, timestamp: new Date(), ack: vi.fn(), retry: vi.fn() },
    ],
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<unknown>;
}

/** Open a change from `workspace`, evaluated inline or by the queue consumer. */
async function openChange(workspace: string, title: string, queued = false): Promise<string> {
  if (queued) env.EVALUATION_QUEUE = { send: vi.fn(async () => undefined) } as never;
  const res = await api<{ change: { id: string; evalRunId?: string } }>(
    "POST",
    "/api/projects/@owner%2Fapp/changes",
    { workspace, title },
  );
  expect([201, 202]).toContain(res.status);
  const { id, evalRunId } = res.body.change;
  if (queued) {
    if (evalRunId === undefined) throw new Error("no queued run");
    await worker.queue(
      queueBatch({ type: "change.evaluate", changeId: id, runId: evalRunId }),
      env,
    );
    env.EVALUATION_QUEUE = undefined as never;
  }
  return id;
}

interface OverlapView {
  changeId: string;
  title: string;
  paths: string[];
  sharedPathCount: number;
}

async function overlapsOf(id: string, headers = AUTH) {
  return api<{ overlaps: OverlapView[]; error?: string }>(
    "GET",
    `/api/changes/${id}/overlaps`,
    undefined,
    headers,
  );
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
  const stored = await setProject(env.STATE, PROJECT, logger);
  if (!stored.success) throw stored.error;
  for (const workspace of Object.keys(DIFFS)) {
    await env.STATE.put(
      `workspace:${PROJECT.id}:${workspace}`,
      JSON.stringify({
        name: workspace,
        remote: remoteOf(workspace),
        parent: PROJECT.id,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
  }

  vi.mocked(readFileFromRepo).mockImplementation((async (
    _remote: string,
    _token: string,
    path: string,
  ) => ({
    success: true,
    data: path === ".stratum/policy.yaml" ? "evaluators: []\n" : null,
  })) as unknown as typeof readFileFromRepo);
  vi.mocked(getDiffBetweenRepos).mockImplementation((async (
    _baseRemote: string,
    _baseToken: string,
    workspaceRemote: string,
  ) => {
    const workspace =
      Object.keys(DIFFS).find((name) => workspaceRemote === remoteOf(name)) ?? "docs";
    return {
      success: true,
      data: {
        diff: DIFFS[workspace],
        workspaceOid: `tip-${workspace}`,
        workspaceTreeOid: `tree-${workspace}`,
        workspaceSha: `tip-${workspace}`,
        baseOid: "base-1",
        mergeBaseOid: "base-1",
        behindBy: 0,
        commits: [],
      },
    };
  }) as unknown as typeof getDiffBetweenRepos);
  vi.mocked(getCommitLogPreferNative).mockImplementation((async (
    _artifacts: unknown,
    remote: string,
  ) => ({
    success: true,
    data: [{ sha: remote === PROJECT_REMOTE ? "base-1" : "tip" }],
  })) as unknown as typeof getCommitLogPreferNative);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("open changes that edit the same files", () => {
  it("each shows the other over the API, whether evaluated inline or from the queue", async () => {
    const login = await openChange("login", "Fix login");
    const sessions = await openChange("sessions", "Rework sessions", true);
    const docs = await openChange("docs", "Update the README");

    const fromLogin = await overlapsOf(login);
    expect(fromLogin.status).toBe(200);
    expect(fromLogin.body.overlaps).toMatchObject([
      { changeId: sessions, title: "Rework sessions", paths: ["src/auth.ts"], sharedPathCount: 1 },
    ]);
    expect((await overlapsOf(sessions)).body.overlaps.map((o) => o.changeId)).toEqual([login]);
    expect((await overlapsOf(docs)).body.overlaps).toEqual([]);
  });

  it("names the other change on both change pages and in the Changes list", async () => {
    const login = await openChange("login", "Fix login");
    const sessions = await openChange("sessions", "Rework <b>sessions</b>");

    const page = await (
      await worker.fetch(new Request(`${ORIGIN}/changes/${login}`, { headers: AUTH }), env)
    ).text();
    expect(page).toContain("Also edited by another open change");
    expect(page).toContain(`href="/changes/${sessions}"`);
    expect(page).toContain("src/auth.ts");
    // Another change's title is someone's text: escaped, never markup.
    expect(page).toContain("Rework &lt;b&gt;sessions&lt;/b&gt;");
    expect(page).not.toContain("<b>sessions</b>");

    const other = await (
      await worker.fetch(new Request(`${ORIGIN}/changes/${sessions}`, { headers: AUTH }), env)
    ).text();
    expect(other).toContain(`href="/changes/${login}"`);

    const list = await (
      await worker.fetch(new Request(`${ORIGIN}/p/app/changes`, { headers: AUTH }), env)
    ).text();
    expect(list).toContain("Also edited by Fix login");
    expect(list).toContain("Also edited by Rework &lt;b&gt;sessions&lt;/b&gt;");
  });

  it("drops a change from the other's overlap once it is rejected", async () => {
    const login = await openChange("login", "Fix login");
    const sessions = await openChange("sessions", "Rework sessions");
    expect((await api("POST", `/api/changes/${sessions}/reject`, undefined)).status).toBeLessThan(
      300,
    );
    expect((await overlapsOf(login)).body.overlaps).toEqual([]);
    const page = await (
      await worker.fetch(new Request(`${ORIGIN}/changes/${login}`, { headers: AUTH }), env)
    ).text();
    expect(page).not.toContain("Also edited by");
  });

  it("answers someone who cannot read the project as if the change did not exist", async () => {
    const login = await openChange("login", "Fix login");
    await openChange("sessions", "Rework sessions");
    const res = await overlapsOf(login, { Authorization: `Bearer ${OUTSIDER_TOKEN}` });
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain("Rework sessions");
    expect((await overlapsOf("chg_missing")).status).toBe(404);
  });

  it("adds the overlap to stratum_get_change", async () => {
    const login = await openChange("login", "Fix login");
    const sessions = await openChange("sessions", "Rework sessions");
    const res = await worker.fetch(
      request("POST", "/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "stratum_get_change", arguments: { change_id: login } },
      }),
      env,
    );
    const reply = (await res.json()) as {
      result?: { content?: Array<{ text: string }>; isError?: boolean };
    };
    expect(reply.result?.isError).not.toBe(true);
    const body = JSON.parse(reply.result?.content?.[0]?.text ?? "{}") as {
      change?: { id: string };
      overlaps?: OverlapView[];
    };
    expect(body.change?.id).toBe(login);
    expect(body.overlaps).toMatchObject([{ changeId: sessions, paths: ["src/auth.ts"] }]);
  });
});
