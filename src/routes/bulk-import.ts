/**
 * Bulk import API routes
 * Allows importing multiple repositories at once
 */

import { Hono } from "hono";
import { entitlementsEnabled } from "../billing/entitlements";
import {
  checkPrivateProjectGauge,
  type GaugeRelease,
  gaugePath,
} from "../billing/private-project-gauge";
import {
  PRIVATE_SOURCE_MESSAGE,
  PRIVATE_SOURCE_REFUSED,
  resolveImportSourceAccess,
} from "../github/private-source";
import { inspectImportSource } from "../services/import-size-check";
import { recordGaugeCharge } from "../storage/gauge-index";
import { detectProvider, parseRepoUrl } from "../storage/git-providers";
import { createImportJob, updateImportStatus } from "../storage/imports";
import {
  claimNamespace,
  confirmOwnerNamespace,
  releaseNamespaceClaim,
} from "../storage/project-namespace";
import { repoNameForNewProject } from "../storage/project-repo";
import { getProjectByPath, setProject } from "../storage/state";
import type { ArtifactsCreateResult, BulkImportJob, Env, ProjectEntry } from "../types";
import { getUserNamespace } from "../types";
import { getWaitUntil } from "../utils/execution-ctx";
import type { Logger } from "../utils/logger";
import { createLogger } from "../utils/logger";
import { readJsonWithLimit } from "../utils/request-body";
import {
  badRequest,
  created,
  forbidden,
  internalError,
  notFound,
  ok,
  unauthorized,
} from "../utils/response";
import {
  isValidNamespace,
  isValidRepoUrl,
  isValidSlug,
  validateCloneDepth,
} from "../utils/validation";
import { resolveImportTargetOwner } from "./projects";

const app = new Hono<{ Bindings: Env }>();

// At most 50 repo entries (enforced below), each a handful of short strings.
const MAX_BULK_IMPORT_BODY_BYTES = 1024 * 1024;

/**
 * Bulk import jobs live in KV (SI-288), so their status reads the same from
 * every isolate: `bulk-import:<id>` holds the job, and the owner has one key per
 * job under `bulk-import-user:<userId>:`, named so KV's sorted list gives the
 * newest first. A key per job means two batches started at once can't drop
 * each other from the list, as a shared list rewritten by each could. All
 * expire a week after their last write.
 */
const JOB_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_LISTED_JOBS = 50;
/** KV allows one write a second to a key; progress writes stay under that. */
const MIN_PROGRESS_WRITE_MS = 1000;
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const jobKey = (jobId: string) => `bulk-import:${jobId}`;
const userIndexPrefix = (userId: string) => `bulk-import-user:${userId}:`;
/** Newest first in KV's ascending key order: the time counts down. */
const userIndexKey = (userId: string, jobId: string, createdAtMs: number) =>
  `${userIndexPrefix(userId)}${String(Number.MAX_SAFE_INTEGER - createdAtMs).padStart(16, "0")}:${jobId}`;
/** Tries for a write that has to land: the first job write and the final one. */
const REQUIRED_WRITE_ATTEMPTS = 3;

/**
 * The running batch's own copy of each job. Only the request that started a
 * job writes it, so its counters live here for the batch's lifetime and KV is
 * written from them whole, never read back and patched.
 */
const runningJobs = new Map<string, BulkImportJob>();
/** When each running job's last write started, and the write still in flight. */
const lastJobWrite = new Map<string, number>();
const jobWriteInFlight = new Map<string, Promise<boolean>>();

/**
 * Write a job to KV, once. The slot is taken before the write is awaited, so
 * repos finishing together see it and skip, rather than all writing the key in
 * the same second. Answers whether the write landed; a failure is logged.
 */
