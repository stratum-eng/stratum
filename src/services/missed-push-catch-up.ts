/**
 * The hourly check for a missed GitHub push (SI-380).
 *
 * A layer-mode project follows its GitHub repository through push webhooks.
 * GitHub does not redeliver a lost delivery by itself, so a project whose push
 * webhook was lost stayed behind until the daily auto-sync at 06:00 UTC, and
 * only if auto-sync was on. Once an hour this compares each following
 * project's GitHub default-branch head with the commit Stratum last synced from
 * it, and starts the normal queued sync only when they differ.
 *
 * Cost, per project checked:
 * - one GitHub API read (the branch head, as a bare sha);
 * - no Artifacts operation when the heads match: Stratum's side is the
 *   `lastSyncedCommit` already stored on the project entry in KV, which every
 *   sync writes when it finishes, not a read of the Artifacts repository;
 * - one queued sync, as a push webhook would start, only when GitHub moved.
 *
 * Which projects: those that follow a GitHub repository (a parseable GitHub
 * upstream, an Artifacts repository, and no enabled push mirror) and either
 * have auto-sync on or have a GitHub App installation on the repository's
 * account linked to their owner (or an operator binding of the owner, which
 * authorizes the App the same way). A project with no recorded synced commit is
 * left to its next push or the daily sync, since "behind" can't be told
 * without reading the Artifacts repository.
 *
 * Credentials: a GitHub App installation token narrowed to the one repository
 * with `contents: read` where the project's owner is linked to the App,
 * otherwise anonymous, and never anonymous for a private source. The token is
 * never logged. A rate limit (429, or 403 with no requests left) stops the run;
 * any other GitHub error skips that project and the run goes on.
 *
 * At most {@link CATCH_UP_PROJECT_LIMIT} projects are checked a run, the ones
 * checked longest ago first; the rest are logged as skipped and come first
 * next hour.
 */

import { resolveGitHubToken } from "../github/app-auth";
import { hasPrivateSource } from "../github/private-source";
import { parseGitHubRepo } from "../github/remote";
import { authorizeForRepo } from "../github/repo-authorization";
import { resolveGitHubRepo } from "../github/sync";
import { projectPrincipal } from "../storage/github-installations";
import { createImportJob, getLatestImportDepth } from "../storage/imports";
import { layerModeAllowed, pushMirrorMode } from "../storage/push-mirrors";
import { listProjects } from "../storage/state";
import { getProjectSourceUrl, setSyncInProgress } from "../storage/sync";
import { claimSync, releaseSyncClaim } from "../storage/sync-claims";
import { type Env, type ProjectEntry, projectDefaultBranch } from "../types";
import type { Logger } from "../utils/logger";
import { DEFAULT_CLONE_DEPTH } from "../utils/validation";

/** The most projects one hourly run checks against GitHub. */
export const CATCH_UP_PROJECT_LIMIT = 200;

/** What the sync history records for a sync this check starts. */
export const MISSED_WEBHOOK_REASON = "missed webhook" as const;

/** KV key holding when each project was last checked (epoch ms by project id). */
export const CATCH_UP_CHECKED_KEY = "sync-catchup:checked";

/** Budget for one GitHub read, so one slow answer can't hold the run. */
const GITHUB_READ_TIMEOUT_MS = 10_000;

const GITHUB_API_BASE = "https://api.github.com";

/** A full git object id: sha-1 or sha-256, lower or upper case. */
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * A branch name this check will put in a GitHub API path: ordinary ref
 * characters only, no empty or dot-dot segments. Anything stranger is skipped
 * rather than escaped into a URL.
 */
const SAFE_BRANCH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export type CatchUpEnv = Pick<
  Env,
  | "STATE"
  | "DB"
  | "IMPORT_QUEUE"
  | "GITHUB_APP_ID"
  | "GITHUB_APP_PRIVATE_KEY"
  | "GITHUB_TOKEN"
  | "GITHUB_ALLOWED_OWNERS"
  | "GITHUB_APP_ALLOWED_OWNERS"
