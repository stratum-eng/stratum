/**
 * SI-33: reviewer jobs, the AI reviews that will run after the fast gates.
 * Nothing creates one yet; these pin the storage the next steps build on, and
 * that the two existing writers that read the table (the stuck-run sweep's
 * query and `beginEvaluationRun`) do what they did before while it is empty.
 */
import { describe, expect, it, vi } from "vitest";
import type { EvalPolicy } from "../src/evaluation/types";
import { beginEvaluationRun, listStuckEvaluations } from "../src/storage/change-evaluation";
import { createChange } from "../src/storage/changes";
import {
  type NewReviewerJob,
  REVIEWER_JOB_SUPERSEDED_REASON,
  createReviewerJob,
  findOpenReviewerJob,
  finishReviewerJob,
  finishReviewerJobStatement,
  getReviewerJob,
  insertReviewerJobStatement,
  listOverdueReviewerJobs,
  markReviewerJobRunning,
  releaseReviewerJob,
  supersedeReviewerJobsStatement,
} from "../src/storage/reviewer-jobs";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  fatal: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
};

const POLICY: EvalPolicy = { evaluators: [{ type: "llm", advisory: true }] };
const EARLY = "2026-12-11T10:00:00.000Z";
const LATER = "2026-12-11T11:00:00.000Z";

async function evaluatingChange(db: D1Database, runId = "erun_1") {
  const created = await createChange(db, logger, {
    project: "p",
    projectId: "prj_1",
    workspace: "ws",
    createdByUserId: "usr_author",
    evaluation: { runId, requestedBy: "usr_author" },
  });
  if (!created.success) throw created.error;
  return created.data;
}

function job(changeId: string, overrides: Partial<NewReviewerJob> = {}): NewReviewerJob {
  return {
    changeId,
    runId: "erun_1",
    reviewer: "llm",
    evaluatedSha: "sha-tip",
    mergeBaseSha: "sha-base",
    mode: "advisory",
    policy: POLICY,
    placeholderEvalRunId: "evl_placeholder",
    actorUserId: "usr_author",
    deadlineAt: LATER,
    now: EARLY,
    ...overrides,
  };
}

function jobCount(raw: ReturnType<typeof makeSqliteD1>["raw"]): number {
  const row = raw.prepare("SELECT COUNT(*) AS n FROM reviewer_jobs").get() as { n: number };
  return Number(row.n);
}

