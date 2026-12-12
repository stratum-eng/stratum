/**
 * The Durable Objects that own one job and its container.
 *
 * All the decisions are in {@link JobMachine}; these classes are the wiring:
 * the real `ctx.container`, the real storage, the log bucket, the callback to
 * Stratum, and the alarm that drives the machine. One object per job
 * (`idFromName(jobId)`), so a container is never shared between jobs and is
 * destroyed with the job it was started for.
 *
 * There are two classes because there are two profiles (ADR 012, "Deploy
 * credentials are a separate profile"). {@link JobRunner} runs CI jobs: code
 * from a change nobody has reviewed. {@link DeployRunner} runs deploy jobs: a
 * merged commit, for a project and environment the operator configured. Each
 * is its own container application with its own image, and — the part that
 * matters — only `DeployRunner` is ever given the means to register a
 * credentialed intercept. See {@link egressFor}.
 */
import { DurableObject } from "cloudflare:workers";
import { type Env, readConfig } from "./config";
import type { Coordinator } from "./coordinator";
import type { Job } from "./dispatch";
import type {
  AllowlistProps,
  CredentialProxyProps,
  GitProxyProps,
  ReviewGatewayProps,
  ReviewUsage,
} from "./egress";
import { type JobContainer, type JobDeps, JobMachine, type JobStorage } from "./job";
import { logKey } from "./logs";
import { sendDeployReport, sendReport, sendReviewReport } from "./report";

/** The loopback bindings `ctx.exports` holds for this Worker's entrypoints. */
export interface EgressExports {
  GitProxy(options: { props: GitProxyProps }): Fetcher;
  EgressAllowlist(options: { props: AllowlistProps }): Fetcher;
  DeployCredentialProxy(options: { props: CredentialProxyProps }): Fetcher;
  ReviewGatewayProxy(options: { props: ReviewGatewayProps }): Fetcher;
}

export type RunnerProfile = "ci" | "deploy" | "review";

const DEFAULT_LOG_MAX_BYTES = 1024 * 1024;

/**
 * The intercept handlers a job's machine can register, by profile.
 *
 * This function is where "a CI job cannot obtain a deploy credential" is
 * decided structurally rather than by a check: the `ci` branch returns an
 * object with no `credential` factory, so the machine that runs unreviewed
 * code has no way to construct the handler that holds one, whatever its job
 * says.
 */
export function egressFor(profile: RunnerProfile, exports: EgressExports): JobDeps["egress"] {
  const plain: JobDeps["egress"] = {
    git: (props) => exports.GitProxy({ props }),
    allowlist: (props) => exports.EgressAllowlist({ props }),
  };
  // The review profile gets the model route and nothing else: no deploy
  // credential, as a CI job gets none.
  if (profile === "review") {
    return { ...plain, gateway: (props) => exports.ReviewGatewayProxy({ props }) };
  }
  if (profile !== "deploy") return plain;
  return { ...plain, credential: (props) => exports.DeployCredentialProxy({ props }) };
}

/** A review job's running total of model calls, kept beside the job's state. */
export interface MeterState {
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /**
   * Input held for calls still in flight: each call's estimate, from its
   * request's size, until its real usage is recorded. Counted against the
   * budget so parallel calls cannot pass it before any of them reports.
   */
  pendingInputTokens?: number;
  /** Set once a call was refused for the budget: the review stopped at its cap. */
  capped?: string;
  /** Set once the AI Gateway's spend limit refused a call: no further call is made. */
  stopped?: true;
}

/** Where the meter is stored; {@link JobMachine} reads it to report usage. */
export const METER_KEY = "meter";

