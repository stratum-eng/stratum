/**
 * Required checks filled from GitHub Actions, for a project in forge mode
 * (SI-301).
 *
 * In forge mode a change merges in Stratum, and GitHub's `main` is a mirror
 * only Stratum's App pushes to. A project can still keep its lint, type check
 * and tests on GitHub Actions: a `github_checks` entry in the base branch's
 * policy names the jobs and the workflow files they may come from. Then:
 *
 * 1. {@link dispatchGitHubChecks}: once a revision's verdict is recorded,
 *    Stratum creates one `queued` check run per declared name, pushes the
 *    revision to the mirror as `stratum/checks/<change id>` and opens (or
 *    keeps) a draft pull request from it, so `pull_request` workflows run.
 * 2. {@link reconcileGitHubChecks}: GitHub's `check_run` and `workflow_run`
 *    webhooks for a finished job or workflow, and the five-minute sweep, make Stratum
 *    read the commit's check runs through the App's installation and fill the
 *    check runs from them.
 * 3. {@link closeGitHubCheckBranch}: once the change merges or is rejected,
 *    the sweep closes the pull request and deletes the branch. Best effort,
 *    and only for the push it selected: a branch pushed again meanwhile stays.
 *
 * ## What counts as a result
 *
 * A webhook only says "look again"; nothing in its payload is trusted. What
 * counts is read from GitHub's API with the App's own token, and a GitHub
 * check run fills a Stratum check only when all of these hold:
 *
 * - it is on exactly the commit Stratum pushed for the change, and that is
 *   still the change's evaluated revision;
 * - its app is GitHub Actions (`github-actions`), so a commit status, or
 *   another App's check run with the same name, never counts;
 * - GitHub has an Actions job with the same id, name and commit. A check run
 *   that a workflow created through the API with its own token has no job, so
 *   it never counts;
 * - that job's workflow run is a `pull_request` run of the change's branch, in
 *   the mirror repository itself, from a workflow file the base branch's policy
 *   names.
 *
 * Of the runs that pass, the newest (highest id) per name counts. An untrusted
 * run is skipped, never allowed to hide a trusted one: every check run of the
 * name on the commit is read, and candidates are verified newest first until
 * one passes or none is left. Reading and verifying are bounded
 * ({@link MAX_CHECK_RUN_PAGES}, {@link MAX_VERIFICATIONS_PER_NAME}); past
 * either bound the check is errored with a summary that says so, never left
 * waiting and never passed. A read that fails stops the name for this pass
 * rather than fall back to an older run. "Passed" needs both the check run and
 * its job to say `success`.
 *
 * ## Secrets
 *
 * A pull request from a branch of the repository runs that branch's own
 * workflow files with the repository's secrets, as promotion does in layer
 * mode. So a change that edits `.github/` is not pushed on evaluation: a
 * person signed in to Stratum sends it, by re-running one of its checks from
 * the change page. Such a change also needs a human approval to merge in forge
 * mode (`merge/protection.ts`).
 */

import { diffTouchesGitHubConfig } from "../evaluation/policy-loader";
import type { GitHubChecksEvaluatorConfig } from "../evaluation/types";
import { getChange } from "../storage/changes";
import {
  applyGitHubCheckResult,
  type CheckRun,
  createCheckRuns,
  failCheckRuns,
  isTerminalCheckStatus,
  latestChecksForRevision,
  type ReportableCheckStatus,
} from "../storage/checks";
import { cloneRepo, freshRepoToken, resolveLocalTip } from "../storage/git-ops";
import {
  type GitHubCheckBranch,
  getGitHubCheckBranch,
  getGitHubCheckBranchStillToClose,
  githubChecksBranch,
  listActiveGitHubCheckBranchesBySha,
  listActiveGitHubCheckBranchesForProject,
  listGitHubCheckBranchesAwaitingResults,
  listGitHubCheckBranchesToClose,
  recordGitHubCheckCleanup,
  recordGitHubCheckPullRequest,
  recordGitHubCheckPush,
  touchGitHubCheckBranch,
} from "../storage/github-check-branches";
import { projectPrincipal } from "../storage/github-installations";
import { projectForChange } from "../storage/project-for-change";
import {
  getEnabledPushMirrorByRepo,
  getPushMirror,
  type PushMirror,
} from "../storage/push-mirrors";
import { getProjectById, getWorkspace } from "../storage/state";
import { type Env, type ProjectEntry, projectDefaultBranch } from "../types";
import type { Logger } from "../utils/logger";
import { getInstallationId, resolveGitHubToken } from "./app-auth";
import { PROMOTE_CLONE_DEPTH, pushChangeBranch } from "./change-branch";
import { GitHubClient } from "./client";
import { parseGitHubRepo } from "./remote";

/** The App GitHub Actions jobs report as. */
export const GITHUB_ACTIONS_APP_SLUG = "github-actions";

/**
 * Stored as these runs' `secret_ref`. A label only: a run marked
 * `github_actions` has no callback, whatever key signs a report for it.
 */
export const GITHUB_CHECKS_SECRET_REF = "GITHUB_ACTIONS";

/** How long a GitHub check may stay unfinished when the entry sets no `deadlineMs`. */
export const DEFAULT_GITHUB_CHECK_DEADLINE_MS = 60 * 60_000;

/**
 * GitHub Actions' App id on github.com. Narrows the read of a commit's check
 * runs to that App's, so another App's runs cannot crowd the read; each run's
 * App is still checked by slug, as before.
 */
export const GITHUB_ACTIONS_APP_ID = 15368;

/** Check runs per page of a read. GitHub's most. */
const CHECK_RUNS_PER_PAGE = 100;

/**
 * Most pages of check runs read for one name on one commit: 1,000 runs, far
 * more than re-runs of one job make. Past it the check is errored with
 * {@link tooManyCheckRunsSummary}, never left waiting.
 */
export const MAX_CHECK_RUN_PAGES = 10;

/**
 * Most candidates whose job is read for one name in one pass, newest first.
 * Each costs a request. Past it, with none verified, the check is errored with
 * {@link tooManyCheckRunsSummary}: an untrusted run can never pass a check,
 * and enough of them can no longer keep one waiting either.
 */
