/**
 * SI-124: an operational alert that is already open shows new findings. Before,
 * a repeat raise of an open alert wrote nothing, so a problem that started
 * while an older one was still open reached only the log.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ALERT_UPDATE_HEADING, raiseOpsAlert, resolveOpsAlert } from "../src/services/ops-alerts";
import { listIssueComments } from "../src/storage/issue-comments";
import { listIssues } from "../src/storage/issues";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;
(logger.child as ReturnType<typeof vi.fn>).mockReturnValue(logger);

beforeEach(() => {
  vi.clearAllMocks();
});

const project: ProjectEntry = {
  id: "proj_ops",
  name: "ops",
  slug: "ops",
  namespace: "@acme",
  ownerId: "org_1",
  ownerType: "org",
  remote: "https://acct.artifacts.cloudflare.net/git/acme__ops.git",
  createdAt: "2026-12-11T06:00:00.000Z",
  visibility: "private",
};

function makeEnv(overrides: Partial<Env> = {}) {
  const { db } = makeSqliteD1();
  const kv = makeFakeKV();
  kv.store.set("project:@acme:ops", JSON.stringify(project));
  const send = vi.fn(async () => ({ messageId: "m1" }));
  const env = {
    DB: db,
    STATE: kv,
    OPS_ALERT_PROJECT: "@acme/ops",
    OPS_ALERT_EMAIL: "ops@example.test",
    EMAIL: { send },
    EMAIL_FROM_ADDRESS: "noreply@example.test",
    ...overrides,
  } as unknown as Env;
  return { env, send };
}

async function alertComments(env: Env): Promise<string[]> {
  const listed = await listIssues(env.DB, logger, project.name, "open", { projectId: project.id });
  const issue = listed.success ? listed.data[0] : undefined;
  if (!issue) return [];
  const comments = await listIssueComments(env.DB, logger, issue.id);
  return comments.success ? comments.data.map((comment) => comment.body) : [];
}

const title = "Evaluation health check is failing";

describe("an open alert with changed findings", () => {
  it("adds the new findings as one comment, and repeats nothing unchanged", async () => {
    const { env, send } = makeEnv();
    expect(await raiseOpsAlert(env, logger, { title, body: "blocking reviews fail" })).toEqual({
      status: "opened",
      number: 1,
    });

    // Same findings: nothing added.
    expect(await raiseOpsAlert(env, logger, { title, body: "blocking reviews fail" })).toEqual({
      status: "already-open",
      number: 1,
    });
    expect(await alertComments(env)).toEqual([]);

    // A new problem while the alert is open reaches the issue.
    const changed = "blocking reviews fail\n\nadvisory reviews time out";
    expect(await raiseOpsAlert(env, logger, { title, body: changed })).toEqual({
      status: "already-open",
      number: 1,
      updated: true,
    });
    expect(await alertComments(env)).toEqual([`${ALERT_UPDATE_HEADING}\n\n${changed}`]);

    // Compared with the newest update, not the original body.
    await raiseOpsAlert(env, logger, { title, body: changed });
    expect(await alertComments(env)).toHaveLength(1);

    // Back to the original findings is a change too.
    expect(await raiseOpsAlert(env, logger, { title, body: "blocking reviews fail" })).toEqual({
      status: "already-open",
      number: 1,
      updated: true,
    });
    expect(await alertComments(env)).toHaveLength(2);

    // Mail stays one message on opening; updates are not mailed.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("ignores comments a person left when deciding what the issue shows", async () => {
    const { env } = makeEnv();
    await raiseOpsAlert(env, logger, { title, body: "one" });
    const listed = await listIssues(env.DB, logger, project.name, "open", {
      projectId: project.id,
    });
    const issue = listed.success ? listed.data[0] : undefined;
    if (!issue) throw new Error("expected the alert issue");
    const { addIssueComment } = await import("../src/storage/issue-comments");
    await addIssueComment(env.DB, logger, {
      issueId: issue.id,
      authorType: "user",
      authorId: "usr_someone",
      body: `${ALERT_UPDATE_HEADING}\n\ntwo`,
    });

    // The person's comment is not a finding the check posted: "two" is still new.
    expect(await raiseOpsAlert(env, logger, { title, body: "two" })).toMatchObject({
      updated: true,
    });
  });

  it("still reports the alert open when the comments can't be read", async () => {
    const { env } = makeEnv();
    await raiseOpsAlert(env, logger, { title, body: "one" });
    const db = env.DB;
    const broken = new Proxy(db, {
      get(target, key, receiver) {
        if (key === "prepare") {
          return (sql: string) => {
            if (/FROM issue_comments\b/.test(sql)) throw new Error("d1 down");
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, key, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(
      await raiseOpsAlert({ ...env, DB: broken } as Env, logger, { title, body: "two" }),
    ).toEqual({ status: "already-open", number: 1 });
    expect(await alertComments(env)).toEqual([]);
  });

  it("closes as before once the check is healthy", async () => {
    const { env } = makeEnv();
    await raiseOpsAlert(env, logger, { title, body: "one" });
    await raiseOpsAlert(env, logger, { title, body: "two" });
    expect(await resolveOpsAlert(env, logger, title)).toEqual({ status: "closed", number: 1 });
  });
});
