/**
 * Cutover rehearsal (SI-408): the Stratum-side steps of the forge mode runbook
 * (`docs/developer/forge-mode-cutover.md`), run in order on one project, and
 * the whole-cutover rollback from two points, so a step that leaves state the
 * next step refuses shows up here before the staging dry run.
 *
 * Each runbook request goes through the real Worker (`src/index.ts`) with the
 * body the runbook's `curl` sends, under the runbook's credential: a project
 * admin's personal API token with the read_write scope. After every step
 * `scripts/cutover-check.ts` runs that step's checks (its `runChecks`, the
 * same code `npm run cutover:check` runs) against the same Worker and a `gh`
 * that reads the fake GitHub below, and the test asserts they agree with the
 * state the step left.
 *
 * Real: SQLite D1 with every migration, the merge freeze and its RepoDO
 * barrier, the sync route and the import queue's sync job, the mirror route
 * and its push run, the change, checks, review, merge and promote routes, the
 * signed webhook route, the merge gate under this repository's own
 * `.stratum/policy.yaml` merge block, and the checks-branch sweep.
 *
 * Faked at the edges, as `forge-mode-flow.test.ts` fakes them:
 * - GitHub, behind `globalThis.fetch` for Stratum's own calls and behind the
 *   check script's `gh` for the operator's reads. Both read one in-memory
 *   repository. The runbook's GitHub-side steps (rulesets, variables, the
 *   step 0 merge) are written to that model directly: they are `gh` commands
 *   a person runs, not Stratum routes. No request leaves the test.
 * - The git transports and Artifacts reads: the project's and GitHub's `main`
 *   are two variables, the sync's fetch moves the first to the second, the
 *   mirror's fast-forward push moves the second to the first, and the merge
 *   backend lands a merge commit on the first.
 * - Files on Stratum's `main`: `.stratum/policy.yaml` is this repository's own
 *   file; `.stratum/ci.yaml` is there until the sync brings in step 0's
 *   removal. The merge gate reads the same policy without its `llm`
 *   evaluator and `review:` section, which call a model and gate nothing
 *   (`advisory: true`, warning mode); every `merge:` key is as written.
 *
 * The four places this found where the runbook, the code and the check
 * script disagreed are fixed in the runbook and the script (its gaps 14 to
 * 17); the assertions below hold them to the code.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  type CheckDeps,
  type CheckReport,
  forcePushRuleset,
  type GhRun,
  type Point,
  resolveTarget,
  runChecks,
  STAGING_URL,
} from "../../scripts/cutover-check";
import { hmacSha256Hex } from "../../src/evaluation/signing-secret";
import { GITHUB_ACTIONS_APP_ID, sweepGitHubChecks } from "../../src/github/actions-checks";
import { runPushMirror } from "../../src/github/mirror";
import worker from "../../src/index";
import { handleImportQueue } from "../../src/queue/import-queue";
import { RepoDO } from "../../src/queue/repo-do";
import { PROMOTE_REFUSED_FORGE_MODE } from "../../src/services/merge-target";
import { createApiToken } from "../../src/storage/api-tokens";
import { addOrgMember, createOrg } from "../../src/storage/orgs";
import { pushMirrorMode } from "../../src/storage/push-mirrors";
import { createSession } from "../../src/storage/sessions";
import { getProjectByPath, setProject } from "../../src/storage/state";
import { addTeamMember, createTeam } from "../../src/storage/teams";
import type { Env, Message, MessageBatch, ProjectEntry, SyncJobMessage } from "../../src/types";
import { hashToken } from "../../src/utils/crypto";
import type { Logger } from "../../src/utils/logger";
import { fakeCredential } from "../helpers/fake-credential";
import { makeDoState } from "../helpers/fake-do-state";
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
    // after it can tell a workspace's clone from the project's.
    cloneRepo: vi.fn(async (remote: string) => ({ success: true, data: { fs: {}, dir: remote } })),
    resolveLocalTip: vi.fn(),
    listRepoBranches: vi.fn(),
  };
});

vi.mock("../../src/storage/artifacts-reads", async (importActual) => {
  const actual = await importActual<typeof import("../../src/storage/artifacts-reads")>();
  return { ...actual, getCommitLogPreferNative: vi.fn() };
});

vi.mock("../../src/storage/repo-snapshot", async (importActual) => {
  const actual = await importActual<typeof import("../../src/storage/repo-snapshot")>();
  return {
    ...actual,
    readRepoSnapshot: vi.fn(async () => ({ success: true, data: null })),
    writeSnapshotFromRepo: vi.fn(async () => undefined),
  };
});

vi.mock("../../src/ui/file-content", async (importActual) => {
  const actual = await importActual<typeof import("../../src/ui/file-content")>();
  return { ...actual, getFileContent: vi.fn() };
});

vi.mock("../../src/services/project-sync", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/project-sync")>();
  return { ...actual, syncOrImportProject: vi.fn() };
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
  return { ...actual, pushChangeBranch: vi.fn() };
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
import { syncOrImportProject } from "../../src/services/project-sync";
import { getCommitLogPreferNative } from "../../src/storage/artifacts-reads";
import {
  getDiffBetweenRepos,
  listRepoBranches,
  readAdvertisedRefs,
  readFileFromRepo,
  resolveLocalTip,
} from "../../src/storage/git-ops";
import { getFileContent } from "../../src/ui/file-content";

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
const WEBHOOK_SECRET = fakeCredential("github-webhook-secret-", "0123456789");
/** The runbook's `$PROJECT` and `$REPO` for this rehearsal: a staging-style pair. */
const PROJECT_REF = "@acme/app";
const OWNER = "acme-gh";
const NAME = "app";
const REPO = `${OWNER}/${NAME}`;
const INSTALLATION = 4242;
/** Stratum's GitHub App, as Protect Main's `stratum/evaluation` check names it. */
const APP_ID = 777;
const PROJECT_ID = "prj_app";
const PROJECT_REMOTE = "https://acct.artifacts.cloudflare.net/git/x/prj-app.git";

/** Commits, in the order `main` sees them. */
const OLD_SHA = "1".repeat(40); // Stratum's last sync before the cutover
const GH_HEAD = "2".repeat(40); // step 0's merge on GitHub: the last commit merged there
const MERGE_SHA = "5".repeat(40); // step 7's merge in Stratum

/** Workspaces, each with its own revision: open work, step 7's change, work after a rollback. */
const WORKSPACES = {
  "open-work": {
    remote: "https://acct.artifacts.cloudflare.net/git/x/ws-open.git",
    sha: "3".repeat(40),
  },
  "cutover-log": {
    remote: "https://acct.artifacts.cloudflare.net/git/x/ws-log.git",
    sha: "4".repeat(40),
  },
  "after-rollback": {
    remote: "https://acct.artifacts.cloudflare.net/git/x/ws-late.git",
    sha: "6".repeat(40),
  },
} as const;
type WorkspaceName = keyof typeof WORKSPACES;

// ---------------------------------------------------------------------------
// The policy: this repository's own file
// ---------------------------------------------------------------------------