>;

export interface CatchUpOptions {
  /** Most projects to check; defaults to {@link CATCH_UP_PROJECT_LIMIT}. */
  limit?: number;
  /** The current time; a parameter so tests can move it. */
  nowMs?: number;
  /** The fetch used for GitHub reads; a parameter so tests can answer it. */
  fetchImpl?: typeof fetch;
}

export interface CatchUpResult {
  /** Projects whose GitHub head was read. */
  checked: number;
  /** Of those, the ones already at GitHub's head. */
  upToDate: number;
  /** Syncs started because GitHub was ahead. */
  queued: number;
  /** GitHub was ahead but a sync was already running. */
  alreadySyncing: number;
  /** Reads or queue sends that failed; each skips only its project. */
  errors: number;
  /**
   * Candidates not looked at because the cap was reached, counted from the
   * first one past it (some may turn out not to follow GitHub when reached).
   */
  overCap: number;
  /** Candidates not looked at because GitHub rate-limited the run, counted the same way. */
  rateLimitedSkipped: number;
  /** Whether a rate limit stopped the run early. */
  rateLimited: boolean;
}

/** A project that follows a GitHub repository, with what the check needs. */
interface Candidate {
  project: ProjectEntry;
  /** The project's stored upstream URL, which the queued sync is given. */
  sourceUrl: string;
  owner: string;
  repo: string;
  branch: string;
  lastSyncedCommit: string;
}

type HeadRead =
  { kind: "ok"; sha: string } | { kind: "rate-limited" } | { kind: "error"; status?: number };

/**
 * The project as a catch-up candidate, or null when it does not follow a
 * GitHub repository this check can compare against. Owner and repository are
 * re-parsed strictly, since they go into a GitHub API URL.
 */
function toCandidate(project: ProjectEntry): Candidate | null {
  if (project.importCompleted === false) return null;
  if (!project.remote) return null;
  const sourceUrl = getProjectSourceUrl(project);
  if (!sourceUrl) return null;
  const resolved = resolveGitHubRepo(project);
  const repo = resolved ? parseGitHubRepo(`${resolved.owner}/${resolved.repo}`) : null;
  if (!repo) return null;
  const branch = projectDefaultBranch(project);
  if (!SAFE_BRANCH.test(branch) || branch.split("/").some((part) => part.startsWith("."))) {
    return null;
  }
  const lastSyncedCommit = project.lastSyncedCommit;
  if (!lastSyncedCommit || !COMMIT_SHA.test(lastSyncedCommit)) return null;
  return { project, sourceUrl, owner: repo.owner, repo: repo.repo, branch, lastSyncedCommit };
}

