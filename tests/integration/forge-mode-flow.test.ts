/**
 * Forge mode end to end (SI-333): one change from commit to merge in Stratum
 * to the mirror's push, the way the cutover's step 7 runs it.
 *
 * The whole Worker (`src/index.ts`) against a real SQLite D1 with every
 * migration, the real policy parser fed this repository's own `github_checks`
 * entry and `merge.requiredChecks`, the real change, checks, merge, merge
 * freeze and promote routes, the real signed webhook route, the real merge
 * gate, the real push mirror run and the real checks-branch sweep.
 *
 * Faked at the edges, as the per-piece tests fake them:
 * - GitHub's REST API, behind `globalThis.fetch`: check runs, Actions jobs and
 *   workflow runs, pull requests and branch deletion. No call leaves the test.
 * - The two git transports: the push of a change's revision to its checks
 *   branch (`pushChangeBranch`) and the mirror's fast-forward push of the
 *   default branch (`pushRefFastForward`), each recording what it was asked to
 *   push, plus the refs either side advertises.
 * - Artifacts reads (the diff, the policy file, the workspace tip) and the
 *   App's token minting.
 * - The merge backend, which commits the merge and marks the change merged,
 *   as the real one does.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { hmacSha256Hex } from "../../src/evaluation/signing-secret";
import { GITHUB_ACTIONS_APP_ID, sweepGitHubChecks } from "../../src/github/actions-checks";
import { runPushMirror } from "../../src/github/mirror";
import worker from "../../src/index";
import { PROMOTE_REFUSED_FORGE_MODE } from "../../src/services/merge-target";
import { getPushMirror, upsertPushMirror } from "../../src/storage/push-mirrors";
import { setProject } from "../../src/storage/state";
import type { Env, ProjectEntry } from "../../src/types";
import { hashToken } from "../../src/utils/crypto";
import type { Logger } from "../../src/utils/logger";
import { fakeCredential } from "../helpers/fake-credential";
import { makeFakeKV } from "../helpers/fake-kv";
import { makeSqliteD1 } from "../helpers/sqlite-d1";

vi.mock("../../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "tok" })),
    getDiffBetweenRepos: vi.fn(),
    readFileFromRepo: vi.fn(),
    readAdvertisedRefs: vi.fn(),
    // The clone's directory names the repository it came from, so the tip read
    // after it can tell the workspace's clone from the project's.
    cloneRepo: vi.fn(async (remote: string) => ({ success: true, data: { fs: {}, dir: remote } })),
    resolveLocalTip: vi.fn(),
  };
});

vi.mock("../../src/storage/artifacts-reads", async (importActual) => {
  const actual = await importActual<typeof import("../../src/storage/artifacts-reads")>();
  return { ...actual, getCommitLogPreferNative: vi.fn() };
});

vi.mock("../../src/storage/repo-snapshot", async (importActual) => {
  const actual = await importActual<typeof import("../../src/storage/repo-snapshot")>();
  return { ...actual, readRepoSnapshot: vi.fn(async () => ({ success: true, data: null })) };
});

vi.mock("../../src/github/app-auth", async (importActual) => {
  const actual = await importActual<typeof import("../../src/github/app-auth")>();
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

vi.mock("../../src/github/change-branch", async (importActual) => {
  const actual = await importActual<typeof import("../../src/github/change-branch")>();
  return {
    ...actual,
    pushChangeBranch: vi.fn(async () => ({
      pushed: true,
      path: "minimal",
      stats: { upToDate: false },
    })),
  };
});

vi.mock("../../src/github/remote", async (importActual) => {
  const actual = await importActual<typeof import("../../src/github/remote")>();
  return {
    ...actual,
    openGitHubRemote: vi.fn(
      async (_env: unknown, _project: unknown, target: { owner: string; repo: string }) => ({
        success: true,
        data: {
          ...target,
          url: `https://github.com/${target.owner}/${target.repo}.git`,
          token: "installation-token-for-tests",
        },
      }),
    ),
    listGitHubRefs: vi.fn(),
    isAncestor: vi.fn(async () => true),
    pushRefFastForward: vi.fn(),
  };
});

import { pushChangeBranch } from "../../src/github/change-branch";
import { listGitHubRefs, pushRefFastForward } from "../../src/github/remote";
import { getCommitLogPreferNative } from "../../src/storage/artifacts-reads";
import {
  getDiffBetweenRepos,
  readAdvertisedRefs,
  readFileFromRepo,
  resolveLocalTip,
} from "../../src/storage/git-ops";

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
/** The change's evaluated revision, the default branch before the merge, and the merge commit. */
const CHANGE_SHA = "a".repeat(40);
const BASE_SHA = "c".repeat(40);
const MERGE_SHA = "d".repeat(40);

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

