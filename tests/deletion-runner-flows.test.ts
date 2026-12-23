/**
 * SI-431: the deletion runner against a real SQLite schema. A job that fails
 * part-way and is retried resumes without deleting or auditing twice; an
 * account that signed in again before its job ran is still erased; an
 * account's org passes to a successor; an account already gone completes; and
 * every lease, audit and storage failure leaves the job where the sweep or an
 * operator can finish it.
 */
import { describe, expect, it, vi } from "vitest";
import {
  redriveDeletionJob,
  runDeletionJob,
  sweepDeletionJobs,
} from "../src/queue/deletion-runner";
import { recordAudit } from "../src/storage/audit";
import { captureDeletionTarget, type DeletionTarget } from "../src/storage/deletion";
import { createDeletionJob, getDeletionJob } from "../src/storage/deletion-jobs";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { setProject, setWorkspace } from "../src/storage/state";
import { markUserDeleting } from "../src/storage/users";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeArtifactsStub, makeKvStub } from "./helpers/deletion-stubs";
import { makeThrowingD1 } from "./helpers/failing-d1";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

const LONG_AGO = "2026-01-01T00:00:00.000Z";
const PROJECT_ID = "proj_api";
const REPO = "alice__api";
/** The workspace's repository, deleted before the project's own. */
const FORK = "fix-bug";

/**
 * Wraps a D1 so `hook` sees every statement's SQL as it is prepared: it may
 * throw (the statement fails) or change the database first (a racing driver).
 */
function intercept(db: D1Database, hook: (sql: string) => void): D1Database {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "prepare") return Reflect.get(target, prop, receiver);
      return (sql: string) => {
        hook(sql);
        return target.prepare(sql);
      };
    },
  });
}

function seedUser(raw: Raw, id: string): void {
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run(id, `${id}@example.com`, id.replace(/_/g, "-"), `hash_${id}`);
}

function audits(raw: Raw, action: string, subject?: string): number {
  const row = (
    subject === undefined
      ? raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action)
      : raw
          .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND subject = ?")
          .get(action, subject)
  ) as { n: number };
  return row.n;
}

function count(raw: Raw, sql: string, ...binds: string[]): number {
  return (raw.prepare(sql).get(...binds) as { n: number }).n;
}

function project(overrides: Partial<ProjectEntry> = {}): ProjectEntry {
  return {
    id: PROJECT_ID,
    name: "api",
    slug: "api",
    namespace: "@alice",
    ownerId: "usr_alice",
    ownerType: "user",
    remote: `https://acct.artifacts.cloudflare.net/git/@alice/${REPO}.git`,
    createdAt: LONG_AGO,
    ...overrides,
  };
}

/** A project with a change, a check on it, an issue and an event, plus a bystander's rows. */
async function seedProject(raw: Raw, kv: KVNamespace): Promise<void> {
  await setProject(kv, project(), logger);
  await setWorkspace(
    kv,
    PROJECT_ID,
    {
      name: "fix-bug",
      remote: "https://acct.artifacts.cloudflare.net/git/@alice/fix-bug.git",
      parent: PROJECT_ID,
      branchName: "fix-bug",
      createdAt: LONG_AGO,
    },
    logger,
  );
  raw.exec("PRAGMA foreign_keys = OFF");
  const change = raw.prepare(
    "INSERT INTO changes (id, project, workspace, project_id) VALUES (?, ?, 'ws', ?)",
  );
  change.run("chg_mine", "api", PROJECT_ID);
  change.run("chg_other", "web", "proj_web");
  const check = raw.prepare(
    `INSERT INTO checks (id, change_id, project_id, revision, name, attempt, status, secret_ref,
       created_at, updated_at, deadline_at)
     VALUES (?, ?, ?, 'abc', 'ci', 1, 'queued', 'ref', ?, ?, ?)`,
  );
  check.run("chk_mine", "chg_mine", PROJECT_ID, LONG_AGO, LONG_AGO, LONG_AGO);
  check.run("chk_other", "chg_other", "proj_web", LONG_AGO, LONG_AGO, LONG_AGO);
  raw
    .prepare(
      `INSERT INTO issues (id, project, number, title, author_type, author_id, created_at, updated_at, project_id)
       VALUES ('iss_mine', 'api', 1, 't', 'user', 'usr_alice', ?, ?, ?)`,
    )
    .run(LONG_AGO, LONG_AGO, PROJECT_ID);
  raw
    .prepare(
      "INSERT INTO events (id, type, project, project_id, created_at) VALUES ('evt_mine', 'push', 'api', ?, ?)",
    )
    .run(PROJECT_ID, LONG_AGO);
}

