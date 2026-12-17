/**
 * Alert when production is behind main (SI-81).
 *
 * The deploy guard (`scripts/deploy-guard.mjs`) skips a main commit's deploy
 * when a newer commit is queued behind it, so on a busy day most merged PRs
 * reach production through a later run. That is fine until the later run never
 * comes: a cancelled run, a failed deploy step, or a guard that skipped the
 * last commit too. Then production sits on an old commit and nothing says so.
 *
 * Every five minutes the instance compares the commit it was built from with
 * the head of the branch it deploys from. When production has been behind for
 * longer than `DEPLOY_LAG_MINUTES` (default 15), counted from the oldest commit
 * it is missing, and no push-triggered CI run on that branch is queued or
 * running, it raises an operational alert (`OPS_ALERT_PROJECT`), again at
 * most once an hour while the lag lasts, and closes it once production
 * catches up.
 *
 * Off unless `DEPLOY_LAG_PROJECT` names the Stratum project linked to the
 * GitHub repository this instance is built from: a self-hosted instance that
 * deploys some other way gets no alert it did not ask for. The calls are reads
 * of that repository with the project's own GitHub credential.
 */
import { BUILD_COMMIT } from "../generated/build-commit";
import { resolveGitHubToken } from "../github/app-auth";
import { resolveGitHubRepo } from "../github/sync";
import { projectPrincipal } from "../storage/github-installations";
import { getProjectByPath } from "../storage/state";
import type { Env, ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";
import { parseAlertProject, raiseOpsAlert, resolveOpsAlert } from "./ops-alerts";

export const DEPLOY_LAG_ALERT_TITLE = "Production is behind main";

/** How long production may trail the branch head before an alert, by default. */
export const DEFAULT_DEPLOY_LAG_MINUTES = 15;

/** KV key set while an alert this check raised may be open, holding when it was
 * last raised. A healthy tick reads the ops project's issues only when there is
 * something to close, and a lagging one raises again at most once an hour: an
 * instance that alerts by mail alone would otherwise mail every five minutes. */
export const DEPLOY_LAG_ALERT_KEY = "deploy-lag:alert-open";

/** How often a lag that continues is raised again. */
const RERAISE_AFTER_MS = 60 * 60 * 1000;

const GITHUB_API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 10_000;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
/** A branch name that is safe to put in a URL path unescaped. */
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export type DeployLagEnv = Pick<
  Env,
  | "DB"
  | "STATE"
  | "OPS_ALERT_PROJECT"
  | "OPS_ALERT_EMAIL"
  | "EMAIL"
  | "EMAIL_FROM_ADDRESS"
  | "GITHUB_APP_ID"
  | "GITHUB_APP_PRIVATE_KEY"
  | "GITHUB_TOKEN"
  | "GITHUB_ALLOWED_OWNERS"
  | "GITHUB_APP_ALLOWED_OWNERS"
  | "DEPLOY_LAG_PROJECT"
  | "DEPLOY_LAG_BRANCH"
  | "DEPLOY_LAG_MINUTES"
>;

export type DeployLagOutcome =
  | { status: "skipped"; why: string }
  | { status: "current"; commit: string }
  | { status: "behind"; commit: string; head: string; behindBy: number; lagMinutes: number }
  | { status: "deploying"; commit: string; head: string; behindBy: number }
  | {
      /** Raised this tick, or raised within the last hour and left as it is. */
      status: "alerted" | "still-alerted";
      commit: string;
      head: string;
      behindBy: number;
      lagMinutes: number;
    };

export interface DeployLagDeps {
  /** The commit this Worker was built from. Defaults to {@link BUILD_COMMIT}. */
  commit?: string | null;
  fetch?: typeof fetch;
  now?: () => Date;
}

/** `DEPLOY_LAG_MINUTES`, or the default for anything that is not a positive number. */
export function deployLagMinutes(raw: string | undefined): number {
  const parsed = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_DEPLOY_LAG_MINUTES;
}

interface CompareBody {
  status?: unknown;
  ahead_by?: unknown;
  commits?: unknown;
}

interface CommitEntry {
  sha?: unknown;
  commit?: { committer?: { date?: unknown } };
}

interface RunsBody {
  total_count?: unknown;
}

export async function githubGet(
  doFetch: typeof fetch,
  token: string,
  path: string,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number }> {
  const response = await doFetch(`${GITHUB_API}${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "stratum",
      Authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) return { ok: false, status: response.status };
  return { ok: true, body: await response.json() };
}

export async function resolveProject(
  env: DeployLagEnv,
  raw: string,
  logger: Logger,
): Promise<ProjectEntry | null> {
  const parsed = parseAlertProject(raw);
  if (!parsed) return null;
  const candidates = parsed.namespace.startsWith("@")
    ? [parsed.namespace]
    : [parsed.namespace, `@${parsed.namespace}`];
  for (const namespace of candidates) {
    const found = await getProjectByPath(env.STATE, namespace, parsed.slug, logger);
    if (found.success) return found.data;
  }
  return null;
}

/**
 * One tick of the check. Never throws: an error reading GitHub is logged and
 * reported as skipped, so a GitHub outage cannot itself raise the alert.
 */
export async function checkDeployLag(
  env: DeployLagEnv,
  logger: Logger,
  deps: DeployLagDeps = {},
): Promise<DeployLagOutcome> {
  const projectPath = env.DEPLOY_LAG_PROJECT?.trim();
  if (!projectPath) return { status: "skipped", why: "DEPLOY_LAG_PROJECT is not set" };
  const commit = (deps.commit === undefined ? BUILD_COMMIT : deps.commit)?.toLowerCase() ?? null;
  if (!commit || !COMMIT_SHA.test(commit)) {
    return { status: "skipped", why: "this build does not know its commit" };
  }
  const branch = env.DEPLOY_LAG_BRANCH?.trim() || "main";
  if (!BRANCH_NAME.test(branch) || branch.includes("..")) {
    return { status: "skipped", why: "DEPLOY_LAG_BRANCH is not a branch name" };
  }
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());

  try {
    const project = await resolveProject(env, projectPath, logger);
    if (!project) return { status: "skipped", why: `${projectPath} was not found` };
    const repo = resolveGitHubRepo(project);
    if (!repo) return { status: "skipped", why: `${projectPath} is not linked to GitHub` };
    const token = await resolveGitHubToken(
      env,
      { owner: repo.owner, repo: repo.repo, principal: projectPrincipal(project) },
      logger,
    );
    if (!token.success) {
      return { status: "skipped", why: `no GitHub credential: ${token.error.message}` };
    }
    const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;

    const compared = await githubGet(
      doFetch,
      token.data.token,
      `${base}/compare/${commit}...${branch}`,
    );
    if (!compared.ok) {
      return { status: "skipped", why: `GitHub compare answered ${compared.status}` };
    }
    const body = compared.body as CompareBody;
    if (body.status === "identical" || body.status === "behind") {
      // Production is on the branch head, or ahead of it (a deploy from a
      // commit the branch has since moved back from): nothing is waiting.
      if (await env.STATE.get(DEPLOY_LAG_ALERT_KEY)) {
        await resolveOpsAlert(env, logger, DEPLOY_LAG_ALERT_TITLE);
        await env.STATE.delete(DEPLOY_LAG_ALERT_KEY);
      }
      return { status: "current", commit };
    }

    const commits = Array.isArray(body.commits) ? (body.commits as CommitEntry[]) : [];
    const behindBy = typeof body.ahead_by === "number" ? body.ahead_by : commits.length;
    // GitHub lists at most a page of commits, oldest first: the last one is
    // the branch head only when the whole range fits, so past that the alert
    // names the branch. The first is the oldest missing commit either way.
    const headSha = behindBy <= commits.length ? commits.at(-1)?.sha : undefined;
    const head = typeof headSha === "string" ? headSha : branch;
    // Measured from the oldest commit production is missing: the time it has
    // been waiting, however many merged after it.
    const oldestDate = commits[0]?.commit?.committer?.date;
    const since = typeof oldestDate === "string" ? Date.parse(oldestDate) : Number.NaN;
    if (!Number.isFinite(since)) {
      return { status: "skipped", why: "GitHub compare did not date the missing commits" };
    }
    // Compared in milliseconds, so "longer than" holds at the boundary and a
    // fractional setting works; whole minutes are only for the report.
    const lagMs = now().getTime() - since;
    const lagMinutes = Math.floor(lagMs / 60_000);
    if (lagMs <= deployLagMinutes(env.DEPLOY_LAG_MINUTES) * 60_000) {
      return { status: "behind", commit, head, behindBy, lagMinutes };
    }

    // A push run on the branch still queued or running may be the deploy that
    // catches production up; give it the chance. (Push runs only: a scheduled
    // or manual workflow on the branch deploys nothing.)
    for (const state of ["queued", "in_progress"] as const) {
      const runs = await githubGet(
        doFetch,
        token.data.token,
        `${base}/actions/runs?branch=${encodeURIComponent(branch)}&event=push&status=${state}&per_page=1`,
      );
      if (!runs.ok) {
        return { status: "skipped", why: `GitHub workflow runs answered ${runs.status}` };
      }
      const total = (runs.body as RunsBody).total_count;
      if (typeof total === "number" && total > 0) {
        return { status: "deploying", commit, head, behindBy };
      }
    }

    const lastRaised = Date.parse((await env.STATE.get(DEPLOY_LAG_ALERT_KEY)) ?? "");
    if (Number.isFinite(lastRaised) && now().getTime() - lastRaised < RERAISE_AFTER_MS) {
      return { status: "still-alerted", commit, head, behindBy, lagMinutes };
    }

    // Claimed before raising, so an alert raised by a tick whose marker write
    // then failed cannot repeat every five minutes: a failed write throws here
    // and nothing is raised. The cost of that order is that a tick which dies
    // between the two delays the alert by one hour, never loses it. KV has no
    // compare-and-set, so this is not a lock, and needs none: the check runs
    // from one cron trigger every five minutes and a tick takes seconds (each
    // GitHub read is bounded at 10s), so ticks do not overlap; and
    // raiseOpsAlert keeps one open issue per title, so a rare repeated cron
    // delivery would at worst repeat one mail. No expiry: the marker is what
    // lets a healthy tick close the issue, so it must outlast any outage of the
    // check. Catching up deletes it.
    await env.STATE.put(DEPLOY_LAG_ALERT_KEY, now().toISOString());
    await raiseOpsAlert(env, logger, {
      title: DEPLOY_LAG_ALERT_TITLE,
      body: [
        `Production runs ${commit.slice(0, 7)}, ${behindBy} commit${behindBy === 1 ? "" : "s"} behind ${branch} on ${repo.owner}/${repo.repo}${head === branch ? "" : ` (at ${head.slice(0, 7)})`}. The oldest has waited ${lagMinutes} minutes, and no push-triggered CI run on ${branch} is queued or running, so nothing is on its way.`,
        `Check the latest run on ${branch} (https://github.com/${repo.owner}/${repo.repo}/actions?query=branch%3A${encodeURIComponent(branch)}): a cancelled run, a failed deploy step, or a deploy guard that skipped the head commit are the usual causes. Re-running the latest run on ${branch} deploys its head.`,
        "This issue closes itself once production is on the branch head.",
      ].join("\n\n"),
    });
    return { status: "alerted", commit, head, behindBy, lagMinutes };
  } catch (error) {
    logger.warn("Deploy lag check could not run", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: "skipped", why: "the check failed" };
  }
}
