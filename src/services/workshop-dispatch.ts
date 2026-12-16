/**
 * Start the workshop workflow every hour (docs/workshop/actions.md).
 *
 * The workshop is a GitHub Actions workflow with no `schedule` of its own:
 * GitHub started this repository's scheduled runs many hours late or not at all
 * (Dec 2026: a daily 14:17 UTC job started 15 to 17 hours late, and the hourly
 * workshop ticks never started). This instance's own hourly cron starts it,
 * with `workflow_dispatch` on the default branch.
 *
 * Off unless `WORKSHOP_DISPATCH_PROJECT` names the Stratum project linked to the
 * repository that holds the workflow. It dispatches only within the workshop's
 * working hours (8 AM to 8 PM Central, the hours the workflow's own gate keeps
 * for scheduled runs), at most once in {@link MIN_GAP_MS}, and never while the
 * newest workshop run is still queued or running or started within that gap,
 * so a run a person started and this cron don't both run. The workflow's
 * own `WORKSHOP` variable still decides whether a started run does anything.
 *
 * The workflow file and branch default to `workshop.yml` on `main`, and
 * `WORKSHOP_DISPATCH_WORKFLOW` and `WORKSHOP_DISPATCH_REF` change them (SI-234).
 * A value that isn't a plain workflow file name or branch name is refused, and
 * nothing is requested.
 *
 * The GitHub credential is an App installation token minted for this one call,
 * limited to that repository and to Actions access. Nothing here takes input
 * from a request: the project, the workflow file and the branch all come from
 * the instance's configuration.
 */
import { resolveGitHubToken } from "../github/app-auth";
import { resolveGitHubRepo } from "../github/sync";
import { projectPrincipal } from "../storage/github-installations";
import { getProjectByPath } from "../storage/state";
import type { Env, ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";
import { parseAlertProject } from "./ops-alerts";

/** The workflow this starts, and the branch it runs from, unless configured. */
export const WORKSHOP_WORKFLOW = "workshop.yml";
export const WORKSHOP_REF = "main";

/** A workflow file name: one path segment ending in .yml or .yaml. */
const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;
/** A branch name: plain segments, no `..`, no leading or trailing slash. */
const BRANCH_NAME = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/**
 * The workflow file and branch to dispatch, from configuration or the
 * defaults. Null when a configured value isn't a plain file or branch name,
 * so a typo never becomes part of a GitHub API path.
 */
export function workshopTarget(
  env: Pick<Env, "WORKSHOP_DISPATCH_WORKFLOW" | "WORKSHOP_DISPATCH_REF">,
): { workflow: string; ref: string } | null {
  const workflow = env.WORKSHOP_DISPATCH_WORKFLOW?.trim() || WORKSHOP_WORKFLOW;
  const ref = env.WORKSHOP_DISPATCH_REF?.trim() || WORKSHOP_REF;
  if (!WORKFLOW_FILE.test(workflow)) return null;
  if (ref.length > 200 || !BRANCH_NAME.test(ref) || ref.includes("..")) return null;
  return { workflow, ref };
}

/** KV key holding when this cron last dispatched the workshop. */
export const WORKSHOP_DISPATCH_KEY = "workshop-dispatch:last";

/** The shortest time between two workshop runs this will allow. */
export const MIN_GAP_MS = 45 * 60 * 1000;

/** Working hours in Central time, as the workflow's gate counts them. */
const WORK_START_HOUR = 8;
const WORK_END_HOUR = 20;

const GITHUB_API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 10_000;

export type WorkshopDispatchEnv = Pick<
  Env,
  | "DB"
  | "STATE"
  | "GITHUB_APP_ID"
  | "GITHUB_APP_PRIVATE_KEY"
  | "GITHUB_TOKEN"
  | "GITHUB_ALLOWED_OWNERS"
  | "GITHUB_APP_ALLOWED_OWNERS"
  | "WORKSHOP_DISPATCH_PROJECT"
  | "WORKSHOP_DISPATCH_WORKFLOW"
  | "WORKSHOP_DISPATCH_REF"
>;

export type WorkshopDispatchOutcome =
  | { status: "skipped"; why: string }
  | { status: "dispatched"; at: string };

export interface WorkshopDispatchDeps {
  fetch?: typeof fetch;
  now?: () => Date;
}

/** The hour (0-23) in Central time. */
export function centralHour(date: Date): number {
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "2-digit",
    hourCycle: "h23",
  })
    .formatToParts(date)
    .find((part) => part.type === "hour")?.value;
  return Number(hour);
}

