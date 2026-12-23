/**
 * SI-344: the two opt-in change emails. A blocking AI review and a GitHub
 * merge each email the change's owner once, only with their setting on, at most
 * once an hour per change and kind, only while they can still read the project
 * and have a verified address; and the email's link turns that one kind off.
 * Against real SQLite with every migration, so the SQL is the production SQL.
 */
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getChangeNotificationEmail } from "../src/email/templates";
import { processEvent } from "../src/queue/event-consumer";
import { REVIEW_FINISHED_EVENT_TYPE } from "../src/queue/events";
import { notificationUnsubscribeRouter } from "../src/routes/notification-unsubscribe";
import {
  CHANGE_NOTIFICATION_RECLAIM_AFTER_MS,
  type ChangeNotificationPrefs,
  getChangeNotificationPrefs,
  handleChangeNotificationEvent,
  hasVerifiedEmail,
  legacyChangeNotificationHourlyKey,
  legacyChangeNotificationPrefsKey,
  legacyChangeNotificationSentKey,
  recordReviewFinished,
  setChangeNotificationPrefs,
  turnOffChangeNotification,
} from "../src/services/change-notifications";
import {
  buildUnsubscribeUrl,
  UNSUBSCRIBE_LINK_TTL_SECONDS,
  verifyUnsubscribe,
} from "../src/services/unsubscribe-links";
import { type DeletionTarget, deleteProjectCascade } from "../src/storage/deletion";
import { type EventRecord, getEvent } from "../src/storage/events";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { createLogger } from "../src/utils/logger";
import { makeArtifactsStub } from "./helpers/deletion-stubs";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ requestId: "test" });
const T0 = new Date("2026-12-21T12:00:00.000Z");
const MINUTE = 60 * 1000;
const SECRET = fakeCredential("test-signing-", "k".repeat(24));
const ORIGIN = "https://app.stratum.test";

let db: D1Database;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let kv: ReturnType<typeof makeFakeKV>;
let sent: Array<{ to: string; subject: string; text: string; html: string }>;
let send: ReturnType<typeof vi.fn>;
let env: Env;
let eventSeq = 0;

const project: ProjectEntry = {
  id: "prj_1",
  name: "app",
  slug: "app",
  namespace: "acme",
  ownerId: "org_acme",
  ownerType: "org",
  remote: "https://artifacts.test/acme__app",
  createdAt: "2026-01-01T00:00:00.000Z",
  visibility: "private",
};

