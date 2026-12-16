/**
 * The main Worker's side of the first-party CI executor (#415, ADR 012).
 *
 * The executor is a separate Worker (`ci-executor/`). It runs untrusted code,
 * so it is deployed apart from everything this Worker can reach: it has no
 * D1, no session store, no Artifacts binding. What it gets is what this file
 * sends it, once per job, in a signed request:
 *
 * - the same dispatch a project's own runner receives (`checks.requested`),
 * - the steps of the BASE branch's `.stratum/ci.yaml`, and
 * - one read-only, one-hour token for the project's repository.
 *
 * The token is why this is not just another `checks` entry. The executor
 * needs to fetch the base commit; a project runner brings its own access. The
 * token is for the executor Worker — it is attached to git requests OUTSIDE
 * the container, and the code a job runs never holds it.
 *
 * One secret, `CI_EXECUTOR_SECRET`, signs both directions and the log fetch.
 * It is the instance's, not a project's: a first-party check run is verified
 * against it and only it, so a project's own runner key cannot report one.
 */
import type { CiConfig, CiInstanceType } from "../evaluation/ci-config";
import { hmacSha256Hex } from "../evaluation/signing-secret";
import { type FlagEnv, flags, projectFlagScope } from "../flags";
import type { CiMinutesUsage, CiPriceTable } from "../storage/checks";
import { extractTokenSecret } from "../storage/git-ops";
import type { Env } from "../types";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import type { CheckDispatchPayload } from "./check-runs";

/**
 * What a first-party check run stores in `secret_ref`. A label, not a lookup:
 * project signing secrets must start with `WEBHOOK_`, so this name can never
 * be one, and the callback resolves the key from the environment by the row's
 * `ci_config_digest`, not by this string.
 */
export const CI_EXECUTOR_SECRET_REF = "CI_EXECUTOR_SECRET";

/** Same header and construction as every check dispatch and callback. */
const SIGNATURE_HEADER = "X-Stratum-Signature";
const TIMESTAMP_HEADER = "X-Stratum-Timestamp";

/** Shortest executor secret accepted. `openssl rand -hex 32` is 64 characters. */
export const MIN_CI_EXECUTOR_SECRET_LENGTH = 32;

/** How long the executor has to acknowledge a job or answer for a log. */
const EXECUTOR_REQUEST_TIMEOUT_MS = 10_000;

/**
 * How long a job may wait for a free slot on the executor before it is given
 * up. Part of the check deadline: a queued job's checks stay `queued`, and
 * this bounds how long they can.
 */
export const CI_QUEUE_ALLOWANCE_MS = 15 * 60_000;

/** Slack on top of the job's own limit for the last report to arrive. */
const CI_REPORT_ALLOWANCE_MS = 2 * 60_000;

/** What `ciCheckDeadline` adds to a job's own time limit. */
export const CI_DEADLINE_ALLOWANCE_MS = CI_QUEUE_ALLOWANCE_MS + CI_REPORT_ALLOWANCE_MS;

/** A repository token's lifetime when it does not say (`freshRepoToken` mints for an hour). */
const DEFAULT_TOKEN_LIFETIME_MS = 60 * 60_000;

/** Used as the request URL when the executor is reached over a service binding only. */
const BINDING_ONLY_ORIGIN = "https://ci-executor.internal";

/**
 * Where the change a job tests came from: the project's own contributors, or a
 * pull request a stranger opened on its mirror (#420).
 */
export type CiJobOrigin = "project" | "external";

/**
 * May a job with this origin run under this profile?
 *
 * ADR 012: a change from outside the project's trust boundary runs under the
 * CI profile, with the registry allowlist and nothing else. Only `ci` exists
 * today, so this is true of every job that can be built — which is exactly why
 * it is written down as a rule and not left as a coincidence. When the deploy
 * and publish profiles arrive (#416, #422), whatever chooses a profile must
 * ask this first; the executor asks the same question of every dispatch it
 * receives.
 */
export function profileAllowedForOrigin(profile: string, origin: CiJobOrigin): boolean {
  return origin !== "external" || profile === "ci";
}