// ---------------------------------------------------------------------------
// The policy: this repository's own github_checks entry and required checks
// ---------------------------------------------------------------------------

interface ChecksEntry {
  type: string;
  checks: string[];
  workflows: string[];
  deadlineMs?: number;
}

const repoPolicy = parseYaml(
  readFileSync(new URL("../../.stratum/policy.yaml", import.meta.url), "utf8"),
) as { evaluators: ChecksEntry[]; merge: { requiredChecks: string[] } };
const CHECKS_ENTRY = repoPolicy.evaluators.find((entry) => entry.type === "github_checks");
if (!CHECKS_ENTRY) throw new Error(".stratum/policy.yaml has no github_checks entry");
const REQUIRED = repoPolicy.merge.requiredChecks;
/** The same two parts, and nothing else, so no other gate stands in the way. */
const POLICY = stringifyYaml({
  evaluators: [CHECKS_ENTRY],
  merge: { requiredChecks: REQUIRED },
});
/** A workflow each check is reported from, as GitHub names the run's file. */
const WORKFLOW_OF: Record<string, string> = Object.fromEntries(
  CHECKS_ENTRY.checks.map((name) => [
    name,
    REQUIRED.includes(name)
      ? (CHECKS_ENTRY.workflows.find((w) => w.endsWith("pr-checks.yml")) ??
        CHECKS_ENTRY.workflows[0] ??
        "")
      : (CHECKS_ENTRY.workflows.at(-1) ?? ""),
  ]),
);

// ---------------------------------------------------------------------------
// A GitHub REST API in memory
// ---------------------------------------------------------------------------

interface FakeGitHub {
  checkRuns: Array<Record<string, unknown>>;
  jobs: Map<number, Record<string, unknown>>;
  runs: Map<number, Record<string, unknown>>;
  pulls: Map<number, Record<string, unknown>>;
  nextPull: number;
  closedPulls: number[];
  deletedRefs: string[];
  /** Every request, as `METHOD url`, to prove none left for the network. */
  requests: string[];
}

let github: FakeGitHub;
let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let diffText: string;
let mirrorQueue: unknown[];
let deliveries = 0;
let nextId = 1000;
/** Commits the mirror pushed, as `ref@sha`. */
let mirrorPushes: string[];
/** The default branch as the project's repository and GitHub each advertise it. */
let stratumMain: string;
let githubMain: string;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fakeGitHubFetch(input: RequestInfo | URL, init?: RequestInit): Response {
  const url = new URL(String(input));
  const method = (init?.method ?? "GET").toUpperCase();
  github.requests.push(`${method} ${url.href}`);
  if (url.hostname !== "api.github.com") return json(404, { message: "unexpected host" });
  const prefix = `/repos/${OWNER}/${REPO}`;
  if (!url.pathname.startsWith(prefix)) return json(404, { message: "Not Found" });
  const rest = url.pathname.slice(prefix.length);

  let match = /^\/commits\/([0-9a-f]+)\/check-runs$/.exec(rest);
  if (match && method === "GET") {
    const name = url.searchParams.get("check_name");
    const appId = url.searchParams.get("app_id");
    const runs = github.checkRuns.filter(
      (run) =>
        run.head_sha === match?.[1] &&
        (name === null || run.name === name) &&
        (appId === null || (run.app as { id: number }).id === Number(appId)),
    );
    const perPage = Number(url.searchParams.get("per_page") ?? "30");
    const page = Number(url.searchParams.get("page") ?? "1");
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
    return json(
      200,
      [...github.pulls.values()].filter(
        (pr) => pr.state === "open" && `${OWNER}:${(pr.head as { ref: string }).ref}` === head,
      ),
    );
  }
  if (rest === "/pulls" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const number = github.nextPull++;
    const pr = {
      number,
      state: "open",
      draft: body.draft,
      title: body.title,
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

/**
 * One job of a GitHub Actions workflow run on the change's checks branch: a
 * check run owned by GitHub Actions, the job behind it and its workflow run.
 */
function job(
  changeId: string,
  name: string,
  opts: { status?: "queued" | "in_progress" | "completed"; conclusion?: string } = {},
): void {
  const id = ++nextId;
  const runId = id + 500_000;
  const status = opts.status ?? "completed";
  const conclusion = status === "completed" ? (opts.conclusion ?? "success") : null;
  github.checkRuns.push({
    id,
    name,
    head_sha: CHANGE_SHA,
    status,
    conclusion,
    app: { id: GITHUB_ACTIONS_APP_ID, slug: "github-actions" },
  });
  github.jobs.set(id, {
    id,
    run_id: runId,
    name,
    head_sha: CHANGE_SHA,
    status,
    conclusion,
    check_run_url: `https://api.github.com/repos/${OWNER}/${REPO}/check-runs/${id}`,
    html_url: `https://github.com/${OWNER}/${REPO}/actions/runs/${runId}/job/${id}`,
  });
  github.runs.set(runId, {
    id: runId,
    path: WORKFLOW_OF[name],
    event: "pull_request",
    head_sha: CHANGE_SHA,
    head_branch: `stratum/checks/${changeId}`,
    head_repository: { full_name: `${OWNER}/${REPO}` },
  });
}

// ---------------------------------------------------------------------------
// Driving the Worker
// ---------------------------------------------------------------------------

async function api<T>(method: string, path: string, body?: unknown) {
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { ...AUTH, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  );
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}

/** A signed `check_run` completed delivery, as GitHub sends one when a job finishes. */
async function checkRunCompleted(): Promise<number> {
  const body = JSON.stringify({
    action: "completed",
    check_run: { id: 1, head_sha: CHANGE_SHA },
    repository: { owner: { login: OWNER }, name: REPO },
    installation: { id: INSTALLATION },
  });
  const signature = await hmacSha256Hex(WEBHOOK_SECRET, body);
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-hub-signature-256": `sha256=${signature}`,
        "x-github-event": "check_run",
        "x-github-delivery": `delivery-${++deliveries}`,
      },
      body,
    }),
    env,
  );
  return res.status;
}

