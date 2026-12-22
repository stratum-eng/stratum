/**
 * Stratum's first-party CI executor (#415, ADR 012).
 *
 * A separate Worker from Stratum on purpose: it runs code from changes nobody
 * has reviewed yet, so it is deployed with nothing a CI job can reach. No D1,
 * no session store, no Artifacts binding — a job dispatch brings the one
 * short-lived, read-only repository token the job needs, and that token is
 * used here, in the Worker, never inside a container.
 *
 * It may also hold deploy credentials (#416), as Wrangler secrets named
 * `DEPLOY_CRED_*`. Those are for deploy jobs only — a merged commit, in a
 * different Durable Object class and container application — and are attached
 * to requests for specific hosts by an intercept handler, outside the
 * container. Stratum's database holds none of them.
 *
 *   POST /jobs             a signed dispatch from Stratum (a CI job, or a deploy
 *                          job for a merged commit); 202 running or queued
 *   GET  /logs/:checkRunId a step's log, to Stratum only (signed request)
 *   GET  /health           whether this deployment is configured
 *
 * Everything this module exports is a handler or a class the runtime looks up
 * by name; workerd refuses to start a Worker whose entry module exports
 * anything else, so constants live in the modules beside it.
 */
import {
  type Env,
  MAX_DISPATCH_BYTES,
  normalizeProject,
  type ReviewConfigResult,
  readConfig,
  readDeploySecret,
  readDeployTargets,
  readReviewConfig,
  servesProject,
} from "./config";
import type { Coordinator } from "./coordinator";
import { DEPLOY_JOB_ID_PREFIX, parseDispatch, REVIEW_JOB_ID_PREFIX } from "./dispatch";
import type { DeployRunner, JobRunner, ReviewRunner } from "./job-object";
import { serveLog } from "./logs";
import { verify } from "./signature";

export { Coordinator } from "./coordinator";
export { DeployCredentialProxy, EgressAllowlist, GitProxy, ReviewGatewayProxy } from "./egress";
export { DeployRunner, JobRunner, ReviewRunner } from "./job-object";

/** A job must be able to start this long before its repository token expires. */
const TOKEN_MARGIN_MS = 5 * 60_000;
/** Room after a job's own limit for its last report to reach Stratum in time. */
const REPORT_MARGIN_MS = 60_000;

function refuse(status: number, error: string, code: string): Response {
  return Response.json({ error, code }, { status });
}

/** Whether this executor runs reviews: the gateway settings, and the class that runs the jobs. */
function reviewSettings(env: Env): ReviewConfigResult {
  if (env.REVIEW_JOB === undefined) {
    return {
      ok: false,
      disabled: true,
      reason: "this executor runs no reviews (no REVIEW_JOB binding)",
    };
  }
  return readReviewConfig(env);
}

/** Read at most `limit` bytes of a body; null when it is larger. */
async function readBody(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > limit) return null;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