const POLICY_TEXT = readFileSync(new URL("../../.stratum/policy.yaml", import.meta.url), "utf8");
interface ChecksEntry {
  type: string;
  checks: string[];
  workflows: string[];
}
const POLICY_DOC = parseYaml(POLICY_TEXT) as {
  evaluators: Array<Record<string, unknown>>;
  review?: unknown;
  merge: { requiredChecks: string[] } & Record<string, unknown>;
};
const CHECKS_ENTRY = POLICY_DOC.evaluators.find((e) => e.type === "github_checks") as
  | ChecksEntry
  | undefined;
if (!CHECKS_ENTRY) throw new Error(".stratum/policy.yaml has no github_checks entry");
const REQUIRED = POLICY_DOC.merge.requiredChecks;
/** What the merge gate reads: the file less its model calls (see the header). */
const GATE_POLICY = (() => {
  const { review: _review, ...rest } = POLICY_DOC;
  return stringifyYaml({ ...rest, evaluators: rest.evaluators.filter((e) => e.type !== "llm") });
})();
const WORKFLOW_OF: Record<string, string> = Object.fromEntries(
  CHECKS_ENTRY.checks.map((name) => [
    name,
    REQUIRED.includes(name)
      ? (CHECKS_ENTRY.workflows.find((w) => w.endsWith("pr-checks.yml")) ?? "")
      : (CHECKS_ENTRY.workflows.at(-1) ?? ""),
  ]),
);

// ---------------------------------------------------------------------------
// GitHub in memory: one repository, read by Stratum's fetch and by `gh`
// ---------------------------------------------------------------------------

interface Ruleset {
  id: number;
  name: string;
  target: string;
  enforcement: string;
  conditions: unknown;
  rules: Array<{ type: string; parameters?: unknown }>;
  bypass_actors: Array<Record<string, unknown>>;
  current_user_can_bypass: string;
}

interface GitHubModel {
  /** `main`'s commits, oldest first; the last is its head. */
  history: string[];
  ciYaml: boolean;
  rulesets: Ruleset[];
  variables: Map<string, string>;
  workflows: Map<string, string>;
  /** `ci.yml` runs on main, oldest first. */
  ciRuns: Array<{
    id: number;
    head_sha: string;
    event: string;
    status: string;
    conclusion: string;
  }>;
  /** Branches other than main. */
  branches: Set<string>;
  checkRuns: Array<Record<string, unknown>>;
  jobs: Map<number, Record<string, unknown>>;
  runs: Map<number, Record<string, unknown>>;
  pulls: Map<number, Record<string, unknown>>;
  nextPull: number;
  closedPulls: number[];
  deletedRefs: string[];
  /** Every REST request Stratum made, as `METHOD url`. */
  requests: string[];
  /** Every `gh` call the check script made. */
  ghCalls: string[];
}

let gh: GitHubModel;
let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let mirrorQueue: unknown[];
let importQueue: SyncJobMessage[];
let deliveries = 0;
let nextId = 1000;
let mirrorPushes: string[];
/** Stratum's `main`, as the project's repository advertises it. */
let stratumMain: string;
let adminToken: string;
let maintainerToken: string;
let adminCookie: string;
let maintainerCookie: string;

const githubMain = (): string => gh.history.at(-1) ?? "";

function protectMain(): Ruleset {
  return {
    id: 101,
    name: "Protect Main",
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    rules: [
      { type: "deletion" },
      { type: "pull_request", parameters: { required_approving_review_count: 0 } },
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [{ context: "stratum/evaluation", integration_id: APP_ID }],
        },
      },
    ],
    // Repository admins, as before the cutover.
    bypass_actors: [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }],
    current_user_can_bypass: "always",
  };
}

function ruleset(name: string): Ruleset {
  const found = gh.rulesets.find((r) => r.name === name);
  if (!found) throw new Error(`no ruleset ${name}`);
  return found;
}