function projectRows(raw: Raw): number {
  return (
    count(raw, "SELECT COUNT(*) AS n FROM changes WHERE project_id = ?", PROJECT_ID) +
    count(raw, "SELECT COUNT(*) AS n FROM checks WHERE project_id = ?", PROJECT_ID) +
    count(raw, "SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", PROJECT_ID) +
    count(raw, "SELECT COUNT(*) AS n FROM events WHERE project_id = ?", PROJECT_ID)
  );
}

function bystanderRows(raw: Raw): number {
  return (
    count(raw, "SELECT COUNT(*) AS n FROM changes WHERE id = 'chg_other'") +
    count(raw, "SELECT COUNT(*) AS n FROM checks WHERE id = 'chk_other'")
  );
}

function makeEnv(db: D1Database, kv: KVNamespace, artifacts: Env["ARTIFACTS"]): Env {
  return { DB: db, STATE: kv, ARTIFACTS: artifacts } as Env;
}

async function projectJob(env: Env): Promise<{ jobId: string; target: DeletionTarget }> {
  const captured = await captureDeletionTarget(env, project(), logger);
  if (!captured.success) throw captured.error;
  const created = await createDeletionJob(env.DB, logger, {
    kind: "project",
    target: captured.data,
    targetId: PROJECT_ID,
  });
  if (!created.success) throw created.error;
  return { jobId: created.data.job.id, target: captured.data };
}

async function accountJob(db: D1Database, userId: string): Promise<string> {
  const created = await createDeletionJob(db, logger, {
    kind: "account",
    target: { userId },
    targetId: userId,
  });
  if (!created.success) throw created.error;
  return created.data.job.id;
}

async function job(db: D1Database, jobId: string) {
  const fetched = await getDeletionJob(db, logger, jobId);
  if (!fetched.success || !fetched.data) throw new Error("job missing");
  return fetched.data;
}

/** Ages a job's heartbeat and lease, as a driver that died long ago leaves them. */
function abandon(raw: Raw, jobId: string): void {
  raw
    .prepare("UPDATE deletion_jobs SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ?")
    .run(LONG_AGO, LONG_AGO, jobId);
}

