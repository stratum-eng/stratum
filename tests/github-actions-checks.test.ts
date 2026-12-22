/**
 * Required checks filled from GitHub Actions in forge mode (SI-301).
 *
 * The whole Worker (`src/index.ts`) against a real SQLite D1 with every
 * migration, the real policy parser, the real webhook route with its signature
 * check, the real merge gate and the real sweep. Faked at the edges: Artifacts
 * reads (the diff, the policy file, the workspace tip), the git push to GitHub
 * (`pushChangeBranch`), the App's token minting, and GitHub's REST API, which
 * is a small in-memory fake behind `globalThis.fetch` holding check runs,
 * Actions jobs, workflow runs and pull requests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePolicyContent } from "../src/evaluation/policy-loader";
import { hmacSha256Hex } from "../src/evaluation/signing-secret";
import {
  closeGitHubCheckBranch,
  closeGitHubCheckBranchesForDeletion,
  GITHUB_ACTIONS_APP_ID,
  type GitHubCheckRunFacts,
  MAX_VERIFICATIONS_PER_NAME,
  outcomeOf,
  parseCheckRun,
  sweepGitHubChecks,
} from "../src/github/actions-checks";
import worker from "../src/index";
import { missingGitHubCheckReason } from "../src/merge/protection";
import { sweepOverdueChecks } from "../src/services/check-runs";
import {
  listGitHubCheckBranchesToClose,
  recordGitHubCheckCleanup,
  recordGitHubCheckPush,
} from "../src/storage/github-check-branches";
import { putSecret } from "../src/storage/project-secrets";
import { upsertPushMirror } from "../src/storage/push-mirrors";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "tok" })),
    getDiffBetweenRepos: vi.fn(),
    readFileFromRepo: vi.fn(),
    cloneRepo: vi.fn(async () => ({ success: true, data: { fs: {}, dir: "/" } })),
    resolveLocalTip: vi.fn(),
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

vi.mock("../src/github/app-auth", async (importActual) => {
  const actual = await importActual<typeof import("../src/github/app-auth")>();
  return {
    ...actual,
    resolveGitHubToken: vi.fn(async () => ({
      success: true,
      data: { token: "installation-token-for-tests", source: "app" },
    })),
    getInstallationId: vi.fn(async () => ({
      success: true,
      data: { installed: true, installationId: 4242 },
    })),
  };
});

vi.mock("../src/github/change-branch", async (importActual) => {
  const actual = await importActual<typeof import("../src/github/change-branch")>();
  return {
    ...actual,
    pushChangeBranch: vi.fn(async () => ({
      pushed: true,
      path: "minimal",
      stats: { upToDate: false },
    })),
  };
});

import { resolveGitHubToken } from "../src/github/app-auth";
import { pushChangeBranch } from "../src/github/change-branch";
import { getCommitLogPreferNative } from "../src/storage/artifacts-reads";
import { getDiffBetweenRepos, readFileFromRepo, resolveLocalTip } from "../src/storage/git-ops";

const logger: Logger = {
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
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const WEBHOOK_SECRET = fakeCredential("github-webhook-secret-", "0123456789");
const PROJECT_REMOTE = "https://acct.artifacts.cloudflare.net/git/x/prj-app.git";
const WORKSPACE_REMOTE = "https://acct.artifacts.cloudflare.net/git/x/ws-feature.git";
const OWNER = "acme";
const REPO = "app";
const INSTALLATION = 4242;
const WORKFLOW = ".github/workflows/pr-checks.yml";
const NAMES = ["Lint", "Type Check", "Unit Tests", "Integration Tests"];
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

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

const BASE_POLICY = `
evaluators:
  - type: github_checks
    checks: ["Lint", "Type Check", "Unit Tests", "Integration Tests"]
    workflows: ["${WORKFLOW}"]
merge:
  requiredChecks: ["Lint", "Type Check", "Unit Tests", "Integration Tests"]
`;

/** A GitHub that knows check runs, Actions jobs, workflow runs and pull requests. */
interface FakeGitHub {
  checkRuns: Array<Record<string, unknown>>;
  jobs: Map<number, Record<string, unknown>>;
  runs: Map<number, Record<string, unknown>>;
  pulls: Map<number, Record<string, unknown>>;
  nextPull: number;
  createdPulls: Array<Record<string, unknown>>;
  closedPulls: number[];
  deletedRefs: string[];
  /** Every API call, as `METHOD path`. */
  calls: string[];
  /** The query of every check-run list read. */
  checkRunQueries: URLSearchParams[];
  /** Runs when a pull request is closed, before GitHub answers. */
  onClosePull?: () => void;
}

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let github: FakeGitHub;
let workspaceTip: string;
let basePolicy: string;
let diffText: string;
let deliveries: number;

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

interface CheckView {
  id: string;
  name: string;
  status: string;
  attempt: number;
  revision: string;
  summary?: string;
  detailsUrl?: string;
}

async function createChange(): Promise<string> {
  const res = await api<{ change: { id: string } }>("POST", "/api/projects/@owner%2Fapp/changes", {
    workspace: "feature",
    title: "Retry the flaky upload",
  });
  expect([201, 202]).toContain(res.status);
  return res.body.change.id;
}

async function listChecks(changeId: string): Promise<CheckView[]> {
  const res = await api<{ checks: CheckView[] }>("GET", `/api/changes/${changeId}/checks`);
  expect(res.status).toBe(200);
  return res.body.checks;
}

function statuses(checks: CheckView[]): Record<string, string> {
  return Object.fromEntries(checks.map((check) => [check.name, check.status]));
}

async function mergeChange(changeId: string) {
  return api<{ code?: string; reasons?: string[]; error?: string }>(
    "POST",
    `/api/changes/${changeId}/merge`,
  );
}

/** A signed GitHub App webhook delivery, as GitHub sends one. */
async function deliver(
  event: string,
  payload: Record<string, unknown>,
  opts: { secret?: string } = {},
) {
  const body = JSON.stringify({
    repository: { owner: { login: OWNER }, name: REPO },
    installation: { id: INSTALLATION },
    ...payload,
  });
  const signature = await hmacSha256Hex(opts.secret ?? WEBHOOK_SECRET, body);
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-hub-signature-256": `sha256=${signature}`,
        "x-github-event": event,
        "x-github-delivery": `delivery-${++deliveries}`,
      },
      body,
    }),
    env,
  );
  return res.status;
}