/** The job a first-party dispatch adds to the public payload. */
export interface CiJobSpec {
  /**
   * Which kind of job this is. Deploy jobs (#416) are another profile, with
   * their own dispatch ({@link DeployJobDispatch}); publish jobs (#422) will
   * be a third. A different image, allowlist and set of injected credentials
   * — which is why this is a field at all.
   */
  profile: "ci";
  /**
   * Sent so the executor can refuse, by itself, any profile but `ci` for an
   * external change — see {@link profileAllowedForOrigin}.
   */
  origin: CiJobOrigin;
  steps: Array<{ name: string; run: string; timeoutSeconds: number }>;
  /** Wall-clock limit for the whole job. */
  timeoutSeconds: number;
  instance?: CiInstanceType;
  /** Hostnames the base `ci.yaml` adds to the executor's default allowlist. */
  allowHosts: string[];
  repository: {
    /** Git smart-HTTP URL of the project's repository. */
    url: string;
    /** HTTP Basic credentials for it: read-only, short-lived. */
    username: string;
    password: string;
    /** ISO 8601 instant after which the credentials stop working. */
    expiresAt: string;
  };
  /** Check name to the URL its log is served from, on this Worker. */
  logUrls: Record<string, string>;
}

/** The body POSTed to `<executor>/jobs`: the public dispatch plus the job. */
export interface CiJobDispatch extends CheckDispatchPayload {
  headTreeSha: string;
  job: CiJobSpec;
}

export type CiExecutorConfig =
  | {
      status: "configured";
      /** Base URL, no trailing slash. */
      url: string;
      secret: string;
      /** Sends a request to the executor: the service binding when bound. */
      send: (request: Request) => Promise<Response>;
    }
  | { status: "unconfigured"; reason: string };

/** Is this a loopback host, the one place the executor may be reached without https? */
function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Resolve how to reach the executor, or why this instance cannot.
 *
 * The reason is safe to store on a check run and show: it names settings,
 * never their values.
 */
export function ciExecutorConfig(
  env: Pick<Env, "CI_EXECUTOR_URL" | "CI_EXECUTOR_SECRET" | "CI_EXECUTOR">,
): CiExecutorConfig {
  const secret = env.CI_EXECUTOR_SECRET?.trim() ?? "";
  const rawUrl = env.CI_EXECUTOR_URL?.trim() ?? "";
  const binding = env.CI_EXECUTOR;

  if (rawUrl === "" && binding === undefined) {
    return {
      status: "unconfigured",
      reason:
        "this instance has no CI executor; the operator must set CI_EXECUTOR_URL and CI_EXECUTOR_SECRET",
    };
  }
  if (secret.length < MIN_CI_EXECUTOR_SECRET_LENGTH) {
    return {
      status: "unconfigured",
      reason: `CI_EXECUTOR_SECRET is ${secret === "" ? "not set" : `shorter than ${MIN_CI_EXECUTOR_SECRET_LENGTH} characters`}; the operator must set it on both this Worker and the executor`,
    };
  }

  let url = BINDING_ONLY_ORIGIN;
  if (rawUrl !== "") {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { status: "unconfigured", reason: "CI_EXECUTOR_URL is not a valid URL" };
    }
    // The dispatch carries a repository token, so it only travels over TLS —
    // except to a local executor under `wrangler dev`.
    const allowed =
      parsed.protocol === "https:" || (parsed.protocol === "http:" && isLocalHost(parsed.hostname));
    if (!allowed || parsed.username !== "" || parsed.password !== "") {
      return {
        status: "unconfigured",
        reason: "CI_EXECUTOR_URL must be an https URL without credentials",
      };
    }
    url = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  }

  return {
    status: "configured",
    url,
    secret,
    send: binding !== undefined ? (request) => binding.fetch(request) : (request) => fetch(request),
  };
}

/**
 * Why `project` may not run jobs on this instance's executor, or `null` when it
 * may. `CI_EXECUTOR_PROJECTS` lists the projects that may, by `namespace/slug`
 * (a leading `@` optional, case-insensitive) or by id; unset or empty allows
 * every project. ADR 012 requires per-project limits before the executor
 * serves anyone but the instance's own projects; a hosted instance with open
 * signups lists its own projects here unless it sets the minutes and spend
 * caps (SI-118).
 *
 * The reason is safe to show on a check run: it names the setting, not its
 * value or any other project.
 */