describe("a project job that fails part-way and is retried", () => {
  it("finishes on the retry, deleting the repository once and auditing the start once", async () => {
    const { db, raw } = makeSqliteD1();
    const kv = makeKvStub(50);
    let artifactsDown = true;
    const artifacts = makeArtifactsStub(() => {
      if (artifactsDown) throw new Error("Artifacts unavailable");
    });
    await seedProject(raw, kv.kv);
    const env = makeEnv(db, kv.kv, artifacts.artifacts);
    const { jobId } = await projectJob(env);

    const first = await runDeletionJob(env, jobId, logger);
    expect(first.success).toBe(true);
    const afterFirst = await job(db, jobId);
    expect(afterFirst.state).toBe("incomplete");
    expect(afterFirst.residuals).toEqual([`artifacts:${FORK}`, `artifacts:${REPO}`]);
    expect(afterFirst.attempts).toBe(1);
    // Everything but the repository went on the first drive.
    expect(projectRows(raw)).toBe(0);
    expect([...kv.store.keys()].filter((key) => key.includes(PROJECT_ID))).toEqual([]);
    expect(artifacts.deleted).toEqual([]);

    artifactsDown = false;
    await sweepDeletionJobs(env, logger);

    const done = await job(db, jobId);
    expect(done.state).toBe("completed");
    expect(done.residuals).toEqual([]);
    // A completed drive does not spend an attempt.
    expect(done.attempts).toBe(1);
    expect(artifacts.deleted).toEqual([FORK, REPO]);
    expect(projectRows(raw)).toBe(0);
    expect(bystanderRows(raw)).toBe(2);
    expect(audits(raw, "deletion.started", jobId)).toBe(1);
    expect(audits(raw, "deletion.incomplete", jobId)).toBe(1);
    expect(audits(raw, "deletion.completed", jobId)).toBe(1);

    // Neither another sweep nor a direct drive touches a finished job again.
    await sweepDeletionJobs(env, logger);
    expect(await runDeletionJob(env, jobId, logger)).toEqual({ success: true, data: undefined });
    expect(artifacts.deleted).toEqual([FORK, REPO]);
    expect(audits(raw, "deletion.completed", jobId)).toBe(1);
    expect(audits(raw, "deletion.started", jobId)).toBe(1);
  });

  it("resumes a cascade that stopped on a database error after deleting some rows", async () => {
    const { db, raw } = makeSqliteD1();
    const kv = makeKvStub(50);
    const artifacts = makeArtifactsStub();
    await seedProject(raw, kv.kv);
    let failChanges = true;
    const flaky = intercept(db, (sql) => {
      if (failChanges && sql.startsWith("DELETE FROM changes")) throw new Error("D1 overloaded");
    });
    const env = makeEnv(flaky, kv.kv, artifacts.artifacts);
    const { jobId } = await projectJob(env);

    await runDeletionJob(env, jobId, logger);
    const halfway = await job(db, jobId);
    expect(halfway.state).toBe("incomplete");
    expect(halfway.residuals).toContain("cascade:error:INTERNAL_ERROR");
    // The verifier names what is left for the retry.
    expect(halfway.residuals).toContain("d1:changes:1-rows");
    // The checks went before the changes' delete failed; the changes and the
    // KV entry (deleted last) are still there for the retry to find.
    expect(count(raw, "SELECT COUNT(*) AS n FROM checks WHERE project_id = ?", PROJECT_ID)).toBe(0);
    expect(count(raw, "SELECT COUNT(*) AS n FROM changes WHERE project_id = ?", PROJECT_ID)).toBe(
      1,
    );
    expect(kv.store.has("project:@alice:api")).toBe(true);
    expect(artifacts.deleted).toEqual([]);

    failChanges = false;
    await sweepDeletionJobs(env, logger);
    const done = await job(db, jobId);
    expect(done.state).toBe("completed");
    expect(projectRows(raw)).toBe(0);
    expect(bystanderRows(raw)).toBe(2);
    expect(kv.store.has("project:@alice:api")).toBe(false);
    expect(artifacts.deleted).toEqual([FORK, REPO]);
    expect(audits(raw, "deletion.started", jobId)).toBe(1);
    expect(audits(raw, "deletion.incomplete", jobId)).toBe(1);
    expect(audits(raw, "deletion.completed", jobId)).toBe(1);
  });

  it("picks up a job whose driver died mid-cascade, without a second start audit", async () => {
    const { db, raw } = makeSqliteD1();
    const kv = makeKvStub(50);
    const artifacts = makeArtifactsStub();
    await seedProject(raw, kv.kv);
    const env = makeEnv(db, kv.kv, artifacts.artifacts);
    const { jobId } = await projectJob(env);

    // The first driver audited the start, deleted the checks, then died.
    const started = await recordAudit(db, logger, {
      action: "deletion.started",
      actorType: "system",
      subject: jobId,
      detail: { kind: "project" },
    });
    expect(started.success).toBe(true);
    raw
      .prepare(
        "UPDATE deletion_jobs SET state = 'running', lease_owner = 'drv_dead', checkpoint = 'started' WHERE id = ?",
      )
      .run(jobId);
    raw.prepare("DELETE FROM checks WHERE project_id = ?").run(PROJECT_ID);
    abandon(raw, jobId);

    await sweepDeletionJobs(env, logger);
    const done = await job(db, jobId);
    expect(done.state).toBe("completed");
    expect(done.attempts).toBe(0);
    expect(projectRows(raw)).toBe(0);
    expect(artifacts.deleted).toEqual([FORK, REPO]);
    expect(audits(raw, "deletion.started", jobId)).toBe(1);
    expect(audits(raw, "deletion.completed", jobId)).toBe(1);
  });

  it("drives a stale job once per sweep, so one fault spends one attempt", async () => {
    const { db, raw } = makeSqliteD1();
    const kv = makeKvStub(50);
    const artifacts = makeArtifactsStub(() => {
      throw new Error("Artifacts unavailable");
    });
    await seedProject(raw, kv.kv);
    const env = makeEnv(db, kv.kv, artifacts.artifacts);
    const { jobId } = await projectJob(env);

    await sweepDeletionJobs(env, logger);
    expect((await job(db, jobId)).attempts).toBe(1);
    await sweepDeletionJobs(env, logger);
    expect((await job(db, jobId)).attempts).toBe(2);
    await sweepDeletionJobs(env, logger);
    expect((await job(db, jobId)).attempts).toBe(3);
    // The budget is spent: the job waits for an operator.
    await sweepDeletionJobs(env, logger);
    const stuck = await job(db, jobId);
    expect(stuck.state).toBe("incomplete");
    expect(stuck.attempts).toBe(3);
    expect(audits(raw, "deletion.started", jobId)).toBe(1);
    expect(audits(raw, "deletion.incomplete", jobId)).toBe(3);

    // The operator's re-drive clears the budget and drives once.
    const redriven = await redriveDeletionJob(env, jobId, logger);
    expect(redriven).toEqual({ success: true, data: { reopened: true } });
    expect((await job(db, jobId)).attempts).toBe(1);
    expect(audits(raw, "deletion.started", jobId)).toBe(1);
  });

  it("records a verification failure as a residual", async () => {
    const { db, raw } = makeSqliteD1();
    const kv = makeKvStub(50);
    await seedProject(raw, kv.kv);
    const env = makeEnv(db, kv.kv, makeArtifactsStub().artifacts);
    const { jobId } = await projectJob(env);
    const failingList = {
      ...kv.kv,
      list: async () => {
        throw new Error("KV list unavailable");
      },
    } as unknown as KVNamespace;

    await runDeletionJob({ ...env, STATE: failingList }, jobId, logger);
    const finished = await job(db, jobId);
    expect(finished.state).toBe("incomplete");
    expect(finished.residuals).toContain(`kv:workspace:${PROJECT_ID}:list-failed`);
    expect(finished.residuals).toContain("verify:error:INTERNAL_ERROR");
  });
});