/** The `check_run` event GitHub sends when a job finishes. */
function checkRunEvent(sha = SHA) {
  return deliver("check_run", { action: "completed", check_run: { id: 1, head_sha: sha } });
}

let nextId = 1000;

/**
 * One job of a GitHub Actions workflow run, as GitHub records it: a check run
 * owned by `github-actions`, an Actions job with the same id, and the workflow
 * run the job belongs to.
 */
function actionsJob(
  name: string,
  opts: {
    conclusion?: string | null;
    status?: string;
    sha?: string;
    path?: string;
    event?: string;
    branch?: string;
    headRepo?: string;
    jobConclusion?: string | null;
    id?: number;
  } = {},
): number {
  const id = opts.id ?? ++nextId;
  const runId = id + 500_000;
  const sha = opts.sha ?? SHA;
  const status = opts.status ?? "completed";
  const conclusion = opts.conclusion === undefined ? "success" : opts.conclusion;
  github.checkRuns.push({
    id,
    name,
    head_sha: sha,
    status,
    conclusion: status === "completed" ? conclusion : null,
    app: ACTIONS_APP,
  });
  github.jobs.set(id, {
    id,
    run_id: runId,
    name,
    head_sha: sha,
    status,
    conclusion:
      status === "completed"
        ? opts.jobConclusion === undefined
          ? conclusion
          : opts.jobConclusion
        : null,
    check_run_url: `https://api.github.com/repos/${OWNER}/${REPO}/check-runs/${id}`,
    html_url: `https://github.com/${OWNER}/${REPO}/actions/runs/${runId}/job/${id}`,
  });
  github.runs.set(runId, {
    id: runId,
    path: opts.path ?? WORKFLOW,
    event: opts.event ?? "pull_request",
    head_sha: sha,
    head_branch: opts.branch ?? currentBranch,
    head_repository: { full_name: opts.headRepo ?? `${OWNER}/${REPO}` },
  });
  return id;
}

let currentBranch = "";

/** The App GitHub Actions' check runs carry. */
const ACTIONS_APP = { id: GITHUB_ACTIONS_APP_ID, slug: "github-actions" };

/**
 * A check run created through the API with a workflow's own token: GitHub
 * Actions' App, but no Actions job behind it, so it never counts.
 */
function apiCheckRun(name: string, id: number, conclusion = "failure"): void {
  github.checkRuns.push({
    id,
    name,
    head_sha: SHA,
    status: "completed",
    conclusion,
    app: ACTIONS_APP,
  });
}