export function emptyMeter(): MeterState {
  return { requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
}

/** Everything the two runner classes share. Which profile it serves is the subclass's. */
abstract class ProfileRunner extends DurableObject<Env> {
  protected abstract readonly profile: RunnerProfile;

  /** Calls into the machine run one at a time; an alarm must not interleave with an RPC. */
  private queue: Promise<unknown> = Promise.resolve();

  private machine(jobId: string): JobMachine {
    const container = this.ctx.container;
    if (container === undefined) {
      throw new Error("JobRunner has no container: check the `containers` entry in wrangler.toml");
    }
    const config = readConfig(this.env);
    const secret = config.ok ? config.config.secret : "";
    const exports = this.ctx.exports as unknown as EgressExports;
    const coordinator = this.env.COORDINATOR as unknown as DurableObjectNamespace<Coordinator>;
    const deps: JobDeps = {
      jobId,
      container: container as unknown as JobContainer,
      images: container.images,
      storage: this.ctx.storage as unknown as JobStorage,
      now: () => Date.now(),
      egress: egressFor(this.profile, exports),
      send: (job, report) =>
        this.profile === "deploy"
          ? sendDeployReport(secret, job, report)
          : this.profile === "review"
            ? sendReviewReport(secret, job, report)
            : sendReport(secret, job, report),
      putLog: async (checkRunId, body) => {
        await this.env.LOGS.put(logKey(checkRunId), body, {
          httpMetadata: { contentType: "text/plain; charset=utf-8" },
        });
      },
      release: () => coordinator.get(coordinator.idFromName("coordinator")).release(jobId),
      logMaxBytes: config.ok ? config.config.logMaxBytes : DEFAULT_LOG_MAX_BYTES,
    };
    return new JobMachine(deps);
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Run one machine call, then arm the alarm for whatever it asked for. */
  private async drive(call: (machine: JobMachine) => Promise<number | null>): Promise<void> {
    await this.serialized(async () => {
      const jobId = await this.ctx.storage.get<string>("jobId");
      if (jobId === undefined) return;
      const delay = await call(this.machine(jobId));
      if (delay !== null) await this.ctx.storage.setAlarm(Date.now() + delay);
    });
  }

  /**
   * Store a validated dispatch. False when this object already holds a job, or
   * the job is for the other profile: a deploy job never runs in the CI class
   * and a CI job never runs in the class that can attach credentials.
   */
  accept(jobId: string, job: Job): Promise<boolean> {
    return this.serialized(async () => {
      if (job.profile.name !== this.profile) return false;
      const accepted = await this.machine(jobId).accept(job);
      if (accepted) {
        await this.ctx.storage.put("jobId", jobId);
        // A stored job always has an alarm, so one that is never started and
        // never discarded still deletes itself (and its repository token)
        // once its checks' deadline has passed. `begin()` re-arms it sooner.
        await this.ctx.storage.setAlarm(job.deadline + 60_000);
      }
      return accepted;
    });
  }

  discard(): Promise<void> {
    return this.serialized(async () => {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    });
  }

  begin(): Promise<void> {
    return this.drive((machine) => machine.begin());
  }

  expire(): Promise<void> {
    return this.drive((machine) => machine.expire());
  }

  abandon(): Promise<void> {
    return this.drive((machine) => machine.abandon());
  }

  cancel(): Promise<void> {
    return this.drive((machine) => machine.cancel());
  }

  override alarm(): Promise<void> {
    return this.drive((machine) => machine.tick());
  }
}

/** Runs CI jobs: code from a change nobody has reviewed. Holds no credential path. */
export class JobRunner extends ProfileRunner {
  protected readonly profile = "ci" as const;
}

/**
 * Runs deploy jobs: a merged commit, in its own container class, with the
 * operator's credentials attached to specific hosts from outside the
 * container.
 */
export class DeployRunner extends ProfileRunner {
  protected readonly profile = "deploy" as const;
}

/**
 * Runs review jobs (SI-105): an agent reviewer reading an evaluated revision,
 * in its own container class, whose only network is the operator's AI Gateway
 * route. The route's intercept counts every call here, in storage the
 * container cannot reach, so the budget holds whatever the job does.
 *
 * The meter calls do not wait behind the job's own queue: a model call must
 * not stall on a tick, and each touches only the meter's key. They are
 * serialized among themselves, and each call holds its estimated input until
 * its real usage arrives, so calls in parallel cannot pass the budget.
 */
export class ReviewRunner extends ProfileRunner {
  protected readonly profile = "review" as const;

  async meterReserve(
    maxInputTokens: number,
    maxRequests: number,
    estimatedInputTokens = 0,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    // One meter update at a time, whatever the calls' timing: a read and its
    // write never interleave with another call's.
    return this.ctx.blockConcurrencyWhile(async () => {
      if ((await this.ctx.storage.get<string>("jobId")) === undefined) {
        return { ok: false, reason: "this review job is over" };
      }
      const meter = (await this.ctx.storage.get<MeterState>(METER_KEY)) ?? emptyMeter();
      if (meter.stopped === true) {
        return { ok: false as const, reason: meter.capped ?? "this review was stopped" };
      }
      const held = meter.inputTokens + (meter.pendingInputTokens ?? 0);
      let reason: string | undefined;
      if (held + Math.max(0, estimatedInputTokens) > maxInputTokens) {
        reason = `this review has used its budget of ${maxInputTokens} input tokens, so it was stopped`;
      } else if (meter.requests >= maxRequests) {
        reason = `this review has made its limit of ${maxRequests} model calls, so it was stopped`;
      }
      if (reason !== undefined) {
        if (meter.capped === undefined) {
          meter.capped = reason;
          await this.ctx.storage.put(METER_KEY, meter);
        }
        return { ok: false as const, reason };
      }
      meter.requests += 1;
      meter.pendingInputTokens =
        (meter.pendingInputTokens ?? 0) + Math.max(0, estimatedInputTokens);
      await this.ctx.storage.put(METER_KEY, meter);
      return { ok: true as const };
    });
  }

  /**
   * Stop the job's model calls for good (the AI Gateway's spend limit refused
   * one): every later {@link meterReserve} is refused, and the report gives
   * `reason` as why the review gave no answer.
   */
  async meterStop(reason: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      if ((await this.ctx.storage.get<string>("jobId")) === undefined) return;
      const meter = (await this.ctx.storage.get<MeterState>(METER_KEY)) ?? emptyMeter();
      meter.capped = reason;
      meter.stopped = true;
      await this.ctx.storage.put(METER_KEY, meter);
    });
  }

  /** A call's real usage, releasing what {@link meterReserve} held for it. */
  async meterRecord(usage: ReviewUsage, reservedInputTokens = 0): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      if ((await this.ctx.storage.get<string>("jobId")) === undefined) return;
      const meter = (await this.ctx.storage.get<MeterState>(METER_KEY)) ?? emptyMeter();
      meter.pendingInputTokens = Math.max(
        0,
        (meter.pendingInputTokens ?? 0) - Math.max(0, reservedInputTokens),
      );
      meter.inputTokens += usage.inputTokens;
      meter.cachedInputTokens += usage.cachedInputTokens;
      meter.outputTokens += usage.outputTokens;
      await this.ctx.storage.put(METER_KEY, meter);
    });
  }
}