function insertUser(id: string, email: string, extra: { disabled?: boolean } = {}): void {
  raw
    .prepare(
      "INSERT INTO users (id, email, username, token_hash, disabled_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, email, id.replace("usr_", ""), `hash-${id}`, extra.disabled ? T0.toISOString() : null);
}

function insertChange(id: string, opts: { owner?: string | null; title?: string } = {}): void {
  raw
    .prepare(
      `INSERT INTO changes (id, project, project_id, workspace, title, status, evaluated_sha, created_by_user_id)
       VALUES (?, '@acme/app', 'prj_1', 'ws-1', ?, 'needs_changes', 'sha-1', ?)`,
    )
    .run(
      id,
      opts.title ?? "Fix the login redirect",
      opts.owner === undefined ? "usr_jordan" : opts.owner,
    );
}

let runSeq = 0;
/** One AI review row in a round of its own, newest last. */
function insertReview(
  changeId: string,
  opts: { sha: string; blocking?: string[]; pending?: boolean; at?: Date },
): void {
  runSeq++;
  const at = new Date((opts.at ?? T0).getTime() + runSeq * 1000).toISOString();
  const review = opts.pending
    ? null
    : JSON.stringify({
        scope: "full",
        toSha: opts.sha,
        findings: opts.blocking ?? ["[minor] a nit"],
        ...(opts.blocking !== undefined ? { blocking: opts.blocking } : {}),
      });
  const outcome = JSON.stringify({
    kind: opts.pending ? "pending" : (opts.blocking?.length ?? 0) > 0 ? "failed" : "passed",
    advisory: false,
  });
  raw
    .prepare(
      `INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at, round_id, review, outcome)
       VALUES (?, ?, 'llm', 0.5, 0, 'review', ?, ?, ?, ?)`,
    )
    .run(`evr_${runSeq}`, changeId, at, `${at}#run_${runSeq}`, review, outcome);
}

function event(type: string, payload: Record<string, unknown>): EventRecord {
  eventSeq++;
  return {
    id: `evt_${eventSeq}`,
    type,
    project: "@acme/app",
    projectId: "prj_1",
    actorType: "system",
    payload,
    status: "pending",
    attempts: 0,
    createdAt: T0.toISOString(),
  };
}

const evaluated = (changeId: string) =>
  event("change.evaluated", { changeId, score: 0.5, passed: false });
const githubMerge = (changeId: string, commit = "merge-1") =>
  event("change.merged", { changeId, commit, via: "github", githubMergedBy: "octo-cat" });

async function setPrefs(userId: string, prefs: ChangeNotificationPrefs): Promise<void> {
  expect(await setChangeNotificationPrefs(env, userId, prefs, logger, T0)).toBe(true);
}

/** The revisions marked as emailed for a change and kind, oldest first. */
function sentRevisions(changeId: string, kind = "review_blocking"): string[] {
  return (
    raw
      .prepare(
        "SELECT revision FROM change_notification_sent WHERE change_id = ? AND kind = ? ORDER BY sent_at, revision",
      )
      .all(changeId, kind) as Array<{ revision: string }>
  ).map((row) => row.revision);
}

/** Each sent row's state, by revision, for a change and kind. */
function sentStates(changeId: string, kind = "review_blocking"): Record<string, string> {
  const rows = raw
    .prepare(
      "SELECT revision, state FROM change_notification_sent WHERE change_id = ? AND kind = ?",
    )
    .all(changeId, kind) as Array<{ revision: string; state: string }>;
  return Object.fromEntries(rows.map((row) => [row.revision, row.state]));
}

/** A claim row written straight to the table, as a delivery would have left it. */
function insertSentRow(
  changeId: string,
  kind: string,
  revision: string,
  state: "claimed" | "sent",
  at: Date,
): void {
  raw
    .prepare(
      "INSERT INTO change_notification_sent (change_id, kind, revision, sent_at, state) VALUES (?, ?, ?, ?, ?)",
    )
    .run(changeId, kind, revision, at.toISOString(), state);
}

/** The hourly rows for a change (SI-362). */
function hourRows(
  changeId: string,
): Array<{ kind: string; until_ms: number; token: string; sent: number }> {
  return raw
    .prepare(
      "SELECT kind, until_ms, token, sent FROM change_notification_hourly WHERE change_id = ? ORDER BY kind",
    )
    .all(changeId) as Array<{ kind: string; until_ms: number; token: string; sent: number }>;
}

/**
 * Runs `hook` around this delivery's hour claim: `before` just before the
 * statement runs, `after` right after it (before the review is read again).
 * Only for the first `times` hour claims.
 */
function aroundHourClaim(
  hook: { before?: () => Promise<void> | void; after?: () => Promise<void> | void },
  times = 1,
): void {
  const prepare = db.prepare.bind(db);
  let calls = 0;
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    const stmt = prepare(sql);
    if (!sql.includes("INSERT INTO change_notification_hourly")) return stmt;
    return {
      ...stmt,
      bind: (...args: unknown[]) => {
        const bound = stmt.bind(...args);
        return {
          ...bound,
          run: async () => {
            const hooked = calls < times;
            calls++;
            if (hooked) await hook.before?.();
            const result = await bound.run();
            if (hooked) await hook.after?.();
            return result;
          },
        } as D1PreparedStatement;
      },
    } as D1PreparedStatement;
  });
}

function linkFrom(mail: { text: string }): string {
  const match = /Turn these emails off: (\S+)/.exec(mail.text);
  if (!match?.[1]) throw new Error("no unsubscribe link in the email");
  return match[1];
}

beforeEach(async () => {
  const made = makeSqliteD1();
  db = made.db;
  raw = made.raw;
  kv = makeFakeKV();
  sent = [];
  send = vi.fn(async (message: { to: string; subject: string; text: string; html: string }) => {
    sent.push(message);
    return { messageId: `m${sent.length}` };
  });
  env = {
    DB: db,
    STATE: kv,
    EMAIL: { send },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
    APP_URL: ORIGIN,
    DEPLOY_SECRET_KEY: SECRET,
  } as unknown as Env;
  insertUser("usr_jordan", "jordan@example.test");
  insertUser("usr_owner", "owner@example.test");
  raw
    .prepare(
      "INSERT INTO orgs (id, name, slug, owner_id) VALUES ('org_acme', 'Acme', 'acme', 'usr_owner')",
    )
    .run();
  raw
    .prepare(
      "INSERT INTO org_members (org_id, user_id, role) VALUES ('org_acme', 'usr_owner', 'owner'), ('org_acme', 'usr_jordan', 'member')",
    )
    .run();
  await setProject(kv, project, logger);
  insertChange("chg_1");
});

