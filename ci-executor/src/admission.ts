/**
 * Admission control: how many jobs run at once, and how many may wait.
 *
 * This is the executor's only capacity limit. Cloudflare's `durable_object`
 * scheduling policy has no `max_instances`, so without this a burst of changes
 * is a burst of containers on the operator's bill. One Durable Object holds
 * this state for the whole executor; the class itself is pure — time comes in
 * as an argument and nothing here does I/O — so the rules can be tested as
 * rules.
 *
 * A slot is released two ways: the job says it has ended, or the time the job
 * was allowed runs out. The second does not depend on the job: a job object
 * that died, hung or never reported back still gives its slot up, so a lost
 * release cannot shrink the executor's capacity for good.
 *
 * Deploy jobs (#416) go through the same cap and hold a slot on the same
 * terms. They are not given a reserved slot: with the default cap of 2 a
 * reservation would halve CI's capacity all day for an event that happens a
 * few times a day. They are given PRIORITY instead. A waiting deploy job
 * takes the next slot that frees ahead of every waiting CI job, and waits in
 * its own short queue, so a queue full of CI jobs can neither refuse a deploy
 * nor stand in front of a rollback. The longest a deploy waits is the time
 * left on the shortest running job. Priority cannot starve CI in practice:
 * deploys are serialized per environment by Stratum and started only by a
 * merge or a person, so there are never many waiting.
 *
 * A CI job also carries its project (SI-118). Each project may run at most
 * `maxConcurrentPerProject` CI jobs at once and keep at most
 * `maxQueuedPerProject` waiting, so one project's burst can neither take every
 * slot nor fill the queue. A freed slot goes to the waiting CI job whose
 * project runs the fewest jobs, oldest first among equals, which shares the
 * slots out across projects in turn. A waiting job whose project is at its
 * share does not hold up another project's job behind it. Neither limit can
 * raise the executor-wide ones. Deploy jobs are not counted against a project:
 * Stratum already runs one at a time per environment.
 *
 * A CI job carries a key, its change. A newer job for the same change
 * supersedes the earlier ones: Stratum has already written their check runs
 * off before it sends the new dispatch, so an earlier job that still waits is
 * dropped from the queue, and one that runs is stopped. A running job keeps
 * its slot until its container is gone and it releases, like any other.
 */

/** Slack past a job's own limit before its slot is taken back regardless. */
export const RELEASE_GRACE_MS = 2 * 60_000;

export interface AdmissionLimits {
  maxConcurrent: number;
  maxQueued: number;
  /** Priority (deploy) jobs that may wait. Counted apart from `maxQueued`. */
  maxQueuedPriority?: number;
  /** CI jobs one project may run at once. Unset: only `maxConcurrent` applies. */
  maxConcurrentPerProject?: number;
  /** CI jobs one project may have waiting. Unset: only `maxQueued` applies. */
  maxQueuedPerProject?: number;
}

export interface AdmissionRequest {
  /** The job's wall-clock limit. */
  timeoutMs: number;
  /** Latest instant the job may START and still finish in time to matter. */
  startBy: number;
  /** A deploy job: takes a freed slot ahead of waiting CI jobs. */
  priority?: boolean;
  /** A newer job with the same key supersedes this one (CI jobs: their change). */
  key?: string;
  /** The project a CI job runs for, which its per-project limits count against. */
  project?: string;
}

export interface AdmissionState {
  /** Job id to the instant its slot is reclaimed whatever the job says. */
  running: Record<string, number>;
  /** Waiting jobs, oldest first. */
  queue: Array<{
    jobId: string;
    timeoutMs: number;
    startBy: number;
    priority?: boolean;
    project?: string;
  }>;
  /**
   * Job id to key, for jobs submitted with one. Optional because state saved
   * before keys existed has none; those jobs are never superseded and drain on
   * their own (their next report learns they were replaced, or their time runs
   * out).
   */
  keys?: Record<string, string>;
  /**
   * Job id to project, for CI jobs that run or wait. Optional for the same
   * reason as `keys`: a job saved without one counts against no project.
   */
  projects?: Record<string, string>;
}

type QueueEntry = AdmissionState["queue"][number];

export type AdmissionDecision =
  | { decision: "start" }
  | { decision: "queued"; position: number }
  | { decision: "refused"; reason: string };