export const MAX_VERIFICATIONS_PER_NAME = 50;

/** Why a check was errored when its name's check runs could not all be weighed. */
export function tooManyCheckRunsSummary(name: string, why: "read" | "verified"): string {
  const limit =
    why === "read"
      ? `more than ${MAX_CHECK_RUN_PAGES * CHECK_RUNS_PER_PAGE} GitHub Actions check runs`
      : `more than ${MAX_VERIFICATIONS_PER_NAME} newer GitHub Actions check runs that are not jobs of an allowed workflow`;
  return `Too many check runs: this commit has ${limit} named '${name}', so Stratum cannot tell which one is the job's. Find what is creating them on GitHub, then re-run the check.`;
}

/** Branches the sweep closes, and reads results for, per tick. */
const SWEEP_LIMIT = 10;

const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** What a dispatch needs; a subset of `CheckDispatchTarget` in `services/check-runs.ts`. */
export interface GitHubChecksTarget {
  changeId: string;
  title?: string;
  project: ProjectEntry;
  diff: string;
  baseSha: string;
  headSha: string;
  forRun?: string;
}

type DispatchResult = { runs: CheckRun[]; failure: string | null };

/** How a dispatch summary begins when it failed. */
const DISPATCH_FAILED_LEAD = "Dispatch failed: ";

/** Why a change that edits `.github/` waits for a person. */
export const GITHUB_CONFIG_NEEDS_PERSON =
  "this change edits .github/, and its own workflows would run with the repository's secrets on GitHub. A person signed in to Stratum sends it: re-run one of these checks from the change page";

/** The enabled mirror of a project, `null` when it has none, or `"unknown"` on a failed read. */
async function forgeMirror(
  env: Env,
  logger: Logger,
  projectId: string,
): Promise<PushMirror | null | "unknown"> {
  const mirror = await getPushMirror(env.DB, logger, projectId);
  if (!mirror.success) return "unknown";
  return mirror.data?.enabled === true ? mirror.data : null;
}

/**
 * Create the runs for a revision's GitHub checks and send the revision to
 * GitHub. Never throws; a failure errors the runs it created, with why.
 *
 * In layer mode it creates nothing: such a change merges on GitHub, where
 * GitHub's branch protection gates on the same jobs.
 *
 * @param opts.byPerson - The request comes from a person signed in to Stratum
 *   (a browser session). Only then is a change that edits `.github/` pushed.
 */
export async function dispatchGitHubChecks(
  env: Env,
  logger: Logger,
  target: GitHubChecksTarget,
  entry: GitHubChecksEvaluatorConfig,
  names: string[],
  supersede: "all" | "same-names",
  opts: { byPerson?: boolean } = {},
): Promise<DispatchResult> {
  const mirror = await forgeMirror(env, logger, target.project.id);
  if (mirror === null) {
    logger.info("Project is in layer mode; GitHub checks gate on GitHub, not here", {
      changeId: target.changeId,
    });
    return { runs: [], failure: null };
  }

  const now = new Date();
  const deadline = new Date(
    now.getTime() + (entry.deadlineMs ?? DEFAULT_GITHUB_CHECK_DEADLINE_MS),
  ).toISOString();
  const created = await createCheckRuns(env.DB, logger, {
    changeId: target.changeId,
    projectId: target.project.id,
    revision: target.headSha,
    baseSha: target.baseSha,
    names,
    secretRef: GITHUB_CHECKS_SECRET_REF,
    source: "github_actions",
    deadlineAt: deadline,
    supersede,
    ...(target.forRun !== undefined ? { forRun: target.forRun } : {}),
    now: now.toISOString(),
  });
  if (!created.success) return { runs: [], failure: created.error.message };
  if (created.data.length === 0) return { runs: [], failure: null };
  const runs = created.data;

  const fail = async (reason: string): Promise<DispatchResult> => {
    const summary = `${DISPATCH_FAILED_LEAD}${reason}.`;
    logger.warn("GitHub checks dispatch failed; marking its runs errored", {
      changeId: target.changeId,
      revision: target.headSha,
      reason,
    });
    await failCheckRuns(env.DB, logger, { ids: runs.map((run) => run.id), summary });
    return {
      runs: runs.map((run) => ({ ...run, status: "errored" as const, summary })),
      failure: reason,
    };
  };

  if (mirror === "unknown") {
    return fail("whether this project mirrors to GitHub could not be read; re-evaluate the change");
  }
  if (diffTouchesGitHubConfig(target.diff) && opts.byPerson !== true) {
    return fail(GITHUB_CONFIG_NEEDS_PERSON);
  }

  const sent = await sendRevision(env, logger, target, mirror, entry);
  if (sent.kind === "failed") return fail(sent.reason);
  // Nothing new reached GitHub (the branch already held this commit), so no
  // workflow starts and no webhook will come: read what GitHub already has.
  if (sent.upToDate) {
    const record = await getGitHubCheckBranch(env.DB, logger, target.changeId);
    if (record.success && record.data !== null) {
      await reconcileGitHubChecks(env, logger, record.data);
    }
  }
  return { runs, failure: null };
}

type SendOutcome = { kind: "sent"; upToDate: boolean } | { kind: "failed"; reason: string };

