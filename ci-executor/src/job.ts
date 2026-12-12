/**
 * One job, from accepted dispatch to released slot (#415, #416, ADR 012).
 *
 * A job is a state machine advanced by `tick()`, which the owning Durable
 * Object calls from its alarm. Nothing here waits on a running process: a step
 * is started detached inside the container (see `container/agent.mjs`) and
 * each tick asks how it is doing. That is what lets a job outlive the object
 * that started it — a deploy or an eviction costs one tick, not the job — and
 * what lets every limit be enforced from OUTSIDE the container, by a clock the
 * code under test cannot touch.
 *
 * The container is one side of a trust boundary and this file is the other.
 * What crosses INTO the container: the image, the change's diff, the base
 * commit id, the tree id to verify, and each step's command. What never does:
 * the repository credential (it lives in the intercept handler's props), the
 * signing secret, or anything else this Worker holds.
 *
 * A `deploy` job (#416) is the same machine with four differences, each
 * marked where it happens: it checks out a merged commit instead of rebuilding
 * a change; the hosts in its profile's `credentials` are reached through an
 * intercept that attaches the executor's own credential; its first failing
 * step stops it; and it reports once, at the end, about the deployment as a
 * whole. The credential itself is not one of the things this file ever holds:
 * the profile carries the NAME of a secret, and the intercept handler reads
 * the value per request.
 *
 * Everything the class touches comes in through {@link JobDeps}, so the whole
 * machine runs in tests against a fake container written from the documented
 * `ctx.container` API.
 */
import { GIT_HOST } from "./config";
import { DEPLOY_VERSION, type Job } from "./dispatch";
import type {
  AllowlistProps,
  CredentialProxyProps,
  GitProxyProps,
  ReviewGatewayProps,
} from "./egress";

/** The part of the Durable Object Container API a job uses. */
export interface JobContainer {
  readonly running: boolean;
  start(options: {
    image: string;
    enableInternet: boolean;
    instance?: string;
    labels?: Record<string, string>;
  }): void;
  destroy(reason?: unknown): Promise<void>;
  setInactivityTimeout(durationMs: number): Promise<void>;
  interceptOutboundHttps(addr: string, binding: Fetcher): Promise<void>;
  exec(
    cmd: string[],
    options?: {
      stdin?: ReadableStream;
      stdout?: "pipe" | "ignore";
      stderr?: "pipe" | "ignore" | "combined";
      cwd?: string;
      env?: Record<string, string>;
    },
  ): Promise<{
    output(): Promise<{ stdout: ArrayBuffer; stderr: ArrayBuffer; exitCode: number }>;
  }>;
}

/** The part of Durable Object storage a job uses. */
export interface JobStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteAll(): Promise<void>;
}

export type ReportStatus = "running" | "passed" | "failed" | "errored";

/** How one step of a deploy job ended, for the deployment's single report. */
export interface DeployStepOutcome {
  name: string;
  status: "passed" | "failed" | "errored" | "skipped";
  summary?: string;
}

export interface OutgoingReport {
  /** The check run reported on; for a deploy job, the deployment id. */
  checkRunId: string;
  status: ReportStatus;
  sequence: number;
  summary?: string;
  detailsUrl: string;
  /** Present on a deploy job's one report, and on no other. */
  deploy?: {
    steps: DeployStepOutcome[];
    /** What a step wrote to `$STRATUM_DEPLOY_VERSION_FILE`, if it is a usable label. */
    version?: string;
    /** What a step wrote to `$STRATUM_DEPLOY_URL_FILE`, if it is an https URL. */
    url?: string;
    /** The end of the last step's output. */
    logTail?: string;
  };
  /** Present on a review job's one report, and on no other (SI-105). */
  review?: ReviewOutcome;
}

/** What a review job found and spent, for its one report. */
export interface ReviewOutcome {
  /** The reviewer's findings, checked as data. Absent when it gave no answer. */
  findings?: ReviewFinding[];
  /** The job's model calls, as the gateway intercept counted them. */
  usage: {
    requests: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
  };
  /** Set when a call was refused for the budget, saying which limit. */
  capped?: string;
  /** The end of the reviewer's output, for a review that gave no answer. */
  logTail?: string;
}

/** One finding as the reviewer wrote it, bounded. Stratum checks it again. */
export interface ReviewFinding {
  file: string;
  line: number;
  endLine: number;
  severity: "blocker" | "major" | "minor" | "nit";
  summary: string;
}

/**
 * What Stratum said about a report:
 * - `delivered`: recorded (or already known).
 * - `drop`: refused in a way no retry changes; the job goes on.
 * - `abort`: the revision moved on or the run was superseded — stop the job.
 * - `retry`: not received; try again later.
 */
export type SendOutcome = "delivered" | "drop" | "abort" | "retry";

export interface JobDeps {
  /** The job's id: the name of the Durable Object that owns it. A review job's meter is found by it. */
  jobId?: string;
  container: JobContainer;
  /** `ctx.container.images`: image name to its digest-pinned reference. */
  images: Record<string, string>;
  storage: JobStorage;
  now(): number;
  egress: {
    git(props: GitProxyProps): Fetcher;
    allowlist(props: AllowlistProps): Fetcher;
    /**
     * A handler that attaches one of the executor's deploy credentials.
     * Supplied only by the deploy profile's Durable Object class: a CI job's
     * machine is built without it, so there is nothing for it to call.
     */
    credential?(props: CredentialProxyProps): Fetcher;
    /**
     * The review profile's model route (SI-105). Supplied only by the review
     * profile's Durable Object class, which also holds the route's meter.
     */
    gateway?(props: ReviewGatewayProps): Fetcher;
  };
  send(job: JobRecord, report: OutgoingReport): Promise<SendOutcome>;
  putLog(checkRunId: string, body: Uint8Array): Promise<void>;
  /** Give the job's slot back to the coordinator. */
  release(): Promise<void>;
  logMaxBytes: number;
}

/** A job as stored: the dispatch without its diff, which is stored in pieces. */
export type JobRecord = Omit<Job, "diff">;

type StepResult = "pending" | ReportStatus;