function passAll(names = NAMES): void {
  for (const name of names) actionsJob(name);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fakeGitHubFetch(input: RequestInfo | URL, init?: RequestInit): Response {
  const url = new URL(String(input));
  const method = (init?.method ?? "GET").toUpperCase();
  github.calls.push(`${method} ${url.pathname}`);
  if (url.hostname !== "api.github.com") return json(404, { message: "unexpected host" });
  const path = url.pathname;
  const repoPrefix = `/repos/${OWNER}/${REPO}`;
  if (!path.startsWith(repoPrefix)) return json(404, { message: "Not Found" });
  const rest = path.slice(repoPrefix.length);

  let match = /^\/commits\/([0-9a-f]+)\/check-runs$/.exec(rest);
  if (match && method === "GET") {
    // As GitHub filters: exact name, App id; paged, in GitHub's own order
    // (here, the order the runs were created in, not newest first).
    const query = url.searchParams;
    github.checkRunQueries.push(query);
    const name = query.get("check_name");
    const appId = query.get("app_id");
    const runs = github.checkRuns.filter(
      (run) =>
        run.head_sha === match?.[1] &&
        (name === null || run.name === name) &&
        (appId === null || (run.app as { id?: number } | null)?.id === Number(appId)),
    );
    const perPage = Number(query.get("per_page") ?? "30");
    const page = Number(query.get("page") ?? "1");
    return json(200, {
      total_count: runs.length,
      check_runs: runs.slice((page - 1) * perPage, page * perPage),
    });
  }
  match = /^\/actions\/jobs\/(\d+)$/.exec(rest);
  if (match && method === "GET") {
    const job = github.jobs.get(Number(match[1]));
    return job ? json(200, job) : json(404, { message: "Not Found" });
  }
  match = /^\/actions\/runs\/(\d+)$/.exec(rest);
  if (match && method === "GET") {
    const run = github.runs.get(Number(match[1]));
    return run ? json(200, run) : json(404, { message: "Not Found" });
  }
  if (rest === "/pulls" && method === "GET") {
    const head = url.searchParams.get("head");
    const open = [...github.pulls.values()].filter(
      (pr) =>
        pr.state === "open" &&
        `${OWNER}:${(pr.head as { ref: string }).ref}` === head &&
        url.searchParams.get("state") === "open",
    );
    return json(200, open);
  }
  if (rest === "/pulls" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    github.createdPulls.push(body);
    const number = github.nextPull++;
    const pr = {
      number,
      state: "open",
      draft: body.draft,
      html_url: `https://github.com/${OWNER}/${REPO}/pull/${number}`,
      head: { ref: body.head, repo: { full_name: `${OWNER}/${REPO}` } },
      base: { ref: body.base, repo: { full_name: `${OWNER}/${REPO}` } },
    };
    github.pulls.set(number, pr);
    return json(201, pr);
  }
  match = /^\/pulls\/(\d+)$/.exec(rest);
  if (match) {
    const pr = github.pulls.get(Number(match[1]));
    if (!pr) return json(404, { message: "Not Found" });
    if (method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as { state?: string };
      if (body.state === "closed") {
        github.onClosePull?.();
        pr.state = "closed";
        github.closedPulls.push(Number(match[1]));
      }
    }
    return json(200, pr);
  }
  if (rest.startsWith("/git/refs/heads/") && method === "DELETE") {
    github.deletedRefs.push(decodeURIComponent(rest.slice("/git/refs/heads/".length)));
    return new Response(null, { status: 204 });
  }
  return json(404, { message: "Not Found" });
}

beforeEach(async () => {
  vi.clearAllMocks();
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    ARTIFACTS: {} as Env["ARTIFACTS"],
    DEPLOY_SECRET_KEY: fakeCredential("test-deploy-secret-key-", "0123456789abcdef"),
    APP_URL: ORIGIN,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    MERGE_QUEUE: {
      idFromName: () => "do-id",
      get: () => ({ merge: async () => ({ success: true, transitioned: false }) }),
    },
  } as unknown as Env;

  for (const [id, username, token] of [
    ["usr_owner", "owner", TOKEN],
    ["usr_reviewer", "reviewer", fakeCredential("stratum_user_", "3".repeat(32))],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(token))
      .run();
  }
  const stored = await setProject(env.STATE, PROJECT, logger);
  if (!stored.success) throw stored.error;
  await env.STATE.put(
    `workspace:${PROJECT.id}:feature`,
    JSON.stringify({
      name: "feature",
      remote: WORKSPACE_REMOTE,
      parent: PROJECT.id,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  const mirror = await upsertPushMirror(env.DB, logger, {
    projectId: PROJECT.id,
    namespace: PROJECT.namespace,
    slug: PROJECT.slug,
    repoOwner: OWNER,
    repoName: REPO,
    enabled: true,
    configuredBy: "usr_owner",
  });
  if (!mirror.success) throw mirror.error;

  github = {
    checkRuns: [],
    jobs: new Map(),
    runs: new Map(),
    pulls: new Map(),
    nextPull: 7,
    createdPulls: [],
    closedPulls: [],
    deletedRefs: [],
    calls: [],
    checkRunQueries: [],
  };
  workspaceTip = SHA;
  basePolicy = BASE_POLICY;
  diffText = "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n+hello\n";
  deliveries = 0;
  currentBranch = "";

  vi.mocked(readFileFromRepo).mockImplementation((async (
    remote: string,
    _token: string,
    path: string,
  ) => {
    if (path !== ".stratum/policy.yaml") return { success: true, data: null };
    return {
      success: true,
      data: remote === PROJECT_REMOTE ? basePolicy : "evaluators: []\n",
    };
  }) as unknown as typeof readFileFromRepo);
  vi.mocked(getDiffBetweenRepos).mockImplementation(async () => ({
    success: true,
    data: {
      diff: diffText,
      workspaceOid: workspaceTip,
      workspaceTreeOid: `tree-${workspaceTip}`,
      workspaceSha: workspaceTip,
      baseOid: "c".repeat(40),
      mergeBaseOid: "c".repeat(40),
      behindBy: 0,
      commits: [],
    },
  }));
  vi.mocked(getCommitLogPreferNative).mockImplementation((async (
    _artifacts: unknown,
    remote: string,
  ) => ({
    success: true,
    data: [{ sha: remote === WORKSPACE_REMOTE ? workspaceTip : "c".repeat(40) }],
  })) as unknown as typeof getCommitLogPreferNative);
  vi.mocked(resolveGitHubToken).mockImplementation(async () => ({
    success: true,
    data: { token: "installation-token-for-tests", source: "app" },
  }));
  vi.mocked(resolveLocalTip).mockImplementation(async () => ({
    success: true,
    data: workspaceTip,
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => fakeGitHubFetch(input, init)),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Open a change in forge mode and remember the branch its checks run from. */
async function openForgeChange(): Promise<string> {
  const id = await createChange();
  currentBranch = `stratum/checks/${id}`;
  return id;
}

describe("sending a change to GitHub", () => {
  it("pushes the evaluated revision to a reserved branch and opens a draft pull request", async () => {
    const id = await openForgeChange();

    expect(vi.mocked(pushChangeBranch)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pushChangeBranch).mock.calls[0]?.[1]).toMatchObject({
      branch: `stratum/checks/${id}`,
      expectedTip: SHA,
      defaultBranch: "main",
      github: { owner: OWNER, repo: REPO },
    });
    expect(github.createdPulls).toEqual([
      expect.objectContaining({ head: `stratum/checks/${id}`, base: "main", draft: true }),
    ]);
    // One queued run per declared name, on the evaluated revision.
    const checks = await listChecks(id);
    expect(statuses(checks)).toEqual(Object.fromEntries(NAMES.map((name) => [name, "queued"])));
    expect(checks.every((check) => check.revision === SHA)).toBe(true);
    // The token is narrowed to the mirror repository, with the write it needs.
    expect(vi.mocked(resolveGitHubToken)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: OWNER,
        repo: REPO,
        repoScope: expect.objectContaining({
          permissions: { contents: "write", pull_requests: "write" },
        }),
      }),
      expect.anything(),
    );
  });

  it("refuses to send a revision the workspace has moved past", async () => {
    vi.mocked(resolveLocalTip).mockImplementation(async () => ({
      success: true,
      data: OTHER_SHA,
    }));
    const id = await openForgeChange();
    expect(vi.mocked(pushChangeBranch)).not.toHaveBeenCalled();
    const checks = await listChecks(id);
    expect(checks.every((check) => check.status === "errored")).toBe(true);
    expect(checks[0]?.summary).toContain("moved past the evaluated revision");
  });

  it("does nothing in layer mode, and the gate says where the checks run", async () => {
    raw.prepare("UPDATE push_mirrors SET enabled = 0").run();
    const id = await createChange();
    expect(vi.mocked(pushChangeBranch)).not.toHaveBeenCalled();
    expect(github.createdPulls).toEqual([]);
    expect(await listChecks(id)).toEqual([]);
    const merged = await mergeChange(id);
    expect(merged.status).toBe(403);
    // By design: in layer mode the change merges on GitHub, and the reason
    // says so plainly rather than reading as a fault.
    expect(merged.body.reasons).toEqual(
      NAMES.map((name) => missingGitHubCheckReason(name, "layer")),
    );
    expect(merged.body.reasons?.[0]).toBe(
      "Required check 'Lint' runs on GitHub Actions, and this project merges on GitHub (layer mode): merge the change's pull request on GitHub, where branch protection gates on the same job. Stratum fills GitHub checks itself only for a project that mirrors to GitHub (forge mode)",
    );
  });
});

describe("filling checks from GitHub", () => {
  it("merges a change whose four checks passed on GitHub", async () => {
    const id = await openForgeChange();
    expect((await mergeChange(id)).status).toBe(403);

    passAll();
    expect(await checkRunEvent()).toBe(200);

    const checks = await listChecks(id);
    expect(statuses(checks)).toEqual(Object.fromEntries(NAMES.map((name) => [name, "passed"])));
    expect(checks[0]?.detailsUrl).toMatch(/^https:\/\/github\.com\/acme\/app\/actions\/runs\//);
    expect((await mergeChange(id)).status).toBe(200);
  });

  it("refuses a change with a failing check, naming it", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    actionsJob("Unit Tests", { conclusion: "failure" });
    await checkRunEvent();

    const merged = await mergeChange(id);
    expect(merged.status).toBe(403);
    expect(merged.body.reasons).toContain("Required check 'Unit Tests' failed");
  });

  it("refuses a change with a check GitHub never ran", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Unit Tests"]);
    await checkRunEvent();

    const merged = await mergeChange(id);
    expect(merged.status).toBe(403);
    expect(merged.body.reasons).toEqual(["Required check 'Integration Tests' is queued"]);
  });

  it("refuses a change with a check still running on GitHub", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Unit Tests"]);
    actionsJob("Integration Tests", { status: "in_progress" });
    await checkRunEvent();

    expect(statuses(await listChecks(id))["Integration Tests"]).toBe("running");
    const merged = await mergeChange(id);
    expect(merged.body.reasons).toEqual(["Required check 'Integration Tests' is still running"]);
  });

  it("ignores results for any other commit", async () => {
    const id = await openForgeChange();
    passAll(NAMES.map(String));
    // Move every result onto another commit, as a push of something else would.
    for (const run of github.checkRuns) run.head_sha = OTHER_SHA;
    for (const job of github.jobs.values()) job.head_sha = OTHER_SHA;
    expect(await checkRunEvent(OTHER_SHA)).toBe(200);
    expect(await checkRunEvent(SHA)).toBe(200);

    expect(statuses(await listChecks(id))).toEqual(
      Object.fromEntries(NAMES.map((name) => [name, "queued"])),
    );
    expect((await mergeChange(id)).status).toBe(403);
  });

  it("errors a check GitHub cancelled or skipped: a required check must succeed", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check"]);
    actionsJob("Unit Tests", { conclusion: "cancelled" });
    actionsJob("Integration Tests", { conclusion: "skipped" });
    await checkRunEvent();

    const checks = statuses(await listChecks(id));
    expect(checks["Unit Tests"]).toBe("errored");
    expect(checks["Integration Tests"]).toBe("errored");
    const merged = await mergeChange(id);
    expect(merged.body.reasons).toEqual([
      "Required check 'Unit Tests' errored",
      "Required check 'Integration Tests' errored",
    ]);
  });

  it("a newer run of a job replaces an older one, and an older one never comes back", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    actionsJob("Unit Tests", { conclusion: "failure", id: 5000 });
    await checkRunEvent();
    expect(statuses(await listChecks(id))["Unit Tests"]).toBe("failed");

    // Re-run on GitHub: a new job with a higher id.
    actionsJob("Unit Tests", { conclusion: "success", id: 6000 });
    await checkRunEvent();
    const units = (await listChecks(id)).filter((check) => check.name === "Unit Tests");
    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({ status: "passed", attempt: 2 });
    expect((await mergeChange(id)).status).toBe(200);
  });

  it("gives a job re-run on GitHub the entry's deadline, a shorter one included", async () => {
    basePolicy = BASE_POLICY.replace(
      `workflows: ["${WORKFLOW}"]`,
      `workflows: ["${WORKFLOW}"]\n    deadlineMs: 120000`,
    );
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    actionsJob("Unit Tests", { conclusion: "failure", id: 5000 });
    await checkRunEvent();
    actionsJob("Unit Tests", { conclusion: "success", id: 6000 });
    await checkRunEvent();

    const rows = raw
      .prepare(
        "SELECT attempt, created_at, deadline_at FROM checks WHERE change_id = ? AND name = 'Unit Tests' ORDER BY attempt",
      )
      .all(id) as Array<{ attempt: number; created_at: string; deadline_at: string }>;
    expect(rows.map((row) => row.attempt)).toEqual([1, 2]);
    for (const row of rows) {
      expect(Date.parse(row.deadline_at) - Date.parse(row.created_at)).toBe(120_000);
    }
  });

  it("does not let a late result reopen a check its deadline ended", async () => {
    const id = await openForgeChange();
    raw.prepare("UPDATE checks SET deadline_at = '2000-01-01T00:00:00.000Z'").run();
    passAll();
    await checkRunEvent();
    expect(Object.values(statuses(await listChecks(id))).every((s) => s === "queued")).toBe(true);
    // The deadline sweep then ends them; a result after that changes nothing.
    await sweepOverdueChecks(env, logger);
    await checkRunEvent();
    expect(Object.values(statuses(await listChecks(id))).every((s) => s === "errored")).toBe(true);
    expect((await mergeChange(id)).status).toBe(403);
  });

  it("fills checks from the sweep when the webhook never arrives", async () => {
    const id = await openForgeChange();
    passAll();
    const swept = await sweepGitHubChecks(env, logger);
    expect(swept.read).toBe(1);
    expect(Object.values(statuses(await listChecks(id))).every((s) => s === "passed")).toBe(true);
  });
});