/** Push the evaluated revision to the change's branch and make sure a draft pull request is open. */
async function sendRevision(
  env: Env,
  logger: Logger,
  target: GitHubChecksTarget,
  mirror: PushMirror,
  entry: GitHubChecksEvaluatorConfig,
): Promise<SendOutcome> {
  const { project } = target;
  const owner = mirror.repoOwner;
  const repo = mirror.repoName;
  const change = await getChange(env.DB, logger, target.changeId);
  if (!change.success) return { kind: "failed", reason: "the change could not be read" };
  const workspace = await getWorkspace(env.STATE, project.id, change.data.workspace, logger);
  if (!workspace.success)
    return { kind: "failed", reason: "the change's workspace could not be read" };
  const workspaceRemote = workspace.data.remote;
  const workspaceToken = await freshRepoToken(env.ARTIFACTS, workspaceRemote, "read", logger);
  if (!workspaceToken.success) {
    return { kind: "failed", reason: "a read token for the workspace could not be minted" };
  }

  const defaultBranch = projectDefaultBranch(project);
  const clone = await cloneRepo(workspaceRemote, workspaceToken.data, logger, {
    ref: defaultBranch,
    depth: PROMOTE_CLONE_DEPTH,
    noCheckout: true,
  });
  if (!clone.success) return { kind: "failed", reason: "the workspace could not be read" };
  const tip = await resolveLocalTip(clone.data.fs, clone.data.dir, defaultBranch);
  if (!tip.success) return { kind: "failed", reason: "the workspace could not be read" };
  // What GitHub tests must be what was evaluated.
  if (tip.data !== target.headSha) {
    return {
      kind: "failed",
      reason: "the workspace has moved past the evaluated revision; re-evaluate the change",
    };
  }

  // Narrowed to the one repository. `workflows` only where the App has it:
  // GitHub refuses a push touching a workflow file without it, which is the
  // case of a person sending a change that edits `.github/`.
  const token = await resolveGitHubToken(
    env,
    {
      owner,
      repo,
      principal: projectPrincipal(project),
      project,
      repoScope: {
        permissions: { contents: "write", pull_requests: "write" },
        optionalPermissions: { workflows: "write" },
      },
    },
    logger,
  );
  if (!token.success) {
    return {
      kind: "failed",
      reason: `no GitHub credential for ${owner}/${repo} (${token.error.code})`,
    };
  }

  const branch = githubChecksBranch(target.changeId);
  const pushed = await pushChangeBranch(logger, {
    clone: clone.data,
    workspaceRemote,
    workspaceToken: workspaceToken.data,
    defaultBranch,
    github: { token: token.data.token, owner, repo },
    branch,
    expectedTip: target.headSha,
  });
  if (!pushed.pushed) {
    return "staleTip" in pushed
      ? {
          kind: "failed",
          reason: "the workspace has moved past the evaluated revision; re-evaluate the change",
        }
      : { kind: "failed", reason: `the revision could not be pushed to ${owner}/${repo}` };
  }

  const recorded = await recordGitHubCheckPush(env.DB, logger, {
    changeId: target.changeId,
    projectId: project.id,
    repoOwner: owner,
    repoName: repo,
    headSha: target.headSha,
    workflows: entry.workflows,
    ...(entry.deadlineMs !== undefined ? { deadlineMs: entry.deadlineMs } : {}),
  });
  if (!recorded.success) return { kind: "failed", reason: "the push could not be recorded" };

  const opened = await ensurePullRequest(env, logger, {
    token: token.data.token,
    owner,
    repo,
    branch,
    base: defaultBranch,
    changeId: target.changeId,
    title: change.data.title ?? change.data.workspace,
  });
  if (opened !== null) return { kind: "failed", reason: opened };
  return { kind: "sent", upToDate: pushed.path === "minimal" && pushed.stats.upToDate === true };
}

/** Whether a pull request GitHub returned is the open one from this branch of this repository. */
function isOurPullRequest(
  value: unknown,
  expected: { owner: string; repo: string; branch: string; base: string },
): value is { number: number } {
  const pr = value as {
    number?: unknown;
    state?: unknown;
    head?: { ref?: unknown; repo?: { full_name?: unknown } | null };
    base?: { ref?: unknown; repo?: { full_name?: unknown } | null };
  } | null;
  const fullName = `${expected.owner}/${expected.repo}`.toLowerCase();
  return (
    typeof pr?.number === "number" &&
    Number.isSafeInteger(pr.number) &&
    pr.number > 0 &&
    pr.state === "open" &&
    pr.head?.ref === expected.branch &&
    typeof pr.head?.repo?.full_name === "string" &&
    pr.head.repo.full_name.toLowerCase() === fullName &&
    pr.base?.ref === expected.base &&
    typeof pr.base?.repo?.full_name === "string" &&
    pr.base.repo.full_name.toLowerCase() === fullName
  );
}

/** Open the change's draft pull request, or keep the one already open. `null` on success. */
async function ensurePullRequest(
  env: Env,
  logger: Logger,
  args: {
    token: string;
    owner: string;
    repo: string;
    branch: string;
    base: string;
    changeId: string;
    title: string;
  },
): Promise<string | null> {
  const client = new GitHubClient(args.token, logger);
  const record = await getGitHubCheckBranch(env.DB, logger, args.changeId);
  const known = record.success ? record.data?.prNumber : undefined;
  if (known !== undefined) {
    const current = await client.getPullRequest(args.owner, args.repo, known);
    if (current.success && isOurPullRequest(current.data, args)) return null;
  }
  const created = await client.createOrReusePR(
    {
      owner: args.owner,
      repo: args.repo,
      title: `Stratum checks: ${args.title.replace(/\s+/g, " ").trim().slice(0, 200)}`,
      body: [
        "Opened by Stratum so this repository's pull_request workflows run on a change before it merges in Stratum.",
        "",
        `Stratum reads the results back as the change's checks, and closes this pull request and deletes its branch once the change merges or is rejected. It is not merged here.`,
      ].join("\n"),
      head: args.branch,
      base: args.base,
      draft: true,
    },
    (pr) => isOurPullRequest(pr, args),
  );
  if (!created.success) {
    return `the draft pull request could not be opened on ${args.owner}/${args.repo} (HTTP ${created.status})`;
  }
  if (!isOurPullRequest(created.pr, args)) {
    return "GitHub answered with a pull request that is not this change's";
  }
  const stored = await recordGitHubCheckPullRequest(
    env.DB,
    logger,
    args.changeId,
    created.pr.number,
  );
  if (!stored.success) {
    // The pull request is open and the checks run, so the dispatch stands.
    // Only cleanup needs the number, and it finds the pull request by its
    // branch when none is stored; the next dispatch records it again.
    logger.warn("Could not record the GitHub checks pull request; cleanup finds it by branch", {
      changeId: args.changeId,
      prNumber: created.pr.number,
    });
  }
  logger.info("GitHub checks pull request ready", {
    changeId: args.changeId,
    prNumber: created.pr.number,
    reused: created.reused,
  });
  return null;
}