describe("a blocking AI review", () => {
  it("reports the newer revision when another blocking review lands while the email is prepared", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] the token is logged"] });
    aroundHourClaim({
      after: () => insertReview("chg_1", { sha: "sha-2", blocking: ["[blocker] a", "[major] b"] }),
    });

    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("at sha-2");
    // sha-2's own delivery, arriving after, sends nothing more.
    await handleChangeNotificationEvent(
      env,
      evaluated("chg_1"),
      logger,
      new Date(T0.getTime() + 120 * MINUTE),
    );
    expect(sent).toHaveLength(1);
  });

  it("sends nothing when a clean review lands while the email is prepared, and gives the keys back", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] the token is logged"] });
    // The clean review commits between the first read and the send.
    aroundHourClaim({ after: () => insertReview("chg_1", { sha: "sha-2", blocking: [] }) });

    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);
    expect(sentRevisions("chg_1")).toEqual([]);
    expect(hourRows("chg_1")).toEqual([]);
  });

  it("sends nothing when the newer revision it would report was already emailed", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    // sha-2 was emailed two hours ago; its hour is over.
    insertReview("chg_1", { sha: "sha-2", blocking: ["[blocker] a"], at: T0 });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);
    const later = new Date(T0.getTime() + 120 * MINUTE);

    // sha-3 blocks; while its email is prepared the history returns to sha-2.
    insertReview("chg_1", { sha: "sha-3", blocking: ["[blocker] b"], at: later });
    aroundHourClaim({
      after: () => insertReview("chg_1", { sha: "sha-2", blocking: ["[blocker] a"], at: later }),
    });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, later);
    expect(sent).toHaveLength(1);
    // sha-3's claim and the hour are given back; sha-2 stays emailed once.
    expect(sentRevisions("chg_1")).toEqual(["sha-2"]);
    expect(hourRows("chg_1")).toEqual([]);
  });

  it("sends one email when the same event is delivered twice at once", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] a"] });
    await Promise.all([
      handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0),
      handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0),
    ]);
    expect(sent).toHaveLength(1);
    expect(sentRevisions("chg_1")).toEqual(["sha-1"]);
  });

  it("claims nothing, and sends nothing, for a change that is gone", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] a"] });
    // The project is deleted between the change read and the claim.
    const prepare = db.prepare.bind(db);
    let deleted = false;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (!deleted && sql.includes("INSERT INTO change_notification_sent")) {
        deleted = true;
        raw.prepare("DELETE FROM changes WHERE id = 'chg_1'").run();
      }
      return prepare(sql);
    });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);
    expect(sentRevisions("chg_1")).toEqual([]);
  });

  it("logs a claim it could not give back, and a later delivery takes it over (SI-362)", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    // The handler logs through a child logger; hand it the one being watched.
    vi.spyOn(logger, "child").mockReturnValue(logger);
    const errors = vi.spyOn(logger, "error");
    const prepare = db.prepare.bind(db);
    const failing = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("DELETE FROM change_notification_sent")) throw new Error("D1 down");
      if (sql.includes("INSERT INTO change_notification_hourly")) throw new Error("D1 busy");
      return prepare(sql);
    });
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);
    expect(errors).toHaveBeenCalledWith(
      "Could not give back a change notification claim",
      undefined,
      expect.objectContaining({ revision: "merge-1", error: "D1 down" }),
    );
    // The claim is left behind, but as a claim, not as a sent email.
    expect(sentStates("chg_1", "merged")).toEqual({ "merge-1": "claimed" });
    failing.mockRestore();

    // A redelivery inside the window leaves it to the delivery that claimed it.
    await handleChangeNotificationEvent(
      env,
      githubMerge("chg_1"),
      logger,
      new Date(T0.getTime() + CHANGE_NOTIFICATION_RECLAIM_AFTER_MS - MINUTE),
    );
    expect(sent).toHaveLength(0);
    // Past the window it is taken over and emailed, once.
    const later = new Date(T0.getTime() + CHANGE_NOTIFICATION_RECLAIM_AFTER_MS + MINUTE);
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, later);
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, later);
    expect(sent).toHaveLength(1);
    expect(sentStates("chg_1", "merged")).toEqual({ "merge-1": "sent" });
  });

  it("doesn't let a stuck hour from a delivery that never sent delay taking over its claim (SI-362)", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    vi.spyOn(logger, "child").mockReturnValue(logger);
    // The hour is taken, then building the email fails and both give-backs fail.
    const prepare = db.prepare.bind(db);
    const failing = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("DELETE FROM change_notification_sent")) throw new Error("D1 down");
      if (sql.includes("DELETE FROM change_notification_hourly")) throw new Error("D1 down");
      if (sql.includes("UPDATE change_notification_hourly SET sent"))
        throw new Error("template broke");
      return prepare(sql);
    });
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    failing.mockRestore();
    expect(sent).toHaveLength(0);
    expect(sentStates("chg_1", "merged")).toEqual({ "merge-1": "claimed" });
    expect(hourRows("chg_1")).toEqual([expect.objectContaining({ kind: "merged", sent: 0 })]);

    // Inside the window the stuck hour still holds.
    await handleChangeNotificationEvent(
      env,
      githubMerge("chg_1"),
      logger,
      new Date(T0.getTime() + CHANGE_NOTIFICATION_RECLAIM_AFTER_MS - MINUTE),
    );
    expect(sent).toHaveLength(0);
    // Past it, well inside the hour, the claim and the hour are both taken over.
    const later = new Date(T0.getTime() + CHANGE_NOTIFICATION_RECLAIM_AFTER_MS + MINUTE);
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, later);
    expect(sent).toHaveLength(1);
    expect(sentStates("chg_1", "merged")).toEqual({ "merge-1": "sent" });
    expect(hourRows("chg_1")).toEqual([
      expect.objectContaining({ sent: 1, until_ms: later.getTime() + 60 * MINUTE }),
    ]);
    // An hour that reached the send holds for the full hour.
    await handleChangeNotificationEvent(
      env,
      githubMerge("chg_1", "merge-2"),
      logger,
      new Date(later.getTime() + 30 * MINUTE),
    );
    expect(sent).toHaveLength(1);
  });

  it("remembers an emailed revision for good, not for 30 days", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] a"] });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    // Re-evaluated at the same commit 40 days on, still blocking.
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] a"] });
    await handleChangeNotificationEvent(
      env,
      evaluated("chg_1"),
      logger,
      new Date(T0.getTime() + 40 * 24 * 60 * MINUTE),
    );
    expect(sent).toHaveLength(1);
  });

  it("does not email again a revision marked sent before the move to D1", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    await kv.put(legacyChangeNotificationSentKey("review_blocking", "chg_1", "sha-1"), "x");
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] a"] });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);
    expect(sentRevisions("chg_1")).toEqual([]);
  });

  it("sends one email with the setting on, and none for a later review with nothing blocking", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] the token is logged"] });

    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("jordan@example.test");
    expect(sent[0]?.subject).toBe("AI review found 1 blocking problem: Fix the login redirect");
    expect(sent[0]?.text).toContain(`${ORIGIN}/changes/chg_1`);
    expect(sent[0]?.text).toContain("acme/app at sha-1");
    // The findings stay on the change page.
    expect(sent[0]?.text).not.toContain("the token is logged");

    // The same event again (a redelivery) sends nothing more.
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);

    // Two hours on, a new revision is reviewed and nothing blocks.
    insertReview("chg_1", { sha: "sha-2", blocking: [] });
    await handleChangeNotificationEvent(
      env,
      evaluated("chg_1"),
      logger,
      new Date(T0.getTime() + 120 * MINUTE),
    );
    expect(sent).toHaveLength(1);
  });

  it("sends one email per revision, not per finding", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] a", "[major] b", "[major] c"] });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toContain("3 blocking problems");
  });

  it("waits while the review is still running, then sends when the job's finish is nudged", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", pending: true });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);

    // The advisory job fills its row in, then records the internal event,
    // which the consumer routes to the internal handlers only.
    raw
      .prepare("UPDATE eval_runs SET review = ?, outcome = ? WHERE change_id = 'chg_1'")
      .run(
        JSON.stringify({ scope: "full", toSha: "sha-1", findings: ["x"], blocking: ["x"] }),
        JSON.stringify({ kind: "would_block", advisory: true }),
      );
    const queue = { send: vi.fn(async () => undefined) };
    await recordReviewFinished({ DB: db, EVENTS_QUEUE: queue as never }, logger, {
      id: "chg_1",
      project: "@acme/app",
    });
    expect(queue.send).toHaveBeenCalledTimes(1);
    const row = raw
      .prepare("SELECT id, type, project_id FROM events WHERE type = ?")
      .get(REVIEW_FINISHED_EVENT_TYPE) as { id: string; type: string; project_id: string | null };
    // No project id, so the project's activity never lists it.
    expect(row.project_id).toBeNull();
    const stored = await getEvent(db, logger, row.id);
    if (!stored.success) throw stored.error;
    await processEvent(env, stored.data, logger);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toContain("blocking problem");
  });
});