interface LogCursor {
  /** Next byte of the step's output to read from the container. */
  offset: number;
  /** Bytes kept so far, and how many pieces they are stored in. */
  stored: number;
  chunks: number;
  truncated: boolean;
  /** Kept output not yet written to the log bucket. */
  dirty: boolean;
  flushedAt: number;
}

export interface JobState {
  job: JobRecord;
  diffChunks: number;
  phase: "queued" | "starting" | "preparing" | "running" | "finishing";
  /** Epoch ms the wall-clock limit expires. Set when the job starts. */
  deadlineAt?: number;
  startAttempts: number;
  stepIndex: number;
  stepStartedAt?: number;
  results: StepResult[];
  sequence: number;
  outbox: OutgoingReport[];
  sendFailures: number;
  pollFailures: number;
  finishAttempts: number;
  log: LogCursor;
  /** Deploy jobs only: each step's summary, kept for the one report at the end. */
  summaries?: Record<number, string>;
  /** Deploy jobs only: the end of the most recently finished step's output. */
  deployTail?: string;
  deployVersion?: string;
  deployUrl?: string;
  /** Deploy and review jobs: the final report has been built and queued. */
  sealed?: boolean;
  /** Review jobs only: the findings the reviewer left, checked as data. */
  reviewFindings?: ReviewFinding[];
}

const STATE_KEY = "state";
const AGENT = "/opt/stratum/agent.mjs";
const WORKSPACE = "/workspace";
const CA_FILE = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";

/** How a diff is cut up for storage: far below the 8 MB a stored value may be. */
const DIFF_CHUNK_CHARS = 1_000_000;
const POLL_INTERVAL_MS = 2_000;
const RETRY_INTERVAL_MS = 10_000;
/** No single call into the container may hang a tick: `exec()` has no timeout. */
const EXEC_TIMEOUT_MS = 30_000;
const POLL_CHUNK_BYTES = 256 * 1024;
const LOG_TAIL_BYTES = 64 * 1024;
const LOG_FLUSH_INTERVAL_MS = 10_000;
const PREPARE_TIMEOUT_SECONDS = 10 * 60;
/** Past a step's limit, how long the in-container supervisor gets to stop it. */
const STEP_STOP_GRACE_MS = 30_000;
const MAX_START_ATTEMPTS = 2;
const MAX_POLL_FAILURES = 5;
const MAX_SEND_FAILURES = 30;
const MAX_FINISH_ATTEMPTS = 5;
/** Slack after the checks' deadline before a never-started job deletes itself. */
const ABANDONED_GRACE_MS = 60_000;
const MAX_INACTIVITY_MS = 6 * 60 * 60_000;
const MAX_SUMMARY_LENGTH = 3000;
/** Where a deploy step leaves the version and URL it deployed, for the row. */
const DEPLOY_OUTPUT_DIR = "/job/out";
const DEPLOY_VERSION_FILE = `${DEPLOY_OUTPUT_DIR}/version`;
const DEPLOY_URL_FILE = `${DEPLOY_OUTPUT_DIR}/url`;
/** How much of the last step's output rides on the report, for the row's log tail. */
const DEPLOY_TAIL_BYTES = 12 * 1024;
/** Where the reviewer leaves its answer, and the files it reads (SI-105). */
const REVIEW_DIR = "/job/review";
const REVIEW_OUTPUT_FILE = "/job/out/review.json";
const MAX_REVIEW_OUTPUT_BYTES = 256 * 1024;
/** Findings one review reports at most: the brief asks for five. */
export const MAX_REVIEW_FINDINGS = 25;
const MAX_FINDING_SUMMARY = 2_000;
const MAX_FINDING_PATH = 500;
const SEVERITIES = ["blocker", "major", "minor", "nit"] as const;
/** The system trust store, which `trust-ca.sh` adds the interception CA to. */
const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const MAX_DEPLOY_URL_LENGTH = 2048;
/**
 * Wrangler refuses to run non-interactively without a token in its
 * environment. This is not one: it is a fixed, public string, and the
 * intercept replaces whatever `Authorization` header it produces.
 */
export const PLACEHOLDER_API_TOKEN = "attached-by-the-stratum-executor";

/**
 * The whole environment of a step. `exec()` passes nothing on but `PATH`, so
 * this list is exactly what the code under test can read — and there is no
 * credential in it because the job has none.
 */