/** The fields of a GitHub check run this module reads, checked. */
export interface GitHubCheckRunFacts {
  id: number;
  name: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  appSlug: string | null;
}

/** Narrow one entry of `check_runs`, or null when it is not usable. */
export function parseCheckRun(value: unknown): GitHubCheckRunFacts | null {
  const run = value as {
    id?: unknown;
    name?: unknown;
    head_sha?: unknown;
    status?: unknown;
    conclusion?: unknown;
    app?: { slug?: unknown } | null;
  } | null;
  if (
    typeof run?.id !== "number" ||
    !Number.isSafeInteger(run.id) ||
    run.id <= 0 ||
    typeof run.name !== "string" ||
    typeof run.head_sha !== "string" ||
    typeof run.status !== "string"
  ) {
    return null;
  }
  return {
    id: run.id,
    name: run.name,
    headSha: run.head_sha,
    status: run.status,
    conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
    appSlug: typeof run.app?.slug === "string" ? run.app.slug : null,
  };
}

/** A candidate that passed every check, with what its job and workflow run say. */
interface VerifiedRun {
  candidate: GitHubCheckRunFacts;
  jobStatus: string;
  jobConclusion: string | null;
  workflowPath: string;
  detailsUrl?: string;
}

type Verification =
  | { kind: "verified"; run: VerifiedRun }
  /** Not a result that may count. The next older candidate is tried. */
  | { kind: "untrusted"; reason: string }
  /** GitHub could not be read. Nothing is decided for this name in this pass. */
  | { kind: "unavailable"; reason: string };

/** The parts of a workflow run that decide whether its jobs count. */
interface WorkflowRunFacts {
  id: number;
  path: string;
  event: string;
  headSha: string;
  headBranch: string;
  headRepo: string;
}

function parseWorkflowRun(value: unknown): WorkflowRunFacts | null {
  const run = value as {
    id?: unknown;
    path?: unknown;
    event?: unknown;
    head_sha?: unknown;
    head_branch?: unknown;
    head_repository?: { full_name?: unknown } | null;
  } | null;
  if (
    typeof run?.id !== "number" ||
    typeof run.path !== "string" ||
    typeof run.event !== "string" ||
    typeof run.head_sha !== "string" ||
    typeof run.head_branch !== "string" ||
    typeof run.head_repository?.full_name !== "string"
  ) {
    return null;
  }
  return {
    id: run.id,
    path: run.path,
    event: run.event,
    headSha: run.head_sha,
    headBranch: run.head_branch,
    headRepo: run.head_repository.full_name,
  };
}

/**
 * Decide whether one GitHub check run may fill a Stratum check. See the module
 * comment for the rules; each is one `untrusted` answer here.
 */
export async function verifyCheckRun(
  client: Pick<GitHubClient, "getActionsJob" | "getWorkflowRun">,
  record: Pick<GitHubCheckBranch, "repoOwner" | "repoName" | "branch" | "workflows">,
  sha: string,
  candidate: GitHubCheckRunFacts,
  workflowRuns: Map<number, Promise<WorkflowRunFacts | "unavailable" | null>>,
): Promise<Verification> {
  const { repoOwner: owner, repoName: repo } = record;
  if (candidate.appSlug !== GITHUB_ACTIONS_APP_SLUG) {
    return { kind: "untrusted", reason: "not a GitHub Actions check run" };
  }
  if (candidate.headSha !== sha) return { kind: "untrusted", reason: "another commit" };

  const job = await client.getActionsJob(owner, repo, candidate.id);
  if (!job.success) return { kind: "unavailable", reason: `job read failed (${job.status})` };
  if (job.data === null) {
    return { kind: "untrusted", reason: "no Actions job: created through the API" };
  }
  const facts = job.data as {
    id?: unknown;
    run_id?: unknown;
    name?: unknown;
    head_sha?: unknown;
    status?: unknown;
    conclusion?: unknown;
    check_run_url?: unknown;
    html_url?: unknown;
  };
  if (
    facts.id !== candidate.id ||
    typeof facts.run_id !== "number" ||
    facts.name !== candidate.name ||
    facts.head_sha !== sha ||
    typeof facts.status !== "string" ||
    typeof facts.check_run_url !== "string" ||
    // GitHub spells the owner and repository its own way; the mirror's record
    // may differ in case.
    !facts.check_run_url
      .toLowerCase()
      .endsWith(`/repos/${owner}/${repo}/check-runs/${candidate.id}`.toLowerCase())
  ) {
    return { kind: "untrusted", reason: "the job does not match the check run" };
  }

  const runId = facts.run_id;
  let pending = workflowRuns.get(runId);
  if (pending === undefined) {
    pending = client.getWorkflowRun(owner, repo, runId).then((read) => {
      if (!read.success) return "unavailable" as const;
      return parseWorkflowRun(read.data);
    });
    workflowRuns.set(runId, pending);
  }
  const run = await pending;
  if (run === "unavailable") return { kind: "unavailable", reason: "workflow run read failed" };
  if (run === null || run.id !== runId) {
    return { kind: "untrusted", reason: "the workflow run could not be read as one" };
  }
  if (run.event !== "pull_request") {
    return { kind: "untrusted", reason: "not a pull_request run" };
  }
  if (run.headSha !== sha || run.headBranch !== record.branch) {
    return { kind: "untrusted", reason: "a run of another commit or branch" };
  }
  if (run.headRepo.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
    return { kind: "untrusted", reason: "a run from another repository" };
  }
  if (!record.workflows.includes(run.path)) {
    return { kind: "untrusted", reason: "a workflow the policy does not name" };
  }

  const detailsUrl =
    typeof facts.html_url === "string" &&
    facts.html_url.toLowerCase().startsWith(`https://github.com/${owner}/${repo}/`.toLowerCase())
      ? facts.html_url
      : undefined;
  return {
    kind: "verified",
    run: {
      candidate,
      jobStatus: facts.status,
      jobConclusion: typeof facts.conclusion === "string" ? facts.conclusion : null,
      workflowPath: run.path,
      ...(detailsUrl !== undefined ? { detailsUrl } : {}),
    },
  };
}