describe("what counts as a GitHub result", () => {
  it("does not count another App's check run with the right name", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    github.checkRuns.push({
      id: 9001,
      name: "Unit Tests",
      head_sha: SHA,
      status: "completed",
      conclusion: "success",
      app: { id: 999, slug: "some-other-ci" },
    });
    await checkRunEvent();
    expect(statuses(await listChecks(id))["Unit Tests"]).toBe("queued");
    expect((await mergeChange(id)).status).toBe(403);
  });

  it("does not count a check run a workflow created through the API: it has no job", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    // `github.rest.checks.create` with the job's token: app is github-actions,
    // but GitHub has no Actions job with that id.
    apiCheckRun("Unit Tests", 9002, "success");
    await checkRunEvent();
    expect(statuses(await listChecks(id))["Unit Tests"]).toBe("queued");
    expect(github.calls).toContain(`GET /repos/${OWNER}/${REPO}/actions/jobs/9002`);
    expect((await mergeChange(id)).status).toBe(403);
  });

  it("does not let an untrusted newer run hide the trusted result", async () => {
    const id = await openForgeChange();
    passAll();
    apiCheckRun("Unit Tests", 999_999);
    await checkRunEvent();
    expect(statuses(await listChecks(id))["Unit Tests"]).toBe("passed");
  });

  it("does not count a job from a workflow the policy does not name", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    actionsJob("Unit Tests", { path: ".github/workflows/added-by-the-change.yml" });
    await checkRunEvent();
    expect(statuses(await listChecks(id))["Unit Tests"]).toBe("queued");
  });

  it("does not count a job from a run of another event, branch or repository", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    actionsJob("Unit Tests", { event: "push" });
    actionsJob("Unit Tests", { branch: "someone-else" });
    actionsJob("Unit Tests", { headRepo: "fork/app" });
    await checkRunEvent();
    expect(statuses(await listChecks(id))["Unit Tests"]).toBe("queued");
  });

  it("does not pass a check whose job disagrees with its check run", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    actionsJob("Unit Tests", { conclusion: "success", jobConclusion: "failure" });
    await checkRunEvent();
    expect(statuses(await listChecks(id))["Unit Tests"]).toBe("failed");
  });

  it("refuses a signed callback for a GitHub check, even with a project secret named like it", async () => {
    const id = await openForgeChange();
    const secret = fakeCredential("project-secret-", "abcdef0123");
    const stored = await putSecret(env.DB, logger, env, {
      projectId: PROJECT.id,
      name: "GITHUB_ACTIONS",
      value: secret,
      actorId: "usr_owner",
    });
    if (!stored.success) throw stored.error;
    const check = (await listChecks(id))[0];
    if (!check) throw new Error("no check");
    const body = JSON.stringify({
      checkRunId: check.id,
      headSha: SHA,
      status: "passed",
      sequence: 1,
    });
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/checks/${check.id}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Stratum-Signature": `sha256=${await hmacSha256Hex(secret, body)}`,
        },
        body,
      }),
      env,
    );
    expect(res.status).toBe(401);
    expect(statuses(await listChecks(id))[check.name]).toBe("queued");
  });
});