export interface SweepResult {
  /** Running jobs whose time ran out: their slots are already free. */
  timedOut: string[];
  /** Queued jobs that can no longer start in time. */
  expired: string[];
  /** Queued jobs that now have a slot. */
  start: string[];
}

/** What a newer job with the same key displaced. */
export interface Superseded {
  /** Jobs that were still waiting: already out of the queue. */
  dropped: string[];
  /** Jobs that hold a slot: they keep it until they stop and release. */
  stopping: string[];
}

export function emptyAdmissionState(): AdmissionState {
  return { running: {}, queue: [] };
}

export class Admission {
  constructor(
    readonly state: AdmissionState,
    private readonly limits: AdmissionLimits,
  ) {}

  private runningCount(): number {
    return Object.keys(this.state.running).length;
  }

  private occupy(jobId: string, timeoutMs: number, now: number): void {
    this.state.running[jobId] = now + timeoutMs + RELEASE_GRACE_MS;
  }

  private remember(jobId: string, key: string | undefined, project: string | undefined): void {
    if (key !== undefined) {
      this.state.keys ??= {};
      this.state.keys[jobId] = key;
    }
    if (project !== undefined) {
      this.state.projects ??= {};
      this.state.projects[jobId] = project;
    }
  }

  /** Forget the keys and projects of jobs that neither run nor wait any more. */
  private prune(): void {
    const waiting = new Set(this.state.queue.map((entry) => entry.jobId));
    for (const map of [this.state.keys, this.state.projects]) {
      if (map === undefined) continue;
      for (const jobId of Object.keys(map)) {
        if (!(jobId in this.state.running) && !waiting.has(jobId)) delete map[jobId];
      }
    }
  }

  /** CI jobs running for `project`. */
  private runningFor(project: string): number {
    const projects = this.state.projects ?? {};
    return Object.keys(this.state.running).filter((jobId) => projects[jobId] === project).length;
  }

  /** Whether `project` may start one more CI job. A job with no project always may. */
  private underShare(project: string | undefined): boolean {
    const limit = this.limits.maxConcurrentPerProject;
    return project === undefined || limit === undefined || this.runningFor(project) < limit;
  }

  /**
   * The waiting job that gets the next free slot, as an index into `waiting`,
   * or -1 when none may start. Deploy jobs first, oldest first. Then the CI
   * job whose project runs the fewest jobs, oldest first among equals,
   * skipping projects already at their share.
   */
  private pickNext(waiting: readonly QueueEntry[]): number {
    const deploy = waiting.findIndex((entry) => entry.priority === true);
    if (deploy >= 0) return deploy;
    let best = -1;
    let bestRunning = Number.POSITIVE_INFINITY;
    waiting.forEach((entry, index) => {
      if (!this.underShare(entry.project)) return;
      const running = entry.project === undefined ? 0 : this.runningFor(entry.project);
      if (running < bestRunning) {
        best = index;
        bestRunning = running;
      }
    });
    return best;
  }

  /**
   * Supersede every job submitted with this key. Waiting ones leave the queue
   * now, so their places count for the job that replaces them; running ones
   * are returned to be stopped and keep their slots until they release. Each
   * is superseded once: its key is forgotten here.
   */
  supersede(key: string): Superseded {
    const result: Superseded = { dropped: [], stopping: [] };
    const keys = this.state.keys;
    if (keys === undefined) return result;
    for (const [jobId, jobKey] of Object.entries(keys)) {
      if (jobKey !== key) continue;
      delete keys[jobId];
      if (jobId in this.state.running) result.stopping.push(jobId);
      else result.dropped.push(jobId);
    }
    if (result.dropped.length > 0) {
      const dropped = new Set(result.dropped);
      this.state.queue = this.state.queue.filter((entry) => !dropped.has(entry.jobId));
    }
    return result;
  }

  /** Whether this job already runs or waits. */
  holds(jobId: string): boolean {
    return jobId in this.state.running || this.state.queue.some((entry) => entry.jobId === jobId);
  }