/**
 * The Stratum status for a verified GitHub run. Unfinished is `running`;
 * `passed` needs both the check run and its job to say `success`; a failure or
 * a timeout is `failed`; anything else that finished (cancelled, skipped,
 * neutral, stale, needs action) is `errored`, since a required check must
 * succeed.
 */
export function outcomeOf(run: Pick<VerifiedRun, "candidate" | "jobStatus" | "jobConclusion">): {
  status: ReportableCheckStatus;
  summary: string;
} {
  if (run.candidate.status !== "completed" || run.jobStatus !== "completed") {
    return { status: "running", summary: "Running on GitHub Actions." };
  }
  const conclusions = [run.candidate.conclusion, run.jobConclusion];
  if (conclusions.every((conclusion) => conclusion === "success")) {
    return { status: "passed", summary: "Passed on GitHub Actions." };
  }
  if (conclusions.some((conclusion) => conclusion === "failure" || conclusion === "timed_out")) {
    return { status: "failed", summary: "Failed on GitHub Actions." };
  }
  const reported = run.jobConclusion ?? run.candidate.conclusion ?? "no conclusion";
  return {
    status: "errored",
    summary: `GitHub Actions finished it as ${reported.replace(/[^a-z_]/g, "")}; a required check must succeed.`,
  };
}

type CheckRunsRead =
  | { kind: "read"; runs: GitHubCheckRunFacts[] }
  /** GitHub could not be read whole. Nothing is decided for the name in this pass. */
  | { kind: "unavailable" }
  /** More runs of the name than {@link MAX_CHECK_RUN_PAGES} pages hold. */
  | { kind: "too_many" };

/**
 * Every GitHub Actions check run with this name on the commit, read page by
 * page until GitHub has no more: none is left out, so none can hide the job's
 * run. Bounded by {@link MAX_CHECK_RUN_PAGES}.
 */
async function readCheckRuns(
  client: GitHubClient,
  owner: string,
  repo: string,
  sha: string,
  name: string,
): Promise<CheckRunsRead> {
  const runs: GitHubCheckRunFacts[] = [];
  let seen = 0;
  for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page++) {
    const read = await client.listCommitCheckRuns(owner, repo, sha, {
      checkName: name,
      appId: GITHUB_ACTIONS_APP_ID,
      page,
      perPage: CHECK_RUNS_PER_PAGE,
    });
    if (!read.success) return { kind: "unavailable" };
    const body = read.data as { total_count?: unknown; check_runs?: unknown } | null;
    const pageRuns = body?.check_runs;
    if (!Array.isArray(pageRuns)) return { kind: "unavailable" };
    const total =
      typeof body?.total_count === "number" && Number.isSafeInteger(body.total_count)
        ? body.total_count
        : undefined;
    if (total !== undefined && total > MAX_CHECK_RUN_PAGES * CHECK_RUNS_PER_PAGE) {
      return { kind: "too_many" };
    }
    seen += pageRuns.length;
    for (const value of pageRuns) {
      const run = parseCheckRun(value);
      if (run !== null) runs.push(run);
    }
    if (pageRuns.length < CHECK_RUNS_PER_PAGE || (total !== undefined && seen >= total)) {
      return { kind: "read", runs };
    }
  }
  return { kind: "too_many" };
}

/**
 * Fill a change's GitHub check runs from what GitHub reports for the commit
 * Stratum pushed. Never throws. See the module comment for what counts.
 *
 * @returns How many Stratum check runs changed
 */
export async function reconcileGitHubChecks(
  env: Env,
  logger: Logger,
  record: GitHubCheckBranch,
  now: Date = new Date(),
  /** Read only these checks; all of them when absent. */
  only?: string,
): Promise<number> {
  try {
    return await reconcileUnsafe(env, logger, record, now, only);
  } catch (error) {
    logger.error(
      "Reading GitHub check results threw; the sweep tries again",
      error instanceof Error ? error : new Error(String(error)),
      { changeId: record.changeId },
    );
    return 0;
  }
}

async function reconcileUnsafe(
  env: Env,
  logger: Logger,
  record: GitHubCheckBranch,
  now: Date,
  only: string | undefined,
): Promise<number> {
  const sha = record.headSha;
  if (record.state !== "active" || sha === undefined) return 0;
  const change = await getChange(env.DB, logger, record.changeId);
  if (!change.success) return 0;
  // Only the commit the change is evaluated at: a result for any other is
  // for a revision nothing gates on.
  if (change.data.evaluatedSha !== sha) return 0;

  const latest = await latestChecksForRevision(env.DB, logger, record.changeId, sha);
  if (!latest.success) return 0;
  const rows = latest.data.filter(
    (check) => check.source === "github_actions" && (only === undefined || check.name === only),
  );
  if (rows.length === 0) return 0;

  const project = await projectForChange(env.STATE, change.data, logger);
  if (!project.success) return 0;
  // Results come only from the repository the project mirrors to now.
  const mirror = await forgeMirror(env, logger, project.data.id);
  if (
    mirror === null ||
    mirror === "unknown" ||
    mirror.repoOwner.toLowerCase() !== record.repoOwner.toLowerCase() ||
    mirror.repoName.toLowerCase() !== record.repoName.toLowerCase()
  ) {
    logger.info("GitHub checks branch is not on the project's mirror; results ignored", {
      changeId: record.changeId,
    });
    return 0;
  }

  const token = await resolveGitHubToken(
    env,
    {
      owner: record.repoOwner,
      repo: record.repoName,
      principal: projectPrincipal(project.data),
      repoScope: { permissions: { checks: "read", actions: "read" } },
    },
    logger,
  );
  if (!token.success) {
    logger.warn("No GitHub credential to read check results", {
      changeId: record.changeId,
      code: token.error.code,
    });
    return 0;
  }
  const client = new GitHubClient(token.data.token, logger);

  const workflowRuns = new Map<number, Promise<WorkflowRunFacts | "unavailable" | null>>();
  let changed = 0;
  for (const row of rows) {
    const terminal = isTerminalCheckStatus(row.status);
    // A check that ended without a GitHub result (its deadline, a dispatch
    // that failed) is never reopened by one, so there is nothing to read.
    if (terminal && row.githubCheckRunId === undefined) continue;
    const read = await readCheckRuns(client, record.repoOwner, record.repoName, sha, row.name);
    if (read.kind === "unavailable") {
      logger.warn("GitHub check runs could not be read", {
        changeId: record.changeId,
        name: row.name,
      });
      continue;
    }
    if (read.kind === "too_many") {
      if (
        await failClosed(env, logger, record, row, tooManyCheckRunsSummary(row.name, "read"), now)
      ) {
        changed++;
      }
      continue;
    }
    // Only a run newer than the one the check holds can change it: a finished
    // check is replaced only by a newer job, and a pending one never goes back
    // to an older one. The two tests that need no request come first, so the
    // requests below are spent only on runs that could count.
    const held = row.githubCheckRunId ?? 0;
    const candidates = read.runs
      .filter(
        (run) =>
          run.name === row.name &&
          run.headSha === sha &&
          run.appSlug === GITHUB_ACTIONS_APP_SLUG &&
          (terminal ? run.id > held : run.id >= held),
      )
      .sort((a, b) => b.id - a.id);
    let verified: VerifiedRun | undefined;
    let outcome: "verified" | "none" | "unavailable" | "exhausted" = "none";
    for (const [index, candidate] of candidates.entries()) {
      if (index >= MAX_VERIFICATIONS_PER_NAME) {
        outcome = "exhausted";
        break;
      }
      const result = await verifyCheckRun(client, record, sha, candidate, workflowRuns);
      if (result.kind === "verified") {
        verified = result.run;
        outcome = "verified";
        break;
      }
      if (result.kind === "unavailable") {
        outcome = "unavailable";
        break;
      }
      logger.info("GitHub check run does not count", {
        changeId: record.changeId,
        name: row.name,
        githubCheckRunId: candidate.id,
        reason: result.reason,
      });
    }
    if (outcome === "exhausted") {
      const summary = tooManyCheckRunsSummary(row.name, "verified");
      if (await failClosed(env, logger, record, row, summary, now)) changed++;
      continue;
    }
    if (verified === undefined) continue;
    if (await applyVerified(env, logger, record, row, verified, now)) changed++;
  }
  if (changed > 0) {
    logger.info("GitHub check results recorded", { changeId: record.changeId, changed });
  }
  return changed;
}