describe("a flood of check runs with a job's name", () => {
  it("finds the job's run behind more runs than one page, newer untrusted ones and another App's", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    // Older runs created through the API: they fill GitHub's first page, so
    // the job's run is on the second.
    for (let i = 0; i < 120; i++) apiCheckRun("Unit Tests", 20_000 + i);
    actionsJob("Unit Tests", { id: 50_000 });
    // Newer runs created through the API, more than the five candidates once
    // verified, and another App's runs, more than three pages once read.
    for (let i = 0; i < 40; i++) apiCheckRun("Unit Tests", 60_000 + i);
    for (let i = 0; i < 1_200; i++) {
      github.checkRuns.push({
        id: 70_000 + i,
        name: "Unit Tests",
        head_sha: SHA,
        status: "completed",
        conclusion: "failure",
        app: { id: 999, slug: "some-other-ci" },
      });
    }
    await checkRunEvent();

    expect(statuses(await listChecks(id))["Unit Tests"]).toBe("passed");
    expect((await mergeChange(id)).status).toBe(200);
    // Read by name, through GitHub Actions' App, every attempt, page by page.
    const units = github.checkRunQueries.filter((q) => q.get("check_name") === "Unit Tests");
    expect(units.map((q) => q.get("page"))).toEqual(["1", "2"]);
    expect(units.every((q) => q.get("app_id") === String(GITHUB_ACTIONS_APP_ID))).toBe(true);
    expect(units.every((q) => q.get("filter") === "all")).toBe(true);
  });

  it("errors the check, saying why, when more newer runs than it verifies hide the job's", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    actionsJob("Unit Tests", { id: 50_000 });
    for (let i = 0; i <= MAX_VERIFICATIONS_PER_NAME; i++) apiCheckRun("Unit Tests", 60_000 + i);
    const before = github.calls.length;
    await checkRunEvent();

    const unit = (await listChecks(id)).find((check) => check.name === "Unit Tests");
    expect(unit?.status).toBe("errored");
    expect(unit?.summary).toContain("Too many check runs");
    const jobReads = github.calls.slice(before).filter((call) => call.includes("/actions/jobs/"));
    // Three other names, one job each, and the bound for this one.
    expect(jobReads.length).toBe(3 + MAX_VERIFICATIONS_PER_NAME);
    const merged = await mergeChange(id);
    expect(merged.status).toBe(403);
    expect(merged.body.reasons).toEqual(["Required check 'Unit Tests' errored"]);
  });

  it("errors the check, saying why, when the commit has more runs of the name than it reads", async () => {
    const id = await openForgeChange();
    passAll(["Lint", "Type Check", "Integration Tests"]);
    actionsJob("Unit Tests", { id: 50_000 });
    for (let i = 0; i < 1_000; i++) apiCheckRun("Unit Tests", 60_000 + i);
    await checkRunEvent();

    const unit = (await listChecks(id)).find((check) => check.name === "Unit Tests");
    expect(unit?.status).toBe("errored");
    expect(unit?.summary).toContain("Too many check runs");
    expect(unit?.summary).toContain("more than 1000 GitHub Actions check runs named 'Unit Tests'");
    expect((await mergeChange(id)).status).toBe(403);
  });

  it("does not let a flood after a pass keep that pass: the check is errored once, not every pass", async () => {
    const id = await openForgeChange();
    passAll();
    await checkRunEvent();
    expect(statuses(await listChecks(id))["Unit Tests"]).toBe("passed");

    for (let i = 0; i <= MAX_VERIFICATIONS_PER_NAME; i++) apiCheckRun("Unit Tests", 600_000 + i);
    await checkRunEvent();
    await checkRunEvent();
    const units = (await listChecks(id)).filter((check) => check.name === "Unit Tests");
    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({ status: "errored", attempt: 2 });
    expect((await mergeChange(id)).status).toBe(403);
  });
});