export function ciExecutorProjectRefusal(
  env: Pick<Env, "CI_EXECUTOR_PROJECTS">,
  project: { id: string; namespace?: string; slug?: string },
): string | null {
  const entries = projectList(env.CI_EXECUTOR_PROJECTS);
  if (entries.size === 0) return null;
  if (listsProject(entries, project)) return null;
  return "first-party CI is not enabled for this project on this instance; the operator lists the projects that may use it in CI_EXECUTOR_PROJECTS";
}

/** The first instant of `now`'s calendar month, and of the next one, in UTC. */
export function ciMinutesMonth(now: Date): { start: Date; reset: Date } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1)),
    reset: new Date(Date.UTC(year, month + 1, 1)),
  };
}

/**
 * The monthly first-party CI minutes `project` may use (SI-118), or `null`
 * when it has no limit: `CI_EXECUTOR_MONTHLY_MINUTES` is unset or empty, or
 * the project is listed in `CI_EXECUTOR_MINUTES_EXEMPT_PROJECTS` (same format
 * as `CI_EXECUTOR_PROJECTS`). A value that is not a whole number from 1 up
 * refuses every unexempt project rather than meaning "no limit".
 *
 * CI check jobs only. Deploy pipelines are not counted or refused: an
 * operator lists each project and environment the executor may deploy in its
 * own `DEPLOY_TARGETS`, and a cap that blocked a rollback would do harm.
 */
export function ciMinutesLimit(
  env: Pick<Env, "CI_EXECUTOR_MONTHLY_MINUTES" | "CI_EXECUTOR_MINUTES_EXEMPT_PROJECTS">,
  project: { id: string; namespace?: string; slug?: string },
): { limit: number } | { invalid: true } | null {
  const raw = (env.CI_EXECUTOR_MONTHLY_MINUTES ?? "").trim();
  if (raw === "") return null;
  if (listsProject(projectList(env.CI_EXECUTOR_MINUTES_EXEMPT_PROJECTS), project)) return null;
  const limit = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit) || limit < 1) return { invalid: true };
  return { limit };
}

/**
 * Why `project` may not start another first-party CI job this month, or
 * `null` when it may. Minutes its unfinished jobs hold count as used, and jobs
 * are admitted one at a time (SI-206), so jobs sent close together cannot all
 * slip under the limit; the most a project can go over is the length of the
 * last job let through. Safe to show on a check
 * run: it names the project's own use, its limit and when the limit resets,
 * nothing about other projects.
 */
export function ciMinutesRefusal(
  limit: ReturnType<typeof ciMinutesLimit>,
  usage: { used: number; reserved: number },
  now: Date,
): string | null {
  if (limit === null) return null;
  if ("invalid" in limit) {
    return "CI_EXECUTOR_MONTHLY_MINUTES is not a whole number from 1 up; the operator must fix it before first-party CI runs";
  }
  if (usage.used + usage.reserved < limit.limit) return null;
  const reset = ciMinutesMonth(now).reset.toISOString().slice(0, 10);
  const held =
    usage.reserved >= 1
      ? `, and its queued or running jobs may use up to ${Math.round(usage.reserved)} more`
      : "";
  return `this project has used ${Math.round(usage.used)} of its ${limit.limit} first-party CI minutes this month${held}; the limit resets on ${reset} (UTC)`;
}

/**
 * The most one minute of a first-party CI job can cost on each container
 * size, in US dollars (SI-118 part 3). From Cloudflare's Containers list
 * prices (developers.cloudflare.com/containers/platform/pricing, read
 * Dec 14, 2026): memory $0.0000025 per GiB-second and disk $0.00000007 per
 * GB-second, billed as provisioned, and CPU $0.00002 per vCPU-second, billed
 * on use and counted here at the size's full vCPUs, so the cap errs high.
 * The Workers Paid plan's included usage is not subtracted.
 */
export const CI_INSTANCE_USD_PER_MINUTE: Record<CiInstanceType, number> = {
  lite: ciMinutePrice({ vcpu: 1 / 16, memoryGib: 0.25, diskGb: 2 }),
  "standard-1": ciMinutePrice({ vcpu: 0.5, memoryGib: 4, diskGb: 8 }),
  "standard-2": ciMinutePrice({ vcpu: 1, memoryGib: 6, diskGb: 12 }),
  "standard-3": ciMinutePrice({ vcpu: 2, memoryGib: 8, diskGb: 16 }),
  "standard-4": ciMinutePrice({ vcpu: 4, memoryGib: 12, diskGb: 20 }),
};