/** How long a GitHub check may stay unfinished: the entry's deadline at the last push. */
function deadlineMsOf(record: Pick<GitHubCheckBranch, "deadlineMs">): number {
  return record.deadlineMs ?? DEFAULT_GITHUB_CHECK_DEADLINE_MS;
}

/**
 * The newest attempt of `row`'s name to write a result into: `row` itself
 * while it is pending, or a new attempt when it has finished. `undefined` when
 * a new attempt could not be created.
 */
async function writableAttempt(
  env: Env,
  logger: Logger,
  record: Pick<GitHubCheckBranch, "deadlineMs">,
  row: CheckRun,
  now: Date,
): Promise<CheckRun | undefined> {
  if (!isTerminalCheckStatus(row.status)) return row;
  const attempt = await createCheckRuns(env.DB, logger, {
    changeId: row.changeId,
    projectId: row.projectId,
    revision: row.revision,
    ...(row.baseSha !== undefined ? { baseSha: row.baseSha } : {}),
    names: [row.name],
    secretRef: GITHUB_CHECKS_SECRET_REF,
    source: "github_actions",
    deadlineAt: new Date(now.getTime() + deadlineMsOf(record)).toISOString(),
    supersede: "same-names",
    now: now.toISOString(),
  });
  if (!attempt.success) return undefined;
  return attempt.data[0];
}

/**
 * End a check as `errored` because its name's check runs could not all be
 * weighed: fail closed, with why, rather than wait for a deadline or keep a
 * result a newer run might overturn. A finished check gets a new errored
 * attempt, once: one already errored for this reason is left as it is.
 */
async function failClosed(
  env: Env,
  logger: Logger,
  record: GitHubCheckBranch,
  row: CheckRun,
  summary: string,
  now: Date,
): Promise<boolean> {
  logger.warn("Too many GitHub check runs to weigh; erroring the check", {
    changeId: record.changeId,
    name: row.name,
  });
  if (row.status === "errored" && row.summary === summary) return false;
  const target = await writableAttempt(env, logger, record, row, now);
  if (target === undefined) return false;
  const failed = await failCheckRuns(env.DB, logger, {
    ids: [target.id],
    summary,
    now: now.toISOString(),
  });
  return failed.success && failed.data > 0;
}

/**
 * Record a verified result on the newest attempt of its name. A finished
 * attempt is replaced by a new one only for a newer GitHub run than the one it
 * holds (a job re-run on GitHub), with the deadline the entry set; one that
 * ended without a GitHub result (deadline, re-dispatch) is not reopened by a
 * late one.
 */
async function applyVerified(
  env: Env,
  logger: Logger,
  record: GitHubCheckBranch,
  row: CheckRun,
  verified: VerifiedRun,
  now: Date,
): Promise<boolean> {
  const outcome = outcomeOf(verified);
  const report = {
    status: outcome.status,
    githubCheckRunId: verified.candidate.id,
    workflowPath: verified.workflowPath,
    summary: outcome.summary,
    ...(verified.detailsUrl !== undefined ? { detailsUrl: verified.detailsUrl } : {}),
    now: now.toISOString(),
  };
  if (isTerminalCheckStatus(row.status)) {
    if (row.githubCheckRunId === undefined || verified.candidate.id <= row.githubCheckRunId) {
      return false;
    }
  } else if (
    row.githubCheckRunId === verified.candidate.id &&
    row.status === outcome.status &&
    row.githubWorkflowPath === verified.workflowPath
  ) {
    return false;
  }
  const target = await writableAttempt(env, logger, record, row, now);
  if (target === undefined) return false;
  const applied = await applyGitHubCheckResult(env.DB, logger, { id: target.id, ...report });
  return applied.success && applied.data.applied;
}

/**
 * Handle a signed `check_run` or `workflow_run` event (SI-301). Only a trigger:
 * it names a repository, a commit and, for `check_run`, a job, and every
 * result is then read from GitHub's API by {@link reconcileGitHubChecks}.
 * Ignored unless it reports something finished, the repository is an enabled
 * mirror, the event came through the App's installation on it, and the commit
 * is a branch Stratum pushed. An event this ignores costs at most a delay: the
 * sweep reads the same results within five minutes.
 */