describe("credentials", () => {
  it("never puts the installation token in a URL or a log line", async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => {
      lines.push(
        args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
      );
    };
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(capture),
    );
    try {
      const id = await openForgeChange();
      passAll(["Lint", "Type Check"]);
      actionsJob("Unit Tests", { conclusion: "failure" });
      await checkRunEvent();
      raw.prepare("UPDATE changes SET status = 'rejected' WHERE id = ?").run(id);
      await sweepGitHubChecks(env, logger);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const fetched = vi.mocked(globalThis.fetch).mock.calls.map(([input]) => String(input));
    expect(fetched.length).toBeGreaterThan(0);
    expect(fetched.some((url) => url.includes("installation-token-for-tests"))).toBe(false);
    expect(lines.some((line) => line.includes("installation-token-for-tests"))).toBe(false);
    const loggedWith = JSON.stringify(vi.mocked(logger.warn).mock.calls);
    expect(loggedWith).not.toContain("installation-token-for-tests");
  });
});

describe("the webhook route", () => {
  it("refuses a delivery with a bad signature and reads nothing", async () => {
    await openForgeChange();
    passAll();
    const before = github.calls.length;
    expect(await deliver("check_run", { check_run: { head_sha: SHA } }, { secret: "wrong" })).toBe(
      401,
    );
    expect(github.calls.length).toBe(before);
  });

  it("ignores a delivery that did not come through the App's installation on the mirror", async () => {
    const id = await openForgeChange();
    passAll();
    const before = github.calls.length;
    expect(
      await deliver("check_run", {
        action: "completed",
        installation: { id: 1 },
        check_run: { head_sha: SHA },
      }),
    ).toBe(200);
    expect(github.calls.length).toBe(before);
    expect(statuses(await listChecks(id)).Lint).toBe("queued");
  });

  it("treats workflow_run as a trigger too", async () => {
    const id = await openForgeChange();
    passAll();
    await deliver("workflow_run", { action: "completed", workflow_run: { head_sha: SHA } });
    expect(statuses(await listChecks(id)).Lint).toBe("passed");
  });

  it("reads nothing for a job that only started, and only the job a finished one names", async () => {
    const id = await openForgeChange();
    passAll();
    const before = github.calls.length;
    await deliver("check_run", { action: "created", check_run: { head_sha: SHA, name: "Lint" } });
    expect(github.calls.length).toBe(before);

    await deliver("check_run", {
      action: "completed",
      check_run: { head_sha: SHA, name: "Lint" },
    });
    const after = statuses(await listChecks(id));
    expect(after.Lint).toBe("passed");
    expect(after["Unit Tests"]).toBe("queued");

    // A name the policy does not declare reads nothing at all.
    const calls = github.calls.length;
    await deliver("check_run", {
      action: "completed",
      check_run: { head_sha: SHA, name: "PR Requirements" },
    });
    expect(github.calls.slice(calls).some((call) => call.includes("/actions/"))).toBe(false);
  });

  it("never imports Stratum's own checks pull request as an external change", async () => {
    raw.prepare("UPDATE push_mirrors SET accept_pull_requests = 1").run();
    const id = await openForgeChange();
    await deliver("pull_request", {
      action: "opened",
      number: 7,
      pull_request: {
        number: 7,
        title: "Stratum checks: Retry the flaky upload",
        user: { login: "stratum-eng[bot]" },
        head: { ref: `stratum/checks/${id}`, sha: SHA, repo: { full_name: `${OWNER}/${REPO}` } },
        base: { ref: "main", repo: { full_name: `${OWNER}/${REPO}` } },
      },
    });
    const external = raw.prepare("SELECT COUNT(*) AS n FROM external_pull_requests").get() as {
      n: number;
    };
    expect(external.n).toBe(0);
  });
});