describe("account jobs", () => {
  it("erases an account that signed in again after asking for deletion", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_back");
    const marked = await markUserDeleting(db, "usr_back", logger);
    expect(marked.success).toBe(true);
    const jobId = await accountJob(db, "usr_back");
    // A sign-in that raced the request left a fresh session behind.
    raw
      .prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES ('ses_new', 'usr_back', ?)")
      .run(new Date(Date.now() + 86_400_000).toISOString());

    const env = makeEnv(db, makeKvStub(50).kv, makeArtifactsStub().artifacts);
    expect((await runDeletionJob(env, jobId, logger)).success).toBe(true);

    const finished = await job(db, jobId);
    expect(finished.state).toBe("completed");
    expect(count(raw, "SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'usr_back'")).toBe(0);
    expect(count(raw, "SELECT COUNT(*) AS n FROM users WHERE id = 'usr_back'")).toBe(0);
    expect(audits(raw, "deletion.started", jobId)).toBe(1);
    expect(audits(raw, "deletion.completed", jobId)).toBe(1);
  });

  it("hands an owned org to the remaining admin, once, even when re-driven", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_owner");
    seedUser(raw, "usr_admin");
    seedUser(raw, "usr_member");
    const org = await createOrg(db, logger, "usr_owner", "acme", "Acme");
    if (!org.success) throw org.error;
    await addOrgMember(db, logger, org.data.id, "usr_owner", "admin");
    await addOrgMember(db, logger, org.data.id, "usr_member", "member");
    await addOrgMember(db, logger, org.data.id, "usr_admin", "admin");
    await markUserDeleting(db, "usr_owner", logger);
    const jobId = await accountJob(db, "usr_owner");
    const env = makeEnv(db, makeKvStub(50).kv, makeArtifactsStub().artifacts);

    await runDeletionJob(env, jobId, logger);
    expect((await job(db, jobId)).state).toBe("completed");
    const owner = raw.prepare("SELECT owner_id FROM orgs WHERE id = ?").get(org.data.id) as {
      owner_id: string;
    };
    expect(owner.owner_id).toBe("usr_admin");
    expect(count(raw, "SELECT COUNT(*) AS n FROM org_members WHERE org_id = ?", org.data.id)).toBe(
      2,
    );
    expect(audits(raw, "org.owner_transferred", org.data.id)).toBe(1);

    // A finished job is not re-driven by an operator or the sweep.
    expect(await redriveDeletionJob(env, jobId, logger)).toEqual({
      success: true,
      data: { reopened: false },
    });
    await sweepDeletionJobs(env, logger);
    expect(audits(raw, "org.owner_transferred", org.data.id)).toBe(1);
  });

  it("deletes an owned org with no one else in it", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_solo");
    const org = await createOrg(db, logger, "usr_solo", "solo", "Solo");
    if (!org.success) throw org.error;
    await addOrgMember(db, logger, org.data.id, "usr_solo", "admin");
    const jobId = await accountJob(db, "usr_solo");

    await runDeletionJob(
      makeEnv(db, makeKvStub(50).kv, makeArtifactsStub().artifacts),
      jobId,
      logger,
    );
    expect((await job(db, jobId)).state).toBe("completed");
    expect(count(raw, "SELECT COUNT(*) AS n FROM orgs WHERE id = ?", org.data.id)).toBe(0);
  });

  it("completes when the account is already gone", async () => {
    const { db, raw } = makeSqliteD1();
    const jobId = await accountJob(db, "usr_gone");
    const env = makeEnv(db, makeKvStub(50).kv, makeArtifactsStub().artifacts);

    expect((await runDeletionJob(env, jobId, logger)).success).toBe(true);
    const finished = await job(db, jobId);
    expect(finished.state).toBe("completed");
    expect(finished.residuals).toEqual([]);
    expect(audits(raw, "deletion.completed", jobId)).toBe(1);
  });

  it("leaves a job whose target can't be read for an operator, never retrying it", async () => {
    const { db, raw } = makeSqliteD1();
    const jobId = await accountJob(db, "usr_x");
    raw.prepare("UPDATE deletion_jobs SET target = 'not json' WHERE id = ?").run(jobId);
    const env = makeEnv(db, makeKvStub(50).kv, makeArtifactsStub().artifacts);

    await runDeletionJob(env, jobId, logger);
    expect((await job(db, jobId)).residuals).toEqual(["target:unparseable"]);
    await sweepDeletionJobs(env, logger);
    await sweepDeletionJobs(env, logger);
    const left = await job(db, jobId);
    expect(left.state).toBe("incomplete");
    expect(left.attempts).toBe(1);
  });

  it.each([
    ["not JSON", "{"],
    ["null", "null"],
    ["no user id", '{"userId": 7}'],
  ])("treats an account target that is %s as unparseable", async (_label, target) => {
    const { db, raw } = makeSqliteD1();
    const jobId = await accountJob(db, "usr_y");
    raw.prepare("UPDATE deletion_jobs SET target = ? WHERE id = ?").run(target, jobId);
    await runDeletionJob(
      makeEnv(db, makeKvStub(50).kv, makeArtifactsStub().artifacts),
      jobId,
      logger,
    );
    expect((await job(db, jobId)).residuals).toEqual(["target:unparseable"]);
  });

  it("records a failed account cascade as a residual and keeps the account", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_z");
    const jobId = await accountJob(db, "usr_z");
    // A statement the cascade runs directly, outside any step's own handling.
    const broken = intercept(db, (sql) => {
      if (sql.startsWith("DELETE FROM agents WHERE owner_id")) throw new Error("D1 down");
    });
    await runDeletionJob(
      makeEnv(broken, makeKvStub(50).kv, makeArtifactsStub().artifacts),
      jobId,
      logger,
    );
    const finished = await job(db, jobId);
    expect(finished.state).toBe("incomplete");
    expect(finished.residuals).toEqual(["cascade:error:INTERNAL_ERROR"]);
    expect(count(raw, "SELECT COUNT(*) AS n FROM users WHERE id = 'usr_z'")).toBe(1);
  });
});