async function submitJob(request: Request, env: Env): Promise<Response> {
  const loaded = readConfig(env);
  if (!loaded.ok) {
    console.error("executor: not configured", loaded.reason);
    return refuse(503, `The CI executor is not configured: ${loaded.reason}`, "NOT_CONFIGURED");
  }
  const { config } = loaded;

  const raw = await readBody(request, MAX_DISPATCH_BYTES);
  if (raw === null) {
    return refuse(
      413,
      `The change is too large for the CI executor (dispatch over ${MAX_DISPATCH_BYTES} bytes)`,
      "DISPATCH_TOO_LARGE",
    );
  }
  // Verified over the bytes as received, before a single one is parsed. The
  // body is never logged: it holds a repository token.
  if (!(await verify(config.secret, raw, request.headers.get("X-Stratum-Signature")))) {
    return refuse(401, "Invalid signature", "INVALID_SIGNATURE");
  }
  const parsed = parseDispatch(raw, config, {
    targets: readDeployTargets(env),
    // Presence only. The value is read by the intercept handler, per request.
    hasSecret: (name) => readDeploySecret(env, name) !== undefined,
    review: reviewSettings(env),
  });
  if (!parsed.ok) return refuse(400, parsed.reason, "INVALID_DISPATCH");
  const { job } = parsed;
  // A second gate behind Stratum's own CI_EXECUTOR_PROJECTS (SI-118). The
  // reason names the setting, never its value or another project.
  if (!servesProject(config, job.project)) {
    return refuse(
      403,
      "This CI executor does not run jobs for this project; its operator lists the projects it serves in CI_ALLOWED_PROJECTS",
      "PROJECT_NOT_ALLOWED",
    );
  }

  const now = Date.now();
  const timeoutMs = job.timeoutSeconds * 1000;
  const startBy = Math.min(
    job.deadline - timeoutMs - REPORT_MARGIN_MS,
    job.repository.expiresAt - TOKEN_MARGIN_MS,
  );
  if (startBy <= now) {
    return refuse(
      400,
      "The job could not finish before its checks' deadline or its repository token's expiry",
      "INVALID_DISPATCH",
    );
  }

  // The profile picks the Durable Object class, and with it the container
  // application and whether a credential can be attached at all.
  const isDeploy = job.profile.name === "deploy";
  const isReview = job.profile.name === "review";
  const prefix = isDeploy ? DEPLOY_JOB_ID_PREFIX : isReview ? REVIEW_JOB_ID_PREFIX : "";
  const jobId = `${prefix}${crypto.randomUUID()}`;
  const namespace = isDeploy ? env.DEPLOY_JOB : isReview ? env.REVIEW_JOB : env.JOB;
  if (namespace === undefined)
    return refuse(503, "This executor runs no reviews", "NOT_CONFIGURED");
  const jobs = namespace as unknown as DurableObjectNamespace<
    JobRunner | DeployRunner | ReviewRunner
  >;
  const runner = jobs.get(jobs.idFromName(jobId));
  const coordinators = env.COORDINATOR as unknown as DurableObjectNamespace<Coordinator>;
  const coordinator = coordinators.get(coordinators.idFromName("coordinator"));

  // Stored before it is admitted, so a job the coordinator promotes out of the
  // queue always has something to run.
  if (!(await runner.accept(jobId, job))) {
    return refuse(500, "The job could not be stored", "JOB_NOT_ACCEPTED");
  }
  let decision: Awaited<ReturnType<Coordinator["submit"]>>;
  try {
    decision = await coordinator.submit(jobId, {
      timeoutMs,
      startBy,
      // A newer CI job for a change supersedes the earlier ones, and a newer
      // review job the earlier reviews; a deploy job is never replaced this
      // way. Reviews have keys of their own, so a change's review and its CI
      // run do not cancel each other.
      ...(isDeploy
        ? { priority: true }
        : {
            key: `${isReview ? "review" : "change"}:${job.changeId}`,
            project: normalizeProject(job.project),
          }),
    });
  } catch (error) {
    // The coordinator did not answer. The job was stored with its repository
    // token and now has no owner and no alarm, so nothing would ever delete
    // it. Discard it here; Stratum sees the failure and can dispatch again.
    console.error("executor: admission failed", String(error));
    // `submit` may have saved its decision before it failed, or its answer
    // may have been lost, so the job can hold a slot or a queue place the
    // caller never heard about. Releasing is harmless when it holds neither.
    await coordinator.release(jobId).catch((cleanup: unknown) => {
      console.error("executor: could not release after a failed admission", String(cleanup));
    });
    await runner.discard().catch((cleanup: unknown) => {
      // Not lost for good: a stored job deletes itself once its checks'
      // deadline has passed (`expireIfAbandoned`).
      console.error("executor: could not discard after a failed admission", String(cleanup));
    });
    return refuse(503, "The executor could not admit the job; try again", "ADMISSION_FAILED");
  }
  if (decision.decision === "refused") {
    await runner.discard();
    return refuse(429, decision.reason, "AT_CAPACITY");
  }
  if (decision.decision === "start") {
    try {
      await runner.begin();
    } catch (error) {
      // Admitted but never started. Give the slot back and drop the stored
      // job, or the slot stays taken until its timeout while Stratum's retry
      // queues behind a job that does not exist.
      console.error("executor: could not start an admitted job", String(error));
      await coordinator.release(jobId).catch((cleanup: unknown) => {
        // The coordinator takes the slot back on its own clock regardless.
        console.error("executor: could not release after a failed start", String(cleanup));
      });
      await runner.discard().catch((cleanup: unknown) => {
        console.error("executor: could not discard after a failed start", String(cleanup));
      });
      return refuse(503, "The executor could not start the job; try again", "START_FAILED");
    }
  }
  return Response.json(
    { jobId, state: decision.decision === "start" ? "running" : "queued" },
    {
      status: 202,
    },
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/jobs") return submitJob(request, env);

    const log = /^\/logs\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && log?.[1] !== undefined) {
      const loaded = readConfig(env);
      if (!loaded.ok) return refuse(503, "The CI executor is not configured", "NOT_CONFIGURED");
      return serveLog(request, log[1], loaded.config.secret, env.LOGS);
    }

    if (request.method === "GET" && url.pathname === "/health") {
      const loaded = readConfig(env);
      // Says which setting is wrong, never what it is set to.
      if (!loaded.ok) return Response.json({ ok: false, reason: loaded.reason }, { status: 503 });
      // A broken DEPLOY_TARGETS refuses deploy jobs and leaves CI running, so
      // it is reported without failing the health check.
      const targets = readDeployTargets(env);
      // Likewise a review setting: off or broken, CI runs on. The same reading
      // as a dispatch's, so health never says reviews run when jobs are refused.
      const review = reviewSettings(env);
      return Response.json({
        ok: true,
        deploy: targets.ok
          ? { ok: true, projects: Object.keys(targets.targets).length }
          : { ok: false, reason: targets.reason },
        review: review.ok
          ? { ok: true }
          : { ok: false, ...(review.disabled ? { disabled: true } : {}), reason: review.reason },
      });
    }
    return refuse(404, "Not found", "NOT_FOUND");
  },
};