describe("cleanup", () => {
  it("closes the pull request and deletes the branch once the change is rejected", async () => {
    const id = await openForgeChange();
    const rejected = await api("POST", `/api/changes/${id}/reject`, {});
    expect(rejected.status).toBe(200);
    const swept = await sweepGitHubChecks(env, logger);
    expect(swept.closed).toBe(1);
    expect(github.closedPulls).toEqual([7]);
    expect(github.deletedRefs).toEqual([`stratum/checks/${id}`]);
    const row = raw
      .prepare("SELECT state FROM github_check_branches WHERE change_id = ?")
      .get(id) as { state: string };
    expect(row.state).toBe("closed");
    // Done once: a second sweep touches nothing.
    await sweepGitHubChecks(env, logger);
    expect(github.closedPulls).toEqual([7]);
  });

  it("closes the pull request and deletes the branch once the change merges", async () => {
    const id = await openForgeChange();
    raw.prepare("UPDATE changes SET status = 'merged' WHERE id = ?").run(id);
    await sweepGitHubChecks(env, logger);
    expect(github.closedPulls).toEqual([7]);
    expect(github.deletedRefs).toEqual([`stratum/checks/${id}`]);
  });

  it("leaves a branch a new evaluation pushed after the cleanup selected it", async () => {
    const id = await openForgeChange();
    const open = raw.prepare("SELECT status FROM changes WHERE id = ?").get(id) as {
      status: string;
    };
    raw.prepare("UPDATE changes SET status = 'rejected' WHERE id = ?").run(id);
    const listed = await listGitHubCheckBranchesToClose(env.DB, logger, 10);
    if (!listed.success || listed.data[0] === undefined) throw new Error("nothing to close");
    const selected = listed.data[0];

    // Evaluated again: the change is open and its branch pushed once more.
    raw.prepare("UPDATE changes SET status = ? WHERE id = ?").run(open.status, id);
    const pushed = await recordGitHubCheckPush(env.DB, logger, {
      changeId: id,
      projectId: PROJECT.id,
      repoOwner: OWNER,
      repoName: REPO,
      headSha: SHA,
      workflows: [WORKFLOW],
    });
    if (!pushed.success) throw pushed.error;

    expect(await closeGitHubCheckBranch(env, logger, selected)).toBe(false);
    expect(github.closedPulls).toEqual([]);
    expect(github.deletedRefs).toEqual([]);
    const row = raw
      .prepare("SELECT state, generation FROM github_check_branches WHERE change_id = ?")
      .get(id) as { state: string; generation: number };
    expect(row).toEqual({ state: "active", generation: selected.generation + 1 });

    // Nor does a stale record of the cleanup close it.
    const stale = await recordGitHubCheckCleanup(env.DB, logger, selected, { closed: true });
    expect(stale).toEqual({ success: true, data: false });
    const after = raw
      .prepare("SELECT state FROM github_check_branches WHERE change_id = ?")
      .get(id) as { state: string };
    expect(after.state).toBe("active");
  });

  it("reads the branch again before each GitHub call, so a push mid-cleanup keeps its branch", async () => {
    const id = await openForgeChange();
    raw.prepare("UPDATE changes SET status = 'rejected' WHERE id = ?").run(id);
    // The push lands while GitHub closes the pull request.
    github.onClosePull = () => {
      raw
        .prepare("UPDATE github_check_branches SET generation = generation + 1 WHERE change_id = ?")
        .run(id);
    };
    const swept = await sweepGitHubChecks(env, logger);
    expect(swept.closed).toBe(0);
    expect(github.closedPulls).toEqual([7]);
    expect(github.deletedRefs).toEqual([]);
    const row = raw
      .prepare("SELECT state, cleanup_attempts FROM github_check_branches WHERE change_id = ?")
      .get(id) as { state: string; cleanup_attempts: number };
    expect(row).toEqual({ state: "active", cleanup_attempts: 0 });
  });

  it("finds the pull request by its branch when its number could not be recorded", async () => {
    raw.exec(
      "CREATE TRIGGER no_pr_number BEFORE UPDATE OF pr_number ON github_check_branches BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
    );
    // The Worker's own logger (pino) writes its lines to stdout.
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    });
    let id: string;
    try {
      id = await openForgeChange();
    } finally {
      spy.mockRestore();
    }
    // The dispatch stands: the pull request is open and the checks wait on it,
    // and the failed write is logged.
    expect(github.createdPulls).toHaveLength(1);
    expect(Object.values(statuses(await listChecks(id))).every((s) => s === "queued")).toBe(true);
    expect(
      lines.some((line) => line.includes("Could not record the GitHub checks pull request")),
    ).toBe(true);
    const stored = raw
      .prepare("SELECT pr_number FROM github_check_branches WHERE change_id = ?")
      .get(id) as { pr_number: number | null };
    expect(stored.pr_number).toBeNull();

    raw.prepare("UPDATE changes SET status = 'rejected' WHERE id = ?").run(id);
    const swept = await sweepGitHubChecks(env, logger);
    expect(swept.closed).toBe(1);
    expect(github.closedPulls).toEqual([7]);
    expect(github.deletedRefs).toEqual([`stratum/checks/${id}`]);
  });

  it("keeps trying a cleanup GitHub refused, then gives up and keeps the error", async () => {
    const id = await openForgeChange();
    raw.prepare("UPDATE changes SET status = 'rejected' WHERE id = ?").run(id);
    vi.mocked(resolveGitHubToken).mockImplementation(async () => {
      const { AppError } = await import("../src/utils/errors");
      return { success: false, error: new AppError("no", "GITHUB_APP_NOT_INSTALLED", 404) };
    });
    for (let i = 0; i < 5; i++) await sweepGitHubChecks(env, logger);
    const row = raw
      .prepare("SELECT state, cleanup_attempts, last_error FROM github_check_branches")
      .get() as { state: string; cleanup_attempts: number; last_error: string };
    expect(row).toMatchObject({ state: "closed", cleanup_attempts: 5 });
    expect(row.last_error).toContain("GITHUB_APP_NOT_INSTALLED");
  });
});

describe("deleting the project (SI-310)", () => {
  it("closes the pull request and deletes the branch of a change still open", async () => {
    const id = await openForgeChange();
    const result = await closeGitHubCheckBranchesForDeletion(env, logger, PROJECT.id);
    expect(result).toEqual({ closed: 1, residuals: [] });
    expect(github.closedPulls).toEqual([7]);
    expect(github.deletedRefs).toEqual([`stratum/checks/${id}`]);
  });

  it("names each branch it could not close, for the deletion to report", async () => {
    const id = await openForgeChange();
    vi.mocked(resolveGitHubToken).mockImplementation(async () => {
      const { AppError } = await import("../src/utils/errors");
      return { success: false, error: new AppError("no", "GITHUB_APP_NOT_INSTALLED", 404) };
    });
    const result = await closeGitHubCheckBranchesForDeletion(env, logger, PROJECT.id);
    expect(result).toEqual({
      closed: 0,
      residuals: [`github:checks-branch:${OWNER}/${REPO}:stratum/checks/${id}`],
    });
    expect(github.closedPulls).toEqual([]);
    expect(github.deletedRefs).toEqual([]);
  });

  it("does nothing for a project with no open checks branches", async () => {
    const result = await closeGitHubCheckBranchesForDeletion(env, logger, PROJECT.id);
    expect(result).toEqual({ closed: 0, residuals: [] });
    expect(resolveGitHubToken).not.toHaveBeenCalled();
  });

  it("leaves another project's branches alone", async () => {
    await openForgeChange();
    const result = await closeGitHubCheckBranchesForDeletion(env, logger, "another-project");
    expect(result).toEqual({ closed: 0, residuals: [] });
    expect(github.closedPulls).toEqual([]);
  });
});