describe("creating a reviewer job", () => {
  it("lands while the change is evaluating on the job's run, and reads back whole", async () => {
    const { db } = makeSqliteD1();
    const change = await evaluatingChange(db);

    const created = await createReviewerJob(db, logger, job(change.id, { gate: '{"runs":[]}' }));
    expect(created.success && created.data.created).toBe(true);
    if (!created.success) return;

    const read = await getReviewerJob(db, logger, created.data.job.id);
    expect(read.success && read.data).toEqual({
      id: created.data.job.id,
      changeId: change.id,
      runId: "erun_1",
      reviewer: "llm",
      evaluatedSha: "sha-tip",
      mergeBaseSha: "sha-base",
      mode: "advisory",
      status: "queued",
      attempts: 0,
      policy: POLICY,
      gate: '{"runs":[]}',
      placeholderEvalRunId: "evl_placeholder",
      actorUserId: "usr_author",
      deadlineAt: LATER,
      createdAt: EARLY,
    });
    expect(read.success && read.data).toEqual(created.data.job);
  });

  it("does not land for a run the change has moved on from, or a change out of evaluating", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await evaluatingChange(db);

    const stale = await createReviewerJob(db, logger, job(change.id, { runId: "erun_old" }));
    expect(stale.success && stale.data.created).toBe(false);

    raw.prepare("UPDATE changes SET status = 'accepted' WHERE id = ?").run(change.id);
    const settled = await createReviewerJob(db, logger, job(change.id));
    expect(settled.success && settled.data.created).toBe(false);

    const missing = await createReviewerJob(db, logger, job("chg_missing"));
    expect(missing.success && missing.data.created).toBe(false);
    expect(jobCount(raw)).toBe(0);
  });

  it("lands in a batch before the UPDATE that moves the change on, and not after it", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await evaluatingChange(db);
    const settle = db
      .prepare("UPDATE changes SET status = 'accepted' WHERE id = ? AND eval_run_id = ?")
      .bind(change.id, "erun_1");

    const before = insertReviewerJobStatement(db, job(change.id));
    await db.batch([before.statement, settle]);
    expect(jobCount(raw)).toBe(1);

    const other = await evaluatingChange(db);
    const settleOther = db
      .prepare("UPDATE changes SET status = 'accepted' WHERE id = ?")
      .bind(other.id);
    const after = insertReviewerJobStatement(db, job(other.id));
    await db.batch([settleOther, after.statement]);
    expect(jobCount(raw)).toBe(1);
  });

  it("makes a second insert for the same change, run and reviewer a no-op", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await evaluatingChange(db);
    const first = await createReviewerJob(db, logger, job(change.id));
    const again = await createReviewerJob(db, logger, job(change.id));
    expect(first.success && first.data.created).toBe(true);
    expect(again.success && again.data.created).toBe(false);
    expect(jobCount(raw)).toBe(1);

    // Another reviewer on the same run is a job of its own.
    const container = await createReviewerJob(
      db,
      logger,
      job(change.id, { reviewer: "container" }),
    );
    expect(container.success && container.data.created).toBe(true);
  });
});