function ciMinutePrice(size: { vcpu: number; memoryGib: number; diskGb: number }): number {
  return 60 * (size.memoryGib * 0.0000025 + size.vcpu * 0.00002 + size.diskGb * 0.00000007);
}

/**
 * The executor's default container size as this Worker prices it: the size a
 * job that asks for none runs on. `CI_EXECUTOR_DEFAULT_INSTANCE` mirrors the
 * executor's own `CI_DEFAULT_INSTANCE` (default `standard-1`); an unknown
 * value prices at the largest size, so a typo cannot lower the count.
 */
export function ciDefaultInstance(env: Pick<Env, "CI_EXECUTOR_DEFAULT_INSTANCE">): CiInstanceType {
  const raw = (env.CI_EXECUTOR_DEFAULT_INSTANCE ?? "").trim();
  if (raw === "") return "standard-1";
  return isCiInstanceType(raw) ? raw : "standard-4";
}

/**
 * The price table the instance's spend cap counts with (SI-118 part 3), for
 * a count made in the database: {@link CI_INSTANCE_USD_PER_MINUTE}, a run
 * that recorded no size at the default size, and a size the table does not
 * know at the largest, as {@link ciSpendUsd} prices them.
 */
export function ciPriceTable(env: Pick<Env, "CI_EXECUTOR_DEFAULT_INSTANCE">): CiPriceTable {
  return {
    defaultInstance: ciDefaultInstance(env),
    usdPerMinute: CI_INSTANCE_USD_PER_MINUTE,
    unknownUsdPerMinute: CI_INSTANCE_USD_PER_MINUTE["standard-4"],
  };
}

/** Whether `name` is a size the price table knows (own keys only, not `toString`). */
function isCiInstanceType(name: string): name is CiInstanceType {
  return Object.hasOwn(CI_INSTANCE_USD_PER_MINUTE, name);
}

/**
 * What first-party CI minutes cost, at {@link CI_INSTANCE_USD_PER_MINUTE}.
 * A size the table does not know (a row written by a later version) is
 * priced at the largest.
 */
export function ciSpendUsd(minutes: { instance: string; used: number; reserved: number }[]): {
  used: number;
  reserved: number;
} {
  let used = 0;
  let reserved = 0;
  for (const row of minutes) {
    const price =
      CI_INSTANCE_USD_PER_MINUTE[isCiInstanceType(row.instance) ? row.instance : "standard-4"];
    used += row.used * price;
    reserved += row.reserved * price;
  }
  return { used, reserved };
}

/**
 * The instance's monthly first-party CI spend cap in US dollars (SI-118
 * part 3), or `null` when `CI_EXECUTOR_MONTHLY_USD` is unset or empty. It
 * covers every project, exempt ones included: it is the operator's ceiling
 * on the whole executor bill. A value that is not a positive number refuses
 * every job rather than meaning "no limit". CI check jobs only, as with
 * {@link ciMinutesLimit}: deploys are not counted or refused.
 */
export function ciSpendLimit(
  env: Pick<Env, "CI_EXECUTOR_MONTHLY_USD">,
): { usd: number } | { invalid: true } | null {
  const raw = (env.CI_EXECUTOR_MONTHLY_USD ?? "").trim();
  if (raw === "") return null;
  const usd = Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(usd) || usd <= 0) return { invalid: true };
  return { usd };
}

/** How {@link ciSpendRefusal} begins when the cap is reached. */
export const CI_SPEND_REFUSAL_LEAD =
  "this instance's first-party CI has reached its monthly spend limit";

/**
 * Why no first-party CI job may start on this instance this month, or `null`
 * when one may. Like {@link ciMinutesRefusal}, held minutes count. The text
 * is shown on another project's check runs, so it names no amounts: only
 * that the instance's limit is reached and when it resets.
 */
export function ciSpendRefusal(
  limit: ReturnType<typeof ciSpendLimit>,
  spend: { used: number; reserved: number },
  now: Date,
): string | null {
  if (limit === null) return null;
  if ("invalid" in limit) {
    return "CI_EXECUTOR_MONTHLY_USD is not a positive number; the operator must fix it before first-party CI runs";
  }
  if (spend.used + spend.reserved < limit.usd) return null;
  const reset = ciMinutesMonth(now).reset.toISOString().slice(0, 10);
  return `${CI_SPEND_REFUSAL_LEAD}; it resets on ${reset} (UTC)`;
}

