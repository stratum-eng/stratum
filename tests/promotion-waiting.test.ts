/**
 * SI-54: a change only a person may promote, refused to an agent, is recorded
 * on the change, its person is emailed once, and reminded once a day later.
 * Against real SQLite with every migration, so the SQL is the production SQL.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getPromotionWaitingEmail, promotionWaitReasonText } from "../src/email/templates";
import {
  changePageUrl,
  PROMOTION_NOTICE_RETRY_AFTER_MS,
  PROMOTION_REMINDER_AFTER_MS,
  recordPromotionWaiting,
  sweepPromotionReminders,
} from "../src/services/promotion-waiting";
import { getChange, updateChangeStatus } from "../src/storage/changes";
import type { Env } from "../src/types";
import { createLogger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ requestId: "test" });
const T0 = new Date("2026-12-06T12:00:00.000Z");

let db: D1Database;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let sent: Array<{ to: string; subject: string; text: string; html: string }>;
let send: ReturnType<typeof vi.fn>;

function env(withEmail = true): Pick<Env, "DB" | "EMAIL" | "EMAIL_FROM_ADDRESS"> {
  return withEmail
    ? {
        DB: db,
        EMAIL: { send } as unknown as NonNullable<Env["EMAIL"]>,
        EMAIL_FROM_ADDRESS: "noreply@stratum.test",
      }
    : { DB: db };
}

function insertChange(
  id: string,
  opts: { status?: string; evaluatedSha?: string; title?: string | null } = {},
): void {
  raw
    .prepare(
      `INSERT INTO changes (id, project, project_id, workspace, title, status, evaluated_sha)
       VALUES (?, '@acme/app', 'prj_1', 'ws-ci', ?, ?, ?)`,
    )
    .run(
      id,
      opts.title === undefined ? "Deploy the CI executor from GitHub Actions" : opts.title,
      opts.status ?? "accepted",
      opts.evaluatedSha ?? "sha-1",
    );
}

function record(
  changeId: string,
  overrides: Partial<Parameters<typeof recordPromotionWaiting>[2]> = {},
) {
  return recordPromotionWaiting(env(), logger, {
    changeId,
    sha: "sha-1",
    reason: "github_workflows",
    userId: "usr_jordan",
    changeUrl: `https://app.stratum.test/changes/${changeId}`,
    changeTitle: "Deploy the CI executor from GitHub Actions",
    projectRef: "@acme/app",
    now: T0,
    ...overrides,
  });
}

function attempted(id: string): string | null {
  const row = raw
    .prepare("SELECT promotion_notice_attempted_at AS at FROM changes WHERE id = ?")
    .get(id) as { at: string | null };
  return row.at;
}

function columns(id: string) {
  return raw
    .prepare(
      `SELECT promotion_waiting_since AS since, promotion_waiting_sha AS sha,
              promotion_waiting_reason AS reason, promotion_notified_at AS notified,
              promotion_reminded_at AS reminded
       FROM changes WHERE id = ?`,
    )
    .get(id) as Record<string, string | null>;
}

beforeEach(async () => {
  const made = makeSqliteD1();
  db = made.db;
  raw = made.raw;
  sent = [];
  send = vi.fn(async (message: { to: string; subject: string; text: string; html: string }) => {
    sent.push(message);
  });
  await db
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .bind("usr_jordan", "jordan@example.test", "jordan", "hash")
    .run();
});

describe("the promotion-waiting email", () => {
  it("names the change, why a person has to promote it, and where", () => {
    const mail = getPromotionWaitingEmail({
      changeTitle: "Deploy the CI executor",
      projectRef: "@acme/app",
      changeUrl: "https://app.stratum.test/changes/chg_1",
      reason: "github_workflows",
      reminder: false,
    });
    expect(mail.subject).toBe("Waiting on you to promote: Deploy the CI executor");
    expect(mail.text).toContain("An agent or API connection acting for you tried to promote");
    expect(mail.text).toContain(promotionWaitReasonText("github_workflows"));
    expect(mail.text).toContain("Review and promote it: https://app.stratum.test/changes/chg_1");
    expect(mail.html).toContain('href="https://app.stratum.test/changes/chg_1"');
  });

  it("says it is a reminder the second time, and escapes the change's title", () => {
    const mail = getPromotionWaitingEmail({
      changeTitle: "<b>Edit policy</b>",
      projectRef: "@acme/app",
      changeUrl: "https://app.stratum.test/changes/chg_1",
      reason: "protected_config",
      reminder: true,
    });
    expect(mail.subject).toBe("Still waiting on you to promote: <b>Edit policy</b>");
    expect(mail.text).toContain("has been waiting a day");
    expect(mail.text).toContain("merge-protection config");
    expect(mail.html).not.toContain("<b>Edit policy</b>");
    expect(mail.html).toContain("&lt;b&gt;Edit policy&lt;/b&gt;");
  });
});

describe("changePageUrl", () => {
  it("prefers APP_URL and falls back to the request's origin", () => {
    expect(
      changePageUrl({ APP_URL: "https://app.example.com/" }, "http://worker.internal/x", "chg_1"),
    ).toBe("https://app.example.com/changes/chg_1");
    expect(changePageUrl({}, "https://app.stratum.test/api/changes/chg_1/github-pr", "chg_1")).toBe(
      "https://app.stratum.test/changes/chg_1",
    );
    expect(changePageUrl({ APP_URL: "not a url" }, "https://app.stratum.test/a", "chg_1")).toBe(
      "https://app.stratum.test/changes/chg_1",
    );
  });
});

describe("recordPromotionWaiting", () => {
  it("records the refusal on the change and emails the person once", async () => {
    insertChange("chg_1");
    expect(await record("chg_1")).toEqual({ recorded: true, notified: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("jordan@example.test");
    expect(sent[0]?.subject).toBe(
      "Waiting on you to promote: Deploy the CI executor from GitHub Actions",
    );
    expect(columns("chg_1")).toEqual({
      since: T0.toISOString(),
      sha: "sha-1",
      reason: "github_workflows",
      notified: T0.toISOString(),
      reminded: null,
    });

    // The change reads it back.
    const change = await getChange(db, logger, "chg_1");
    expect(change.success && change.data.promotionWaiting).toEqual({
      since: T0.toISOString(),
      reason: "github_workflows",
      sha: "sha-1",
      userId: "usr_jordan",
      notifiedAt: T0.toISOString(),
    });
  });

  it("sends nothing more when an agent retries the same revision, and keeps the first time", async () => {
    insertChange("chg_1");
    await record("chg_1");
    const later = new Date(T0.getTime() + 60_000);
    expect(await record("chg_1", { now: later })).toEqual({ recorded: true, notified: false });
    expect(sent).toHaveLength(1);
    expect(columns("chg_1").since).toBe(T0.toISOString());
  });

  it("starts over for a new evaluated revision", async () => {
    insertChange("chg_1");
    await record("chg_1");
    raw.prepare("UPDATE changes SET evaluated_sha = 'sha-2' WHERE id = 'chg_1'").run();
    const later = new Date(T0.getTime() + 3_600_000);
    expect(await record("chg_1", { sha: "sha-2", now: later })).toEqual({
      recorded: true,
      notified: true,
    });
    expect(sent).toHaveLength(2);
    expect(columns("chg_1")).toMatchObject({ since: later.toISOString(), sha: "sha-2" });
  });

  it("records nothing for a change no longer accepted at that revision", async () => {
    insertChange("chg_rejected", { status: "rejected" });
    insertChange("chg_moved", { evaluatedSha: "sha-9" });
    expect(await record("chg_rejected")).toEqual({ recorded: false, notified: false });
    expect(await record("chg_moved")).toEqual({ recorded: false, notified: false });
    expect(sent).toEqual([]);
  });

  it("records without sending when email is not configured, and sends on the next refusal once it is", async () => {
    insertChange("chg_1");
    const result = await recordPromotionWaiting(env(false), logger, {
      changeId: "chg_1",
      sha: "sha-1",
      reason: "protected_config",
      userId: "usr_jordan",
      changeUrl: "https://app.stratum.test/changes/chg_1",
      changeTitle: "t",
      projectRef: "@acme/app",
      now: T0,
    });
    expect(result).toEqual({ recorded: true, notified: false });
    expect(columns("chg_1").notified).toBeNull();
    expect((await record("chg_1")).notified).toBe(true);
  });

  it("gives the claim back when the send fails, so the next refusal tries again", async () => {
    insertChange("chg_1");
    send.mockRejectedValueOnce(new Error("mail is down"));
    expect(await record("chg_1")).toEqual({ recorded: true, notified: false });
    expect(columns("chg_1").notified).toBeNull();
    expect((await record("chg_1")).notified).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("logs a failed send by its name and code, never a message that quotes the address (SI-423)", async () => {
    insertChange("chg_1");
    const error = vi.spyOn(logger, "error");
    const warn = vi.spyOn(logger, "warn");
    const info = vi.spyOn(logger, "info");
    try {
      send.mockRejectedValueOnce(new TypeError("cannot deliver to jordan@example.test"));
      expect(await record("chg_1")).toEqual({ recorded: true, notified: false });
      expect(error).toHaveBeenCalledWith("Promotion notice failed to send", undefined, {
        changeId: "chg_1",
        reminder: false,
        errorName: "TypeError",
      });
      const logged = JSON.stringify([error, warn, info].flatMap((fn): unknown[] => fn.mock.calls));
      expect(logged).not.toContain("jordan@example.test");
      expect(logged).not.toContain("cannot deliver");
    } finally {
      error.mockRestore();
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("does not throw when the database fails while claiming the send", async () => {
    insertChange("chg_1");
    const failing = env();
    const realPrepare = db.prepare.bind(db);
    failing.DB = {
      prepare: (sql: string) => {
        if (sql.includes("SET promotion_notified_at = ?")) throw new Error("D1 is down");
        return realPrepare(sql);
      },
    } as unknown as D1Database;
    const result = await recordPromotionWaiting(failing, logger, {
      changeId: "chg_1",
      sha: "sha-1",
      reason: "github_workflows",
      userId: "usr_jordan",
      changeUrl: "https://app.stratum.test/changes/chg_1",
      changeTitle: "t",
      projectRef: "@acme/app",
      now: T0,
    });
    expect(result).toEqual({ recorded: true, notified: false });
    expect(sent).toEqual([]);
  });

  it("keeps the first person for a revision when someone else retries it", async () => {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind("usr_sam", "sam@example.test", "sam", "hash2")
      .run();
    insertChange("chg_1");
    send.mockRejectedValueOnce(new Error("mail is down"));
    await record("chg_1");
    // Sam's agent retries the same revision: the notice is still Jordan's.
    expect((await record("chg_1", { userId: "usr_sam" })).notified).toBe(true);
    expect(sent.map((m) => m.to)).toEqual(["jordan@example.test"]);
    const change = await getChange(db, logger, "chg_1");
    expect(change.success && change.data.promotionWaiting?.userId).toBe("usr_jordan");

    // A new revision is a new question, asked by whoever asks it.
    raw.prepare("UPDATE changes SET evaluated_sha = 'sha-2' WHERE id = 'chg_1'").run();
    await record("chg_1", { sha: "sha-2", userId: "usr_sam" });
    expect(sent.map((m) => m.to)).toEqual(["jordan@example.test", "sam@example.test"]);
  });

  it("gives the claim back when the recipient cannot be read", async () => {
    insertChange("chg_1");
    const failing = env();
    const realPrepare = db.prepare.bind(db);
    failing.DB = {
      prepare: (sql: string) => {
        if (sql.includes("FROM users")) throw new Error("D1 is down");
        return realPrepare(sql);
      },
    } as unknown as D1Database;
    const result = await recordPromotionWaiting(failing, logger, {
      changeId: "chg_1",
      sha: "sha-1",
      reason: "github_workflows",
      userId: "usr_jordan",
      changeUrl: "https://app.stratum.test/changes/chg_1",
      changeTitle: "t",
      projectRef: "@acme/app",
      now: T0,
    });
    expect(result).toEqual({ recorded: true, notified: false });
    expect(columns("chg_1").notified).toBeNull();
    expect(sent).toEqual([]);
  });

  it("does not send to someone it cannot find, and does not claim the send", async () => {
    insertChange("chg_1");
    expect(await record("chg_1", { userId: "usr_gone" })).toEqual({
      recorded: true,
      notified: false,
    });
    expect(columns("chg_1").notified).toBeNull();
  });

  it("is forgotten once the change is promoted", async () => {
    insertChange("chg_1");
    await record("chg_1");
    const promoted = await updateChangeStatus(db, logger, "chg_1", "promoted");
    expect(promoted.success).toBe(true);
    expect(columns("chg_1")).toEqual({
      since: null,
      sha: null,
      reason: null,
      notified: null,
      reminded: null,
    });
  });
});

describe("sweepPromotionReminders", () => {
  const dayLater = new Date(T0.getTime() + PROMOTION_REMINDER_AFTER_MS);

  it("reminds once, a day after the first notice", async () => {
    insertChange("chg_1");
    await record("chg_1");

    expect(
      await sweepPromotionReminders(env(), logger, new Date(dayLater.getTime() - 60_000)),
    ).toEqual({ notified: 0, reminded: 0 });
    expect(await sweepPromotionReminders(env(), logger, dayLater)).toEqual({
      notified: 0,
      reminded: 1,
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]?.subject).toBe(
      "Still waiting on you to promote: Deploy the CI executor from GitHub Actions",
    );
    expect(sent[1]?.text).toContain("https://app.stratum.test/changes/chg_1");
    expect(columns("chg_1").reminded).toBe(dayLater.toISOString());

    // Only once.
    const twoDays = new Date(dayLater.getTime() + PROMOTION_REMINDER_AFTER_MS);
    expect(await sweepPromotionReminders(env(), logger, twoDays)).toEqual({
      notified: 0,
      reminded: 0,
    });
    expect(sent).toHaveLength(2);
  });

  it("does not remind about a change that moved on", async () => {
    insertChange("chg_rejected");
    insertChange("chg_reevaluated");
    await record("chg_rejected");
    await record("chg_reevaluated");
    raw.prepare("UPDATE changes SET status = 'rejected' WHERE id = 'chg_rejected'").run();
    raw.prepare("UPDATE changes SET evaluated_sha = 'sha-2' WHERE id = 'chg_reevaluated'").run();
    sent.length = 0;

    expect(await sweepPromotionReminders(env(), logger, dayLater)).toEqual({
      notified: 0,
      reminded: 0,
    });
    expect(sent).toEqual([]);
  });

  it("sends a first notice that never went out, then reminds a day after it", async () => {
    insertChange("chg_1");
    send.mockRejectedValueOnce(new Error("mail is down"));
    expect((await record("chg_1")).notified).toBe(false);
    expect(sent).toEqual([]);

    // A sweep right after the failure leaves it a while.
    const fiveMinutes = new Date(T0.getTime() + 5 * 60_000);
    expect(await sweepPromotionReminders(env(), logger, fiveMinutes)).toEqual({
      notified: 0,
      reminded: 0,
    });

    // A later sweep, not the next refusal, tells the person.
    const retried = new Date(T0.getTime() + PROMOTION_NOTICE_RETRY_AFTER_MS);
    expect(await sweepPromotionReminders(env(), logger, retried)).toEqual({
      notified: 1,
      reminded: 0,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe(
      "Waiting on you to promote: Deploy the CI executor from GitHub Actions",
    );
    expect(columns("chg_1").notified).toBe(retried.toISOString());
    expect(attempted("chg_1")).toBeNull();

    // The reminder counts from when the notice actually went out.
    expect(await sweepPromotionReminders(env(), logger, dayLater)).toEqual({
      notified: 0,
      reminded: 0,
    });
    const dayAfterNotice = new Date(retried.getTime() + PROMOTION_REMINDER_AFTER_MS);
    expect(await sweepPromotionReminders(env(), logger, dayAfterNotice)).toEqual({
      notified: 0,
      reminded: 1,
    });
  });

  it("sends a first notice recorded while email was not configured", async () => {
    insertChange("chg_unsent");
    await recordPromotionWaiting(env(false), logger, {
      changeId: "chg_unsent",
      sha: "sha-1",
      reason: "github_workflows",
      userId: "usr_jordan",
      changeUrl: "https://app.stratum.test/changes/chg_unsent",
      changeTitle: "t",
      projectRef: "@acme/app",
      now: T0,
    });
    expect(await sweepPromotionReminders(env(), logger, T0)).toEqual({
      notified: 1,
      reminded: 0,
    });
    expect(sent[0]?.text).toContain("https://app.stratum.test/changes/chg_unsent");
  });

  it("skips a recipient who no longer exists, so they cannot fill the batch", async () => {
    for (let i = 0; i < 30; i++) {
      insertChange(`chg_gone_${String(i).padStart(2, "0")}`);
      await record(`chg_gone_${String(i).padStart(2, "0")}`, { userId: "usr_gone" });
    }
    insertChange("chg_live");
    await record("chg_live", { now: new Date(T0.getTime() + 60_000) });
    sent.length = 0;

    const later = new Date(dayLater.getTime() + 60_000);
    expect(await sweepPromotionReminders(env(), logger, later)).toEqual({
      notified: 0,
      reminded: 1,
    });
    expect(sent.map((m) => m.to)).toEqual(["jordan@example.test"]);
  });

  it("puts notices that keep failing behind the rest, so they cannot fill the batch", async () => {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind("usr_bounce", "bounce@example.test", "bounce", "hash3")
      .run();
    send.mockImplementation(
      async (message: { to: string; subject: string; text: string; html: string }) => {
        if (message.to === "bounce@example.test") throw new Error("mailbox rejects");
        sent.push(message);
      },
    );
    for (let i = 0; i < 30; i++) {
      const id = `chg_bounce_${String(i).padStart(2, "0")}`;
      insertChange(id);
      await record(id, { userId: "usr_bounce" });
    }
    // Recorded later, while email was down, so it has never been tried.
    insertChange("chg_fresh");
    await recordPromotionWaiting(env(false), logger, {
      changeId: "chg_fresh",
      sha: "sha-1",
      reason: "github_workflows",
      userId: "usr_jordan",
      changeUrl: "https://app.stratum.test/changes/chg_fresh",
      changeTitle: "t",
      projectRef: "@acme/app",
      now: new Date(T0.getTime() + 60_000),
    });

    const retried = new Date(T0.getTime() + PROMOTION_NOTICE_RETRY_AFTER_MS + 60_000);
    expect(await sweepPromotionReminders(env(), logger, retried)).toEqual({
      notified: 1,
      reminded: 0,
    });
    expect(sent.map((m) => m.to)).toEqual(["jordan@example.test"]);
    expect(columns("chg_fresh").notified).toBe(retried.toISOString());
  });

  it("claims nothing for a change re-evaluated after the sweep read it", async () => {
    insertChange("chg_1");
    await record("chg_1");
    sent.length = 0;
    // Re-evaluated at another revision between the sweep's read and its claim.
    const racing = env();
    const realPrepare = db.prepare.bind(db);
    racing.DB = {
      prepare: (sql: string) => {
        if (sql.includes("SET promotion_reminded_at = ?")) {
          raw.prepare("UPDATE changes SET evaluated_sha = 'sha-2' WHERE id = 'chg_1'").run();
        }
        return realPrepare(sql);
      },
    } as unknown as D1Database;
    expect(await sweepPromotionReminders(racing, logger, dayLater)).toEqual({
      notified: 0,
      reminded: 0,
    });
    expect(sent).toEqual([]);
    expect(columns("chg_1").reminded).toBeNull();
  });

  it("falls back to the workspace's name for a change with no title", async () => {
    insertChange("chg_1", { title: null });
    await record("chg_1");
    await sweepPromotionReminders(env(), logger, dayLater);
    expect(sent[1]?.subject).toBe("Still waiting on you to promote: ws-ci");
  });

  it("does nothing without email", async () => {
    insertChange("chg_1");
    await record("chg_1");
    expect(await sweepPromotionReminders(env(false), logger, dayLater)).toEqual({
      notified: 0,
      reminded: 0,
    });
  });
});