function saveJob(env: Env, job: BulkImportJob, logger: Logger): Promise<boolean> {
  lastJobWrite.set(job.id, Date.now());
  const write = env.STATE.put(jobKey(job.id), JSON.stringify(job), {
    expirationTtl: JOB_TTL_SECONDS,
  })
    .then(() => true)
    .catch((error: unknown) => {
      logger.warn("Could not save bulk import job status", {
        jobId: job.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    })
    .finally(() => {
      if (jobWriteInFlight.get(job.id) === write) jobWriteInFlight.delete(job.id);
    });
  jobWriteInFlight.set(job.id, write);
  return write;
}

/** Save progress after a repo finishes, at most once a second per job. */
async function saveProgress(env: Env, job: BulkImportJob, logger: Logger): Promise<void> {
  if (jobWriteInFlight.has(job.id)) return;
  if (Date.now() - (lastJobWrite.get(job.id) ?? 0) < MIN_PROGRESS_WRITE_MS) return;
  await saveJob(env, job, logger);
}

/**
 * A write that has to land: after any write in flight, a second after the last
 * one started (KV's limit for one key), and tried again a second apart if KV
 * refuses it. Logged as an error if every try fails.
 */
async function saveJobRequired(env: Env, job: BulkImportJob, logger: Logger): Promise<boolean> {
  for (let attempt = 1; attempt <= REQUIRED_WRITE_ATTEMPTS; attempt++) {
    await jobWriteInFlight.get(job.id);
    const wait = MIN_PROGRESS_WRITE_MS - (Date.now() - (lastJobWrite.get(job.id) ?? 0));
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (await saveJob(env, job, logger)) return true;
  }
  logger.error("Bulk import job status was not saved", undefined, {
    jobId: job.id,
    status: job.status,
  });
  return false;
}

/** Read a job from KV; null when it is absent, expired or unreadable. */
export async function loadBulkImportJob(
  env: Pick<Env, "STATE">,
  jobId: string,
): Promise<BulkImportJob | null> {
  if (!JOB_ID.test(jobId)) return null;
  const raw = await env.STATE.get(jobKey(jobId));
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as BulkImportJob;
  } catch {
    return null;
  }
}

/** The owner's job ids, newest first, at most MAX_LISTED_JOBS. */
async function loadUserJobIds(env: Pick<Env, "STATE">, userId: string): Promise<string[]> {
  const prefix = userIndexPrefix(userId);
  const listed = await env.STATE.list({ prefix, limit: MAX_LISTED_JOBS });
  return listed.keys
    .map((key) => key.name)
    .sort()
    .slice(0, MAX_LISTED_JOBS)
    .map((name) => name.slice(name.lastIndexOf(":") + 1))
    .filter((id) => JOB_ID.test(id));
}

/**
 * Individual repo import request
 */
interface RepoImportRequest {
  /** Repository URL to import */
  url: string;
  /** Optional custom namespace (defaults to user's namespace) */
  namespace?: string;
  /** Optional custom slug (defaults to repo name) */
  slug?: string;
  /** Branch to import (defaults to the provider's default branch) */
  branch?: string;
  /** Clone depth: integer 1..1000, or 0 / "full" for full history (default 10) */
  depth?: number | string;
  /** Visibility setting */
  visibility?: "private" | "public";
}

/**
 * Helper to generate project ID
 */
function generateProjectId(): string {
  return crypto.randomUUID();
}

/**
 * Extract slug from repo name
 */
function extractSlugFromUrl(url: string): string | null {
  const parsed = parseRepoUrl(url);
  if (!parsed) return null;
  return parsed.info.repo.replace(/[^a-zA-Z0-9-_]/g, "-").toLowerCase();
}

/** Where one requested repo would land, as {@link processRepoImport} resolves it. */
function importTarget(
  request: RepoImportRequest,
  username: string,
  index: number,
): { namespace: string; slug: string; visibility: "private" | "public" } {
  return {
    namespace: request.namespace || getUserNamespace(username),
    slug: request.slug || extractSlugFromUrl(request.url) || `repo-${index}`,
    visibility: request.visibility || "private",
  };
}

/**
 * The private projects this batch would actually create, as gauge paths, by
 * target namespace: entries that will fail the namespace or slug checks create
 * nothing, and neither does one whose project already exists (it is reported
 * as a success untouched). A re-run after a partial import is therefore not
 * charged for what the first run already made.
 */
async function newPrivateProjectPaths(
  env: Env,
  logger: Logger,
  repos: RepoImportRequest[],
  username: string,
  owners: ReadonlyMap<string, ImportOwner>,
): Promise<Map<string, string[]>> {
  const byNamespace = new Map<string, string[]>();
  for (const [index, request] of repos.entries()) {
    const { namespace, slug, visibility } = importTarget(request, username, index);
    if (visibility !== "private" || !owners.has(namespace) || !isValidSlug(slug)) continue;
    const existing = await getProjectByPath(env.STATE, namespace, slug, logger);
    if (existing.success) continue;
    const paths = byNamespace.get(namespace) ?? [];
    paths.push(gaugePath(namespace, slug));
    byNamespace.set(namespace, paths);
  }
  return byNamespace;
}

/** Who owns a project a bulk import creates: the caller, or an org (SI-288). */
export type ImportOwner = { id: string; type: "user" | "org" };

/** The refusal for a namespace the caller may not import into. */
export const BULK_IMPORT_NAMESPACE_REFUSAL =
  "You can only import projects into your own namespace or an organization you have write access to";

/**
 * Process a single repo import (async background job). Exported for tests.
 *
 * `releaseGaugeHold` ends this repo's private-project gauge hold, and runs on
 * every exit: by then its project entry is either written — and so counted by
 * the next gauge check — or never will be. The batch was admitted whole, so
 * each repo gives back only its own slot, as it lands or fails.
 */
export async function processRepoImport(
  env: Env,
  jobId: string,
  request: RepoImportRequest,
  ownerId: string,
  username: string,
  index: number,
  total: number,
  gaugeSubjectId?: string,
  releaseGaugeHold?: GaugeRelease,
  targetOwner?: ImportOwner,
): Promise<{ success: boolean; error?: string; repo: string }> {
  const logger = createLogger({
    requestId: jobId,
    userId: ownerId,
    path: `/api/bulk-import/${jobId}`,
    method: "POST",
  });

  const { url } = request;
  const { namespace, slug, visibility } = importTarget(request, username, index);

  // Update job progress
  const job = runningJobs.get(jobId);
  if (job) job.processedRepos++;

  try {
    // Validate namespace
    if (!isValidNamespace(namespace)) {
      job && job.failedRepos++;
      return { success: false, error: "Invalid namespace", repo: url };
    }

    // Ownership: the caller's OWN namespace, or an org the request already
    // checked they can write to (SI-288), resolved by the same rule as single
    // import (`resolveImportTargetOwner`) before this ran. Anything else would
    // let a caller-supplied `namespace` create a project under another user's
    // @handle or an org they aren't in: namespace squatting / impersonation.
    const owner: ImportOwner | undefined =
      namespace === getUserNamespace(username)
        ? { id: ownerId, type: "user" }
        : targetOwner?.type === "org"
          ? targetOwner
          : undefined;
    if (owner === undefined) {
      job && job.failedRepos++;
      return { success: false, error: BULK_IMPORT_NAMESPACE_REFUSAL, repo: url };
    }

    // Validate slug
    if (!isValidSlug(slug)) {
      job && job.failedRepos++;
      return { success: false, error: "Invalid slug", repo: url };
    }

    // Validate clone depth
    const depthResult = validateCloneDepth(request.depth);
    if (!depthResult.valid) {
      job && job.failedRepos++;
      return { success: false, error: depthResult.error, repo: url };
    }
    const depth = depthResult.depth;

    // Check if project already exists
    const existingResult = await getProjectByPath(env.STATE, namespace, slug, logger);
    if (existingResult.success) {
      // Count as success since project exists
      job && job.successfulRepos++;
      return { success: true, repo: url };
    }

    // Resolve the branch to import (an explicitly requested branch wins, else
    // the provider's default, fail-open to "main") and learn whether the
    // repository is private, asking as the project's owner, as single import
    // does. The size verdict is not acted on here: bulk import never refused
    // on size, and that is a separate decision.
    const { branch, sourceVisibility } = await inspectImportSource(
      url,
      request.branch || undefined,
      depth,
      env,
      logger,
      owner,
    );

    // A private GitHub repository is read only through the Stratum GitHub App,
    // with an installation linked to this project's owner that covers it
    // (SI-226, SI-379). Decided by the same check single import uses, before
    // anything is created, so a refusal leaves nothing behind and the rest of
    // the batch goes on.
    const access = await resolveImportSourceAccess(env, url, sourceVisibility, owner, logger);
    if (!access.success) {
      job && job.failedRepos++;
      return {
        success: false,
        error:
          access.error.code === PRIVATE_SOURCE_REFUSED
            ? PRIVATE_SOURCE_MESSAGE
            : "Couldn't check access to this GitHub repository. Try again shortly.",
        repo: url,
      };
    }
    const sourcePrivate = access.data.sourcePrivate;
    // A private repository makes a private project, whatever was asked.
    if (sourcePrivate && visibility === "public") {
      job && job.failedRepos++;
      return {
        success: false,
        error: "This GitHub repository is private, so its project has to be private too.",
        repo: url,
      };
    }

    // Generate IDs
    const projectId = generateProjectId();
    const importId = generateProjectId();

    // Create import job
    const createImportResult = await createImportJob(
      env.DB,
      {
        id: importId,
        projectId,
        namespace,
        slug,
        sourceUrl: url,
        branch,
      },
      logger,
    );

    if (!createImportResult.success) {
      job && job.failedRepos++;
      return { success: false, error: createImportResult.error.message, repo: url };
    }

    // Create Artifacts repo; a name a moved project still uses gets a suffix (SI-254).
    const artifactsRepoName = await repoNameForNewProject(env.STATE, namespace, slug, logger);
    let repo: ArtifactsCreateResult;

    try {
      repo = await env.ARTIFACTS.create(artifactsRepoName);
    } catch (artifactsError) {
      const errorMessage = artifactsError instanceof Error ? artifactsError.message : "";
      if (errorMessage.includes("already exists")) {
        // Orphaned repo — delete and recreate to avoid JsRpcProperty on get() Stub fields.
        await env.ARTIFACTS.delete(artifactsRepoName);
        repo = await env.ARTIFACTS.create(artifactsRepoName);
      } else {
        throw artifactsError;
      }
    }

    // Detect provider
    const provider = detectProvider(url);

    // Create project entry
    const parsed = parseRepoUrl(url);
    const project: ProjectEntry = {
      id: projectId,
      name: slug,
      slug,
      namespace,
      ownerId: owner.id,
      ownerType: owner.type,
      remote: repo.remote,
      createdAt: new Date().toISOString(),
      sourceUrl: url,
      sourceProvider: provider || undefined,
      sourceOwner: parsed?.info.owner,
      sourceRepo: parsed?.info.repo,
      sourceDefaultBranch: branch,
      visibility,
      ...(sourcePrivate ? { sourcePrivate: true } : {}),
      ...(visibility === "private" && gaugeSubjectId !== undefined ? { gaugeSubjectId } : {}),
    };

    // Claim before the KV write, as project creation does. Only a personal
    // namespace is claimed: the claim orders a project write against a
    // USERNAME change, and an org slug is not renamed that way.
    if (owner.type === "user") {
      const claimed = await claimNamespace(env.DB, { ownerId, namespace, slug }, logger);
      if (!claimed.success) {
        job && job.failedRepos++;
        return { success: false, error: claimed.error.message, repo: url };
      }
    }

    // Charged to the actor but stored under an org: index it under the
    // actor before the project entry, as single import does.
    if (owner.type === "org" && project.gaugeSubjectId !== undefined) {
      if (project.gaugeSubjectId !== owner.id) {
        const indexed = await recordGaugeCharge(env.STATE, logger, {
          subjectId: project.gaugeSubjectId,
          namespace,
          slug,
          projectId,
        });
        if (!indexed.success) {
          job && job.failedRepos++;
          return {
            success: false,
            error: "Failed to record the private project charge",
            repo: url,
          };
        }
      }
    }

    const setResult = await setProject(env.STATE, project, logger);
    if (!setResult.success) {
      job && job.failedRepos++;
      if (owner.type === "user") await releaseNamespaceClaim(env.DB, namespace, slug, logger);
      return { success: false, error: setResult.error.message, repo: url };
    }

    // The owner's username was read when the bulk job started; see
    // confirmOwnerNamespace for the rename it may have crossed since.
    if (owner.type === "user") {
      const confirmed = await confirmOwnerNamespace(env, ownerId, project, logger);
      if (!confirmed.success) {
        job && job.failedRepos++;
        return { success: false, error: confirmed.error.message, repo: url };
      }
    }

    // Enqueue the clone FIRST, then mark "queued" only once it's accepted — so a
    // queue outage surfaces as a "failed" repo, not a row stuck at "queued" forever.
    // (Without this enqueue the repo would never actually be imported.)
    try {
      const { queueImportJob } = await import("../queue/import-queue");
      await queueImportJob(env.IMPORT_QUEUE, {
        importId,
        projectId,
        namespace,
        slug,
        githubUrl: url,
        branch,
        depth,
        initiatedBy: ownerId,
      });
    } catch (queueError) {
      const msg = queueError instanceof Error ? queueError.message : String(queueError);
      logger.error(
        "Failed to enqueue bulk import job",
        queueError instanceof Error ? queueError : undefined,
        { namespace, slug },
      );
      await updateImportStatus(env.DB, namespace, slug, "failed", logger, `Enqueue failed: ${msg}`);
      job && job.failedRepos++;
      return { success: false, error: `Failed to enqueue import: ${msg}`, repo: url };
    }

    await updateImportStatus(
      env.DB,
      namespace,
      slug,
      "queued",
      logger,
      `Bulk import job ${index + 1}/${total} queued`,
    );

    job && job.successfulRepos++;
    return { success: true, repo: url };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    job && job.failedRepos++;
    return { success: false, error: errorMessage, repo: url };
  } finally {
    await releaseGaugeHold?.([gaugePath(namespace, slug)]);
  }
}

/**
 * POST /api/bulk-import - Start a bulk import job
 * Body: { repos: Array<{ url: string, namespace?: string, slug?: string, branch?: string, visibility?: "private" | "public" }> }
 */
app.post("/", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const username = c.get("username");
  if (!userId || !username) return unauthorized("Authentication required");

  const body = await readJsonWithLimit<{ repos?: RepoImportRequest[] }>(
    c,
    MAX_BULK_IMPORT_BODY_BYTES,
    logger,
    { requireObject: true },
  );
  if (body instanceof Response) return body;

  if (!body.repos || !Array.isArray(body.repos)) {
    return badRequest("repos must be an array");
  }

  if (body.repos.length === 0) {
    return badRequest("repos array cannot be empty");
  }

  if (body.repos.length > 50) {
    return badRequest("Maximum 50 repositories per bulk import");
  }

  // Validate all URLs
  const invalidUrls: string[] = [];
  for (const repo of body.repos) {
    if (!repo.url || typeof repo.url !== "string") {
      invalidUrls.push("missing-url");
    } else if (!isValidRepoUrl(repo.url) || !parseRepoUrl(repo.url)) {
      // The single-import rule (https only, so the clone can't be downgraded),
      // plus the provider parse the import needs for its owner, repo and slug.
      invalidUrls.push(repo.url);
    }
  }

  if (invalidUrls.length > 0) {
    return badRequest(
      `Invalid repository URLs (each must be an https:// URL on github.com, gitlab.com or bitbucket.org): ${invalidUrls.join(", ")}`,
    );
  }

  // Anything but "public" is private to access checks, so a value the gauge
  // does not recognise would create an uncounted private project. Refuse it,
  // as the single-import route does.
  if (
    body.repos.some(
      (repo) =>
        repo.visibility !== undefined &&
        repo.visibility !== "private" &&
        repo.visibility !== "public",
    )
  ) {
    return badRequest("visibility must be 'private' or 'public'");
  }

  // Two entries for one path would run two imports into one project — two
  // import jobs, two repository writes — and the gauge counts it once.
  const targets = new Set<string>();
  for (const [index, repo] of body.repos.entries()) {
    const { namespace, slug } = importTarget(repo, username, index);
    const key = `${namespace}/${slug}`;
    if (targets.has(key)) return badRequest(`Duplicate import target: ${key}`);
    targets.add(key);
  }

  const userNamespace = getUserNamespace(username);

  // Who would own each target namespace (SI-288): the caller's own, or an org
  // they can write to, by the rule single import uses. Resolved here, while
  // the request is in hand, since the org check reads the request's IP and
  // second factor and the imports run after the response. A namespace that
  // resolves to nothing stays out of the map, and its repos fail one by one.
  const owners = new Map<string, ImportOwner>();
  for (const [index, repo] of body.repos.entries()) {
    const { namespace } = importTarget(repo, username, index);
    if (owners.has(namespace) || !isValidNamespace(namespace)) continue;
    const resolved = await resolveImportTargetOwner(c, namespace, "import projects", logger);
    if (!("response" in resolved)) owners.set(namespace, resolved.owner);
  }

  // The private-project gauge, for the whole batch at once: the imports below
  // run concurrently, so checking each one would let a batch admitted one at a
  // time land well past the limit. A batch that does not fit is refused before
  // any of it is created. Gated first so a self-hoster pays no existence reads.
  // Each target namespace is checked against its own owner, as single import
  // checks one; if any is refused, the holds already taken are given back.
  //
  // The whole batch is HELD from here, not merely counted: its projects are
  // written in the background after this responds, and a second batch sent
  // straight after would otherwise count against the same starting total
  // (#384). Each repo releases its own slot as it lands or fails.
  const gauges = new Map<string, { gaugeSubjectId?: string; release?: GaugeRelease }>();
  if (entitlementsEnabled(c.env)) {
    const byNamespace = await newPrivateProjectPaths(c.env, logger, body.repos, username, owners);
    for (const [namespace, paths] of byNamespace) {
      const owner = owners.get(namespace);
      if (owner === undefined) continue;
      const gauge = await checkPrivateProjectGauge(c.env, logger, {
        actorUserId: userId,
        username,
        owner,
        targetNamespace: namespace,
        paths,
        waitUntil: getWaitUntil(c),
      });
      if (!gauge.admitted) {
        for (const held of gauges.values()) await held.release?.();
        return forbidden(gauge.reason);
      }
      gauges.set(namespace, { gaugeSubjectId: gauge.gaugeSubjectId, release: gauge.release });
    }
  }

  // Create bulk import job. One status from creation on: the create answer
  // says what the stored job says (SI-288).
  const jobId = generateProjectId();
  const job: BulkImportJob = {
    id: jobId,
    namespace: userNamespace,
    ownerId: userId,
    status: "processing",
    totalRepos: body.repos.length,
    processedRepos: 0,
    successfulRepos: 0,
    failedRepos: 0,
    createdAt: new Date().toISOString(),
    errors: [],
  };

  runningJobs.set(jobId, job);
  // The job has to be readable before its id is handed out, so nothing starts
  // if it can't be stored: the holds go back and the caller can try again.
  if (!(await saveJobRequired(c.env, job, logger))) {
    runningJobs.delete(jobId);
    lastJobWrite.delete(jobId);
    for (const held of gauges.values()) await held.release?.();
    return internalError("Could not start the bulk import. Try again.");
  }
  // Index it under the caller: a key of its own, so a batch started in the
  // same instant can't drop it. A failure only leaves it out of the list.
  try {
    await c.env.STATE.put(userIndexKey(userId, jobId, Date.parse(job.createdAt)), "", {
      expirationTtl: JOB_TTL_SECONDS,
    });
  } catch (error) {
    logger.warn("Could not index bulk import job", {
      jobId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const repos = body.repos;

  logger.info("Bulk import job created", {
    jobId,
    totalRepos: repos.length,
  });

  // Process imports in background
  const importPromises = repos.map((repoRequest, index) => {
    const { namespace } = importTarget(repoRequest, username, index);
    const gauge = gauges.get(namespace);
    return processRepoImport(
      c.env,
      jobId,
      repoRequest,
      userId,
      username,
      index,
      repos.length,
      gauge?.gaugeSubjectId,
      gauge?.release,
      owners.get(namespace),
    ).then(async (result) => {
      if (!result.success && result.error) {
        job.errors.push({ repo: result.repo, error: result.error });
      }
      await saveProgress(c.env, job, logger);
      return result;
    });
  });

  // Wait for all imports to complete. Handed to `waitUntil` where there is one,
  // so the runtime does not cancel the batch — and with it each repo's gauge
  // release — once the response below has gone.
  const batch = Promise.all(importPromises)
    .then(() => {
      job.completedAt = new Date().toISOString();
      if (job.failedRepos === 0) {
        job.status = "completed";
      } else if (job.successfulRepos === 0) {
        job.status = "failed";
      } else {
        job.status = "partial";
      }
      logger.info("Bulk import job completed", {
        jobId,
        total: job.totalRepos,
        successful: job.successfulRepos,
        failed: job.failedRepos,
      });
    })
    .catch((error) => {
      logger.error("Bulk import job failed", error instanceof Error ? error : undefined, { jobId });
      job.status = "failed";
      job.completedAt = new Date().toISOString();
    })
    .then(async () => {
      // The final write waits out any write in flight and KV's one write a
      // second, and is tried again if KV refuses it.
      await saveJobRequired(c.env, job, logger);
      runningJobs.delete(jobId);
      lastJobWrite.delete(jobId);
    });
  getWaitUntil(c)?.(batch);

  // Return immediately with job ID
  return created({
    jobId,
    status: job.status,
    totalRepos: body.repos.length,
    message: "Bulk import job started. Check status with GET /api/bulk-import/{jobId}",
  });
});

/**
 * GET /api/bulk-import/:id - Get bulk import job status
 */
app.get("/:id", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  if (!userId) return unauthorized("Authentication required");

  const jobId = c.req.param("id");
  const job = await loadBulkImportJob(c.env, jobId);

  // Someone else's job reads as missing, not forbidden, so a job id says
  // nothing about whether it exists (SI-288).
  if (!job || job.ownerId !== userId) {
    return notFound("Bulk import job", jobId);
  }

  logger.debug("Bulk import job status retrieved", { jobId, status: job.status });

  return ok({
    jobId: job.id,
    status: job.status,
    totalRepos: job.totalRepos,
    processedRepos: job.processedRepos,
    successfulRepos: job.successfulRepos,
    failedRepos: job.failedRepos,
    createdAt: job.createdAt,
    completedAt: job.completedAt,
    errors: job.errors.length > 0 ? job.errors : undefined,
    progress: {
      percentage: Math.round((job.processedRepos / job.totalRepos) * 100),
      current: job.processedRepos,
      total: job.totalRepos,
    },
  });
});

/**
 * GET /api/bulk-import - List user's bulk import jobs
 */
app.get("/", async (c) => {
  const userId = c.get("userId");
  if (!userId) return unauthorized("Authentication required");

  const userJobs: BulkImportJob[] = [];
  for (const id of await loadUserJobIds(c.env, userId)) {
    const job = await loadBulkImportJob(c.env, id);
    // The index is the caller's own, but a job is still shown only to its owner.
    if (job && job.ownerId === userId) userJobs.push(job);
  }

  // Sort by creation date (newest first)
  userJobs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  return ok({
    jobs: userJobs.map((job) => ({
      jobId: job.id,
      status: job.status,
      totalRepos: job.totalRepos,
      processedRepos: job.processedRepos,
      successfulRepos: job.successfulRepos,
      failedRepos: job.failedRepos,
      createdAt: job.createdAt,
      completedAt: job.completedAt,
      hasErrors: job.errors.length > 0,
    })),
  });
});

export { app as bulkImportRouter };