/**
 * A project's first-party CI minutes this month as its settings page shows
 * them (SI-118). `limit` is `null` when no limit applies to the project;
 * `reset` is the first day of next month, as `YYYY-MM-DD` (UTC). `invalid`
 * is a limit setting that refuses every job until the operator fixes it;
 * `unavailable` is a failed read, which must not look like zero minutes.
 */
export type CiMinutesView =
  | { state: "counted"; used: number; reserved: number; limit: number | null; reset: string }
  | { state: "invalid" }
  | { state: "unavailable" };

/**
 * `project`'s first-party CI minutes this month for its settings page, or
 * `null` when first-party CI does not run for it on this instance (no
 * executor, or the project is not in `CI_EXECUTOR_PROJECTS`). `readUsage`
 * reads the project's minutes since the given instant; it is not called when
 * the limit setting is invalid, since every job is refused then anyway.
 */
export async function ciMinutesView(
  env: Pick<
    Env,
    | "CI_EXECUTOR_URL"
    | "CI_EXECUTOR_SECRET"
    | "CI_EXECUTOR"
    | "CI_EXECUTOR_PROJECTS"
    | "CI_EXECUTOR_MONTHLY_MINUTES"
    | "CI_EXECUTOR_MINUTES_EXEMPT_PROJECTS"
  >,
  project: { id: string; namespace?: string; slug?: string },
  now: Date,
  readUsage: (since: Date) => Promise<Result<CiMinutesUsage, Error>>,
): Promise<CiMinutesView | null> {
  if (ciExecutorConfig(env).status !== "configured") return null;
  if (ciExecutorProjectRefusal(env, project) !== null) return null;
  const limit = ciMinutesLimit(env, project);
  if (limit !== null && "invalid" in limit) return { state: "invalid" };
  const month = ciMinutesMonth(now);
  const usage = await readUsage(month.start);
  if (!usage.success) return { state: "unavailable" };
  return {
    state: "counted",
    used: usage.data.used,
    reserved: usage.data.reserved,
    limit: limit === null ? null : limit.limit,
    reset: month.reset.toISOString().slice(0, 10),
  };
}

/**
 * Whether the operator has switched first-party CI checks off for `project`
 * with `CI_CHECKS_PAUSED_PROJECTS` (same format as `CI_EXECUTOR_PROJECTS`).
 *
 * Unlike a project outside `CI_EXECUTOR_PROJECTS`, whose checks are `errored`
 * so its owner learns why nothing ran, a paused project's `.stratum/ci.yaml`
 * creates no check runs at all: no job, no status on its pull requests, nothing
 * left pending. It is for an operator whose own project already runs the same
 * steps elsewhere and does not want to pay for them twice. Deploy pipelines
 * are not affected. Stratum's own merge gate still treats the steps as
 * required, so a paused project merges where its CI does run (on GitHub, for a
 * mirrored project), never past steps nobody ran.
 */
export async function ciChecksPaused(
  env: FlagEnv,
  project: { id: string; namespace?: string; slug?: string },
): Promise<boolean> {
  // A runtime flag since SI-264, falling back to `CI_CHECKS_PAUSED_PROJECTS`.
  const list = await flags.getString(env, "ci-checks-paused-projects", projectFlagScope(project));
  return listsProject(projectList(list), project);
}

/** A comma- or space-separated list of projects, lowercased, `@` stripped. */
function projectList(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(/[\s,]+/)
      .map((entry) => stripAt(entry.trim().toLowerCase()))
      .filter((entry) => entry !== ""),
  );
}

function listsProject(
  entries: Set<string>,
  project: { id: string; namespace?: string; slug?: string },
): boolean {
  if (entries.has(project.id.toLowerCase())) return true;
  if (project.namespace && project.slug) {
    return entries.has(stripAt(`${project.namespace}/${project.slug}`.toLowerCase()));
  }
  return false;
}

function stripAt(reference: string): string {
  return reference.startsWith("@") ? reference.slice(1) : reference;
}

/** When a repository token stops working, from its `?expires=<unix seconds>` suffix. */
export function repositoryTokenExpiry(token: string, now: Date): string {
  const raw = /\?expires=(\d{1,12})$/.exec(token)?.[1];
  const seconds = raw === undefined ? Number.NaN : Number(raw);
  if (Number.isSafeInteger(seconds) && seconds * 1000 > now.getTime()) {
    return new Date(seconds * 1000).toISOString();
  }
  return new Date(now.getTime() + DEFAULT_TOKEN_LIFETIME_MS).toISOString();
}