  submit(jobId: string, request: AdmissionRequest, now: number): AdmissionDecision {
    if (this.holds(jobId)) {
      return { decision: "refused", reason: "this job was already submitted" };
    }
    if (request.startBy <= now) {
      return {
        decision: "refused",
        reason: "the job could not finish before its checks' deadline",
      };
    }
    const priority = request.priority === true;
    // Deploy jobs are not counted against a project.
    const project = priority ? undefined : request.project;
    // Never jump the queue of one's own kind: a free slot with jobs waiting
    // belongs to them. A deploy job only has other deploy jobs ahead of it. A
    // CI job only has the waiting jobs that could take a slot ahead of it: one
    // whose project is at its share cannot, so it holds up no one.
    const ahead = this.state.queue.filter((entry) =>
      priority
        ? entry.priority === true
        : entry.priority === true || this.underShare(entry.project),
    );
    if (
      ahead.length === 0 &&
      this.runningCount() < this.limits.maxConcurrent &&
      this.underShare(project)
    ) {
      this.occupy(jobId, request.timeoutMs, now);
      this.remember(jobId, request.key, project);
      return { decision: "start" };
    }
    const sameKind = this.state.queue.filter((entry) => (entry.priority === true) === priority);
    const limit = priority ? (this.limits.maxQueuedPriority ?? 0) : this.limits.maxQueued;
    if (sameKind.length >= limit) {
      return {
        decision: "refused",
        reason: `${this.runningCount()} job(s) running and ${sameKind.length}${priority ? " deploy job(s)" : ""} queued, which is this executor's limit`,
      };
    }
    const perProject = this.limits.maxQueuedPerProject;
    if (project !== undefined && perProject !== undefined) {
      const mine = sameKind.filter((entry) => entry.project === project).length;
      if (mine >= perProject) {
        return {
          decision: "refused",
          reason: `this project has ${mine} job(s) queued, which is this executor's limit for one project`,
        };
      }
    }
    const position = priority ? ahead.length + 1 : this.state.queue.length + 1;
    this.state.queue.push({
      jobId,
      timeoutMs: request.timeoutMs,
      startBy: request.startBy,
      ...(priority ? { priority: true } : {}),
      ...(project !== undefined ? { project } : {}),
    });
    this.remember(jobId, request.key, project);
    return { decision: "queued", position };
  }

  /** A job ended (or was dropped while queued). Returns the jobs to start now. */
  release(jobId: string, now: number): SweepResult {
    delete this.state.running[jobId];
    this.state.queue = this.state.queue.filter((entry) => entry.jobId !== jobId);
    return this.sweep(now);
  }

  /** Reclaim overdue slots, drop jobs that waited too long, fill free slots. */
  sweep(now: number): SweepResult {
    const result: SweepResult = { timedOut: [], expired: [], start: [] };
    for (const [jobId, releaseAt] of Object.entries(this.state.running)) {
      if (releaseAt <= now) {
        delete this.state.running[jobId];
        result.timedOut.push(jobId);
      }
    }
    const waiting: AdmissionState["queue"] = [];
    for (const entry of this.state.queue) {
      if (entry.startBy <= now) result.expired.push(entry.jobId);
      else waiting.push(entry);
    }
    while (waiting.length > 0 && this.runningCount() < this.limits.maxConcurrent) {
      const at = this.pickNext(waiting);
      if (at < 0) break;
      const [next] = waiting.splice(at, 1);
      if (next === undefined) break;
      this.occupy(next.jobId, next.timeoutMs, now);
      result.start.push(next.jobId);
    }
    this.state.queue = waiting;
    this.prune();
    return result;
  }

  /** The next instant `sweep` has something to do, or null when idle. */
  nextWake(): number | null {
    const times = [
      ...Object.values(this.state.running),
      ...this.state.queue.map((entry) => entry.startBy),
    ];
    return times.length === 0 ? null : Math.min(...times);
  }
}

/** How long the coordinator waits before telling a promoted job to start again. */
export const START_RETRY_MS = 15_000;

/**
 * The promoted jobs that still have to be told to start: those already
 * waiting to be told, plus the ones just promoted, less any whose slot is gone.
 *
 * A job is promoted in the coordinator's own state before it is told, so a
 * call that fails would otherwise leave it holding a slot and never running
 * until its deadline. A job without a slot must not be told to start at all.
 */
export function pendingStarts(
  waiting: readonly string[],
  promoted: readonly string[],
  running: AdmissionState["running"],
): string[] {
  return [...new Set([...waiting, ...promoted])].filter((jobId) => jobId in running);
}