describe("moving a reviewer job", () => {
  async function queued() {
    const made = makeSqliteD1();
    const change = await evaluatingChange(made.db);
    const created = await createReviewerJob(made.db, logger, job(change.id));
    if (!created.success) throw created.error;
    return { ...made, change, id: created.data.job.id };
  }

  it("counts each start and keeps the first start time", async () => {
    const { db, id } = await queued();
    const first = await markReviewerJobRunning(db, logger, { id, now: EARLY });
    const second = await markReviewerJobRunning(db, logger, { id, now: LATER });
    expect(first.success && first.data.applied).toBe(true);
    expect(second.success && second.data.applied).toBe(true);
    const read = await getReviewerJob(db, logger, id);
    expect(read.success && read.data).toMatchObject({
      status: "running",
      attempts: 2,
      startedAt: EARLY,
    });
  });

  it("with a lease, refuses a second start while the first is fresh, and lets a stale one go", async () => {
    const { db, id } = await queued();
    const leaseMs = 30 * 60_000;
    const first = await markReviewerJobRunning(db, logger, { id, now: EARLY, leaseMs });
    const fresh = await markReviewerJobRunning(db, logger, {
      id,
      now: "2026-12-11T10:10:00.000Z",
      leaseMs,
    });
    expect(first.success && first.data.applied).toBe(true);
    expect(fresh.success && fresh.data.applied).toBe(false);

    const stale = await markReviewerJobRunning(db, logger, { id, now: LATER, leaseMs });
    expect(stale.success && stale.data.applied).toBe(true);
    const read = await getReviewerJob(db, logger, id);
    expect(read.success && read.data).toMatchObject({ attempts: 2, startedAt: LATER });
  });

  it("releases only the start it was given, back to queued", async () => {
    const { db, id } = await queued();
    await markReviewerJobRunning(db, logger, { id, now: EARLY, leaseMs: 60_000 });
    await releaseReviewerJob(db, logger, { id, startedAt: LATER });
    let read = await getReviewerJob(db, logger, id);
    expect(read.success && read.data?.status).toBe("running");

    await releaseReviewerJob(db, logger, { id, startedAt: EARLY });
    read = await getReviewerJob(db, logger, id);
    expect(read.success && read.data?.status).toBe("queued");
  });

  it("with a claim's start, finishes the job only under that claim", async () => {
    const { db, id } = await queued();
    const leaseMs = 60_000;
    await markReviewerJobRunning(db, logger, { id, now: EARLY, leaseMs });
    // The first claim overran its lease and another delivery took the job.
    await markReviewerJobRunning(db, logger, { id, now: LATER, leaseMs });

    const late = await finishReviewerJobStatement(db, {
      id,
      status: "done",
      now: LATER,
      startedAt: EARLY,
    }).run();
    expect(late.meta?.changes ?? 0).toBe(0);
    let read = await getReviewerJob(db, logger, id);
    expect(read.success && read.data?.status).toBe("running");

    const current = await finishReviewerJobStatement(db, {
      id,
      status: "done",
      now: LATER,
      startedAt: LATER,
    }).run();
    expect(current.meta?.changes ?? 0).toBe(1);
    read = await getReviewerJob(db, logger, id);
    expect(read.success && read.data?.status).toBe("done");
  });

  it("finishes an open job once, and refuses to move it again", async () => {
    const { db, id } = await queued();
    await markReviewerJobRunning(db, logger, { id });
    const done = await finishReviewerJob(db, logger, { id, status: "done", now: LATER });
    expect(done.success && done.data.applied).toBe(true);

    const failLate = await finishReviewerJob(db, logger, {
      id,
      status: "failed",
      reason: "late",
    });
    const restart = await markReviewerJobRunning(db, logger, { id });
    expect(failLate.success && failLate.data.applied).toBe(false);
    expect(restart.success && restart.data.applied).toBe(false);

    const read = await getReviewerJob(db, logger, id);
    expect(read.success && read.data).toMatchObject({
      status: "done",
      attempts: 1,
      finishedAt: LATER,
    });
    expect(read.success && read.data?.reason).toBeUndefined();
  });

  it("records why a job failed, straight from queued", async () => {
    const { db, id } = await queued();
    const failed = await finishReviewerJob(db, logger, {
      id,
      status: "failed",
      reason: "No verdict before the deadline.",
    });
    expect(failed.success && failed.data.applied).toBe(true);
    const read = await getReviewerJob(db, logger, id);
    expect(read.success && read.data).toMatchObject({
      status: "failed",
      reason: "No verdict before the deadline.",
    });
  });

  it("refuses to start or finish a superseded job", async () => {
    const { db, raw, id } = await queued();
    raw.prepare("UPDATE reviewer_jobs SET status = 'superseded' WHERE id = ?").run(id);
    const start = await markReviewerJobRunning(db, logger, { id });
    const finish = await finishReviewerJob(db, logger, { id, status: "done" });
    expect(start.success && start.data.applied).toBe(false);
    expect(finish.success && finish.data.applied).toBe(false);
  });

  it("reads a missing job as none, and a malformed one as an error", async () => {
    const { db, raw, id } = await queued();
    const missing = await getReviewerJob(db, logger, "rvj_missing");
    expect(missing.success && missing.data).toBeNull();

    raw.prepare("UPDATE reviewer_jobs SET reviewer = 'mystery' WHERE id = ?").run(id);
    const malformed = await getReviewerJob(db, logger, id);
    expect(malformed.success).toBe(false);
  });
});