/**
 * When the checks of a CI job dispatched at `now` are given up on: the job's
 * own limit, plus the longest it may wait for a slot, plus room for the last
 * report.
 */
export function ciCheckDeadline(config: CiConfig, now: Date): string {
  return new Date(
    now.getTime() + config.timeoutSeconds * 1000 + CI_DEADLINE_ALLOWANCE_MS,
  ).toISOString();
}

/** A job's repository credentials: read-only, short-lived, as `makeAuth` in git-ops sends them. */
export function repositorySpec(
  repositoryUrl: string,
  repositoryToken: string,
  now: Date,
): CiJobSpec["repository"] {
  return {
    url: repositoryUrl,
    // Artifacts ignores the username.
    username: "x",
    password: extractTokenSecret(repositoryToken),
    expiresAt: repositoryTokenExpiry(repositoryToken, now),
  };
}

/** Build the job half of a first-party dispatch from the base branch's config. */
export function buildCiJobSpec(args: {
  config: CiConfig;
  repositoryUrl: string;
  repositoryToken: string;
  logUrls: Record<string, string>;
  now: Date;
  /** Defaults to `project`. Pass `external` for a change from a mirror's pull request. */
  origin?: CiJobOrigin;
}): CiJobSpec {
  const { config } = args;
  return {
    profile: "ci",
    origin: args.origin ?? "project",
    // `required` stays here: whether a step gates a merge is this Worker's
    // business, and the executor runs every step the same way.
    steps: config.steps.map((step) => ({
      name: step.name,
      run: step.run,
      timeoutSeconds: step.timeoutSeconds,
    })),
    timeoutSeconds: config.timeoutSeconds,
    ...(config.instance !== undefined ? { instance: config.instance } : {}),
    allowHosts: [...config.allowHosts],
    repository: repositorySpec(args.repositoryUrl, args.repositoryToken, args.now),
    logUrls: args.logUrls,
  };
}

/**
 * Send one request to the executor, giving up after the request timeout.
 *
 * @returns The response, or whether the call timed out or never connected
 */