export async function handleGitHubChecksEvent(
  env: Env,
  eventType: string,
  data: unknown,
  logger: Logger,
): Promise<void> {
  const payload = data as {
    action?: unknown;
    repository?: { owner?: { login?: unknown }; name?: unknown };
    installation?: { id?: unknown };
    check_run?: { head_sha?: unknown; name?: unknown };
    workflow_run?: { head_sha?: unknown };
  } | null;
  // A job or a workflow that finished: each start would only cost requests.
  if (payload?.action !== "completed") return;
  const sha =
    eventType === "check_run" ? payload.check_run?.head_sha : payload.workflow_run?.head_sha;
  if (typeof sha !== "string" || !COMMIT_SHA.test(sha)) return;
  // Narrows what is read, never what counts: the name is checked again
  // against what GitHub's API returns.
  const only =
    eventType === "check_run" && typeof payload.check_run?.name === "string"
      ? payload.check_run.name
      : undefined;
  const repo = parseGitHubRepo(
    `${String(payload?.repository?.owner?.login)}/${String(payload?.repository?.name)}`,
  );
  if (repo === null) return;

  const mirror = await getEnabledPushMirrorByRepo(env.DB, logger, repo.owner, repo.repo);
  if (!mirror.success) throw mirror.error;
  if (mirror.data === null) return;

  const branches = await listActiveGitHubCheckBranchesBySha(
    env.DB,
    logger,
    mirror.data.projectId,
    sha,
  );
  if (!branches.success) throw branches.error;
  if (branches.data.length === 0) return;

  // The installation the event came through must be the App's installation on
  // this repository. Checked only once the event is one this would act on.
  const eventInstallation = payload?.installation?.id;
  const installation = await getInstallationId(env, repo.owner, repo.repo, logger);
  if (
    !installation.success ||
    !installation.data.installed ||
    installation.data.installationId !== eventInstallation
  ) {
    logger.warn("GitHub checks event not from the App's installation on the mirror; ignored", {
      eventType,
      projectId: mirror.data.projectId,
    });
    return;
  }

  for (const branch of branches.data) {
    await reconcileGitHubChecks(env, logger, branch, new Date(), only);
  }
}

/** Whether a pull request GitHub listed is open from this branch of this repository. */
function isOpenFromBranch(
  value: unknown,
  expected: { owner: string; repo: string; branch: string },
): value is { number: number } {
  const pr = value as {
    number?: unknown;
    state?: unknown;
    head?: { ref?: unknown; repo?: { full_name?: unknown } | null };
  } | null;
  return (
    typeof pr?.number === "number" &&
    Number.isSafeInteger(pr.number) &&
    pr.number > 0 &&
    pr.state === "open" &&
    pr.head?.ref === expected.branch &&
    typeof pr.head?.repo?.full_name === "string" &&
    pr.head.repo.full_name.toLowerCase() === `${expected.owner}/${expected.repo}`.toLowerCase()
  );
}

/**
 * Close a merged or rejected change's draft pull request and delete its
 * branch. Best effort: a failure is logged and counted, and the sweep tries
 * again, up to a limit.
 *
 * Only for the push `record` was selected at: right before each call to
 * GitHub the record is read again, and a branch that a new evaluation pushed
 * meanwhile (a new generation or commit), or whose change is open again, is
 * left alone. What is recorded afterwards is conditional on the same push.
 * When no pull request number was recorded, the pull request is found by its
 * branch.
 */