/** Reads when each project was last checked; an unreadable record reads as never. */
async function readCheckedTimes(kv: KVNamespace, logger: Logger): Promise<Record<string, number>> {
  try {
    const raw = await kv.get(CATCH_UP_CHECKED_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const times: Record<string, number> = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value)) times[id] = value;
    }
    return times;
  } catch (error) {
    logger.warn("Could not read when projects were last checked for a missed push", {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

/**
 * The credential for reading the branch head: `{ token }` for a narrowed App
 * token, `null` for an anonymous read, or `"skip"` when the project may not be
 * read at all (a private source with no token, or an anonymous read once the
 * anonymous limit is spent).
 */
async function readCredential(
  env: CatchUpEnv,
  candidate: Candidate,
  linked: boolean,
  logger: Logger,
): Promise<{ token: string } | null | "skip"> {
  if (linked && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY) {
    const token = await resolveGitHubToken(
      env,
      {
        owner: candidate.owner,
        repo: candidate.repo,
        principal: projectPrincipal(candidate.project),
        repoScope: { permissions: { contents: "read" } },
      },
      logger,
    );
    if (token.success) return { token: token.data.token };
    logger.debug("No App token for the missed-push check", {
      projectId: candidate.project.id,
      code: token.error.code,
    });
  }
  // A private repository is never read anonymously: the answer would be a 404
  // at best, and nothing about it should leave without its own grant.
  if (hasPrivateSource(candidate.project)) return "skip";
  return null;
}

/** Whether a GitHub answer is a rate limit rather than an ordinary refusal. */
function isRateLimit(response: Response): boolean {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  return (
    response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")
  );
}

/**
 * One GitHub read: the sha at the head of `branch`, asked for as a bare sha so
 * the answer is 40 bytes, not a commit object. The body of an error is never
 * read or logged.
 */
async function readGitHubHead(
  candidate: Candidate,
  credential: { token: string } | null,
  fetchImpl: typeof fetch,
): Promise<HeadRead> {
  const branchPath = candidate.branch.split("/").map(encodeURIComponent).join("/");
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(candidate.owner)}/${encodeURIComponent(candidate.repo)}/commits/${branchPath}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.sha",
    "User-Agent": "stratum",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (credential) headers.Authorization = `Bearer ${credential.token}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(GITHUB_READ_TIMEOUT_MS),
    });
  } catch {
    return { kind: "error" };
  }
  if (isRateLimit(response)) return { kind: "rate-limited" };
  if (!response.ok) return { kind: "error", status: response.status };
  const sha = (await response.text().catch(() => "")).trim();
  return COMMIT_SHA.test(sha) ? { kind: "ok", sha: sha.toLowerCase() } : { kind: "error" };
}

/**
 * Starts the normal queued sync for a project GitHub is ahead of, the way a
 * push webhook does: take the sync claim, queue the job, then mark the sync in
 * progress and create its import job. The job records its sync history with
 * trigger `auto` and reason {@link MISSED_WEBHOOK_REASON}.
 *
 * @returns `queued`, `held` when another sync holds the claim, or `error`
 */
async function startCatchUpSync(
  env: CatchUpEnv,
  candidate: Candidate,
  logger: Logger,
): Promise<"queued" | "held" | "error"> {
  const { project, branch, sourceUrl } = candidate;
  const importId = crypto.randomUUID();
  const claim = await claimSync(env.DB, project.namespace, project.slug, importId, logger);
  if (claim === "held") return "held";
  const depth =
    (await getLatestImportDepth(env.DB, project.namespace, project.slug, logger)) ??
    DEFAULT_CLONE_DEPTH;
  const { queueSyncJob } = await import("../queue/import-queue");
  try {
    await queueSyncJob(env.IMPORT_QUEUE, {
      importId,
      projectId: project.id,
      namespace: project.namespace,
      slug: project.slug,
      githubUrl: sourceUrl,
      branch,
      depth,
      trigger: "auto",
      reason: MISSED_WEBHOOK_REASON,
    });
  } catch (error) {
    await releaseSyncClaim(env.DB, project.namespace, project.slug, importId, logger);
    logger.error("Could not queue a catch-up sync", error instanceof Error ? error : undefined, {
      projectId: project.id,
    });
    return "error";
  }
  await setSyncInProgress(env.STATE, project.namespace, project.slug, logger, importId);
  await createImportJob(
    env.DB,
    {
      id: importId,
      projectId: project.id,
      namespace: project.namespace,
      slug: project.slug,
      sourceUrl,
      branch,
      depth,
    },
    logger,
  );
  return "queued";
}

/**
 * The hourly check for a missed push. See the module comment.
 *
 * @param env - Worker bindings
 * @param logger - Logger
 * @param options - Cap, clock and fetch, for tests
 * @returns What the run did
 */
export async function catchUpMissedPushes(
  env: CatchUpEnv,
  logger: Logger,
  options: CatchUpOptions = {},
): Promise<CatchUpResult> {
  const limit = options.limit ?? CATCH_UP_PROJECT_LIMIT;
  const nowMs = options.nowMs ?? Date.now();
  const fetchImpl: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const result: CatchUpResult = {
    checked: 0,
    upToDate: 0,
    queued: 0,
    alreadySyncing: 0,
    errors: 0,
    overCap: 0,
    rateLimitedSkipped: 0,
    rateLimited: false,
  };

  if (!env.IMPORT_QUEUE) {
    logger.warn("Missed-push check skipped: IMPORT_QUEUE is not configured");
    return result;
  }

  const listed = await listProjects(env.STATE, logger);
  if (!listed.success) {
    logger.error("Missed-push check could not list projects", listed.error);
    return result;
  }

  const checkedAt = await readCheckedTimes(env.STATE, logger);
  const candidates = listed.data
    .map(toCandidate)
    .filter((candidate): candidate is Candidate => candidate !== null)
    // Oldest check first; never checked counts as oldest. Ties keep a stable
    // order by id so a run is repeatable.
    .sort(
      (a, b) =>
        (checkedAt[a.project.id] ?? 0) - (checkedAt[b.project.id] ?? 0) ||
        a.project.id.localeCompare(b.project.id),
    );

  const nextCheckedAt: Record<string, number> = {};
  for (const candidate of candidates) {
    const previous = checkedAt[candidate.project.id];
    if (previous !== undefined) nextCheckedAt[candidate.project.id] = previous;
  }

  let examined = 0;
  for (const [index, candidate] of candidates.entries()) {
    const { project } = candidate;

    // Forge mode (#417): a project that mirrors to GitHub doesn't follow it. A
    // mode that couldn't be read is skipped too, as the webhook does.
    if (!layerModeAllowed(await pushMirrorMode(env.DB, logger, project.id))) continue;

    // Linked: the owner is linked to a live App installation on the repo's
    // account, or the operator bound the owner to it. Those are the projects
    // GitHub sends push webhooks for. A failed lookup reads as not linked.
    const authorization = await authorizeForRepo(
      env,
      candidate.owner,
      projectPrincipal(project),
      "account",
      logger,
    );
    const linked = authorization.allowed;
    if (!project.autoSyncEnabled && !linked) continue;

    if (examined >= limit) {
      result.overCap = candidates.length - index;
      break;
    }
    examined++;

    const credential = await readCredential(env, candidate, linked, logger);
    if (credential === "skip") {
      nextCheckedAt[project.id] = nowMs;
      continue;
    }

    const head = await readGitHubHead(candidate, credential, fetchImpl);
    if (head.kind === "rate-limited") {
      // Not stamped, so this project is first next hour.
      result.rateLimited = true;
      result.rateLimitedSkipped = candidates.length - index;
      logger.warn("GitHub rate-limited the missed-push check; stopping this run", {
        projectId: project.id,
        authenticated: credential !== null,
      });
      break;
    }
    nextCheckedAt[project.id] = nowMs;
    if (head.kind === "error") {
      result.errors++;
      logger.warn("Missed-push check could not read the GitHub branch head", {
        projectId: project.id,
        ...(head.status !== undefined ? { status: head.status } : {}),
      });
      continue;
    }

    result.checked++;
    if (head.sha === candidate.lastSyncedCommit.toLowerCase()) {
      result.upToDate++;
      continue;
    }

    const started = await startCatchUpSync(env, candidate, logger);
    if (started === "queued") {
      result.queued++;
      logger.info("GitHub is ahead of the last synced commit; started a catch-up sync", {
        projectId: project.id,
        reason: MISSED_WEBHOOK_REASON,
      });
    } else if (started === "held") {
      result.alreadySyncing++;
    } else {
      result.errors++;
    }
  }

  try {
    await env.STATE.put(CATCH_UP_CHECKED_KEY, JSON.stringify(nextCheckedAt));
  } catch (error) {
    logger.warn("Could not record when projects were checked for a missed push", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (result.overCap > 0 || result.rateLimitedSkipped > 0) {
    logger.warn("Missed-push check left projects for the next run", {
      overCap: result.overCap,
      rateLimitedSkipped: result.rateLimitedSkipped,
      limit,
    });
  }
  logger.info("Missed-push check finished", { ...result });
  return result;
}