describe("a merge on GitHub", () => {
  it("sends one email, and none for a merge in Stratum", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    await handleChangeNotificationEvent(
      env,
      event("change.merged", { changeId: "chg_1", commit: "merge-0" }),
      logger,
      T0,
    );
    expect(sent).toHaveLength(0);

    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe("Merged on GitHub: Fix the login redirect");
    expect(sent[0]?.text).toContain("merged on GitHub by @octo-cat");

    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);
  });
});

describe("with the setting off", () => {
  it("sends nothing of either kind", async () => {
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] a"] });
    // Never saved: both off.
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    // Saved with the other kind on: still nothing of this kind.
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: false });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    await handleChangeNotificationEvent(env, githubMerge("chg_1", "merge-2"), logger, T0);
    expect(sent).toHaveLength(0);
  });

  it("emails nobody for a change with no owner", async () => {
    insertChange("chg_2", { owner: null });
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: true });
    await handleChangeNotificationEvent(env, githubMerge("chg_2"), logger, T0);
    expect(sent).toHaveLength(0);
  });
});

describe("the hourly limit", () => {
  it("holds a second email of the same kind for the same change within the hour", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", blocking: ["a"] });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);

    // A new revision, still blocking, 20 minutes later: held.
    insertReview("chg_1", { sha: "sha-2", blocking: ["b"] });
    await handleChangeNotificationEvent(
      env,
      evaluated("chg_1"),
      logger,
      new Date(T0.getTime() + 20 * MINUTE),
    );
    expect(sent).toHaveLength(1);

    // After the hour: it goes.
    await handleChangeNotificationEvent(
      env,
      evaluated("chg_1"),
      logger,
      new Date(T0.getTime() + 61 * MINUTE),
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toContain("at sha-2");
  });

  it("counts each kind and each change on its own", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: true });
    insertChange("chg_2");
    insertReview("chg_1", { sha: "sha-1", blocking: ["a"] });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    await handleChangeNotificationEvent(env, githubMerge("chg_2"), logger, T0);
    expect(sent).toHaveLength(3);
  });

  it("never resends a revision whose send errored, but gives the hour back", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    // The mail service may have taken it before the error reached us.
    send.mockRejectedValueOnce(new Error("mail provider timed out"));
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sentStates("chg_1", "merged")).toEqual({ "merge-1": "sent" });
    expect(hourRows("chg_1")).toEqual([]);
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);
    // A later merge commit is not held up by the hour.
    await handleChangeNotificationEvent(env, githubMerge("chg_1", "merge-2"), logger, T0);
    expect(sent).toHaveLength(1);
  });

  it("logs a send error by its name and code, never a message that quotes the address (SI-423)", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    const error = vi.spyOn(logger, "error");
    const warn = vi.spyOn(logger, "warn");
    const info = vi.spyOn(logger, "info");
    try {
      send.mockRejectedValueOnce(
        Object.assign(new Error("recipient jordan@example.test was refused"), {
          code: "E_REFUSED",
        }),
      );
      await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
      expect(error).toHaveBeenCalledWith(
        "Change notification send failed; not retried, as it may have gone out",
        undefined,
        expect.objectContaining({ errorName: "Error", errorCode: "E_REFUSED" }),
      );
      const logged = JSON.stringify([error, warn, info].flatMap((fn): unknown[] => fn.mock.calls));
      expect(logged).not.toContain("jordan@example.test");
      expect(logged).not.toContain("was refused");
    } finally {
      error.mockRestore();
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("gives back only its own hour, never one another delivery holds (SI-362)", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] a"] });
    aroundHourClaim({
      after: () => {
        // Another delivery's token is in the row by the time this one gives
        // back (its hour ran out and the other took it over), and then a clean
        // review lands, so this delivery gives back what it took.
        raw.prepare("UPDATE change_notification_hourly SET token = 'another-delivery'").run();
        insertReview("chg_1", { sha: "sha-2", blocking: [] });
      },
    });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);
    expect(hourRows("chg_1")).toEqual([
      expect.objectContaining({ kind: "review_blocking", token: "another-delivery" }),
    ]);
    expect(sentRevisions("chg_1")).toEqual([]);
  });

  it("lets only one of two deliveries racing for the hour send (SI-362)", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    vi.spyOn(logger, "child").mockReturnValue(logger);
    const info = vi.spyOn(logger, "info");
    info.mockClear();
    // merge-1's delivery has passed every early check and claimed its
    // revision; just before it takes the hour, merge-2's delivery runs from
    // start to end. Both found no hour when they looked.
    aroundHourClaim({
      before: () => handleChangeNotificationEvent(env, githubMerge("chg_1", "merge-2"), logger, T0),
    });
    await handleChangeNotificationEvent(env, githubMerge("chg_1", "merge-1"), logger, T0);
    expect(sent).toHaveLength(1);
    // merge-2 won the hour; merge-1 gave its claim back and sent nothing.
    expect(sentStates("chg_1", "merged")).toEqual({ "merge-2": "sent" });
    expect(hourRows("chg_1")).toHaveLength(1);
    expect(info).toHaveBeenCalledWith("Change notification held back: one already sent this hour");
  });

  it("sends one email when two deliveries for different commits run at once", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    await Promise.all([
      handleChangeNotificationEvent(env, githubMerge("chg_1", "merge-1"), logger, T0),
      handleChangeNotificationEvent(env, githubMerge("chg_1", "merge-2"), logger, T0),
    ]);
    expect(sent).toHaveLength(1);
    expect(sentRevisions("chg_1", "merged")).toHaveLength(1);
  });

  it("still holds back for an hour started in KV before the move to D1, until it ends", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    const ends = T0.getTime() + 30 * MINUTE;
    await kv.put(legacyChangeNotificationHourlyKey("merged", "chg_1"), String(ends));
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);
    expect(sentRevisions("chg_1", "merged")).toEqual([]);
    await handleChangeNotificationEvent(
      env,
      githubMerge("chg_1"),
      logger,
      new Date(T0.getTime() + 31 * MINUTE),
    );
    expect(sent).toHaveLength(1);
    // The hour is now kept in D1 only.
    expect(await kv.get(legacyChangeNotificationHourlyKey("merged", "chg_1"))).toBe(String(ends));
    expect(hourRows("chg_1")).toEqual([
      expect.objectContaining({ kind: "merged", until_ms: T0.getTime() + 91 * MINUTE }),
    ]);
  });

  it("gives the claim and the hour back when a step before the send fails", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    // Building the email fails after the hour was taken.
    aroundHourClaim({
      after: () => {
        throw new Error("template broke");
      },
    });
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);
    expect(sentRevisions("chg_1", "merged")).toEqual([]);
    expect(hourRows("chg_1")).toEqual([]);
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);
  });

  it("links to Settings instead of a signed link on an instance served over http", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    await handleChangeNotificationEvent(
      { ...env, APP_URL: "http://stratum.internal" },
      githubMerge("chg_1"),
      logger,
      T0,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).not.toContain("/notifications/unsubscribe");
    expect(sent[0]?.text).toContain("http://stratum.internal/settings#notifications");
  });
});