describe("finding open reviewer jobs", () => {
  it("finds the open job for a change's run, and none once it has finished", async () => {
    const { db } = makeSqliteD1();
    const change = await evaluatingChange(db);
    const none = await findOpenReviewerJob(db, logger, { changeId: change.id, runId: "erun_1" });
    expect(none.success && none.data).toBeNull();

    const created = await createReviewerJob(db, logger, job(change.id));
    if (!created.success) throw created.error;
    const found = await findOpenReviewerJob(db, logger, { changeId: change.id, runId: "erun_1" });
    expect(found.success && found.data?.id).toBe(created.data.job.id);
    const other = await findOpenReviewerJob(db, logger, {
      changeId: change.id,
      runId: "erun_1",
      reviewer: "container",
    });
    expect(other.success && other.data).toBeNull();
    const otherRun = await findOpenReviewerJob(db, logger, {
      changeId: change.id,
      runId: "erun_2",
    });
    expect(otherRun.success && otherRun.data).toBeNull();

    await finishReviewerJob(db, logger, { id: created.data.job.id, status: "done" });
    const after = await findOpenReviewerJob(db, logger, { changeId: change.id, runId: "erun_1" });
    expect(after.success && after.data).toBeNull();
  });

  it("lists open jobs past their deadline, oldest deadline first", async () => {
    const { db, raw } = makeSqliteD1();
    const a = await evaluatingChange(db, "erun_a");
    const b = await evaluatingChange(db, "erun_b");
    const c = await evaluatingChange(db, "erun_c");
    const d = await evaluatingChange(db, "erun_d");
    const make = async (changeId: string, runId: string, deadlineAt: string) => {
      const created = await createReviewerJob(db, logger, job(changeId, { runId, deadlineAt }));
      if (!created.success) throw created.error;
      return created.data.job.id;
    };
    const late = await make(a.id, "erun_a", "2026-12-11T10:30:00.000Z");
    const later = await make(b.id, "erun_b", "2026-12-11T10:10:00.000Z");
    await make(c.id, "erun_c", "2026-12-11T12:00:00.000Z");
    const finished = await make(d.id, "erun_d", "2026-12-11T10:00:00.000Z");
    await finishReviewerJob(db, logger, { id: finished, status: "failed" });
    raw
      .prepare(
        "INSERT INTO reviewer_jobs (id, change_id, run_id, reviewer, evaluated_sha, merge_base_sha, mode, status, policy, deadline_at, created_at) VALUES ('rvj_bad', 'chg_x', 'erun_x', 'mystery', 's', 'b', 'advisory', 'queued', '{}', '2026-12-11T09:00:00.000Z', ?)",
      )
      .run(EARLY);

    const overdue = await listOverdueReviewerJobs(db, logger, { now: LATER, limit: 10 });
    expect(overdue.success && overdue.data.map((j) => j.id)).toEqual([later, late]);
    const limited = await listOverdueReviewerJobs(db, logger, { now: LATER, limit: 1 });
    // The malformed row sorts first and is left out, so the limit can return fewer.
    expect(limited.success && limited.data).toEqual([]);
  });
});

describe("superseding reviewer jobs", () => {
  it("supersedes the change's open jobs from other runs while the change is on the new run", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await evaluatingChange(db);
    const created = await createReviewerJob(db, logger, job(change.id));
    if (!created.success) throw created.error;

    // The change still names the job's run: nothing to supersede.
    await supersedeReviewerJobsStatement(db, {
      changeId: change.id,
      currentRunId: "erun_2",
    }).run();
    const untouched = await getReviewerJob(db, logger, created.data.job.id);
    expect(untouched.success && untouched.data?.status).toBe("queued");

    raw.prepare("UPDATE changes SET eval_run_id = 'erun_2' WHERE id = ?").run(change.id);
    await supersedeReviewerJobsStatement(db, {
      changeId: change.id,
      currentRunId: "erun_2",
      now: LATER,
    }).run();
    const read = await getReviewerJob(db, logger, created.data.job.id);
    expect(read.success && read.data).toMatchObject({
      status: "superseded",
      finishedAt: LATER,
      reason: REVIEWER_JOB_SUPERSEDED_REASON,
    });
  });
});