export async function closeGitHubCheckBranch(
  env: Env,
  logger: Logger,
  record: GitHubCheckBranch,
): Promise<boolean> {
  const fail = async (error: string): Promise<boolean> => {
    logger.warn("Could not close a GitHub checks branch; will try again", {
      changeId: record.changeId,
      error,
    });
    await recordGitHubCheckCleanup(env.DB, logger, record, { closed: false, error });
    return false;
  };
  /** Whether the selected push is still the one to close; logs why not. */
  const stillToClose = async (): Promise<boolean> => {
    const current = await getGitHubCheckBranchStillToClose(env.DB, logger, record);
    if (!current.success) {
      logger.warn("Could not read a GitHub checks branch again; cleanup waits", {
        changeId: record.changeId,
      });
      return false;
    }
    if (current.data === null) {
      logger.info("GitHub checks branch was pushed again or reopened; cleanup skipped", {
        changeId: record.changeId,
      });
      return false;
    }
    return true;
  };
  try {
    const project = await getProjectById(env.STATE, record.projectId, logger);
    if (!project.success) {
      if (project.error.code === "NOT_FOUND") {
        // Gone without its credential: a project deletion closes its branches
        // before it removes their rows (SI-310), so nothing is left to do here.
        await recordGitHubCheckCleanup(env.DB, logger, record, { closed: true });
        return true;
      }
      return fail("the project could not be read");
    }
    const token = await resolveGitHubToken(
      env,
      {
        owner: record.repoOwner,
        repo: record.repoName,
        principal: projectPrincipal(project.data),
        project: project.data,
        repoScope: { permissions: { contents: "write", pull_requests: "write" } },
      },
      logger,
    );
    if (!token.success) return fail(`no GitHub credential (${token.error.code})`);
    const client = new GitHubClient(token.data.token, logger);
    const where = { owner: record.repoOwner, repo: record.repoName, branch: record.branch };

    let pullNumbers: number[];
    if (record.prNumber !== undefined) {
      pullNumbers = [record.prNumber];
    } else {
      const listed = await client.listOpenPullRequestsForHead(
        record.repoOwner,
        record.repoName,
        record.branch,
      );
      if (!listed.success) {
        return fail(`listing the branch's pull requests failed (HTTP ${listed.status})`);
      }
      if (!Array.isArray(listed.data)) return fail("GitHub did not list pull requests");
      pullNumbers = listed.data
        .filter((pr) => isOpenFromBranch(pr, where))
        .map((pr) => (pr as { number: number }).number);
    }
    for (const pullNumber of pullNumbers) {
      if (!(await stillToClose())) return false;
      const closed = await client.updatePR({
        owner: record.repoOwner,
        repo: record.repoName,
        pull_number: pullNumber,
        state: "closed",
      });
      // Already closed, or merged by GitHub when its commits reached `main`.
      if (!closed.success && closed.status !== 404 && closed.status !== 422) {
        return fail(`closing pull request #${pullNumber} failed (HTTP ${closed.status})`);
      }
    }
    if (!(await stillToClose())) return false;
    const deleted = await client.deleteBranch(record.repoOwner, record.repoName, record.branch);
    if (!deleted.success) return fail(`deleting the branch failed (HTTP ${deleted.status})`);
    const recorded = await recordGitHubCheckCleanup(env.DB, logger, record, { closed: true });
    if (recorded.success && !recorded.data) {
      // Pushed again between the last read and the delete: the next dispatch
      // pushes the branch and opens a pull request again.
      logger.warn("GitHub checks branch was pushed again during its cleanup; left open", {
        changeId: record.changeId,
      });
      return false;
    }
    logger.info("Closed a GitHub checks branch", { changeId: record.changeId });
    return true;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Close every open checks branch of a project that is being deleted (SI-310):
 * its draft pull requests are closed and its `stratum/checks/<change id>`
 * branches deleted, with the project's own GitHub credential, which exists
 * only while its entry does. A deletion calls this before it removes the
 * branches' rows and the entry, and covers open changes too, since they go
 * with the project. Best effort: each branch it could not close comes back as
 * a residual for the deletion job to report, naming the repository and branch.
 */
export async function closeGitHubCheckBranchesForDeletion(
  env: Env,
  logger: Logger,
  projectId: string,
): Promise<{ closed: number; residuals: string[] }> {
  const listed = await listActiveGitHubCheckBranchesForProject(env.DB, logger, projectId);
  if (!listed.success) return { closed: 0, residuals: ["github:checks-branches:list-failed"] };
  if (listed.data.length === 0) return { closed: 0, residuals: [] };
  const residual = (record: GitHubCheckBranch) =>
    `github:checks-branch:${record.repoOwner}/${record.repoName}:${record.branch}`;
  const project = await getProjectById(env.STATE, projectId, logger);
  if (!project.success) {
    logger.warn("A deleted project's GitHub checks branches can't be closed without it", {
      projectId,
      branches: listed.data.length,
    });
    return { closed: 0, residuals: listed.data.map(residual) };
  }
  const clients = new Map<string, GitHubClient | null>();
  let closed = 0;
  const residuals: string[] = [];
  for (const record of listed.data) {
    const repoKey = `${record.repoOwner}/${record.repoName}`;
    let client = clients.get(repoKey);
    if (client === undefined) {
      const token = await resolveGitHubToken(
        env,
        {
          owner: record.repoOwner,
          repo: record.repoName,
          principal: projectPrincipal(project.data),
          project: project.data,
          repoScope: { permissions: { contents: "write", pull_requests: "write" } },
        },
        logger,
      );
      client = token.success ? new GitHubClient(token.data.token, logger) : null;
      clients.set(repoKey, client);
    }
    const error = client === null ? "no GitHub credential" : await closeOnGitHub(client, record);
    if (error === null) {
      closed++;
    } else {
      logger.warn("Could not close a deleted project's GitHub checks branch", {
        projectId,
        changeId: record.changeId,
        error,
      });
      residuals.push(residual(record));
    }
  }
  return { closed, residuals };
}

/**
 * Close a checks branch's pull requests and delete the branch, with no
 * re-reads in between. Null when done, including when GitHub already had
 * them closed or deleted; otherwise what failed.
 */
async function closeOnGitHub(
  client: GitHubClient,
  record: GitHubCheckBranch,
): Promise<string | null> {
  const where = { owner: record.repoOwner, repo: record.repoName, branch: record.branch };
  try {
    let pullNumbers: number[];
    if (record.prNumber !== undefined) {
      pullNumbers = [record.prNumber];
    } else {
      const listed = await client.listOpenPullRequestsForHead(
        record.repoOwner,
        record.repoName,
        record.branch,
      );
      if (!listed.success)
        return `listing the branch's pull requests failed (HTTP ${listed.status})`;
      if (!Array.isArray(listed.data)) return "GitHub did not list pull requests";
      pullNumbers = listed.data
        .filter((pr) => isOpenFromBranch(pr, where))
        .map((pr) => (pr as { number: number }).number);
    }
    for (const pullNumber of pullNumbers) {
      const closedPr = await client.updatePR({
        owner: record.repoOwner,
        repo: record.repoName,
        pull_number: pullNumber,
        state: "closed",
      });
      if (!closedPr.success && closedPr.status !== 404 && closedPr.status !== 422) {
        return `closing pull request #${pullNumber} failed (HTTP ${closedPr.status})`;
      }
    }
    // An already deleted branch counts as deleted; any other refusal does not.
    const deleted = await client.deleteBranch(record.repoOwner, record.repoName, record.branch);
    if (!deleted.success) return `deleting the branch failed (HTTP ${deleted.status})`;
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * The five-minute sweep's share (SI-301): close the branches of changes that
 * merged or were rejected, and read results for branches still waiting, in
 * case GitHub's webhook was lost. Runs before the deadline sweep, so a result
 * that arrived is recorded before its check is expired.
 */
export async function sweepGitHubChecks(
  env: Env,
  logger: Logger,
): Promise<{ closed: number; read: number }> {
  let closed = 0;
  let read = 0;
  const toClose = await listGitHubCheckBranchesToClose(env.DB, logger, SWEEP_LIMIT);
  if (toClose.success) {
    for (const record of toClose.data) {
      if (await closeGitHubCheckBranch(env, logger, record)) closed++;
    }
  }
  const waiting = await listGitHubCheckBranchesAwaitingResults(env.DB, logger, SWEEP_LIMIT);
  if (waiting.success) {
    for (const record of waiting.data) {
      await reconcileGitHubChecks(env, logger, record);
      await touchGitHubCheckBranch(env.DB, logger, record.changeId);
      read++;
    }
  }
  return { closed, read };
}