describe("project targets the runner refuses", () => {
  it.each([
    ["not JSON", "{"],
    ["null", "null"],
    ["a missing name", JSON.stringify({ projectId: "p", namespace: "@a", slug: "s" })],
    [
      "a missing id list",
      JSON.stringify({ projectId: "p", namespace: "@a", slug: "s", name: "s" }),
    ],
    [
      "no collision flag",
      JSON.stringify({
        projectId: "p",
        namespace: "@a",
        slug: "s",
        name: "s",
        workspaceNames: [],
        forkRepoNames: [],
        changeIds: [],
        webhookIds: [],
      }),
    ],
  ])("leaves a project target with %s unparseable and deletes nothing", async (_label, target) => {
    const { db, raw } = makeSqliteD1();
    const kv = makeKvStub(50);
    const artifacts = makeArtifactsStub();
    await seedProject(raw, kv.kv);
    const env = makeEnv(db, kv.kv, artifacts.artifacts);
    const { jobId } = await projectJob(env);
    raw.prepare("UPDATE deletion_jobs SET target = ? WHERE id = ?").run(target, jobId);

    await runDeletionJob(env, jobId, logger);
    const finished = await job(db, jobId);
    expect(finished.state).toBe("incomplete");
    expect(finished.residuals).toEqual(["target:unparseable"]);
    expect(projectRows(raw)).toBe(4);
    expect(artifacts.attempts).toEqual([]);
  });
});