describe("claims that were never sent (SI-362)", () => {
  const window = CHANGE_NOTIFICATION_RECLAIM_AFTER_MS;

  it("takes over a claim left 'claimed' past the window and emails it once; not inside it", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    insertReview("chg_1", { sha: "sha-1", blocking: ["[blocker] a"] });
    // A delivery claimed sha-1 at T0 and stopped before the send.
    insertSentRow("chg_1", "review_blocking", "sha-1", "claimed", T0);

    await handleChangeNotificationEvent(
      env,
      evaluated("chg_1"),
      logger,
      new Date(T0.getTime() + window - 1000),
    );
    expect(sent).toHaveLength(0);
    expect(sentStates("chg_1")).toEqual({ "sha-1": "claimed" });

    const later = new Date(T0.getTime() + window + 1000);
    await Promise.all([
      handleChangeNotificationEvent(env, evaluated("chg_1"), logger, later),
      handleChangeNotificationEvent(env, evaluated("chg_1"), logger, later),
    ]);
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, later);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("at sha-1");
    expect(sentStates("chg_1")).toEqual({ "sha-1": "sent" });
  });

  it("never takes over a 'sent' row, however old", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    insertSentRow(
      "chg_1",
      "merged",
      "merge-1",
      "sent",
      new Date(T0.getTime() - 400 * 24 * 60 * MINUTE),
    );
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);
    expect(sentStates("chg_1", "merged")).toEqual({ "merge-1": "sent" });
  });

  it("marks the revision sent before handing the email to the mail service", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    const seen: Array<Record<string, string>> = [];
    send.mockImplementationOnce(async (message: (typeof sent)[number]) => {
      seen.push(sentStates("chg_1", "merged"));
      sent.push(message);
      return { messageId: "m1" };
    });
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);
    expect(seen).toEqual([{ "merge-1": "sent" }]);
  });

  it("sends nothing, and gives the claim and the hour back, when marking it sent fails", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    const prepare = db.prepare.bind(db);
    const failing = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("UPDATE change_notification_sent")) throw new Error("D1 down");
      return prepare(sql);
    });
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(send).not.toHaveBeenCalled();
    expect(sentRevisions("chg_1", "merged")).toEqual([]);
    expect(hourRows("chg_1")).toEqual([]);
    failing.mockRestore();
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);
  });

  it("sends nothing, and leaves the newer claim alone, when its claim was taken over", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    const takenOver = new Date(T0.getTime() + 1000).toISOString();
    // Between this delivery's claim and its send, another delivery takes the
    // claim over (as if this one had stalled past the window).
    aroundHourClaim({
      after: () => {
        raw
          .prepare("UPDATE change_notification_sent SET sent_at = ? WHERE change_id = 'chg_1'")
          .run(takenOver);
      },
    });
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(send).not.toHaveBeenCalled();
    const row = raw
      .prepare("SELECT state, sent_at FROM change_notification_sent WHERE change_id = 'chg_1'")
      .get();
    expect(row).toEqual({ state: "claimed", sent_at: takenOver });
    expect(hourRows("chg_1")).toEqual([]);
  });

  it("removes a deleted project's claims and hours", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sentRevisions("chg_1", "merged")).toEqual(["merge-1"]);
    expect(hourRows("chg_1")).toHaveLength(1);
    const target: DeletionTarget = {
      projectId: "prj_1",
      namespace: "acme",
      slug: "app",
      name: "@acme/app",
      workspaceNames: [],
      forkRepoNames: [],
      projectRepoName: null,
      changeIds: ["chg_1"],
      webhookIds: [],
      issueIds: [],
      nameCollision: false,
    };
    const result = await deleteProjectCascade(
      { ...env, ARTIFACTS: makeArtifactsStub().artifacts } as Env,
      target,
      logger,
    );
    expect(result.success).toBe(true);
    expect(sentRevisions("chg_1", "merged")).toEqual([]);
    expect(hourRows("chg_1")).toEqual([]);
  });
});