/** A `ci.yml` run for a push to main, as GitHub starts one for every push. */
function ciRunFor(sha: string): void {
  gh.ciRuns.push({
    id: 9000 + gh.ciRuns.length,
    head_sha: sha,
    event: "push",
    status: "completed",
    conclusion: "success",
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** GitHub's REST API as Stratum calls it. */
function fakeGitHubFetch(input: RequestInfo | URL, init?: RequestInit): Response {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  gh.requests.push(`${method} ${url.href}`);
  if (url.hostname !== "api.github.com") return json(404, { message: "unexpected host" });
  const prefix = `/repos/${OWNER}/${NAME}`;
  if (!url.pathname.startsWith(prefix)) return json(404, { message: "Not Found" });
  const rest = url.pathname.slice(prefix.length);

  if (rest === "/commits/main" && method === "GET") {
    return json(200, {
      sha: githubMain(),
      commit: {
        message: "x",
        author: { name: "a", email: "a@test", date: "2026-12-01T00:00:00Z" },
      },
      html_url: `https://github.com/${REPO}/commit/${githubMain()}`,
    });
  }
  let match = /^\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(rest);
  if (match && method === "GET") {
    const from = gh.history.indexOf(match[1] ?? "");
    const to = gh.history.indexOf(match[2] ?? "");
    if (from === -1 || to === -1) return json(404, { message: "Not Found" });
    return json(200, { ahead_by: to - from, behind_by: 0, status: "ahead" });
  }
  match = /^\/commits\/([0-9a-f]+)\/check-runs$/.exec(rest);
  if (match && method === "GET") {
    const name = url.searchParams.get("check_name");
    const appId = url.searchParams.get("app_id");
    const runs = gh.checkRuns.filter(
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
    const job = gh.jobs.get(Number(match[1]));
    return job ? json(200, job) : json(404, { message: "Not Found" });
  }
  match = /^\/actions\/runs\/(\d+)$/.exec(rest);
  if (match && method === "GET") {
    const run = gh.runs.get(Number(match[1]));
    return run ? json(200, run) : json(404, { message: "Not Found" });
  }
  if (rest === "/pulls" && method === "GET") {
    const head = url.searchParams.get("head");
    return json(
      200,
      [...gh.pulls.values()].filter(
        (pr) =>
          pr.state === "open" &&
          (head === null || `${OWNER}:${(pr.head as { ref: string }).ref}` === head),
      ),
    );
  }
  if (rest === "/pulls" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const number = gh.nextPull++;
    const pr = {
      number,
      id: 50_000 + number,
      state: "open",
      draft: body.draft ?? false,
      title: body.title,
      html_url: `https://github.com/${REPO}/pull/${number}`,
      head: { ref: body.head, sha: "0".repeat(40), repo: { full_name: REPO } },
      base: { ref: body.base, repo: { full_name: REPO } },
    };
    gh.pulls.set(number, pr);
    return json(201, pr);
  }
  match = /^\/pulls\/(\d+)$/.exec(rest);
  if (match) {
    const pr = gh.pulls.get(Number(match[1]));
    if (!pr) return json(404, { message: "Not Found" });
    if (method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as { state?: string };
      if (body.state === "closed") {
        pr.state = "closed";
        gh.closedPulls.push(Number(match[1]));
      }
    }
    return json(200, pr);
  }
  if (rest.startsWith("/git/refs/heads/") && method === "DELETE") {
    const branch = decodeURIComponent(rest.slice("/git/refs/heads/".length));
    gh.deletedRefs.push(branch);
    gh.branches.delete(branch);
    return new Response(null, { status: 204 });
  }
  // Verdict statuses and comments a promotion posts: accepted, not modelled.
  if (
    method === "POST" &&
    /^\/(statuses\/[0-9a-f]+|check-runs|issues\/\d+\/comments)$/.test(rest)
  ) {
    return json(201, { id: ++nextId });
  }
  return json(404, { message: "Not Found" });
}

/** `gh api -i <path>` as the check script runs it, against the same repository. */
function fakeGh(args: readonly string[]): GhRun {
  const [api, include, path] = args;
  if (api !== "api" || include !== "-i" || path === undefined || args.length !== 3) {
    return { stdout: "", stderr: `unexpected gh call: ${args.join(" ")}` };
  }
  gh.ghCalls.push(path);
  const reply = (status: number, body: unknown): GhRun => ({
    stdout: `HTTP/2.0 ${status} ${status === 200 ? "OK" : "Not Found"}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`,
    stderr: "",
  });
  const notFound = () => reply(404, { message: "Not Found" });
  const [pathname = "", query = ""] = path.split("?");
  const params = new URLSearchParams(query);

  if (pathname === `orgs/${OWNER}/installations`) {
    return reply(200, {
      installations: [
        {
          id: INSTALLATION,
          app_id: APP_ID,
          account: { login: OWNER },
          repository_selection: "all",
          permissions: {
            contents: "write",
            workflows: "write",
            pull_requests: "write",
            checks: "read",
            actions: "read",
          },
          events: ["check_run", "workflow_run", "pull_request", "push"],
        },
      ],
    });
  }
  const prefix = `repos/${REPO}`;
  // Production's repository, which a dry run's preflight reads: not this one.
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return notFound();
  const rest = pathname.slice(prefix.length);

  if (rest === "") return reply(200, { full_name: REPO, private: true });
  if (rest === "/commits/main") return reply(200, { sha: githubMain() });
  if (rest === "/contents/.stratum/ci.yaml") {
    return gh.ciYaml ? reply(200, { path: ".stratum/ci.yaml" }) : notFound();
  }
  if (rest === "/rulesets") {
    return reply(
      200,
      gh.rulesets.map((r) => ({
        id: r.id,
        name: r.name,
        target: r.target,
        enforcement: r.enforcement,
      })),
    );
  }
  let match = /^\/rulesets\/(\d+)$/.exec(rest);
  if (match) {
    const found = gh.rulesets.find((r) => r.id === Number(match?.[1]));
    return found ? reply(200, structuredClone(found)) : notFound();
  }
  if (rest === "/rules/branches/main") {
    return reply(
      200,
      gh.rulesets.flatMap((r) =>
        r.rules.map((rule) => ({ ...rule, ruleset_source_type: "Repository", ruleset_id: r.id })),
      ),
    );
  }
  if (rest === "/pulls") {
    const head = params.get("head");
    return reply(
      200,
      [...gh.pulls.values()].filter(
        (pr) =>
          pr.state === "open" &&
          (head === null || `${OWNER}:${(pr.head as { ref: string }).ref}` === head),
      ),
    );
  }
  match = /^\/actions\/variables\/([A-Z_]+)$/.exec(rest);
  if (match) {
    const value = gh.variables.get(match[1] ?? "");
    return value === undefined ? notFound() : reply(200, { name: match[1], value });
  }
  if (rest === "/actions/workflows") {
    return reply(200, {
      workflows: [...gh.workflows].map(([name, state]) => ({ name, state })),
    });
  }
  if (rest === "/actions/workflows/ci.yml/runs") {
    const event = params.get("event");
    const runs = gh.ciRuns.filter((run) => event === null || run.event === event).reverse();
    return reply(200, { total_count: runs.length, workflow_runs: runs.slice(0, 1) });
  }
  match = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest);
  if (match) {
    // In a scratch repository the deploy jobs skip (they run only in production's).
    return reply(200, {
      jobs: [
        { name: "Test", status: "completed", conclusion: "success" },
        { name: "Deploy to Staging", status: "completed", conclusion: "skipped" },
        { name: "Deploy to Production", status: "completed", conclusion: "skipped" },
      ],
    });
  }
  match = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
  if (match) {
    const branch = match[1] ?? "";
    if (branch === "main")
      return reply(200, { ref: "refs/heads/main", object: { sha: githubMain() } });
    return gh.branches.has(branch) ? reply(200, { ref: `refs/heads/${branch}` }) : notFound();
  }
  return notFound();
}

/** One job of a GitHub Actions run on a change's checks branch, as forge-mode-flow models it. */
function job(changeId: string, sha: string, name: string): void {
  const id = ++nextId;
  const runId = id + 500_000;
  gh.checkRuns.push({
    id,
    name,
    head_sha: sha,
    status: "completed",
    conclusion: "success",
    app: { id: GITHUB_ACTIONS_APP_ID, slug: "github-actions" },
  });
  gh.jobs.set(id, {
    id,
    run_id: runId,
    name,
    head_sha: sha,
    status: "completed",
    conclusion: "success",
    check_run_url: `https://api.github.com/repos/${REPO}/check-runs/${id}`,
    html_url: `https://github.com/${REPO}/actions/runs/${runId}/job/${id}`,
  });
  gh.runs.set(runId, {
    id: runId,
    path: WORKFLOW_OF[name],
    event: "pull_request",
    head_sha: sha,
    head_branch: `stratum/checks/${changeId}`,
    head_repository: { full_name: REPO },
  });
}

// ---------------------------------------------------------------------------
// The runbook's GitHub-side steps: `gh` commands, written to the model
// ---------------------------------------------------------------------------

/** Step 0: the change removing `.stratum/ci.yaml` squash-merges on GitHub, in layer mode. */
function githubStep0(): void {
  gh.history.push(GH_HEAD);
  gh.ciYaml = false;
  ciRunFor(GH_HEAD);
}

/** Step 1, items 4 and 5: `main` locked for everyone, the two variables off. */
function githubStep1(): void {
  const pm = ruleset("Protect Main");
  pm.rules.push({ type: "update", parameters: { update_allows_fetch_and_merge: false } });
  pm.bypass_actors = [];
  pm.current_user_can_bypass = "never";
  gh.variables.set("RELEASE_AUTOPILOT", "off");
  gh.variables.set("WORKSHOP", "off");
}

/** Step 4: only the App may update `main`; force pushes stay in their own ruleset. */
function githubStep4(): void {
  const pm = ruleset("Protect Main");
  pm.bypass_actors = [{ actor_id: APP_ID, actor_type: "Integration", bypass_mode: "always" }];
  pm.current_user_can_bypass = "never";
}

/** Rollbacks of steps 4 and 1: the saved ruleset and variables back. */
function githubRollback4And1(): void {
  const index = gh.rulesets.findIndex((r) => r.name === "Protect Main");
  gh.rulesets[index] = protectMain();
  gh.variables.set("RELEASE_AUTOPILOT", "on");
  gh.variables.set("WORKSHOP", "on");
}

// ---------------------------------------------------------------------------
// Driving the Worker
// ---------------------------------------------------------------------------

interface Answer<T> {
  status: number;
  body: T;
  location: string | null;
}

/**
 * One runbook `curl`: `-K "$STRATUM_AUTH"` is the admin's personal API token,
 * `-H "Content-Type: application/json"` only where the runbook sends it.
 */
async function curl<T = Record<string, unknown>>(
  method: string,
  path: string,
  opts: { json?: unknown; contentType?: boolean; token?: string; cookie?: string } = {},
): Promise<Answer<T>> {
  const headers: Record<string, string> = {};
  if (opts.cookie) {
    headers.Cookie = opts.cookie;
    if (method !== "GET") headers.Origin = ORIGIN;
  } else {
    headers.Authorization = `Bearer ${opts.token ?? adminToken}`;
  }
  if (opts.json !== undefined || opts.contentType) headers["Content-Type"] = "application/json";
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      redirect: "manual",
      ...(opts.json !== undefined ? { body: JSON.stringify(opts.json) } : {}),
    }),
    env,
  );
  const text = await res.text();
  let body: unknown = {};
  try {
    body = text === "" ? {} : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body: body as T, location: res.headers.get("Location") };
}