async function sendWithTimeout(
  config: Extract<CiExecutorConfig, { status: "configured" }>,
  request: Request,
): Promise<{ response: Response } | { failure: "timeout" | "unreachable"; detail: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXECUTOR_REQUEST_TIMEOUT_MS);
  try {
    const response = await config.send(new Request(request, { signal: controller.signal }));
    return { response };
  } catch (error) {
    return {
      failure: controller.signal.aborted ? "timeout" : "unreachable",
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Submit one job. Returns `null` when the executor accepted it (running or
 * queued), or why it did not — a reason safe to store and show.
 */
export async function submitCiJob(
  config: Extract<CiExecutorConfig, { status: "configured" }>,
  logger: Logger,
  dispatch: CiJobDispatch,
): Promise<string | null> {
  return postExecutorJob(config, logger, dispatch, dispatch.changeId);
}

/** One step of a deploy job: a pipeline step, as the executor runs it. */
export interface DeployJobStep {
  name: string;
  run: string;
  timeoutSeconds: number;
}

/**
 * The body of a deploy dispatch (#416): "deploy this merged commit to this
 * environment", and the steps the merged commit's pipeline declares for it.
 *
 * What is NOT here is the point: no credential for the deploy target. The
 * executor decides which of its own secrets the job's requests leave with,
 * from `projectId` and `environment`, and a pair it has no target for is
 * refused. The only credential in this body is the same short-lived,
 * read-only repository token a CI job gets.
 */
export interface DeployJobDispatch {
  event: "deploy.requested";
  deploymentId: string;
  project: string;
  projectId: string;
  environment: string;
  commitSha: string;
  /** The executor reports to `<callbackUrl>/<deploymentId>`. */
  callbackUrl: string;
  /** ISO 8601 instant after which Stratum gives the deployment up. */
  deadline: string;
  /** Present for a rollback; `version` is the recorded version to put back. */
  rollback?: { version?: string };
  job: {
    profile: "deploy";
    steps: DeployJobStep[];
    timeoutSeconds: number;
    instance?: CiInstanceType;
    allowHosts: string[];
    repository: CiJobSpec["repository"];
    /** The deployment's page on this Worker, which is where its log is read. */
    logUrl: string;
  };
}

/**
 * How long Stratum waits for the executor's report on a deploy job dispatched
 * now: the job's own limit, the longest it may wait for a slot, and room for
 * the report. Also the lease on the deployment row.
 */
export function deployJobAllowanceMs(timeoutSeconds: number): number {
  return timeoutSeconds * 1000 + CI_QUEUE_ALLOWANCE_MS + CI_REPORT_ALLOWANCE_MS;
}

/**
 * Submit one deploy job. Returns `null` when the executor accepted it (running
 * or queued), or why it did not — a reason safe to store and show.
 */
export async function submitDeployJob(
  config: Extract<CiExecutorConfig, { status: "configured" }>,
  logger: Logger,
  dispatch: DeployJobDispatch,
): Promise<string | null> {
  return postExecutorJob(config, logger, dispatch, dispatch.deploymentId);
}

/**
 * The body of a review dispatch (SI-105): "review this evaluated revision
 * with this model, within this budget". Like a CI job it carries the diff and
 * the tree to rebuild, and a read-only repository token for the base commit.
 * What it does NOT carry is a host, a command or a model credential: the
 * executor's review profile runs its own reviewer, reaches only its own AI
 * Gateway route, and attaches its own token outside the container.
 */
export interface ReviewJobDispatch {
  event: "review.requested";
  reviewId: string;
  /** This hand-off's id; the executor's report must carry it back. */
  attemptId: string;
  changeId: string;
  project: string;
  projectId: string;
  baseSha: string;
  headSha: string;
  headTreeSha: string;
  diff: string;
  /** The executor reports to `<callbackUrl>/<reviewId>`. */
  callbackUrl: string;
  /** ISO 8601 instant after which Stratum gives the review up. */
  deadline: string;
  job: {
    profile: "review";
    /** Only the project's own changes are reviewed: never `external`. */
    origin: "project";
    timeoutSeconds: number;
    allowHosts: [];
    repository: CiJobSpec["repository"];
    /** The change's page, which is where a reader goes from the review. */
    logUrl: string;
    model: string;
    effort: "low" | "medium" | "high";
    brief: string;
    context: string;
    notes: boolean;
    maxInputTokens: number;
    maxRequests: number;
  };
}

/** How long Stratum waits for a review job dispatched now: its limit, a slot's wait, the report. */
export function reviewJobAllowanceMs(timeoutSeconds: number): number {
  return timeoutSeconds * 1000 + CI_QUEUE_ALLOWANCE_MS + CI_REPORT_ALLOWANCE_MS;
}

/** Why the executor did not take a job, and whether trying again could help. */
export interface ExecutorSubmitFailure {
  reason: string;
  /**
   * No answer, a timeout, a 429 or a 5xx: the executor may be busy, down, or
   * may even have taken the job. Only a definite 4xx refusal is final.
   */
  retryable: boolean;
  /**
   * The executor may have taken the job though no acceptance came back (a
   * timeout or a 5xx). A caller must not send it again straight away.
   */
  uncertain?: true;
}

/**
 * Submit one review job. Returns `null` when the executor accepted it
 * (running or queued), or why it did not (a reason safe to store and show)
 * and whether that is worth retrying.
 */
export async function submitReviewJob(
  config: Extract<CiExecutorConfig, { status: "configured" }>,
  logger: Logger,
  dispatch: ReviewJobDispatch,
): Promise<ExecutorSubmitFailure | null> {
  return postExecutorJobDetailed(config, logger, dispatch, dispatch.reviewId);
}

/**
 * Sign a dispatch and POST it to `<executor>/jobs`. `ref` only labels the log
 * line: the change, deployment or review the job is for.
 */
async function postExecutorJob(
  config: Extract<CiExecutorConfig, { status: "configured" }>,
  logger: Logger,
  dispatch: { event: string },
  ref: string,
): Promise<string | null> {
  const failure = await postExecutorJobDetailed(config, logger, dispatch, ref);
  return failure === null ? null : failure.reason;
}

async function postExecutorJobDetailed(
  config: Extract<CiExecutorConfig, { status: "configured" }>,
  logger: Logger,
  dispatch: { event: string },
  ref: string,
): Promise<ExecutorSubmitFailure | null> {
  const body = JSON.stringify(dispatch);
  const signature = await hmacSha256Hex(config.secret, body);
  const sent = await sendWithTimeout(
    config,
    new Request(`${config.url}/jobs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Stratum-Event": dispatch.event,
        [SIGNATURE_HEADER]: `sha256=${signature}`,
      },
      body,
      // The body holds a repository token: it goes to the configured executor
      // and nowhere a redirect points.
      redirect: "manual",
    }),
  );
  if ("failure" in sent) {
    logger.warn("Executor job submission failed", {
      event: dispatch.event,
      ref,
      error: sent.detail,
    });
    // Only a connection that was never made is certain not to have delivered
    // the job. A timeout, or a connection lost once the request may have gone
    // out (a reset, a dropped stream), leaves the executor possibly holding it.
    const uncertain = sent.failure === "timeout" || !connectionNeverMade(sent.detail);
    return {
      reason:
        sent.failure === "timeout"
          ? `the CI executor did not answer within ${EXECUTOR_REQUEST_TIMEOUT_MS}ms`
          : "the CI executor could not be reached",
      retryable: true,
      ...(uncertain ? { uncertain: true as const } : {}),
    };
  }
  const { response } = sent;
  if (response.ok) return null;

  // The executor's refusals carry a short machine-written reason. It is the
  // operator's own Worker, but the text is still bounded before it is stored.
  let detail = "";
  try {
    const parsed: unknown = await response.json();
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const message = (parsed as { error: unknown }).error;
      if (typeof message === "string") detail = message.slice(0, 300);
    }
  } catch {
    detail = "";
  }
  if (response.status === 429) {
    return {
      reason:
        dispatch.event === "deploy.requested"
          ? `the CI executor is at capacity${detail ? ` (${detail})` : ""}; retry the deployment once running jobs have finished`
          : `the CI executor is at capacity${detail ? ` (${detail})` : ""}; re-run the check once running jobs have finished`,
      retryable: true,
    };
  }
  return {
    reason: `the CI executor answered HTTP ${response.status}${detail ? ` (${detail})` : ""}`,
    retryable: response.status >= 500,
    ...(response.status >= 500 ? { uncertain: true as const } : {}),
  };
}

/**
 * Whether a failed send's error says the connection was never made (refused,
 * or the host did not resolve), so the request cannot have reached the
 * executor. Anything else that failed is treated as possibly delivered.
 */
export function connectionNeverMade(detail: string): boolean {
  return /ECONNREFUSED|connection refused|ENOTFOUND|EAI_AGAIN|getaddrinfo|could not resolve|DNS lookup|no such host/i.test(
    detail,
  );
}

/** What the executor signs a log request over. The path binds it to one check run. */
export function ciLogSigningInput(checkRunId: string, timestamp: string): string {
  return `GET\n/logs/${checkRunId}\n${timestamp}`;
}

export type CiLogResult =
  | { status: "ok"; body: ReadableStream<Uint8Array> | null }
  /** The executor has no log for this run (yet, or any more). */
  | { status: "missing" }
  | { status: "unavailable"; reason: string };

/**
 * Fetch one check run's log from the executor.
 *
 * The executor serves logs to nobody but this Worker: the request is signed,
 * and a signature is good for a few minutes and one check run. Whether the
 * person asking may read the log is decided by the caller, before this.
 */
export async function fetchCiLog(
  config: Extract<CiExecutorConfig, { status: "configured" }>,
  logger: Logger,
  checkRunId: string,
  now: Date = new Date(),
): Promise<CiLogResult> {
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const signature = await hmacSha256Hex(config.secret, ciLogSigningInput(checkRunId, timestamp));
  const sent = await sendWithTimeout(
    config,
    new Request(`${config.url}/logs/${encodeURIComponent(checkRunId)}`, {
      method: "GET",
      headers: { [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: `sha256=${signature}` },
      redirect: "manual",
    }),
  );
  if ("failure" in sent) {
    logger.warn("CI log fetch failed", { checkRunId, error: sent.detail });
    return { status: "unavailable", reason: "the CI executor could not be reached" };
  }
  if (sent.response.status === 404) return { status: "missing" };
  if (!sent.response.ok) {
    logger.warn("CI log fetch refused", { checkRunId, status: sent.response.status });
    return {
      status: "unavailable",
      reason: `the CI executor answered HTTP ${sent.response.status}`,
    };
  }
  return { status: "ok", body: sent.response.body };
}