describe("who is emailed", () => {
  it("sends nothing once the owner can no longer read the project", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    raw.prepare("DELETE FROM org_members WHERE user_id = 'usr_jordan'").run();
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(0);

    // Back in the org: the next merge email goes out.
    raw
      .prepare(
        "INSERT INTO org_members (org_id, user_id, role) VALUES ('org_acme', 'usr_jordan', 'member')",
      )
      .run();
    await handleChangeNotificationEvent(env, githubMerge("chg_1"), logger, T0);
    expect(sent).toHaveLength(1);
  });

  it("sends nothing to a disabled account or an address that is not one", async () => {
    insertUser("usr_gone", "gone@example.test", { disabled: true });
    insertUser("usr_bad", "not-an-address");
    raw
      .prepare(
        "INSERT INTO org_members (org_id, user_id, role) VALUES ('org_acme', 'usr_gone', 'member'), ('org_acme', 'usr_bad', 'member')",
      )
      .run();
    insertChange("chg_gone", { owner: "usr_gone" });
    insertChange("chg_bad", { owner: "usr_bad" });
    await setPrefs("usr_gone", { reviewBlocking: true, merged: true });
    await setPrefs("usr_bad", { reviewBlocking: true, merged: true });
    await handleChangeNotificationEvent(env, githubMerge("chg_gone"), logger, T0);
    await handleChangeNotificationEvent(env, githubMerge("chg_bad"), logger, T0);
    expect(sent).toHaveLength(0);
    expect(hasVerifiedEmail({ email: "a@b.co" })).toBe(true);
  });

  it("sends nothing without email configured or a public URL", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: false, merged: true });
    await handleChangeNotificationEvent(
      { ...env, APP_URL: undefined },
      githubMerge("chg_1"),
      logger,
      T0,
    );
    await handleChangeNotificationEvent(
      { ...env, EMAIL: undefined },
      githubMerge("chg_1"),
      logger,
      T0,
    );
    expect(sent).toHaveLength(0);
  });
});