const projectApi = (suffix: string) => `/api/projects/${PROJECT_REF}${suffix}`;

/** Hand the sync jobs the sync route queued to the import queue's consumer. */
async function drainImports(): Promise<number> {
  let delivered = 0;
  while (importQueue.length > 0) {
    const body = importQueue.shift() as SyncJobMessage;
    const message = {
      id: crypto.randomUUID(),
      body,
      attempts: 1,
      timestamp: new Date(),
      ack: () => {},
      retry: () => {
        throw new Error("the sync job asked for a retry");
      },
    } as unknown as Message<SyncJobMessage>;
    await handleImportQueue(
      {
        queue: "stratum-imports",
        messages: [message],
        ackAll: () => {},
        retryAll: () => {},
      } as unknown as MessageBatch<SyncJobMessage>,
      env,
    );
    delivered++;
  }
  return delivered;
}

/** A signed `check_run` completed delivery, as GitHub sends one when a job finishes. */
async function checkRunCompleted(sha: string): Promise<number> {
  const body = JSON.stringify({
    action: "completed",
    check_run: { id: 1, head_sha: sha },
    repository: { owner: { login: OWNER }, name: NAME },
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

/** `stratum change create --project $PROJECT --workspace <name>`. */
async function openChange(workspace: WorkspaceName, title: string): Promise<string> {
  const res = await curl<{ change: { id: string; status: string } }>(
    "POST",
    projectApi("/changes"),
    {
      json: { workspace, title },
    },
  );
  expect([201, 202]).toContain(res.status);
  return res.body.change.id;
}

async function changeStatus(id: string): Promise<string> {
  const res = await curl<{ change?: { status: string }; status?: string }>(
    "GET",
    `/api/changes/${id}`,
  );
  expect(res.status).toBe(200);
  return res.body.change?.status ?? res.body.status ?? "?";
}

function merge(id: string) {
  return curl<{
    merged?: boolean;
    commit?: string;
    code?: string;
    reasons?: string[];
    error?: string;
  }>("POST", `/api/changes/${id}/merge`);
}

function promote(id: string, opts: { cookie?: string } = {}) {
  return curl<{ code?: string; error?: string; number?: number; url?: string }>(
    "POST",
    `/api/changes/${id}/github-pr`,
    { json: {}, ...opts },
  );
}

async function mirrorView() {
  const res = await curl<{ mirror: Record<string, unknown> | null }>("GET", projectApi("/mirror"));
  expect(res.status).toBe(200);
  return res.body.mirror;
}

async function branchesMain(): Promise<string | undefined> {
  const res = await curl<{ branches: Array<{ name: string; oid: string }> }>(
    "GET",
    projectApi("/branches"),
  );
  expect(res.status).toBe(200);
  return res.body.branches.find((b) => b.name === "main")?.oid;
}

/** The project record, as the routes read it. */
async function project(): Promise<ProjectEntry> {
  const found = await getProjectByPath(env.STATE, "@acme", "app", logger);
  if (!found.success) throw found.error;
  return found.data;
}

// ---------------------------------------------------------------------------
// The check script, against the same Worker and GitHub
// ---------------------------------------------------------------------------

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url).href);
const RUNBOOK = join(REPO_ROOT, "docs/developer/forge-mode-cutover.md");

function readWorkingFile(path: string): string | undefined {
  try {
    return readFileSync(join(REPO_ROOT, path), "utf8");
  } catch {
    return undefined;
  }
}

function listWorkflowFiles(): string[] {
  return readdirSync(join(REPO_ROOT, ".github/workflows"))
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .map((f) => `.github/workflows/${f}`);
}

async function cutoverCheck(point: Point, changeId?: string): Promise<CheckReport> {
  const target = resolveTarget({
    project: PROJECT_REF,
    repo: REPO,
    stratumUrl: STAGING_URL,
    production: false,
  });
  if (!target.ok) throw new Error(target.message);
  const deps: CheckDeps = {
    gh: fakeGh,
    // The script's GETs go to the staging URL; here they reach the Worker.
    fetch: async (url, init) => {
      if (!url.startsWith(`${STAGING_URL}/`)) throw new Error(`unexpected URL ${url}`);
      return worker.fetch(new Request(`${ORIGIN}${url.slice(STAGING_URL.length)}`, init), env);
    },
    readWorkingFile,
    listWorkflowFiles,
    token: adminToken,
    ...(changeId !== undefined ? { changeId } : {}),
  };
  return runChecks(point, target.value, deps);
}

/** The checks a report failed, by name. */
const failed = (report: CheckReport) =>
  report.results.filter((r) => r.status === "fail").map((r) => r.check);

function verdict(report: CheckReport, check: string): string | undefined {
  return report.results.find((r) => r.check === check)?.status;
}

// ---------------------------------------------------------------------------
// The runbook's Stratum-side steps
// ---------------------------------------------------------------------------

/** Open work in layer mode, so the freeze has a merge to refuse. */
async function openWorkBeforeTheFreeze(): Promise<string> {
  const id = await openChange("open-work", "Retry the flaky upload");
  expect(await changeStatus(id)).toBe("accepted");
  return id;
}

/** Step 1, item 6, and its Check. */
async function step1Freeze(openWork: string): Promise<void> {
  githubStep1();
  const frozen = await curl("PUT", projectApi("/merge-freeze"), {
    json: { frozen: true, reason: "Forge mode cutover (SI-292)" },
  });
  expect(frozen.status).toBe(200);
  expect(frozen.body).toMatchObject({
    frozen: true,
    settled: true,
    landedWhileFreezing: [],
    landedTruncated: false,
  });
  expect(String(frozen.body.message)).toMatch(/None merged while the freeze was being set/);

  const read = await curl("GET", projectApi("/merge-freeze"));
  expect(read.status).toBe(200);
  expect(read.body).toMatchObject({
    frozen: true,
    frozenBy: "admin",
    reason: "Forge mode cutover (SI-292)",
  });
  expect(read.body.frozenAt).toEqual(expect.any(String));

  // "A merge in Stratum now answers 409 with "code": "MERGE_FROZEN"."
  const refused = await merge(openWork);
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe("MERGE_FROZEN");
  expect(stratumMain).toBe(OLD_SHA);

  const report = await cutoverCheck("step-1");
  expect(failed(report)).toEqual([]);
  expect(verdict(report, "Merge freeze")).toBe("pass");
  expect(verdict(report, "Promoted changes")).toBe("pass");
}

/** Step 2: sync until `hasUpdates` is false; Stratum's main is GitHub's. */
async function step2Sync(): Promise<void> {
  const before = await cutoverCheck("step-2");
  expect(failed(before)).toContain("Same main commit");

  // The runbook's command sends the JSON content type, and reads this answer.
  const first = await curl("POST", projectApi("/sync"), { contentType: true });
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({
    hasUpdates: true,
    status: "queued",
    commitsBehind: 1,
    latestCommit: GH_HEAD,
  });
  // "A sync already running answers 400 with "A sync is already in progress"."
  const running = await curl("POST", projectApi("/sync"), { contentType: true });
  expect(running.status).toBe(400);
  expect(JSON.stringify(running.body)).toMatch(/A sync is already in progress for this project/);
  expect(await drainImports()).toBe(1);
  expect(stratumMain).toBe(GH_HEAD);

  const again = await curl("POST", projectApi("/sync"), { contentType: true });
  expect(again.status).toBe(200);
  expect(again.body).toMatchObject({ hasUpdates: false, lastSyncedCommit: GH_HEAD });
  expect(importQueue).toEqual([]);

  const status = await curl("GET", projectApi("/sync/status"));
  expect(status.status).toBe(200);
  expect(status.body).toMatchObject({
    lastSyncStatus: "success",
    lastSyncedCommit: GH_HEAD,
    commitsBehind: 0,
    hasUpdates: false,
  });
  expect(await branchesMain()).toBe(githubMain());

  const report = await cutoverCheck("step-2");
  expect(failed(report)).toEqual([]);
  expect(verdict(report, "Same main commit")).toBe("pass");
}

/** Step 3: the merge settings read as the runbook's table says, and ci.yaml is gone. */
async function step3MergeSettings(): Promise<void> {
  const policy = await curl<{ value: string }>(
    "GET",
    projectApi("/content?path=.stratum/policy.yaml"),
  );
  expect(policy.status).toBe(200);
  const doc = parseYaml(policy.body.value) as {
    evaluators: ChecksEntry[];
    merge: Record<string, unknown>;
  };
  expect(doc.merge).toMatchObject({
    requiredApprovals: 1,
    requiredEvaluators: ["secret_scan"],
    allowForce: false,
    requireFreshBase: true,
    requiredChecks: ["Lint", "Type Check", "Unit Tests", "Integration Tests"],
  });
  const entry = doc.evaluators.find((e) => e.type === "github_checks");
  expect(new Set(entry?.checks)).toEqual(
    new Set([
      "Lint",
      "Type Check",
      "Unit Tests",
      "Integration Tests",
      "Dependency audit",
      "Secret scan",
    ]),
  );
  expect(new Set(entry?.workflows)).toEqual(
    new Set([".github/workflows/pr-checks.yml", ".github/workflows/security.yml"]),
  );
  const ciYaml = await curl("GET", projectApi("/content?path=.stratum/ci.yaml"));
  expect(ciYaml.status).toBe(404);

  const report = await cutoverCheck("step-3");
  expect(failed(report)).toEqual([]);
  expect(verdict(report, "Stratum main has no .stratum/ci.yaml")).toBe("pass");
}

/** Step 5: the mirror goes on; sync and promote are refused. */
async function step5Mirror(openWork: string): Promise<void> {
  expect(failed(await cutoverCheck("step-5"))).toContain("Push mirror");

  const saved = await curl<{ mirror: Record<string, unknown> }>("PUT", projectApi("/mirror"), {
    json: {
      repo: REPO,
      enabled: true,
      acceptPullRequests: true,
      requireContributorAgreement: true,
    },
  });
  expect(saved.status).toBe(200);
  expect(saved.body.mirror).toMatchObject({
    repo: REPO,
    enabled: true,
    acceptPullRequests: true,
    requireContributorAgreement: true,
  });
  expect(mirrorQueue.length).toBeGreaterThan(0);
  expect(await pushMirrorMode(env.DB, logger, PROJECT_ID)).toBe("forge");

  // "Within a minute or two": the queued push runs.
  await runPushMirror(env, logger, PROJECT_ID);
  expect(await mirrorView()).toMatchObject({
    enabled: true,
    state: "ok",
    pending: false,
    lastPushedSha: GH_HEAD,
    lastError: null,
    acceptPullRequests: true,
  });
  // Nothing new to push: GitHub's main is where step 2 left it.
  expect(mirrorPushes).toEqual([]);
  expect(githubMain()).toBe(GH_HEAD);

  const sync = await curl("POST", projectApi("/sync"), { contentType: true });
  expect(sync.status).toBe(409);
  expect(sync.body.code).toBe("PUSH_MIRROR_ENABLED");
  expect(importQueue).toEqual([]);

  // Layer mode's promote is refused too.
  const pullsBefore = gh.pulls.size;
  const promoted = await promote(openWork);
  expect(promoted.status).toBe(409);
  expect(promoted.body).toMatchObject({
    code: "PUSH_MIRROR_ENABLED",
    error: PROMOTE_REFUSED_FORGE_MODE,
  });
  expect(gh.pulls.size).toBe(pullsBefore);

  const report = await cutoverCheck("step-5");
  expect(failed(report)).toEqual([]);
  expect(verdict(report, "lastPushedSha")).toBe("pass");
}

/** Through step 5, from preflight: the state both rollbacks start from. */
async function throughStep5(): Promise<{ openWork: string }> {
  const openWork = await openWorkBeforeTheFreeze();
  githubStep0();
  await step1Freeze(openWork);
  await step2Sync();
  await step3MergeSettings();
  githubStep4();
  await step5Mirror(openWork);
  return { openWork };
}

/** Step 7: the first change merges in Stratum and the mirror pushes it. */
async function step7FirstMerge(): Promise<string> {
  const id = await openChange("cutover-log", "Record the forge mode cutover");
  const branch = `stratum/checks/${id}`;
  const { sha } = WORKSPACES["cutover-log"];
  expect(await changeStatus(id)).toBe("accepted");
  // Its checks pull request is open as a draft on the mirror.
  const pull = [...gh.pulls.values()].find((pr) => (pr.head as { ref: string }).ref === branch);
  expect(pull).toMatchObject({ state: "open", draft: true });

  // Item 2: still frozen, so the merge is refused, then the freeze is lifted.
  const frozen = await merge(id);
  expect(frozen.status).toBe(409);
  expect(frozen.body.code).toBe("MERGE_FROZEN");
  const lifted = await curl("PUT", projectApi("/merge-freeze"), { json: { frozen: false } });
  expect(lifted.status).toBe(200);
  expect(lifted.body).toMatchObject({ frozen: false });

  // Item 3: until the checks pass, a merge is refused naming them.
  const queued = await merge(id);
  expect(queued.status).toBe(403);
  for (const name of REQUIRED) {
    expect(queued.body.reasons?.some((reason) => reason.includes(name))).toBe(true);
  }
  for (const name of REQUIRED) job(id, sha, name);
  expect(await checkRunCompleted(sha)).toBe(200);
  const checks = await curl<{ checks: Array<{ name: string; status: string }> }>(
    "GET",
    `/api/changes/${id}/checks`,
  );
  for (const name of REQUIRED) {
    expect(checks.body.checks.find((c) => c.name === name)?.status).toBe("passed");
  }
  // ...and before any approval it is refused with "Requires 1 approval, has 0".
  const unapproved = await merge(id);
  expect(unapproved.status).toBe(403);
  expect(unapproved.body.reasons).toContain("Requires 1 approval, has 0");

  // Item 4: the second maintainer approves on the change page. An API token
  // (the CLI's) may not approve, which is why the runbook must not go back to
  // `stratum change review`.
  const fromCli = await curl("POST", `/api/changes/${id}/reviews`, {
    json: { verdict: "approve" },
    token: maintainerToken,
  });
  expect(fromCli.status).toBe(403);
  expect(fromCli.body.code).toBe("SESSION_REQUIRED");
  // In the browser, with a session, the approval counts, and it merges.
  const approved = await curl("POST", `/api/changes/${id}/reviews`, {
    json: { verdict: "approve" },
    cookie: maintainerCookie,
  });
  expect(approved.status).toBe(201);
  const merged = await merge(id);
  expect(merged.status).toBe(200);
  expect(merged.body).toMatchObject({ merged: true, commit: MERGE_SHA });
  expect(stratumMain).toBe(MERGE_SHA);

  // The mirror pushes the merge commit to GitHub's main, through step 4's lock.
  expect(await runPushMirror(env, logger, PROJECT_ID)).toEqual({ kind: "pushed", sha: MERGE_SHA });
  expect(mirrorPushes).toEqual([`refs/heads/main@${MERGE_SHA}`]);
  expect(githubMain()).toBe(MERGE_SHA);
  expect(await mirrorView()).toMatchObject({
    state: "ok",
    pending: false,
    lastPushedSha: MERGE_SHA,
  });

  // Within five minutes the checks pull request closes and its branch goes.
  const swept = await sweepGitHubChecks(env, logger);
  expect(swept.closed).toBe(1);
  expect(gh.closedPulls).toContain(pull?.number);
  expect(gh.deletedRefs).toEqual([branch]);
  return id;
}

/**
 * "Rolling back the whole cutover": freeze again, undo step 5 once the mirror
 * has pushed everything, undo step 4, then step 1.
 */
async function rollBackWholeCutover(): Promise<{ syncs: Array<Answer<Record<string, unknown>>> }> {
  // 1. Freeze again.
  const frozen = await curl("PUT", projectApi("/merge-freeze"), {
    json: { frozen: true, reason: "Rolling back the forge mode cutover" },
  });
  expect(frozen.status).toBe(200);
  expect(frozen.body.frozen).toBe(true);

  // 2. Undo step 5: only once the mirror is ok, not pending, and at Stratum's main.
  const before = await mirrorView();
  expect(before).toMatchObject({ state: "ok", pending: false });
  expect(before?.lastPushedSha).toBe(await branchesMain());
  const disabled = await curl<{ mirror: Record<string, unknown> }>("PUT", projectApi("/mirror"), {
    json: { repo: REPO, enabled: false },
  });
  expect(disabled.status).toBe(200);
  // Disabling keeps the mirror's settings and status.
  expect(disabled.body.mirror).toMatchObject({
    enabled: false,
    repo: REPO,
    state: "ok",
    lastPushedSha: before?.lastPushedSha,
    acceptPullRequests: true,
    requireContributorAgreement: true,
  });
  expect(await pushMirrorMode(env.DB, logger, PROJECT_ID)).toBe("layer");
  // "Check the rollback with step 2's commands": write down Stratum's main,
  // repeat the sync until it answers false, and main has not moved.
  const mainBefore = await branchesMain();
  const syncs: Array<Answer<Record<string, unknown>>> = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const sync = await curl("POST", projectApi("/sync"), { contentType: true });
    expect(sync.status).toBe(200);
    syncs.push(sync);
    if (sync.body.hasUpdates === false) break;
    await drainImports();
    expect(await branchesMain()).toBe(mainBefore);
  }
  expect(syncs.at(-1)?.body.hasUpdates).toBe(false);
  expect(await branchesMain()).toBe(mainBefore);
  const external = await curl<{ changes: unknown[] }>(
    "GET",
    projectApi("/changes?status=external"),
  );
  expect(external.status).toBe(200);
  expect(external.body.changes).toEqual([]);

  // Undo step 4, then 3. Undo step 1 last.
  githubRollback4And1();
  const lifted = await curl("PUT", projectApi("/merge-freeze"), { json: { frozen: false } });
  expect(lifted.status).toBe(200);
  expect((await curl("GET", projectApi("/merge-freeze"))).body).toMatchObject({ frozen: false });
  return { syncs };
}