const STEP_ENV: Record<string, string> = {
  CI: "true",
  STRATUM_CI: "true",
  HOME: "/root",
  LANG: "C.UTF-8",
  // The interception CA, for tools that do not read the system trust store.
  NODE_EXTRA_CA_CERTS: CA_FILE,
  // A fetch that would prompt for a password must fail, not hang.
  GIT_TERMINAL_PROMPT: "0",
  npm_config_update_notifier: "false",
  npm_config_fund: "false",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Whether this job runs under the deploy profile. */
function isDeploy(job: JobRecord): boolean {
  return job.profile.name === "deploy";
}

/** Whether this job runs under the review profile (SI-105). */
function isReview(job: JobRecord): boolean {
  return job.profile.name === "review";
}

/** Deploy and review jobs report once, at the end, instead of per step. */
function reportsOnce(job: JobRecord): boolean {
  return isDeploy(job) || isReview(job);
}

/**
 * The environment of a review job's one step: the CI environment and what the
 * reviewer needs to reach its model. The API key is a fixed, public
 * placeholder: the intercept replaces it with the operator's token outside the
 * container, so there is still no credential in here.
 */
function reviewEnv(job: JobRecord): Record<string, string> {
  const review = job.review;
  const gateway = job.profile.gateway;
  if (review === undefined || gateway === undefined) return STEP_ENV;
  return {
    ...STEP_ENV,
    STRATUM_REVIEW: "true",
    STRATUM_REVIEW_DIR: REVIEW_DIR,
    STRATUM_REVIEW_OUTPUT: REVIEW_OUTPUT_FILE,
    STRATUM_REVIEW_MODEL: review.model,
    STRATUM_REVIEW_EFFORT: review.effort,
    STRATUM_REVIEW_NOTES: review.notes ? "1" : "0",
    STRATUM_REVIEW_SANDBOX: review.sandbox,
    STRATUM_REVIEW_BASE_URL: `https://${gateway.host}${gateway.pathPrefix.replace(/\/+$/, "")}`,
    STRATUM_REVIEW_API_KEY: PLACEHOLDER_API_TOKEN,
    // The reviewer is a native binary: point its TLS at the store that holds
    // the interception CA, as Node is pointed at the CA file above.
    SSL_CERT_FILE: SYSTEM_CA_BUNDLE,
    CODEX_CA_CERTIFICATE: SYSTEM_CA_BUNDLE,
  };
}

/**
 * The reviewer's answer, checked as data: it was written by a process that
 * read a change nobody has reviewed. A finding that is not the documented
 * shape is dropped; the rest are bounded. Null when there is no usable answer.
 */
export function parseReviewAnswer(text: string): ReviewFinding[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const list = (parsed as { findings?: unknown }).findings;
  if (!Array.isArray(list)) return null;
  const findings: ReviewFinding[] = [];
  for (const entry of list as unknown[]) {
    if (findings.length >= MAX_REVIEW_FINDINGS) break;
    if (typeof entry !== "object" || entry === null) continue;
    const f = entry as Record<string, unknown>;
    if (typeof f.file !== "string" || typeof f.summary !== "string") continue;
    if (!(SEVERITIES as readonly unknown[]).includes(f.severity)) continue;
    const line = typeof f.line === "number" && Number.isInteger(f.line) && f.line > 0 ? f.line : 0;
    const endLine =
      typeof f.endLine === "number" && Number.isInteger(f.endLine) && f.endLine >= line
        ? f.endLine
        : line;
    findings.push({
      file: f.file.slice(0, MAX_FINDING_PATH),
      line,
      endLine,
      severity: f.severity as ReviewFinding["severity"],
      summary: f.summary.slice(0, MAX_FINDING_SUMMARY),
    });
  }
  return findings;
}

/**
 * The environment of a deploy job's steps: the CI environment, the operator's
 * plain variables for this target, and what identifies the deployment. No
 * credential — the job has none to give.
 */
function deployEnv(job: JobRecord): Record<string, string> {
  const deploy = job.deploy;
  if (deploy === undefined) return STEP_ENV;
  const env: Record<string, string> = {
    ...STEP_ENV,
    ...deploy.env,
    STRATUM_DEPLOY: "true",
    STRATUM_ENVIRONMENT: deploy.environment,
    STRATUM_DEPLOYMENT_ID: deploy.deploymentId,
    STRATUM_COMMIT_SHA: job.headSha,
    STRATUM_DEPLOY_VERSION_FILE: DEPLOY_VERSION_FILE,
    STRATUM_DEPLOY_URL_FILE: DEPLOY_URL_FILE,
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_SEND_ERROR_REPORTS: "false",
  };
  if (job.profile.credentials?.some((credential) => credential.host === "api.cloudflare.com")) {
    env.CLOUDFLARE_API_TOKEN = PLACEHOLDER_API_TOKEN;
  }
  if (deploy.rollback !== undefined) {
    env.STRATUM_ROLLBACK = "true";
    if (deploy.rollback.version !== undefined) {
      env.STRATUM_ROLLBACK_VERSION = deploy.rollback.version;
    }
  }
  return env;
}

function minutes(seconds: number): string {
  const whole = Math.round(seconds / 60);
  return `${whole} minute${whole === 1 ? "" : "s"}`;
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function withTimeout<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} did not answer in time`)),
          EXEC_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface PollResult {
  state: "running" | "exited" | "missing";
  exit?: {
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    durationMs: number;
  } | null;
  size?: number;
  chunk?: string;
}

function emptyLog(now: number): LogCursor {
  return { offset: 0, stored: 0, chunks: 0, truncated: false, dirty: false, flushedAt: now };
}

export class JobMachine {
  constructor(private readonly deps: JobDeps) {}

  private load(): Promise<JobState | undefined> {
    return this.deps.storage.get<JobState>(STATE_KEY);
  }

  private save(state: JobState): Promise<void> {
    return this.deps.storage.put(STATE_KEY, state);
  }

  /** Store a validated dispatch. The job waits, `queued`, until `begin()`. */
  async accept(job: Job): Promise<boolean> {
    if ((await this.load()) !== undefined) return false;
    const { diff, ...record } = job;
    let diffChunks = 0;
    for (let at = 0; at < diff.length; at += DIFF_CHUNK_CHARS) {
      await this.deps.storage.put(`diff:${diffChunks++}`, diff.slice(at, at + DIFF_CHUNK_CHARS));
    }
    await this.save({
      job: record,
      diffChunks,
      phase: "queued",
      startAttempts: 0,
      stepIndex: 0,
      results: record.steps.map(() => "pending"),
      sequence: 0,
      outbox: [],
      sendFailures: 0,
      pollFailures: 0,
      finishAttempts: 0,
      log: emptyLog(this.deps.now()),
    });
    return true;
  }

  /** The dispatch was refused after being stored: forget it, report nothing. */
  async discard(): Promise<void> {
    await this.deps.storage.deleteAll();
  }

  /** A slot is free. Returns the delay before the first tick, or null. */
  async begin(): Promise<number | null> {
    const state = await this.load();
    if (state === undefined || state.phase !== "queued") return null;
    state.phase = "starting";
    // The clock that bounds the job starts here, outside the container.
    state.deadlineAt = this.deps.now() + state.job.timeoutSeconds * 1000;
    await this.save(state);
    return 0;
  }

  /** The job waited for a slot until it could no longer finish in time. */
  async expire(): Promise<number | null> {
    const state = await this.load();
    if (state === undefined || state.phase !== "queued") return null;
    this.failRemaining(
      state,
      "errored",
      isDeploy(state.job)
        ? "Not run: the job waited for a free slot on the CI executor until it could no longer finish before the deadline. Nothing was deployed; retry the deployment when the executor is less busy."
        : "Not run: the job waited for a free slot on the CI executor until it could no longer finish before the deadline. Re-run the check when the executor is less busy.",
    );
    state.phase = "finishing";
    await this.save(state);
    return 0;
  }

  /**
   * The coordinator took the slot back because the job's time ran out. The
   * job's own clock says the same thing a moment earlier, so this only matters
   * when the job's alarm was lost — which is exactly when it must still stop.
   */
  async abandon(): Promise<number | null> {
    const state = await this.load();
    if (state === undefined || state.phase === "finishing") return null;
    if (state.phase === "queued") return null;
    await this.exceedWallClock(state);
    await this.save(state);
    return 0;
  }

  /**
   * A newer job for the same change superseded this one, and Stratum has
   * already written its check runs off, so nothing more is reported. A job
   * still waiting gives back whatever slot or queue place it may hold and
   * deletes itself, with its repository token. A started one destroys its
   * container and finishes the normal way, releasing its slot only once the
   * container is gone. Deploy jobs are never superseded.
   */
  async cancel(): Promise<number | null> {
    const state = await this.load();
    if (state === undefined || isDeploy(state.job) || state.phase === "finishing") return null;
    if (state.phase === "queued") {
      try {
        // Harmless when it holds neither: it may have been promoted to a slot
        // and not yet told to start.
        await this.deps.release();
      } catch (error) {
        console.error("job: could not release a superseded job's slot", String(error));
        // The coordinator reclaims a running slot on its own clock.
      }
      await this.deps.storage.deleteAll();
      return null;
    }
    state.outbox = [];
    state.results = state.results.map(() => "errored");
    await this.destroyContainer("superseded");
    state.phase = "finishing";
    return this.finish(state);
  }

  /** Advance the job. Returns the delay before the next tick, or null when done. */
  async tick(): Promise<number | null> {
    const state = await this.load();
    if (state === undefined) return null;
    if (state.phase === "queued") return this.expireIfAbandoned(state);

    const active = state.phase !== "finishing";
    if (active && state.deadlineAt !== undefined && this.deps.now() >= state.deadlineAt) {
      await this.exceedWallClock(state);
    } else if (state.phase === "starting") {
      await this.startContainer(state);
    } else if (state.phase === "preparing") {
      await this.pollPrepare(state);
    } else if (state.phase === "running") {
      await this.pollStep(state);
    }

    if (state.phase === "finishing") {
      if (isReview(state.job)) await this.sealReview(state);
      else this.seal(state);
    }
    await this.flushOutbox(state);
    if (state.phase === "finishing") return this.finish(state);
    await this.save(state);
    return state.phase === "starting" ? RETRY_INTERVAL_MS : POLL_INTERVAL_MS;
  }

  /**
   * A job still waiting to start, woken by the alarm set when it was stored.
   *
   * Normally the coordinator starts it or the dispatch handler discards it.
   * This is what is left when neither happened: admission threw and the
   * clean-up that followed failed too, or the coordinator lost the job. Past
   * the checks' deadline Stratum has already written the job off, so it gives
   * back whatever slot or queue place it may hold and deletes itself, with
   * the repository token it was sent. Before then it only asks to be woken
   * again.
   */
  private async expireIfAbandoned(state: JobState): Promise<number | null> {
    const remaining = state.job.deadline - this.deps.now();
    if (remaining > 0) return remaining + ABANDONED_GRACE_MS;
    try {
      await this.deps.release();
    } catch (error) {
      console.error("job: could not release an abandoned job's slot", String(error));
      // The coordinator reclaims a running slot on its own clock, and drops a
      // queued entry past its start-by time. Deleting the token must not wait.
    }
    await this.deps.storage.deleteAll();
    return null;
  }

  // ---------------------------------------------------------------- reports

  private enqueue(state: JobState, index: number, status: ReportStatus, summary?: string): void {
    const step = state.job.steps[index];
    if (step === undefined) return;
    state.results[index] = status;
    if (reportsOnce(state.job)) {
      // A deployment is one row in Stratum, not a check per step, and a review
      // is one result: the steps' outcomes are kept and reported together by
      // `seal`.
      if (summary !== undefined) {
        state.summaries = { ...state.summaries, [index]: summary.slice(0, MAX_SUMMARY_LENGTH) };
      }
      return;
    }
    state.outbox.push({
      checkRunId: step.checkRunId,
      status,
      sequence: ++state.sequence,
      detailsUrl: step.logUrl,
      ...(summary !== undefined ? { summary: summary.slice(0, MAX_SUMMARY_LENGTH) } : {}),
    });
  }

  /** Give every step that has no final result yet the same one. */
  private failRemaining(state: JobState, status: "failed" | "errored", summary: string): void {
    state.results.forEach((result, index) => {
      if (result === "pending" || result === "running") this.enqueue(state, index, status, summary);
    });
  }

  /**
   * Build a deploy job's one report, once, when the job has nothing left to
   * run. `passed` only if every step passed; a step that failed makes the
   * deployment `failed`; anything else that stopped it is `errored`.
   */
  private seal(state: JobState): void {
    const { job } = state;
    if (!isDeploy(job) || state.sealed === true) return;
    state.sealed = true;
    const steps: DeployStepOutcome[] = job.steps.map((step, index) => {
      const result = state.results[index];
      const summary = state.summaries?.[index];
      const status: DeployStepOutcome["status"] =
        result === "passed" || result === "failed" || result === "errored" ? result : "skipped";
      return { name: step.name, status, ...(summary !== undefined ? { summary } : {}) };
    });
    const failed = steps.find((step) => step.status === "failed");
    const stopped = steps.find((step) => step.status !== "passed");
    const status: ReportStatus =
      stopped === undefined ? "passed" : failed !== undefined ? "failed" : "errored";
    const summary =
      stopped === undefined
        ? `All ${steps.length} step${steps.length === 1 ? "" : "s"} passed.`
        : failed !== undefined
          ? `Step '${failed.name}' failed. ${failed.summary ?? ""}`.trim()
          : (stopped.summary ?? "The job did not run.");
    state.outbox.push({
      checkRunId: job.changeId,
      status,
      sequence: ++state.sequence,
      summary: summary.slice(0, MAX_SUMMARY_LENGTH),
      detailsUrl: job.steps[0]?.logUrl ?? "",
      deploy: {
        steps,
        // Only a deployment that finished has a version worth recording.
        ...(status === "passed" && state.deployVersion !== undefined
          ? { version: state.deployVersion }
          : {}),
        ...(status === "passed" && state.deployUrl !== undefined ? { url: state.deployUrl } : {}),
        ...(state.deployTail !== undefined ? { logTail: state.deployTail } : {}),
      },
    });
  }

  /**
   * Build a review job's one report, once, when the job has nothing left to
   * run (SI-105). `passed` means the reviewer answered, whatever it found;
   * `failed` that it ran and gave no usable answer; `errored` that it never
   * got that far. Usage is the meter's, kept by the Durable Object from the
   * provider's own answers: nothing the container wrote about itself.
   */
  private async sealReview(state: JobState): Promise<void> {
    const { job } = state;
    if (!isReview(job) || state.sealed === true) return;
    state.sealed = true;
    const meter =
      (await this.deps.storage.get<{
        requests?: number;
        inputTokens?: number;
        cachedInputTokens?: number;
        outputTokens?: number;
        capped?: string;
      }>("meter")) ?? {};
    const result = state.results[0];
    const findings = state.reviewFindings;
    const summary = state.summaries?.[0];
    let status: ReportStatus;
    let text: string;
    if (result === "passed" && findings !== undefined) {
      status = "passed";
      text = `Reviewed: ${findings.length} finding${findings.length === 1 ? "" : "s"}.`;
    } else if (result === "passed" || result === "failed") {
      status = "failed";
      text =
        meter.capped !== undefined
          ? `The reviewer gave no answer: ${meter.capped}.`
          : `The reviewer gave no usable answer. ${summary ?? ""}`.trim();
    } else {
      status = "errored";
      text = summary ?? "The review did not run.";
    }
    state.outbox.push({
      checkRunId: job.review?.reviewId ?? job.changeId,
      status,
      sequence: ++state.sequence,
      summary: text.slice(0, MAX_SUMMARY_LENGTH),
      detailsUrl: job.steps[0]?.logUrl ?? "",
      review: {
        ...(status === "passed" && findings !== undefined ? { findings } : {}),
        usage: {
          requests: meter.requests ?? 0,
          inputTokens: meter.inputTokens ?? 0,
          cachedInputTokens: meter.cachedInputTokens ?? 0,
          outputTokens: meter.outputTokens ?? 0,
        },
        ...(meter.capped !== undefined ? { capped: meter.capped } : {}),
        ...(status !== "passed" && state.deployTail !== undefined
          ? { logTail: state.deployTail }
          : {}),
      },
    });
  }

  private async flushOutbox(state: JobState): Promise<void> {
    while (state.outbox.length > 0) {
      const report = state.outbox[0];
      if (report === undefined) break;
      let outcome: SendOutcome;
      try {
        outcome = await this.deps.send(state.job, report);
      } catch {
        outcome = "retry";
      }
      if (outcome === "retry") {
        state.sendFailures++;
        return;
      }
      state.sendFailures = 0;
      if (outcome === "abort") {
        // Stratum has stopped caring about this run: a newer revision was
        // evaluated or the check was re-run. Nothing more is reported.
        state.outbox = [];
        state.results = state.results.map(() => "errored");
        await this.destroyContainer("superseded");
        state.phase = "finishing";
        return;
      }
      state.outbox.shift();
    }
  }

  // -------------------------------------------------------------- container

  private async destroyContainer(reason: string): Promise<void> {
    try {
      if (this.deps.container.running) await this.deps.container.destroy(reason);
    } catch (error) {
      console.error("job: could not destroy the container", String(error));
    }
  }

  /** Run the in-container agent and parse the one JSON line it prints. */
  private async agent<T>(
    args: string[],
    options: { stdin?: ReadableStream; env?: Record<string, string> } = {},
  ): Promise<T> {
    const process = await withTimeout(
      this.deps.container.exec(["node", AGENT, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
      }),
      `agent ${args[0]}`,
    );
    const output = await withTimeout(process.output(), `agent ${args[0]}`);
    if (output.exitCode !== 0) {
      const detail = decoder.decode(output.stderr).trim().slice(0, 300);
      throw new Error(`agent ${args[0]} exited ${output.exitCode}: ${detail}`);
    }
    return JSON.parse(decoder.decode(output.stdout)) as T;
  }

  private textStream(read: () => AsyncGenerator<string>): ReadableStream {
    const source = read();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await source.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      },
    });
  }

  private async startContainer(state: JobState): Promise<void> {
    const { job } = state;
    if (++state.startAttempts > MAX_START_ATTEMPTS) {
      await this.destroyContainer("start failed");
      this.failRemaining(
        state,
        "errored",
        "Not run: the CI executor could not start a container for this job. Re-run the check; if it keeps happening the executor's operator needs to look at its logs.",
      );
      state.phase = "finishing";
      return;
    }
    const image = this.deps.images[job.profile.image];
    if (image === undefined) {
      this.failRemaining(
        state,
        "errored",
        `Not run: the CI executor has no '${job.profile.image}' image; its operator needs to redeploy it.`,
      );
      state.phase = "finishing";
      return;
    }
    const credentials = job.profile.credentials ?? [];
    const attach = this.deps.egress.credential;
    if (credentials.length > 0 && (!isDeploy(job) || attach === undefined)) {
      // Checked here as well as at the dispatch: a credential is attached for
      // a deploy job, by the deploy profile's own object, or the job does not
      // start. A CI job that somehow carried one must not run at all.
      this.failRemaining(
        state,
        "errored",
        "Not run: this job asked for a deploy credential outside the deploy profile.",
      );
      state.phase = "finishing";
      return;
    }
    const gateway = job.profile.gateway;
    const route = this.deps.egress.gateway;
    if (
      isReview(job) !== (gateway !== undefined) ||
      (gateway !== undefined && (route === undefined || this.deps.jobId === undefined))
    ) {
      // A model route is attached for a review job, by the review profile's
      // own object, or the job does not start; a review job without one has
      // nothing to run.
      this.failRemaining(
        state,
        "errored",
        "Not run: this job's model route does not match its profile.",
      );
      state.phase = "finishing";
      return;
    }
    // Recorded before anything else, so an attempt that dies half-way counts.
    await this.save(state);

    try {
      // A fresh container for every job: one left by an earlier attempt of
      // this same job is thrown away, never reused.
      await this.destroyContainer("restarting");

      // Intercepts first, so the interception CA exists when the entrypoint
      // runs. The repository credential goes into the handler's props, which
      // stay in the Worker.
      const { container, egress } = this.deps;
      await container.interceptOutboundHttps(
        GIT_HOST,
        egress.git({ upstream: job.repository.url, authorization: job.repository.authorization }),
      );
      const allowlist = egress.allowlist({ hosts: job.profile.allowedHosts });
      for (const host of job.profile.allowedHosts) {
        await container.interceptOutboundHttps(host, allowlist);
      }
      // Deploy profile only (see the check above). The props name a secret;
      // its value stays in the Worker's secret store until the handler sends
      // one request with it.
      if (attach !== undefined) {
        for (const credential of credentials) {
          await container.interceptOutboundHttps(
            credential.host,
            attach({ host: credential.host, secret: credential.secret }),
          );
        }
      }
      // Review profile only (see the check above). The props name the route
      // and the budget; the token is read by the handler per request, and the
      // meter is this job's own Durable Object.
      const jobId = this.deps.jobId;
      if (gateway !== undefined && route !== undefined && jobId !== undefined) {
        await container.interceptOutboundHttps(
          gateway.host,
          route({
            jobId,
            host: gateway.host,
            pathPrefix: gateway.pathPrefix,
            model: gateway.model,
            maxInputTokens: gateway.maxInputTokens,
            maxRequests: gateway.maxRequests,
          }),
        );
      }

      container.start({
        image,
        enableInternet: false,
        instance: job.instance,
        labels: { profile: job.profile.name },
      });
      // Polling keeps the object busy, but a lost alarm must not strand a
      // container for longer than the job could have run.
      await container.setInactivityTimeout(
        Math.min(MAX_INACTIVITY_MS, job.timeoutSeconds * 1000 + 10 * 60_000),
      );

      const storage = this.deps.storage;
      const chunks = state.diffChunks;
      if (isDeploy(job)) {
        // No diff: a deploy runs a merged commit as it is. The write creates
        // the directory a step leaves its version and URL in.
        await this.agent(["write", `${DEPLOY_OUTPUT_DIR}/.keep`]);
      } else {
        if (isReview(job) && job.review !== undefined) {
          // What the reviewer reads besides the code: Stratum's brief, and the
          // change's own title and description. The latter is the author's
          // text, and the brief says to read it as a claim to check.
          const { brief, context } = job.review;
          await this.agent(["write", `${REVIEW_DIR}/brief.md`], {
            stdin: this.textStream(async function* () {
              yield brief;
            }),
          });
          await this.agent(["write", `${REVIEW_DIR}/pr.md`], {
            stdin: this.textStream(async function* () {
              yield context;
            }),
          });
          await this.agent(["write", `${DEPLOY_OUTPUT_DIR}/.keep`]);
        }
        await this.agent(["write", "/job/change.diff"], {
          stdin: this.textStream(async function* () {
            for (let i = 0; i < chunks; i++) yield (await storage.get<string>(`diff:${i}`)) ?? "";
          }),
        });
      }
      await this.agent(["start", "prepare", String(PREPARE_TIMEOUT_SECONDS), "/"], {
        stdin: this.textStream(async function* () {
          yield "exec /opt/stratum/prepare.sh\n";
        }),
        env: isDeploy(job)
          ? { ...STEP_ENV, BASE_SHA: job.baseSha, STRATUM_JOB_PROFILE: "deploy" }
          : { ...STEP_ENV, BASE_SHA: job.baseSha, HEAD_TREE_SHA: job.headTreeSha },
      });
    } catch (error) {
      console.error("job: container start failed", String(error));
      return;
    }
    state.phase = "preparing";
    state.stepStartedAt = this.deps.now();
    state.pollFailures = 0;
  }

  /** The container vanished, or stopped answering, with work still to do. */
  private async loseContainer(state: JobState): Promise<void> {
    await this.destroyContainer("unresponsive");
    this.failRemaining(
      state,
      "errored",
      "The job's container stopped unexpectedly before this step finished. Its result is unknown; re-run the check.",
    );
    state.phase = "finishing";
  }

  private async poll(state: JobState, id: string, offset: number): Promise<PollResult | null> {
    try {
      const result = await this.agent<PollResult>([
        "poll",
        id,
        String(offset),
        String(POLL_CHUNK_BYTES),
      ]);
      state.pollFailures = 0;
      return result;
    } catch (error) {
      console.error("job: poll failed", String(error));
      if (++state.pollFailures >= MAX_POLL_FAILURES || !this.deps.container.running) {
        await this.loseContainer(state);
      }
      return null;
    }
  }

  private async pollPrepare(state: JobState): Promise<void> {
    const { job } = state;
    const result = await this.poll(state, "prepare", 0);
    if (result === null) return;
    const output = result.chunk ? decoder.decode(fromBase64(result.chunk)) : "";
    const startedAt = state.stepStartedAt ?? this.deps.now();

    let failure: string | undefined;
    if (result.state === "missing") {
      failure = "Not run: the checkout could not be prepared (the job's container lost its state).";
    } else if (result.state === "running") {
      const overdue =
        this.deps.now() > startedAt + PREPARE_TIMEOUT_SECONDS * 1000 + STEP_STOP_GRACE_MS;
      if (!overdue) return;
      failure = `Not run: fetching the base commit and applying the change took longer than ${minutes(PREPARE_TIMEOUT_SECONDS)}.`;
    } else if (result.exit?.exitCode === 3 && !isDeploy(job)) {
      // The one failure that is about the change rather than the executor.
      failure = `Not run: the base commit ${job.baseSha} plus this change's diff did not reproduce the evaluated tree ${job.headTreeSha}, so the steps would have tested something other than what was evaluated. A change that adds or modifies a binary (non-UTF-8) file cannot be rebuilt from its diff; otherwise re-evaluate the change.`;
    } else if (result.exit?.exitCode !== 0) {
      failure = `Not run: the checkout could not be prepared (exit ${result.exit?.exitCode ?? "unknown"}${result.exit?.timedOut ? ", timed out" : ""}).`;
    }

    if (failure !== undefined) {
      await this.destroyContainer("prepare failed");
      const log = encoder.encode(`${output}\n[stratum] ${failure}\n`);
      // Every check gets the log; a deployment's steps are read as one log, so
      // there it is written once.
      for (const step of isDeploy(job) ? job.steps.slice(0, 1) : job.steps) {
        await this.writeLog(step.checkRunId, log);
      }
      if (isDeploy(job)) state.deployTail = decoder.decode(log.slice(-DEPLOY_TAIL_BYTES));
      const tail = output.trim().split("\n").slice(-5).join("\n").slice(-600);
      this.failRemaining(state, "errored", tail === "" ? failure : `${failure}\n\n${tail}`);
      state.phase = "finishing";
      return;
    }

    // The checkout is built and verified, so the job has no further use for
    // its repository: the proxy is replaced with one that refuses everything,
    // and the credential and the diff are dropped from storage.
    try {
      await this.deps.container.interceptOutboundHttps(
        GIT_HOST,
        this.deps.egress.allowlist({ hosts: [] }),
      );
    } catch (error) {
      // Fail closed. A step must never start while the job can still reach
      // its repository with the executor's credential attached: the steps of
      // a CI job are unreviewed code, and the steps of a deploy job run
      // beside credentials for somewhere that matters more. Nothing has run
      // yet, so stopping here costs a re-run and nothing else.
      console.error("job: could not close the repository proxy", String(error));
      await this.destroyContainer("repository proxy not closed");
      job.repository.authorization = "";
      this.failRemaining(
        state,
        "errored",
        "Not run: the job's access to its repository could not be closed after the checkout, so no step was started. This is a fault in the executor, not in the change; run it again.",
      );
      state.phase = "finishing";
      return;
    }
    job.repository.authorization = "";
    for (let i = 0; i < state.diffChunks; i++) await this.deps.storage.delete(`diff:${i}`);
    state.diffChunks = 0;

    state.phase = "running";
    await this.startStep(state, 0);
  }

  private async startStep(state: JobState, index: number): Promise<void> {
    const step = state.job.steps[index];
    if (step === undefined) {
      state.phase = "finishing";
      return;
    }
    state.stepIndex = index;
    state.stepStartedAt = this.deps.now();
    state.log = emptyLog(this.deps.now());
    try {
      await this.agent(["start", `s${index}`, String(step.timeoutSeconds), WORKSPACE], {
        stdin: this.textStream(async function* () {
          yield step.run.endsWith("\n") ? step.run : `${step.run}\n`;
        }),
        env: isDeploy(state.job)
          ? deployEnv(state.job)
          : isReview(state.job)
            ? reviewEnv(state.job)
            : STEP_ENV,
      });
    } catch (error) {
      console.error("job: could not start a step", String(error));
      await this.loseContainer(state);
      return;
    }
    this.enqueue(state, index, "running");
  }

  private async pollStep(state: JobState): Promise<void> {
    const index = state.stepIndex;
    const step = state.job.steps[index];
    if (step === undefined) {
      state.phase = "finishing";
      return;
    }
    const now = this.deps.now();
    const startedAt = state.stepStartedAt ?? now;
    const result = await this.poll(state, `s${index}`, state.log.offset);
    if (result === null) return;
    if (result.state === "missing") {
      await this.loseContainer(state);
      return;
    }
    await this.keepOutput(state, result);

    if (result.state === "exited" && result.exit) {
      const { exitCode, signal, timedOut, durationMs } = result.exit;
      const passed = exitCode === 0 && !timedOut;
      const summary = passed
        ? `Passed in ${duration(durationMs)}.`
        : timedOut
          ? `Timed out: the step was stopped after its limit of ${minutes(step.timeoutSeconds)}.`
          : exitCode === null
            ? `Failed: the step was killed by ${signal ?? "a signal"} after ${duration(durationMs)}.`
            : `Failed with exit code ${exitCode} after ${duration(durationMs)}.`;
      this.keepTail(state, await this.flushLog(state, summary, result.size ?? state.log.offset));
      this.enqueue(state, index, passed ? "passed" : "failed", summary);
      if (isDeploy(state.job) && !passed) {
        // A pipeline stops where it breaks: running `deploy` after `migrate`
        // failed, or `smoke` after `deploy` did, is how a bad release gets
        // further than it should. The steps after this one are reported as
        // not run.
        state.phase = "finishing";
        return;
      }
      // In a CI job later steps run whatever this one did: each is its own
      // check, and a failing lint is no reason to withhold the test results.
      if (index + 1 < state.job.steps.length) await this.startStep(state, index + 1);
      else {
        if (isDeploy(state.job)) await this.readDeployOutputs(state);
        if (isReview(state.job) && passed) await this.readReviewOutput(state);
        state.phase = "finishing";
      }
      return;
    }

    if (now > startedAt + step.timeoutSeconds * 1000 + STEP_STOP_GRACE_MS) {
      // The supervisor inside should have stopped the step by now. It did
      // not — it runs beside the code it supervises and can be killed by it —
      // so the limit is enforced the only way that cannot be dodged.
      const summary = `Timed out: the step did not stop at its limit of ${minutes(step.timeoutSeconds)}, so the job's container was destroyed.`;
      this.keepTail(state, await this.flushLog(state, summary, result.size ?? state.log.offset));
      await this.destroyContainer("step timeout");
      this.enqueue(state, index, "failed", summary);
      this.failRemaining(
        state,
        "errored",
        `Not run: the job's container was destroyed when step '${step.name}' did not stop at its time limit.`,
      );
      state.phase = "finishing";
      return;
    }

    if (state.log.dirty && now - state.log.flushedAt >= LOG_FLUSH_INTERVAL_MS) {
      await this.flushLog(state, undefined, result.size ?? state.log.offset);
    }
  }

  private async exceedWallClock(state: JobState): Promise<void> {
    const limit = minutes(state.job.timeoutSeconds);
    const running = state.results.indexOf("running");
    if (running >= 0) {
      const summary = `The job exceeded its time limit of ${limit} while this step was running, and was stopped. The step's result is unknown.`;
      this.keepTail(state, await this.flushLog(state, summary, state.log.offset));
      this.enqueue(state, running, "errored", summary);
    }
    // Destroyed from out here, by the Durable Object's clock: nothing the
    // code in the container does can extend the job.
    await this.destroyContainer("job timeout");
    this.failRemaining(state, "errored", `Not run: the job exceeded its time limit of ${limit}.`);
    state.phase = "finishing";
  }

  // ------------------------------------------------------------------- logs

  private async keepOutput(state: JobState, result: PollResult): Promise<void> {
    const { log } = state;
    const bytes = result.chunk ? fromBase64(result.chunk) : new Uint8Array(0);
    if (bytes.length === 0) return;
    log.offset += bytes.length;
    const room = this.deps.logMaxBytes - log.stored;
    if (room <= 0) {
      log.truncated = true;
      return;
    }
    const kept = bytes.length > room ? bytes.slice(0, room) : bytes;
    if (kept.length < bytes.length) log.truncated = true;
    await this.deps.storage.put(`log:${log.chunks++}`, kept);
    log.stored += kept.length;
    log.dirty = true;
  }

  /**
   * Write the current step's log to the bucket. With a `footer` this is the
   * final write: a truncated log gets the end of the output appended, since
   * the end is where a failure says what went wrong.
   */
  private async flushLog(
    state: JobState,
    footer: string | undefined,
    size: number,
  ): Promise<Uint8Array> {
    const step = state.job.steps[state.stepIndex];
    if (step === undefined) return new Uint8Array(0);
    const { log } = state;
    const parts: Uint8Array[] = [];
    for (let i = 0; i < log.chunks; i++) {
      const chunk = await this.deps.storage.get<Uint8Array>(`log:${i}`);
      if (chunk !== undefined) parts.push(chunk);
    }
    if (footer !== undefined) {
      if (log.truncated || size > log.stored) {
        const from = Math.max(log.stored, size - LOG_TAIL_BYTES);
        let tail: Uint8Array = new Uint8Array(0);
        try {
          const result = await this.agent<PollResult>([
            "poll",
            `s${state.stepIndex}`,
            String(from),
            String(LOG_TAIL_BYTES),
          ]);
          if (result.chunk) tail = fromBase64(result.chunk);
        } catch {
          // The container may already be gone; the head of the log stands.
        }
        parts.push(
          encoder.encode(
            `\n[stratum] log truncated: the step wrote ${size} bytes; the first ${log.stored} and the last ${tail.length} are kept\n`,
          ),
          tail,
        );
      }
      parts.push(encoder.encode(`\n[stratum] ${footer}\n`));
      for (let i = 0; i < log.chunks; i++) await this.deps.storage.delete(`log:${i}`);
    }
    const body = concat(parts);
    await this.writeLog(step.checkRunId, body);
    log.dirty = false;
    log.flushedAt = this.deps.now();
    return body;
  }

  /** Deploy and review jobs: remember the end of a finished step's log for the report. */
  private keepTail(state: JobState, log: Uint8Array): void {
    if (!reportsOnce(state.job)) return;
    state.deployTail = decoder.decode(log.slice(-DEPLOY_TAIL_BYTES));
  }

  /**
   * Read what the steps left in the output files: the version that was
   * deployed, and its URL. Both are written by code in the container, so both
   * are checked as data before they are reported — a version is a short label,
   * a URL is an https URL — and an unusable one is dropped, not passed on.
   * Neither is required: a pipeline that records no version still deploys.
   */
  private async readDeployOutputs(state: JobState): Promise<void> {
    const read = async (path: string, max: number): Promise<string | undefined> => {
      try {
        const result = await this.agent<{ exists: boolean; content?: string }>([
          "read",
          path,
          String(max),
        ]);
        if (!result.exists || typeof result.content !== "string") return undefined;
        return decoder.decode(fromBase64(result.content)).trim();
      } catch (error) {
        console.error("job: could not read a deploy output", String(error));
        return undefined;
      }
    };
    const version = await read(DEPLOY_VERSION_FILE, 256);
    if (version !== undefined && DEPLOY_VERSION.test(version)) state.deployVersion = version;
    const url = await read(DEPLOY_URL_FILE, MAX_DEPLOY_URL_LENGTH);
    if (url !== undefined && url.length <= MAX_DEPLOY_URL_LENGTH) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "https:" && parsed.username === "" && parsed.password === "") {
          state.deployUrl = parsed.toString();
        }
      } catch {
        // Not a URL: nothing is recorded.
      }
    }
  }

  /** Review jobs: read the reviewer's answer, as data (see {@link parseReviewAnswer}). */
  private async readReviewOutput(state: JobState): Promise<void> {
    try {
      const result = await this.agent<{ exists: boolean; content?: string }>([
        "read",
        REVIEW_OUTPUT_FILE,
        String(MAX_REVIEW_OUTPUT_BYTES),
      ]);
      if (!result.exists || typeof result.content !== "string") return;
      const findings = parseReviewAnswer(decoder.decode(fromBase64(result.content)));
      if (findings !== null) state.reviewFindings = findings;
    } catch (error) {
      console.error("job: could not read the review's answer", String(error));
    }
  }

  private async writeLog(checkRunId: string, body: Uint8Array): Promise<void> {
    try {
      await this.deps.putLog(checkRunId, body);
    } catch (error) {
      // A lost log must not lose the result it describes.
      console.error("job: could not store a log", String(error));
    }
  }

  // ----------------------------------------------------------------- finish

  /**
   * Destroy the container, deliver what is left to report, give the slot back
   * and forget the job — including the credential it was sent.
   */
  private async finish(state: JobState): Promise<number | null> {
    await this.destroyContainer("job finished");
    if (this.deps.container.running) {
      // The slot stands for a live container, not for a job believed to be
      // over (ADR 012). Giving it back now would let another job start beside
      // this one, and a run of failed teardowns would carry the executor past
      // its cap. So the slot is kept and the destroy retried until the
      // container is gone. The coordinator's own clock is the only thing that
      // can take the slot back sooner, when the job's time plus grace runs out.
      await this.save(state);
      return RETRY_INTERVAL_MS;
    }
    const pastDeadline = this.deps.now() > state.job.deadline;
    if (state.outbox.length > 0 && state.sendFailures < MAX_SEND_FAILURES && !pastDeadline) {
      // Stratum is unreachable. The results are kept and retried; past the
      // checks' own deadline Stratum has already written them off.
      await this.save(state);
      return RETRY_INTERVAL_MS;
    }
    try {
      await this.deps.release();
    } catch (error) {
      console.error("job: could not release its slot", String(error));
      if (++state.finishAttempts < MAX_FINISH_ATTEMPTS) {
        await this.save(state);
        return RETRY_INTERVAL_MS;
      }
      // The coordinator reclaims the slot on its own clock.
    }
    await this.deps.storage.deleteAll();
    return null;
  }
}