/** Within the workshop's working hours, 8 AM to 8 PM Central (the 8 PM hour included). */
export function inWorkshopHours(date: Date): boolean {
  const hour = centralHour(date);
  return hour >= WORK_START_HOUR && hour <= WORK_END_HOUR;
}

async function resolveProject(
  env: WorkshopDispatchEnv,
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

interface RunsBody {
  workflow_runs?: Array<{ status?: unknown; created_at?: unknown; run_started_at?: unknown }>;
}

/**
 * One tick. Never throws: anything that goes wrong is logged and reported as
 * skipped, and the next hour tries again.
 */
export async function dispatchWorkshop(
  env: WorkshopDispatchEnv,
  logger: Logger,
  deps: WorkshopDispatchDeps = {},
): Promise<WorkshopDispatchOutcome> {
  const projectPath = env.WORKSHOP_DISPATCH_PROJECT?.trim();
  if (!projectPath) return { status: "skipped", why: "WORKSHOP_DISPATCH_PROJECT is not set" };
  const target = workshopTarget(env);
  if (!target) {
    return {
      status: "skipped",
      why: "WORKSHOP_DISPATCH_WORKFLOW or WORKSHOP_DISPATCH_REF is not a plain file or branch name",
    };
  }
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? (() => new Date()))();
  if (!inWorkshopHours(now)) return { status: "skipped", why: "outside working hours" };

  try {
    const last = Date.parse((await env.STATE.get(WORKSHOP_DISPATCH_KEY)) ?? "");
    if (Number.isFinite(last) && now.getTime() - last < MIN_GAP_MS) {
      return { status: "skipped", why: "dispatched less than 45 minutes ago" };
    }

    const project = await resolveProject(env, projectPath, logger);
    if (!project) return { status: "skipped", why: `${projectPath} was not found` };
    const repo = resolveGitHubRepo(project);
    if (!repo) return { status: "skipped", why: `${projectPath} is not linked to GitHub` };
    const token = await resolveGitHubToken(
      env,
      {
        owner: repo.owner,
        repo: repo.repo,
        principal: projectPrincipal(project),
        repoScope: { permissions: { actions: "write" } },
      },
      logger,
    );
    if (!token.success) {
      return { status: "skipped", why: `no GitHub credential: ${token.error.message}` };
    }
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "stratum",
      Authorization: `Bearer ${token.data.token}`,
    };
    const workflowPath = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/actions/workflows/${encodeURIComponent(target.workflow)}`;

    // The newest run, whatever started it: a person or this cron.
    const runs = await doFetch(`${GITHUB_API}${workflowPath}/runs?per_page=1`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!runs.ok) return { status: "skipped", why: `GitHub workflow runs answered ${runs.status}` };
    const newest = ((await runs.json()) as RunsBody).workflow_runs?.[0];
    if (newest) {
      if (newest.status !== "completed") {
        return { status: "skipped", why: "a workshop run is still queued or running" };
      }
      // When it began work, which for a run that waited in the queue is later
      // than when it was created: the later of the two counts.
      const times = [newest.run_started_at, newest.created_at]
        .map((value) => (typeof value === "string" ? Date.parse(value) : Number.NaN))
        .filter((value) => Number.isFinite(value));
      const started = times.length > 0 ? Math.max(...times) : Number.NaN;
      if (Number.isFinite(started) && now.getTime() - started < MIN_GAP_MS) {
        return { status: "skipped", why: "a workshop run started less than 45 minutes ago" };
      }
    }

    // Claimed before dispatching, so a tick delivered twice normally starts one
    // run. KV has no compare-and-set: if both deliveries read before either
    // writes, the second run queues behind the first (the workflow runs one at
    // a time) and plans again within the daily cap, so no lock is worth adding.
    // A dispatch that then fails waits for the next gap.
    const at = now.toISOString();
    await env.STATE.put(WORKSHOP_DISPATCH_KEY, at, {
      expirationTtl: Math.ceil((MIN_GAP_MS * 2) / 1000),
    });
    const dispatched = await doFetch(`${GITHUB_API}${workflowPath}/dispatches`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ ref: target.ref }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!dispatched.ok) {
      logger.warn("Workshop dispatch refused", { status: dispatched.status });
      return { status: "skipped", why: `GitHub dispatch answered ${dispatched.status}` };
    }
    logger.info("Workshop dispatched", { at });
    return { status: "dispatched", at };
  } catch (error) {
    logger.warn("Workshop dispatch failed", {
      error: error instanceof Error ? error.name : "unknown",
    });
    return { status: "skipped", why: "dispatch failed" };
  }
}