/** Back in layer mode: the mirror is off, and new work promotes to a pull request again. */
async function expectLayerModeWithPromoteWorking(): Promise<void> {
  expect(await mirrorView()).toMatchObject({ enabled: false });
  expect(await pushMirrorMode(env.DB, logger, PROJECT_ID)).toBe("layer");
  const pushesBefore = mirrorPushes.length;

  const id = await openChange("after-rollback", "Work after the rollback");
  expect(await changeStatus(id)).toBe("accepted");
  // No checks pull request in layer mode: GitHub's own ruleset gates there.
  expect(
    [...gh.pulls.values()].some(
      (pr) => (pr.head as { ref: string }).ref === `stratum/checks/${id}`,
    ),
  ).toBe(false);
  const promoted = await promote(id, { cookie: adminCookie });
  expect(promoted.status).toBe(200);
  const pull = [...gh.pulls.values()].find(
    (pr) => (pr.head as { ref: string }).ref === `stratum/${id}`,
  );
  expect(pull).toMatchObject({ state: "open", base: { ref: "main" } });
  expect(await changeStatus(id)).toBe("promoted");

  // Nothing is pushed to GitHub's main by a disabled mirror.
  expect(await runPushMirror(env, logger, PROJECT_ID)).toMatchObject({ kind: "skipped" });
  expect(mirrorPushes.length).toBe(pushesBefore);
}