async function openChange(): Promise<string> {
  const res = await api<{ change: { id: string; status: string } }>(
    "POST",
    "/api/projects/@owner%2Fapp/changes",
    { workspace: "feature", title: "Retry the flaky upload" },
  );
  expect([201, 202]).toContain(res.status);
  return res.body.change.id;
}

async function checks(changeId: string): Promise<Record<string, string>> {
  const res = await api<{ checks: Array<{ name: string; status: string }> }>(
    "GET",
    `/api/changes/${changeId}/checks`,
  );
  expect(res.status).toBe(200);
  return Object.fromEntries(res.body.checks.map((check) => [check.name, check.status]));
}

function merge(changeId: string) {
  return api<{ merged?: boolean; commit?: string; code?: string; reasons?: string[] }>(
    "POST",
    `/api/changes/${changeId}/merge`,
  );
}

function setFreeze(frozen: boolean) {
  return api<{ code?: string }>("POST", "/api/projects/@owner/app/merge-freeze", {
    frozen,
    ...(frozen ? { reason: "Cutover dry run" } : {}),
  });
}

function passRequired(changeId: string): void {
  for (const name of REQUIRED) job(changeId, name);
}

function rows<T>(sql: string, ...binds: string[]): T[] {
  return raw.prepare(sql).all(...binds) as T[];
}