describe("the email", () => {
  it("escapes the change's title and keeps the subject to one line", () => {
    const mail = getChangeNotificationEmail({
      kind: "merged",
      changeTitle: '<img src=x onerror="alert(1)">\r\nBcc: evil@example.test',
      projectRef: "acme/app",
      changeUrl: `${ORIGIN}/changes/chg_1`,
      settingsUrl: `${ORIGIN}/settings#notifications`,
    });
    expect(mail.html).not.toContain("<img src=x");
    expect(mail.html).toContain("&lt;img src=x");
    expect(mail.subject).not.toMatch(/[\r\n]/);
    // No signing secret: the way off is Settings.
    expect(mail.text).toContain(
      `Turn these emails off in Settings: ${ORIGIN}/settings#notifications`,
    );
  });
});

describe("the unsubscribe link", () => {
  function get(url: string): Promise<Response> {
    return Promise.resolve(notificationUnsubscribeRouter.fetch(new Request(url), env));
  }
  function post(fields: URLSearchParams): Promise<Response> {
    return Promise.resolve(
      notificationUnsubscribeRouter.fetch(
        new Request(`${ORIGIN}/notifications/unsubscribe`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Origin: ORIGIN,
          },
          body: fields.toString(),
        }),
        env,
      ),
    );
  }

  it("shows a confirm page on GET, and turns that one kind off on POST", async () => {
    // The link is signed at T0 and checked against the route's clock, so both
    // run on the same fixed clock; otherwise the test fails once T0 is 30 days old.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: true });
    insertReview("chg_1", { sha: "sha-1", blocking: ["a"] });
    await handleChangeNotificationEvent(env, evaluated("chg_1"), logger, T0);
    const link = linkFrom(sent[0] ?? { text: "" });
    expect(sent[0]?.html).toContain("Turn these emails off</a>");

    const page = await get(link);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('action="/notifications/unsubscribe"');
    // A GET changes nothing: link scanners follow links.
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: true,
      merged: true,
    });

    const fields = new URL(link).searchParams;
    const done = await post(fields);
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Emails turned off");
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: false,
      merged: true,
    });
    // Idempotent.
    expect((await post(fields)).status).toBe(200);
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: false,
      merged: true,
    });
  });

  it("refuses a tampered link, and changes nothing", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: true });
    await setPrefs("usr_owner", { reviewBlocking: true, merged: true });
    const link = await buildUnsubscribeUrl(SECRET, ORIGIN, {
      userId: "usr_jordan",
      kind: "review_blocking",
    });
    if (link === null) throw new Error("no link");
    const fields = new URL(link).searchParams;

    for (const [name, value] of [
      ["k", "merged"],
      ["u", "usr_owner"],
      ["e", String(Number(fields.get("e")) + 86400)],
      ["s", `${fields.get("s")?.slice(0, -1)}${fields.get("s")?.endsWith("A") ? "B" : "A"}`],
    ] as const) {
      const tampered = new URLSearchParams(fields);
      tampered.set(name, value);
      const page = await get(`${ORIGIN}/notifications/unsubscribe?${tampered.toString()}`);
      expect(page.status).toBe(400);
      expect(await page.text()).toContain("This link doesn’t work");
      expect((await post(tampered)).status).toBe(400);
    }
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: true,
      merged: true,
    });
    expect(await getChangeNotificationPrefs(env, "usr_owner", logger)).toEqual({
      reviewBlocking: true,
      merged: true,
    });
  });

  it("refuses an expired link, and one signed with another secret", async () => {
    const old = new Date(Date.now() - (UNSUBSCRIBE_LINK_TTL_SECONDS + 60) * 1000);
    const expired = await buildUnsubscribeUrl(SECRET, ORIGIN, {
      userId: "usr_jordan",
      kind: "merged",
      now: old,
    });
    if (expired === null) throw new Error("no link");
    const params = Object.fromEntries(new URL(expired).searchParams);
    expect(await verifyUnsubscribe(SECRET, params)).toEqual({ valid: false, why: "expired" });
    expect((await get(expired)).status).toBe(400);

    const other = await buildUnsubscribeUrl("another-secret", ORIGIN, {
      userId: "usr_jordan",
      kind: "merged",
    });
    if (other === null) throw new Error("no link");
    expect(
      await verifyUnsubscribe(SECRET, Object.fromEntries(new URL(other).searchParams)),
    ).toEqual({ valid: false, why: "bad_signature" });
    expect(
      await verifyUnsubscribe(undefined, Object.fromEntries(new URL(other).searchParams)),
    ).toEqual({ valid: false, why: "unavailable" });
    expect(
      await buildUnsubscribeUrl(undefined, ORIGIN, { userId: "u", kind: "merged" }),
    ).toBeNull();
    expect(await verifyUnsubscribe(SECRET, { u: "u", k: "everything", e: "1", s: "x" })).toEqual({
      valid: false,
      why: "malformed",
    });
  });

  it("refuses a cross-site POST", async () => {
    const link = await buildUnsubscribeUrl(SECRET, ORIGIN, {
      userId: "usr_jordan",
      kind: "merged",
    });
    if (link === null) throw new Error("no link");
    const res = await notificationUnsubscribeRouter.fetch(
      new Request(`${ORIGIN}/notifications/unsubscribe`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://evil.example",
        },
        body: new URL(link).searchParams.toString(),
      }),
      env,
    );
    expect(res.status).toBe(403);
  });
});