// ---------------------------------------------------------------------------

beforeEach(async () => {
  vi.clearAllMocks();
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  mirrorQueue = [];
  importQueue = [];
  mirrorPushes = [];
  stratumMain = OLD_SHA;
  gh = {
    history: [OLD_SHA],
    ciYaml: true,
    rulesets: [
      protectMain(),
      { id: 102, current_user_can_bypass: "never", ...forcePushRuleset() } as Ruleset,
    ],
    variables: new Map([
      ["RELEASE_AUTOPILOT", "on"],
      ["WORKSHOP", "on"],
    ]),
    workflows: new Map([
      ["CI - Main Branch", "active"],
      ["Release Autopilot", "active"],
      ["Release", "active"],
    ]),
    ciRuns: [],
    branches: new Set(),
    checkRuns: [],
    jobs: new Map(),
    runs: new Map(),
    pulls: new Map(),
    nextPull: 7,
    closedPulls: [],
    deletedRefs: [],
    requests: [],
    ghCalls: [],
  };
  ciRunFor(OLD_SHA);

  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    ARTIFACTS: {} as Env["ARTIFACTS"],
    DEPLOY_SECRET_KEY: fakeCredential("test-deploy-secret-key-", "0123456789abcdef"),
    APP_URL: ORIGIN,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    MIRROR_QUEUE: { send: async (message: unknown) => void mirrorQueue.push(message) },
    IMPORT_QUEUE: {
      send: async (message: SyncJobMessage) => void importQueue.push(message),
    },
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
  // The project's RepoDO, for the merge leases and the freeze's barrier: merges
  // route through it only with the repo-do-enabled flag, which is off.
  const repoDo = new RepoDO(makeDoState().ctx, env);
  env.REPO_DO = {
    idFromName: (name: string) => name,
    get: () => repoDo,
  } as unknown as Env["REPO_DO"];

  for (const [id, username] of [
    ["usr_admin", "admin"],
    ["usr_maintainer", "maintainer"],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const org = await createOrg(env.DB, logger, "usr_admin", "Acme", "acme");
  if (!org.success) throw org.error;
  await addOrgMember(env.DB, logger, org.data.id, "usr_admin", "admin");
  // The second maintainer: write access through a team, not an admin.
  await addOrgMember(env.DB, logger, org.data.id, "usr_maintainer", "member");
  const team = await createTeam(env.DB, logger, org.data.id, "Maintainers", "maintainers", "write");
  if (!team.success) throw team.error;
  await addTeamMember(env.DB, logger, team.data.id, "usr_maintainer");

  // The runbook's credential: a project admin's personal API token, read_write.
  const minted = await createApiToken(env.DB, logger, {
    userId: "usr_admin",
    name: "cutover",
    scope: "read_write",
  });
  if (!minted.success) throw minted.error;
  adminToken = minted.data.plaintext;
  const maintainerMinted = await createApiToken(env.DB, logger, {
    userId: "usr_maintainer",
    name: "cli",
    scope: "read_write",
  });
  if (!maintainerMinted.success) throw maintainerMinted.error;
  maintainerToken = maintainerMinted.data.plaintext;
  const sessionCookie = async (userId: string): Promise<string> => {
    const session = await createSession(env.DB, userId, logger, true, {});
    if (!session.success) throw session.error;
    return `stratum_session=${session.data.id}`;
  };
  adminCookie = await sessionCookie("usr_admin");
  maintainerCookie = await sessionCookie("usr_maintainer");

  const stored = await setProject(
    env.STATE,
    {
      id: PROJECT_ID,
      name: "app",
      slug: "app",
      namespace: "@acme",
      ownerId: org.data.id,
      ownerType: "org",
      remote: PROJECT_REMOTE,
      createdAt: "2026-01-01T00:00:00.000Z",
      visibility: "private",
      sourceUrl: `https://github.com/${REPO}`,
      lastSyncedCommit: OLD_SHA,
      lastSyncStatus: "success",
      lastSyncedAt: "2026-12-01T00:00:00.000Z",
    },
    logger,
  );
  if (!stored.success) throw stored.error;
  for (const [name, ws] of Object.entries(WORKSPACES)) {
    await env.STATE.put(
      `workspace:${PROJECT_ID}:${name}`,
      JSON.stringify({
        name,
        remote: ws.remote,
        parent: PROJECT_ID,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
  }

  const workspaceSha = (remote: string): string | undefined =>
    Object.values(WORKSPACES).find((ws) => ws.remote === remote)?.sha;

  vi.mocked(readFileFromRepo).mockImplementation((async (
    remote: string,
    _t: string,
    path: string,
  ) => {
    if (path !== ".stratum/policy.yaml") return { success: true, data: null };
    return { success: true, data: remote === PROJECT_REMOTE ? GATE_POLICY : "evaluators: []\n" };
  }) as unknown as typeof readFileFromRepo);
  vi.mocked(getFileContent).mockImplementation(async (remote, _token, path) => {
    if (remote !== PROJECT_REMOTE) return { success: true, data: { kind: "not-found" } };
    if (path === ".stratum/policy.yaml") {
      return { success: true, data: { kind: "content", value: POLICY_TEXT } };
    }
    // Until the sync brings in step 0's removal, Stratum's main still has it.
    if (path === ".stratum/ci.yaml" && stratumMain === OLD_SHA) {
      return { success: true, data: { kind: "content", value: "steps:\n  - name: test\n" } };
    }
    return { success: true, data: { kind: "not-found" } };
  });
  vi.mocked(getDiffBetweenRepos).mockImplementation((async (
    _base: string,
    _baseToken: string,
    workspaceRemote: string,
  ) => {
    const sha = workspaceSha(workspaceRemote) ?? "f".repeat(40);
    return {
      success: true,
      data: {
        diff: `diff --git a/src/${sha.slice(0, 4)}.ts b/src/${sha.slice(0, 4)}.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n+hello\n`,
        workspaceOid: sha,
        workspaceTreeOid: `tree-${sha}`,
        workspaceSha: sha,
        baseOid: stratumMain,
        mergeBaseOid: stratumMain,
        behindBy: 0,
        commits: [],
      },
    };
  }) as unknown as typeof getDiffBetweenRepos);
  vi.mocked(getCommitLogPreferNative).mockImplementation((async (_a: unknown, remote: string) => ({
    success: true,
    data: [{ sha: workspaceSha(remote) ?? stratumMain }],
  })) as unknown as typeof getCommitLogPreferNative);
  vi.mocked(resolveLocalTip).mockImplementation(async (_fs, dir) => ({
    success: true,
    data: dir === PROJECT_REMOTE ? stratumMain : (workspaceSha(String(dir)) ?? stratumMain),
  }));
  vi.mocked(readAdvertisedRefs).mockImplementation(async () => ({
    success: true,
    data: { branches: { main: stratumMain }, tags: {}, peeledTags: {} },
  }));
  vi.mocked(listRepoBranches).mockImplementation(async () => ({
    success: true,
    data: { branches: [{ name: "main", oid: stratumMain }], truncated: false, totalBranchCount: 1 },
  }));
  // The sync's incremental fetch: Stratum's main comes level with GitHub's.
  vi.mocked(syncOrImportProject).mockImplementation(async () => {
    stratumMain = githubMain();
    return { remote: PROJECT_REMOTE };
  });
  vi.mocked(pushChangeBranch).mockImplementation((async (
    _logger: unknown,
    opts: { branch: string },
  ) => {
    gh.branches.add(opts.branch);
    return { pushed: true, path: "minimal", stats: { upToDate: false } };
  }) as unknown as typeof pushChangeBranch);
  vi.mocked(listGitHubRefs).mockImplementation(async () => ({
    success: true,
    data: { branches: { main: githubMain() }, tags: {} },
  }));
  // The mirror's fast-forward push, which starts CI - Main Branch on GitHub.
  vi.mocked(pushRefFastForward).mockImplementation(async (_fs, _dir, _remote, ref) => {
    mirrorPushes.push(`${ref}@${stratumMain}`);
    gh.history.push(stratumMain);
    ciRunFor(stratumMain);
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

describe("cutover rehearsal (SI-408)", () => {
  it("runs the runbook's Stratum-side steps in order, each taking the state the last one left", async () => {
    // Before you start: layer mode, merges open, the policy as the checkout's.
    const preflight = await cutoverCheck("preflight");
    // The one failure is the state: no change removing ci.yaml is open here.
    expect(failed(preflight)).toEqual(["Change removing .stratum/ci.yaml"]);
    expect(verdict(preflight, "Merge freeze")).toBe("pass");
    expect(verdict(preflight, "Push mirror")).toBe("pass");
    expect(verdict(preflight, "Project policy github_checks and merge.requiredChecks")).toBe(
      "pass",
    );
    expect(verdict(preflight, "merge.requiredApprovals")).toBe("pass");
    expect(verdict(preflight, "github_checks entry")).toBe("pass");

    const openWork = await openWorkBeforeTheFreeze();

    // Step 0 merges on GitHub; the check reads it gone there.
    expect(failed(await cutoverCheck("step-0"))).toEqual(["GitHub main has no .stratum/ci.yaml"]);
    githubStep0();
    expect(failed(await cutoverCheck("step-0"))).toEqual([]);

    // Step 1: before the freeze its check says so.
    expect(failed(await cutoverCheck("step-1"))).toEqual(
      expect.arrayContaining(["Rules on main", "Protect Main bypass", "Merge freeze"]),
    );
    await step1Freeze(openWork);
    await step2Sync();
    await step3MergeSettings();

    githubStep4();
    expect(failed(await cutoverCheck("step-4"))).toEqual([]);

    await step5Mirror(openWork);

    // Step 6 changes nothing on GitHub: Release Autopilot stays active, its
    // scheduled runs off through RELEASE_AUTOPILOT from step 1.
    expect(gh.workflows.get("Release Autopilot")).toBe("active");
    const step6 = await cutoverCheck("step-6");
    expect(failed(step6)).toEqual([]);
    expect(verdict(step6, "CI - Main Branch workflow")).toBe("pass");
    expect(verdict(step6, "Release Autopilot workflow")).toBe("pass");
    expect(verdict(step6, "Variable RELEASE_AUTOPILOT")).toBe("pass");

    const id = await step7FirstMerge();
    // Item 6: Release Autopilot's scheduled runs back on.
    gh.variables.set("RELEASE_AUTOPILOT", "on");
    const step7 = await cutoverCheck("step-7", id);
    expect(failed(step7)).toEqual([]);
    expect(verdict(step7, "Merge freeze")).toBe("pass");
    expect(verdict(step7, "lastPushedSha")).toBe("pass");
    expect(verdict(step7, "CI - Main Branch push run")).toBe("pass");
    expect(verdict(step7, "Checks pull request closed")).toBe("pass");
    expect(verdict(step7, "Checks branch deleted")).toBe("pass");
    expect(verdict(step7, "Check Integration Tests")).toBe("pass");

    // The merge is on both sides, and nothing ran on the network.
    expect(await branchesMain()).toBe(MERGE_SHA);
    expect(githubMain()).toBe(MERGE_SHA);
    const hosts = gh.requests.map((r) => new URL(r.slice(r.indexOf(" ") + 1)).hostname);
    expect(new Set(hosts)).toEqual(new Set(["api.github.com"]));
  });

  it("rolls the whole cutover back from the state after step 5", async () => {
    await throughStep5();
    const { syncs } = await rollBackWholeCutover();
    // Nothing merged in Stratum, so the first sync finds nothing new.
    expect(syncs.map((sync) => sync.body)).toEqual([
      expect.objectContaining({ hasUpdates: false, lastSyncedCommit: GH_HEAD }),
    ]);
    expect(importQueue).toEqual([]);
    expect((await project()).lastSyncedCommit).toBe(GH_HEAD);
    await expectLayerModeWithPromoteWorking();
    // After the rollback Stratum's main has no ci.yaml either: preflight reads it gone.
    expect(failed(await cutoverCheck("preflight"))).toEqual([]);
  });

  it("rolls the whole cutover back from the state after step 7", async () => {
    await throughStep5();
    await step7FirstMerge();
    const { syncs } = await rollBackWholeCutover();
    // As step 5's rollback says: the mirror's push did not move the project's
    // last-synced commit, so the first sync answers true once, with GitHub's
    // head equal to Stratum's main; its job brings in nothing, and the next
    // answers false.
    expect(syncs.map((sync) => sync.body)).toEqual([
      expect.objectContaining({
        hasUpdates: true,
        status: "queued",
        commitsBehind: 1,
        latestCommit: MERGE_SHA,
      }),
      expect.objectContaining({ hasUpdates: false, lastSyncedCommit: MERGE_SHA }),
    ]);
    // Step 7's merge stays on both sides.
    expect(githubMain()).toBe(MERGE_SHA);
    expect(await branchesMain()).toBe(MERGE_SHA);
    await expectLayerModeWithPromoteWorking();
    expect(failed(await cutoverCheck("preflight"))).toEqual([]);
  });

  // The runbook's commands that the steps above send as written.
  it("keeps the runbook's sync commands on JSON and its approval in the browser", () => {
    const runbook = readFileSync(RUNBOOK, "utf8");
    // Each sync POST with its continuation lines.
    const syncPosts =
      runbook.match(
        /curl -s -X POST "\$STRATUM_URL\/api\/projects\/\$PROJECT\/sync"(?:[^\n]*\\\n)*[^\n]*/g,
      ) ?? [];
    // Step 2's, and step 5's check that it is refused.
    expect(syncPosts.length).toBeGreaterThanOrEqual(2);
    for (const command of syncPosts) {
      expect(command).toContain('-H "Content-Type: application/json"');
    }
    // Gap 15 names the command; no step runs it.
    expect(runbook).not.toMatch(/stratum change review \S+ --verdict/);
  });
});