describe("a change that edits .github/", () => {
  beforeEach(() => {
    diffText =
      "diff --git a/.github/workflows/pr-checks.yml b/.github/workflows/pr-checks.yml\n--- a/.github/workflows/pr-checks.yml\n+++ b/.github/workflows/pr-checks.yml\n+      - run: exit 0\n";
  });

  it("is not sent to GitHub on evaluation, and says a person sends it", async () => {
    const id = await openForgeChange();
    expect(vi.mocked(pushChangeBranch)).not.toHaveBeenCalled();
    expect(github.createdPulls).toEqual([]);
    const checks = await listChecks(id);
    expect(checks.every((check) => check.status === "errored")).toBe(true);
    expect(checks[0]?.summary).toContain("A person signed in to Stratum sends it");
  });

  it("is sent when a person re-runs one of its checks", async () => {
    const id = await openForgeChange();
    const check = (await listChecks(id))[0];
    if (!check) throw new Error("no check");
    const rerun = await api("POST", `/api/changes/${id}/checks/${check.id}/rerun`, {});
    expect(rerun.status).toBe(202);
    expect(vi.mocked(pushChangeBranch)).toHaveBeenCalledTimes(1);
    expect(Object.values(statuses(await listChecks(id))).every((s) => s === "queued")).toBe(true);
  });

  it("needs a human approval to merge in forge mode, even with every check passed", async () => {
    const id = await openForgeChange();
    const check = (await listChecks(id))[0];
    if (!check) throw new Error("no check");
    await api("POST", `/api/changes/${id}/checks/${check.id}/rerun`, {});
    passAll();
    await checkRunEvent();
    expect(Object.values(statuses(await listChecks(id))).every((s) => s === "passed")).toBe(true);

    const blocked = await mergeChange(id);
    expect(blocked.status).toBe(403);
    expect(blocked.body.reasons).toEqual(["Requires 1 approval, has 0"]);

    // Another person's approval, as `POST /changes/:id/reviews` records it.
    raw
      .prepare(
        "INSERT INTO change_reviews (id, change_id, reviewer_id, verdict, created_at) VALUES (?, ?, ?, 'approve', ?)",
      )
      .run("rev_1", id, "usr_reviewer", new Date().toISOString());
    expect((await mergeChange(id)).status).toBe(200);
  });

  it("needs no extra approval in layer mode", async () => {
    raw.prepare("UPDATE push_mirrors SET enabled = 0").run();
    basePolicy = "evaluators: []\n";
    const id = await createChange();
    expect((await mergeChange(id)).status).toBe(200);
  });
});

describe("the policy entry", () => {
  const parse = (text: string) => parsePolicyContent(text, "yaml", logger);

  it("accepts job names as GitHub shows them, and requiredChecks may name them", () => {
    const parsed = parse(BASE_POLICY);
    expect(parsed.status).toBe("ok");
    if (parsed.status === "ok") {
      expect(parsed.policy.evaluators).toEqual([
        { type: "github_checks", checks: NAMES, workflows: [WORKFLOW] },
      ]);
      expect(parsed.policy.merge?.requiredChecks).toEqual(NAMES);
    }
  });

  it.each([
    ["no workflows", "checks: [Lint]"],
    ["a workflow outside .github/workflows", "checks: [Lint]\n    workflows: [ci.yml]"],
    ["a nested workflow path", "checks: [Lint]\n    workflows: [.github/workflows/a/b.yml]"],
    ["no checks", `workflows: [${WORKFLOW}]`],
    ["a name with a newline", `checks: ["Lint\\nTests"]\n    workflows: [${WORKFLOW}]`],
  ])("fails the file closed on %s", (_label, body) => {
    expect(parse(`evaluators:\n  - type: github_checks\n    ${body}\n`).status).toBe("malformed");
  });

  it("refuses a name a checks entry also declares", () => {
    const parsed = parse(`
evaluators:
  - type: checks
    url: https://ci.example.com
    secretRef: WEBHOOK_CI
    checks: [lint]
  - type: github_checks
    checks: [lint]
    workflows: [${WORKFLOW}]
`);
    expect(parsed.status).toBe("malformed");
  });

  it("refuses two github_checks entries", () => {
    const entry = `  - type: github_checks\n    checks: [Lint]\n    workflows: [${WORKFLOW}]\n`;
    expect(parse(`evaluators:\n${entry}${entry.replace("Lint", "Tests")}`).status).toBe(
      "malformed",
    );
  });

  it("refuses a required name nothing declares", () => {
    expect(
      parse(`
evaluators:
  - type: github_checks
    checks: [Lint]
    workflows: [${WORKFLOW}]
merge:
  requiredChecks: ["Unit Tests"]
`).status,
    ).toBe("malformed");
  });
});

describe("how GitHub's answers map", () => {
  const run = (status: string, conclusion: string | null): GitHubCheckRunFacts => ({
    id: 1,
    name: "Lint",
    headSha: SHA,
    status,
    conclusion,
    appSlug: "github-actions",
  });

  it.each([
    ["completed", "success", "success", "passed"],
    ["completed", "failure", "failure", "failed"],
    ["completed", "timed_out", "timed_out", "failed"],
    ["completed", "cancelled", "cancelled", "errored"],
    ["completed", "skipped", "skipped", "errored"],
    ["completed", "neutral", "neutral", "errored"],
    ["completed", "success", "failure", "failed"],
    ["completed", "success", null, "errored"],
    ["in_progress", null, null, "running"],
    ["queued", null, null, "running"],
  ])("%s/%s with job %s is %s", (status, conclusion, jobConclusion, expected) => {
    expect(
      outcomeOf({
        candidate: run(status, conclusion),
        jobStatus: status,
        jobConclusion,
      }).status,
    ).toBe(expected);
  });

  it("says where a missing GitHub check runs, by the project's mode", () => {
    expect(missingGitHubCheckReason("Lint", "layer")).toContain(
      "this project merges on GitHub (layer mode): merge the change's pull request on GitHub",
    );
    expect(missingGitHubCheckReason("Lint", "forge")).toContain(
      "re-evaluate the change to send it there",
    );
    expect(missingGitHubCheckReason("Lint", "unknown")).toContain(
      "re-evaluate the change if this one does",
    );
  });

  it("reads only well-formed check runs", () => {
    expect(parseCheckRun({ id: "1", name: "x", head_sha: SHA, status: "completed" })).toBeNull();
    expect(
      parseCheckRun({ id: 1, name: "x", head_sha: SHA, status: "completed", app: null }),
    ).toMatchObject({ appSlug: null });
  });
});