describe("beginEvaluationRun and reviewer jobs", () => {
  it("supersedes an open job of the run it replaces, in the same write", async () => {
    const { db } = makeSqliteD1();
    const change = await evaluatingChange(db);
    const created = await createReviewerJob(db, logger, job(change.id));
    if (!created.success) throw created.error;

    const begun = await beginEvaluationRun(db, logger, {
      changeId: change.id,
      runId: "erun_2",
      now: LATER,
    });
    expect(begun.success && begun.data.started).toBe(true);
    const read = await getReviewerJob(db, logger, created.data.job.id);
    expect(read.success && read.data).toMatchObject({ status: "superseded", finishedAt: LATER });
  });

  it("leaves finished jobs, and every job of a terminal change, alone", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await evaluatingChange(db);
    const created = await createReviewerJob(db, logger, job(change.id));
    if (!created.success) throw created.error;
    raw.prepare("UPDATE changes SET status = 'merged' WHERE id = ?").run(change.id);

    const begun = await beginEvaluationRun(db, logger, { changeId: change.id, runId: "erun_2" });
    expect(begun.success && begun.data.started).toBe(false);
    const open = await getReviewerJob(db, logger, created.data.job.id);
    expect(open.success && open.data?.status).toBe("queued");

    raw.prepare("UPDATE changes SET status = 'evaluating' WHERE id = ?").run(change.id);
    await finishReviewerJob(db, logger, { id: created.data.job.id, status: "done" });
    await beginEvaluationRun(db, logger, { changeId: change.id, runId: "erun_3" });
    const done = await getReviewerJob(db, logger, created.data.job.id);
    expect(done.success && done.data?.status).toBe("done");
  });

  it("still starts a run when the change has no jobs at all", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await evaluatingChange(db);
    raw.prepare("UPDATE changes SET status = 'needs_changes' WHERE id = ?").run(change.id);
    const begun = await beginEvaluationRun(db, logger, { changeId: change.id, runId: "erun_2" });
    expect(begun.success && begun.data.started).toBe(true);
    const row = raw
      .prepare("SELECT status, eval_run_id FROM changes WHERE id = ?")
      .get(change.id) as { status: string; eval_run_id: string };
    expect(row).toEqual({ status: "evaluating", eval_run_id: "erun_2" });
    expect(jobCount(raw)).toBe(0);
  });
});

describe("listStuckEvaluations and reviewer jobs", () => {
  async function stuckChange(
    db: D1Database,
    raw: ReturnType<typeof makeSqliteD1>["raw"],
    runId: string,
  ) {
    const change = await evaluatingChange(db, runId);
    raw
      .prepare("UPDATE changes SET eval_requested_at = ? WHERE id = ?")
      .run("2026-12-11T09:00:00.000Z", change.id);
    return change;
  }

  it("skips a run waiting on an open reviewer job, and still returns one without", async () => {
    const { db, raw } = makeSqliteD1();
    const waiting = await stuckChange(db, raw, "erun_w");
    const plain = await stuckChange(db, raw, "erun_p");
    const created = await createReviewerJob(db, logger, job(waiting.id, { runId: "erun_w" }));
    if (!created.success) throw created.error;

    const stuck = await listStuckEvaluations(db, logger, { cutoff: EARLY, limit: 10 });
    expect(stuck.success && stuck.data.map((s) => s.changeId)).toEqual([plain.id]);
  });

  it("returns the run again once its job has finished, or when the job is another run's", async () => {
    const { db, raw } = makeSqliteD1();
    const waiting = await stuckChange(db, raw, "erun_w");
    const created = await createReviewerJob(db, logger, job(waiting.id, { runId: "erun_w" }));
    if (!created.success) throw created.error;

    await finishReviewerJob(db, logger, { id: created.data.job.id, status: "failed" });
    const afterFinish = await listStuckEvaluations(db, logger, { cutoff: EARLY, limit: 10 });
    expect(afterFinish.success && afterFinish.data.map((s) => s.changeId)).toEqual([waiting.id]);

    // An open job left by an older run does not hold up the current one.
    raw.prepare("UPDATE reviewer_jobs SET status = 'running', run_id = 'erun_old'").run();
    const otherRun = await listStuckEvaluations(db, logger, { cutoff: EARLY, limit: 10 });
    expect(otherRun.success && otherRun.data.map((s) => s.changeId)).toEqual([waiting.id]);
  });
});