describe("the settings store (SI-354)", () => {
  it("turns off two kinds at once without either undoing the other", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: true });
    // Each read sees both on; neither write may restore the other's kind.
    const [a, b] = await Promise.all([
      turnOffChangeNotification(env, "usr_jordan", "review_blocking", logger, T0),
      turnOffChangeNotification(env, "usr_jordan", "merged", logger, T0),
    ]);
    expect([a, b]).toEqual([true, true]);
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: false,
      merged: false,
    });
  });

  it("changes only its own kind in a row a Settings save made", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: true });
    await turnOffChangeNotification(env, "usr_jordan", "review_blocking", logger, T0);
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: false,
      merged: true,
    });
  });

  it("still reads settings saved to KV before the move, and moves them on the next write", async () => {
    await kv.put(
      legacyChangeNotificationPrefsKey("usr_jordan"),
      JSON.stringify({ reviewBlocking: true, merged: true }),
    );
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: true,
      merged: true,
    });
    // An unsubscribe keeps the other kind from the old record.
    expect(await turnOffChangeNotification(env, "usr_jordan", "merged", logger, T0)).toBe(true);
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: true,
      merged: false,
    });
    expect(await kv.get(legacyChangeNotificationPrefsKey("usr_jordan"))).toBeNull();
  });

  it("turns a kind off in a saved row even when KV cannot be read", async () => {
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: true });
    vi.spyOn(kv, "get").mockRejectedValue(new Error("KV unavailable"));
    expect(await turnOffChangeNotification(env, "usr_jordan", "merged", logger, T0)).toBe(true);
    vi.restoreAllMocks();
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: true,
      merged: false,
    });
  });

  it("seeds the other kind off when there is no row and KV cannot be read", async () => {
    await kv.put(
      legacyChangeNotificationPrefsKey("usr_jordan"),
      JSON.stringify({ reviewBlocking: true, merged: true }),
    );
    const realGet = kv.get.bind(kv);
    const failing = {
      ...kv,
      get: async (key: string) => {
        if (key === legacyChangeNotificationPrefsKey("usr_jordan")) {
          throw new Error("KV unavailable");
        }
        return realGet(key);
      },
    } as unknown as KVNamespace;
    const withFailingKv = { ...env, STATE: failing };
    expect(await turnOffChangeNotification(withFailingKv, "usr_jordan", "merged", logger, T0)).toBe(
      true,
    );
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: false,
      merged: false,
    });
  });

  it("reads as off with no row and no old record, and null when D1 cannot be read", async () => {
    expect(await getChangeNotificationPrefs(env, "usr_owner", logger)).toEqual({
      reviewBlocking: false,
      merged: false,
    });
    const broken = { ...env, DB: {} as D1Database };
    expect(await getChangeNotificationPrefs(broken, "usr_owner", logger)).toBeNull();
    expect(await turnOffChangeNotification(broken, "usr_owner", "merged", logger, T0)).toBe(false);
    expect(
      await setChangeNotificationPrefs(
        broken,
        "usr_owner",
        { reviewBlocking: true, merged: true },
        logger,
      ),
    ).toBe(false);
  });

  it("keeps the saved row when the old KV record cannot be removed", async () => {
    vi.spyOn(kv, "delete").mockRejectedValue(new Error("KV unavailable"));
    await setPrefs("usr_jordan", { reviewBlocking: true, merged: false });
    expect(await turnOffChangeNotification(env, "usr_jordan", "review_blocking", logger, T0)).toBe(
      true,
    );
    expect(await getChangeNotificationPrefs(env, "usr_jordan", logger)).toEqual({
      reviewBlocking: false,
      merged: false,
    });
  });
});