beforeEach(async () => {
  vi.clearAllMocks();
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  mirrorQueue = [];
  mirrorPushes = [];
  stratumMain = BASE_SHA;
  githubMain = BASE_SHA;
  diffText = "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n+hello\n";
  github = {
    checkRuns: [],
    jobs: new Map(),
    runs: new Map(),
    pulls: new Map(),
    nextPull: 7,
    closedPulls: [],
    deletedRefs: [],
    requests: [],
  };

  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    ARTIFACTS: {} as Env["ARTIFACTS"],
    DEPLOY_SECRET_KEY: fakeCredential("test-deploy-secret-key-", "0123456789abcdef"),
    APP_URL: ORIGIN,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    MIRROR_QUEUE: { send: async (message: unknown) => void mirrorQueue.push(message) },
    // The merge backend: lands the merge commit on the default branch and
    // marks the change merged, as the real one does in one step.
    MERGE_QUEUE: {
      idFromName: () => "do-id",
      get: () => ({
        merge: async (changeId: string) => {
          stratumMain = MERGE_SHA;
          raw
            .prepare("UPDATE changes SET status = 'merged', merged_at = ? WHERE id = ?")
            .run(new Date().toISOString(), changeId);
          return { success: true, transitioned: true, commit: MERGE_SHA };
        },
      }),
    },
  } as unknown as Env;

  await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .bind("usr_owner", "owner@test", "owner", await hashToken(TOKEN))
    .run();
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

  vi.mocked(readFileFromRepo).mockImplementation((async (
    remote: string,
    _token: string,
    path: string,
  ) => {
    if (path !== ".stratum/policy.yaml") return { success: true, data: null };
    return { success: true, data: remote === PROJECT_REMOTE ? POLICY : "evaluators: []\n" };
  }) as unknown as typeof readFileFromRepo);
  vi.mocked(getDiffBetweenRepos).mockImplementation(async () => ({
    success: true,
    data: {
      diff: diffText,
      workspaceOid: CHANGE_SHA,
      workspaceTreeOid: `tree-${CHANGE_SHA}`,
      workspaceSha: CHANGE_SHA,
      baseOid: BASE_SHA,
      mergeBaseOid: BASE_SHA,
      behindBy: 0,
      commits: [],
    },
  }));
  vi.mocked(getCommitLogPreferNative).mockImplementation((async (
    _artifacts: unknown,
    remote: string,
  ) => ({
    success: true,
    data: [{ sha: remote === WORKSPACE_REMOTE ? CHANGE_SHA : stratumMain }],
  })) as unknown as typeof getCommitLogPreferNative);
  // The checks dispatch clones the workspace; the mirror clones the project.
  vi.mocked(resolveLocalTip).mockImplementation(async (_fs, dir) => ({
    success: true,
    data: dir === PROJECT_REMOTE ? stratumMain : CHANGE_SHA,
  }));
  vi.mocked(readAdvertisedRefs).mockImplementation(async () => ({
    success: true,
    data: { branches: { main: stratumMain }, tags: {}, peeledTags: {} },
  }));
  vi.mocked(listGitHubRefs).mockImplementation(async () => ({
    success: true,
    data: { branches: { main: githubMain }, tags: {} },
  }));
  vi.mocked(pushRefFastForward).mockImplementation(async (_fs, _dir, _remote, ref) => {
    mirrorPushes.push(`${ref}@${stratumMain}`);
    githubMain = stratumMain;
    return { success: true, data: { status: "pushed" } };
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => fakeGitHubFetch(input, init)),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------

describe("forge mode, end to end (SI-333)", () => {
  it("uses the repository's own checks policy", () => {
    expect(REQUIRED.length).toBeGreaterThan(0);
    for (const name of REQUIRED) expect(CHECKS_ENTRY.checks).toContain(name);
    expect(CHECKS_ENTRY.workflows.length).toBeGreaterThan(0);
  });

  it("takes a change from commit to merge in Stratum to the mirror's push", async () => {
    // 2. Creating the change sends its revision to a reserved branch and opens
    //    a draft pull request there for the checks to run on.
    const id = await openChange();
    const branch = `stratum/checks/${id}`;
    expect(vi.mocked(pushChangeBranch)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pushChangeBranch).mock.calls[0]?.[1]).toMatchObject({
      branch,
      expectedTip: CHANGE_SHA,
      github: { owner: OWNER, repo: REPO },
    });
    const pull = github.pulls.get(7);
    expect(pull).toMatchObject({ state: "open", draft: true, head: { ref: branch } });
    expect(await checks(id)).toEqual(
      Object.fromEntries(CHECKS_ENTRY.checks.map((name) => [name, "queued"])),
    );

    // 3. The jobs start: the change is not mergeable while they run.
    for (const name of REQUIRED) job(id, name, { status: "in_progress" });
    expect(await checkRunCompleted()).toBe(200);
    for (const name of REQUIRED) expect((await checks(id))[name]).toBe("running");
    const running = await merge(id);
    expect(running.status).toBe(403);
    expect(running.body.reasons?.length).toBe(REQUIRED.length);

    // ...then pass: the required checks read passed and the merge gate opens.
    github.checkRuns = [];
    github.jobs.clear();
    github.runs.clear();
    passRequired(id);
    expect(await checkRunCompleted()).toBe(200);
    const passed = await checks(id);
    for (const name of REQUIRED) expect(passed[name]).toBe("passed");

    // Promoting to a GitHub pull request is refused: in forge mode the change
    // merges in Stratum.
    const promoted = await api<{ code?: string; error?: string }>(
      "POST",
      `/api/changes/${id}/github-pr`,
      {},
    );
    expect(promoted.status).toBe(409);
    expect(promoted.body).toMatchObject({
      code: "PUSH_MIRROR_ENABLED",
      error: PROMOTE_REFUSED_FORGE_MODE,
    });
    expect(github.pulls.size).toBe(1);

    // 4. Merge in Stratum.
    const merged = await merge(id);
    expect(merged.status).toBe(200);
    expect(merged.body).toMatchObject({ merged: true, commit: MERGE_SHA });
    expect(
      rows<{ payload: string }>("SELECT payload FROM events WHERE type = 'change.merged'"),
    ).toHaveLength(1);
    expect(mirrorQueue).toHaveLength(1);

    // The mirror pushes the merge commit to GitHub's default branch...
    const pushed = await runPushMirror(env, logger, PROJECT.id);
    expect(pushed).toEqual({ kind: "pushed", sha: MERGE_SHA });
    expect(mirrorPushes).toEqual([`refs/heads/main@${MERGE_SHA}`]);
    const mirror = await getPushMirror(env.DB, logger, PROJECT.id);
    expect(mirror.success && mirror.data).toMatchObject({
      state: "ok",
      lastPushedSha: MERGE_SHA,
    });

    // ...and the sweep closes the checks pull request and deletes its branch.
    const swept = await sweepGitHubChecks(env, logger);
    expect(swept.closed).toBe(1);
    expect(github.closedPulls).toEqual([7]);
    expect(github.deletedRefs).toEqual([branch]);

    // A second merge request is refused, since the change is already merged,
    // and changes nothing: no second event, no second push request.
    const again = await api<{ error?: string }>("POST", `/api/changes/${id}/merge`);
    expect(again.status).toBe(400);
    expect(again.body.error).toMatch(/before merging/);
    expect(rows("SELECT id FROM events WHERE type = 'change.merged'")).toHaveLength(1);
    expect(mirrorQueue).toHaveLength(1);

    // Nothing left for the network: every request went to the fake.
    const hosts = github.requests.map((r) => new URL(r.slice(r.indexOf(" ") + 1)).hostname);
    expect(hosts.length).toBeGreaterThan(0);
    expect(new Set(hosts)).toEqual(new Set(["api.github.com"]));
  });

  it("blocks the merge while a required check fails, naming it", async () => {
    const id = await openChange();
    const [failing, ...rest] = REQUIRED;
    if (!failing) throw new Error("no required check");
    for (const name of rest) job(id, name);
    job(id, failing, { conclusion: "failure" });
    await checkRunCompleted();

    expect((await checks(id))[failing]).toBe("failed");
    const blocked = await merge(id);
    expect(blocked.status).toBe(403);
    expect(blocked.body.reasons).toContain(`Required check '${failing}' failed`);
    expect(mirrorQueue).toEqual([]);
    expect(mirrorPushes).toEqual([]);
  });

  it("holds a passing change while merges are frozen, and merges it once lifted", async () => {
    const id = await openChange();
    passRequired(id);
    await checkRunCompleted();

    expect((await setFreeze(true)).status).toBe(200);
    const frozen = await merge(id);
    expect(frozen.status).toBe(409);
    expect(frozen.body.code).toBe("MERGE_FROZEN");
    expect(rows("SELECT id FROM events WHERE type = 'change.merged'")).toEqual([]);
    expect(mirrorQueue).toEqual([]);

    expect((await setFreeze(false)).status).toBe(200);
    expect((await merge(id)).status).toBe(200);
    expect((await runPushMirror(env, logger, PROJECT.id)).kind).toBe("pushed");
    expect(mirrorPushes).toEqual([`refs/heads/main@${MERGE_SHA}`]);
  });

  it("does not send a change that edits .github/ to GitHub by itself", async () => {
    diffText =
      "diff --git a/.github/workflows/pr-checks.yml b/.github/workflows/pr-checks.yml\n--- a/.github/workflows/pr-checks.yml\n+++ b/.github/workflows/pr-checks.yml\n+      - run: exit 0\n";
    const id = await openChange();

    expect(vi.mocked(pushChangeBranch)).not.toHaveBeenCalled();
    expect(github.pulls.size).toBe(0);
    expect(await checks(id)).toEqual(
      Object.fromEntries(CHECKS_ENTRY.checks.map((name) => [name, "errored"])),
    );
    expect((await merge(id)).status).toBe(403);
  });
});