describe("leases and audit failures", () => {
  async function setup() {
    const { db, raw } = makeSqliteD1();
    const kv = makeKvStub(50);
    const artifacts = makeArtifactsStub();
    await seedProject(raw, kv.kv);
    const env = makeEnv(db, kv.kv, artifacts.artifacts);
    const { jobId } = await projectJob(env);
    return { db, raw, kv, artifacts, env, jobId };
  }

  function steal(raw: Raw, jobId: string): void {
    raw
      .prepare(
        "UPDATE deletion_jobs SET lease_owner = 'drv_other', lease_expires_at = ? WHERE id = ?",
      )
      .run(new Date(Date.now() + 3_600_000).toISOString(), jobId);
  }

  it("does nothing for a job that doesn't exist", async () => {
    const { db } = makeSqliteD1();
    const env = makeEnv(db, makeKvStub().kv, makeArtifactsStub().artifacts);
    expect(await runDeletionJob(env, "del_missing", logger)).toEqual({
      success: true,
      data: undefined,
    });
    expect(await redriveDeletionJob(env, "del_missing", logger)).toEqual({
      success: true,
      data: { reopened: false },
    });
  });

  it("returns the error when the job can't be read", async () => {
    const env = makeEnv(
      makeThrowingD1(new Error("D1 down")),
      makeKvStub().kv,
      makeArtifactsStub().artifacts,
    );
    expect((await runDeletionJob(env, "del_1", logger)).success).toBe(false);
    expect((await redriveDeletionJob(env, "del_1", logger)).success).toBe(false);
    // The sweep logs and stops rather than throwing.
    await expect(sweepDeletionJobs(env, logger)).resolves.toBeUndefined();
  });

  it("skips a job another driver holds", async () => {
    const { raw, env, jobId, artifacts } = await setup();
    steal(raw, jobId);
    expect((await runDeletionJob(env, jobId, logger)).success).toBe(true);
    expect((await job(env.DB, jobId)).state).toBe("pending");
    expect(artifacts.attempts).toEqual([]);
    expect(audits(raw, "deletion.started", jobId)).toBe(0);
  });

  it("returns the error when the lease can't be taken", async () => {
    const { db, env, jobId } = await setup();
    const broken = intercept(db, (sql) => {
      if (sql.startsWith("UPDATE deletion_jobs SET lease_owner")) throw new Error("D1 down");
    });
    expect((await runDeletionJob({ ...env, DB: broken }, jobId, logger)).success).toBe(false);
  });

  it("destroys nothing when the start can't be audited", async () => {
    const { db, raw, env, jobId, artifacts } = await setup();
    const noAudit = intercept(db, (sql) => {
      if (sql.includes("INSERT INTO audit_log")) throw new Error("audit table full");
    });
    const result = await runDeletionJob({ ...env, DB: noAudit }, jobId, logger);
    expect(result.success).toBe(false);
    expect(projectRows(raw)).toBe(4);
    expect(artifacts.attempts).toEqual([]);
    expect((await job(db, jobId)).state).toBe("pending");
  });

  it("finishes the job when only the closing audit can't be written", async () => {
    const { db, raw, env, jobId } = await setup();
    let audited = 0;
    const lateAuditFailure = intercept(db, (sql) => {
      if (sql.includes("INSERT INTO audit_log") && ++audited > 1) throw new Error("audit down");
    });
    expect((await runDeletionJob({ ...env, DB: lateAuditFailure }, jobId, logger)).success).toBe(
      true,
    );
    expect((await job(db, jobId)).state).toBe("completed");
    expect(audits(raw, "deletion.started", jobId)).toBe(1);
    expect(audits(raw, "deletion.completed", jobId)).toBe(0);
  });

  it("returns the error when the job can't be marked running", async () => {
    const { db, env, jobId, artifacts } = await setup();
    const broken = intercept(db, (sql) => {
      if (sql.startsWith("UPDATE deletion_jobs SET state = ?, started_at")) {
        throw new Error("D1 down");
      }
    });
    expect((await runDeletionJob({ ...env, DB: broken }, jobId, logger)).success).toBe(false);
    expect(artifacts.attempts).toEqual([]);
  });

  it("aborts before deleting when the lease is lost before running", async () => {
    const { db, raw, env, jobId, artifacts } = await setup();
    let stolen = false;
    const racing = intercept(db, (sql) => {
      if (!stolen && sql.startsWith("UPDATE deletion_jobs SET state = ?, started_at")) {
        stolen = true;
        steal(raw, jobId);
      }
    });
    expect((await runDeletionJob({ ...env, DB: racing }, jobId, logger)).success).toBe(true);
    expect(projectRows(raw)).toBe(4);
    expect(artifacts.attempts).toEqual([]);
  });

  it("carries on when a heartbeat can't be written", async () => {
    const { db, env, jobId } = await setup();
    const noHeartbeat = intercept(db, (sql) => {
      if (sql.startsWith("UPDATE deletion_jobs SET heartbeat_at")) throw new Error("D1 busy");
    });
    expect((await runDeletionJob({ ...env, DB: noHeartbeat }, jobId, logger)).success).toBe(true);
    expect((await job(db, jobId)).state).toBe("completed");
  });

  it("defers to the new owner when the lease is lost during a project cascade", async () => {
    const { db, raw, env, jobId } = await setup();
    const artifacts = makeArtifactsStub(() => steal(raw, jobId));
    expect(
      (await runDeletionJob({ ...env, ARTIFACTS: artifacts.artifacts }, jobId, logger)).success,
    ).toBe(true);
    const left = await job(db, jobId);
    expect(left.state).toBe("running");
    expect(left.leaseOwner).toBe("drv_other");
    expect(audits(raw, "deletion.completed", jobId)).toBe(0);
    expect(audits(raw, "deletion.incomplete", jobId)).toBe(0);
  });

  it("defers to the new owner when the lease is lost during an account cascade", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_slow");
    const jobId = await accountJob(db, "usr_slow");
    const racing = intercept(db, (sql) => {
      if (sql.startsWith("DELETE FROM users WHERE id")) steal(raw, jobId);
    });
    const env = makeEnv(racing, makeKvStub(50).kv, makeArtifactsStub().artifacts);
    expect((await runDeletionJob(env, jobId, logger)).success).toBe(true);
    expect((await job(db, jobId)).state).toBe("running");
    expect(audits(raw, "deletion.completed", jobId)).toBe(0);
  });

  it("leaves the close to the owner when the lease is lost before finishing", async () => {
    const { db, raw, env, jobId } = await setup();
    const racing = intercept(db, (sql) => {
      if (sql.startsWith("UPDATE deletion_jobs SET state = ?, residuals")) steal(raw, jobId);
    });
    expect((await runDeletionJob({ ...env, DB: racing }, jobId, logger)).success).toBe(true);
    expect((await job(db, jobId)).state).toBe("verifying");
    expect(audits(raw, "deletion.completed", jobId)).toBe(0);
  });

  it("returns the error when the job can't be finished", async () => {
    const { db, env, jobId } = await setup();
    const broken = intercept(db, (sql) => {
      if (sql.startsWith("UPDATE deletion_jobs SET state = ?, residuals")) throw new Error("D1");
    });
    expect((await runDeletionJob({ ...env, DB: broken }, jobId, logger)).success).toBe(false);
  });

  it("logs and carries on when a sweep step fails", async () => {
    const { db, raw, env, jobId } = await setup();
    // A stale job whose drive fails to read, plus a retryable incomplete one.
    const other = await createDeletionJob(db, logger, {
      kind: "account",
      target: { userId: "usr_q" },
      targetId: "usr_q",
    });
    if (!other.success) throw other.error;
    raw
      .prepare("UPDATE deletion_jobs SET state = 'incomplete', residuals = '[\"x\"]' WHERE id = ?")
      .run(other.data.job.id);

    let failReads = true;
    const flaky = intercept(db, (sql) => {
      if (failReads && sql === "SELECT * FROM deletion_jobs WHERE id = ?") {
        throw new Error("D1 busy");
      }
    });
    await sweepDeletionJobs({ ...env, DB: flaky }, logger);
    expect((await job(db, jobId)).state).toBe("pending");
    // The incomplete one was reopened, then its drive failed to read it.
    expect((await job(db, other.data.job.id)).state).toBe("pending");

    failReads = false;
    const noRetryList = intercept(db, (sql) => {
      if (sql.includes("WHERE state = 'incomplete' AND attempts < ?")) throw new Error("D1");
    });
    await sweepDeletionJobs({ ...env, DB: noRetryList }, logger);
    expect((await job(db, jobId)).state).toBe("completed");
  });

  it("logs and skips an incomplete job that can't be reopened", async () => {
    const { db, raw, env, jobId } = await setup();
    raw
      .prepare(
        "UPDATE deletion_jobs SET state = 'incomplete', residuals = '[\"artifacts:x\"]', attempts = 1, lease_owner = NULL WHERE id = ?",
      )
      .run(jobId);
    const broken = intercept(db, (sql) => {
      if (sql.startsWith("UPDATE deletion_jobs SET state = 'pending'")) throw new Error("D1");
    });
    await sweepDeletionJobs({ ...env, DB: broken }, logger);
    expect((await job(db, jobId)).state).toBe("incomplete");
    expect((await redriveDeletionJob({ ...env, DB: broken }, jobId, logger)).success).toBe(false);
  });

  it("leaves an incomplete job alone when a racing driver reopens it first", async () => {
    const { db, raw, env, jobId, artifacts } = await setup();
    raw
      .prepare(
        "UPDATE deletion_jobs SET state = 'incomplete', residuals = '[\"artifacts:x\"]', attempts = 1, lease_owner = NULL WHERE id = ?",
      )
      .run(jobId);
    const racing = intercept(db, (sql) => {
      if (sql.startsWith("UPDATE deletion_jobs SET state = 'pending'")) {
        raw.prepare("UPDATE deletion_jobs SET state = 'completed' WHERE id = ?").run(jobId);
      }
    });
    await sweepDeletionJobs({ ...env, DB: racing }, logger);
    expect(artifacts.attempts).toEqual([]);
    raw.prepare("UPDATE deletion_jobs SET state = 'incomplete' WHERE id = ?").run(jobId);
    expect(await redriveDeletionJob({ ...env, DB: racing }, jobId, logger)).toEqual({
      success: true,
      data: { reopened: false },
    });
  });

  it("returns the error when an operator's re-drive fails to run", async () => {
    const { db, raw, env, jobId } = await setup();
    raw
      .prepare("UPDATE deletion_jobs SET state = 'incomplete', residuals = '[\"x\"]' WHERE id = ?")
      .run(jobId);
    const broken = intercept(db, (sql) => {
      if (sql.startsWith("UPDATE deletion_jobs SET lease_owner")) throw new Error("D1");
    });
    expect((await redriveDeletionJob({ ...env, DB: broken }, jobId, logger)).success).toBe(false);
  });
});
