/**
 * A change waiting on a person to promote it (SI-54).
 *
 * A change that edits GitHub workflows or the project's merge-protection
 * config can only be promoted by a person signed in to Stratum: an agent's
 * attempt is refused (see `promotionNeedsPerson` in routes/changes.ts). Before
 * this, nobody was told, and such changes sat until someone noticed. Now the
 * refusal is recorded on the change, the person behind the credential that
 * asked is emailed at once, and once more if it still waits a day later. The
 * gate itself is unchanged: this only tells someone it is there.
 *
 * Everything is about one evaluated revision. A new evaluation is a different
 * question, and a promotion clears it (storage/changes.ts).
 */
import { getPromotionWaitingEmail } from "../email/templates";
import { getUser } from "../storage/users";
import type { Env, PromotionWaitReason } from "../types";
import { errorKind } from "../utils/error-fields";
import type { Logger } from "../utils/logger";

/** How long a change waits before the one reminder. */
export const PROMOTION_REMINDER_AFTER_MS = 24 * 60 * 60 * 1000;
/** Notices sent per sweep, of each kind: the sweep runs every five minutes. */
const REMINDER_BATCH = 25;
/** How long the sweep leaves a change whose notice failed before trying it again. */
export const PROMOTION_NOTICE_RETRY_AFTER_MS = 15 * 60 * 1000;

type MailEnv = Pick<Env, "DB" | "EMAIL" | "EMAIL_FROM_ADDRESS">;

/** The change page's address, from `APP_URL` or the request that was refused. */
export function changePageUrl(
  env: Pick<Env, "APP_URL">,
  requestUrl: string,
  changeId: string,
): string {
  const configured = env.APP_URL?.trim();
  let origin: string;
  try {
    origin = new URL(configured && configured.length > 0 ? configured : requestUrl).origin;
  } catch {
    origin = new URL(requestUrl).origin;
  }
  return `${origin}/changes/${encodeURIComponent(changeId)}`;
}

/**
 * Records that a person has to promote `changeId` at `sha`, and emails
 * `userId` the first time for that revision. A repeat refusal for the same
 * revision keeps the first time and the first person, and sends nothing more.
 * Never throws: a failure to record or send is logged and the refusal stands
 * either way. A notice that could not go out is retried by the sweep.
 */
export async function recordPromotionWaiting(
  env: MailEnv,
  logger: Logger,
  args: {
    changeId: string;
    sha: string;
    reason: PromotionWaitReason;
    userId: string;
    changeUrl: string;
    changeTitle: string;
    projectRef: string;
    now?: Date;
  },
): Promise<{ recorded: boolean; notified: boolean }> {
  const now = (args.now ?? new Date()).toISOString();
  try {
    // A new revision starts over: new time and person, not yet notified or
    // reminded. The same revision keeps its first person with its send times,
    // so a second writer's retry cannot take over a notice someone else got.
    // In an UPDATE every expression reads the row as it was, so the CASEs
    // compare against the old sha.
    // Plain positional parameters, repeated, rather than numbered ones:
    // older node:sqlite (the engines floor's tests) refuses a reused `?1`.
    const written = await env.DB.prepare(
      `UPDATE changes SET
         promotion_waiting_since = CASE WHEN promotion_waiting_sha IS ?
           THEN COALESCE(promotion_waiting_since, ?) ELSE ? END,
         promotion_notified_at = CASE WHEN promotion_waiting_sha IS ?
           THEN promotion_notified_at ELSE NULL END,
         promotion_reminded_at = CASE WHEN promotion_waiting_sha IS ?
           THEN promotion_reminded_at ELSE NULL END,
         promotion_notice_attempted_at = CASE WHEN promotion_waiting_sha IS ?
           THEN promotion_notice_attempted_at ELSE NULL END,
         promotion_waiting_user_id = CASE WHEN promotion_waiting_sha IS ?
           THEN COALESCE(promotion_waiting_user_id, ?) ELSE ? END,
         promotion_waiting_url = CASE WHEN promotion_waiting_sha IS ?
           THEN COALESCE(promotion_waiting_url, ?) ELSE ? END,
         promotion_waiting_sha = ?,
         promotion_waiting_reason = ?
       WHERE id = ? AND status = 'accepted' AND evaluated_sha = ?`,
    )
      .bind(
        // promotion_waiting_since
        args.sha,
        now,
        now,
        // promotion_notified_at, promotion_reminded_at, promotion_notice_attempted_at
        args.sha,
        args.sha,
        args.sha,
        // promotion_waiting_user_id
        args.sha,
        args.userId,
        args.userId,
        // promotion_waiting_url
        args.sha,
        args.changeUrl,
        args.changeUrl,
        // promotion_waiting_sha, promotion_waiting_reason
        args.sha,
        args.reason,
        // WHERE
        args.changeId,
        args.sha,
      )
      .run();
    if ((written.meta?.changes ?? 0) === 0) {
      return { recorded: false, notified: false };
    }
  } catch (error) {
    logger.error("Could not record that a change waits on a person to promote it", undefined, {
      changeId: args.changeId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { recorded: false, notified: false };
  }

  const notified = await sendOnce(env, logger, {
    changeId: args.changeId,
    sha: args.sha,
    column: "promotion_notified_at",
    now,
    email: {
      changeTitle: args.changeTitle,
      projectRef: args.projectRef,
      changeUrl: args.changeUrl,
      reason: args.reason,
      reminder: false,
    },
  });
  return { recorded: true, notified };
}

/**
 * Claims the send in `column` with a conditional write, so two refusals (or
 * two sweeps) at once send one mail, then sends it to the person the record
 * names. Anything that fails after the claim gives it back, so the next
 * refusal or sweep tries again.
 */
async function sendOnce(
  env: MailEnv,
  logger: Logger,
  args: {
    changeId: string;
    sha: string;
    column: "promotion_notified_at" | "promotion_reminded_at";
    now: string;
    email: Parameters<typeof getPromotionWaitingEmail>[0];
  },
): Promise<boolean> {
  // Never throws: a failed write or send here must not change the answer the
  // caller is giving (a refusal, or the rest of a sweep).
  try {
    return await claimAndSend(env, logger, args);
  } catch (error) {
    logger.error("Promotion notice could not be sent", undefined, {
      changeId: args.changeId,
      reminder: args.email.reminder,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function claimAndSend(
  env: MailEnv,
  logger: Logger,
  args: Parameters<typeof sendOnce>[2],
): Promise<boolean> {
  const from = env.EMAIL_FROM_ADDRESS;
  if (!env.EMAIL || !from) {
    logger.info("Promotion notice not sent: email is not configured", { changeId: args.changeId });
    return false;
  }
  // Only these two literal column names reach the SQL.
  const column =
    args.column === "promotion_notified_at" ? "promotion_notified_at" : "promotion_reminded_at";
  // The claim holds only while the record is still about the change as it
  // stands: accepted, at the revision the record is for. A change that was
  // re-evaluated or moved on between a sweep's read and this write is skipped.
  const claimed = await env.DB.prepare(
    `UPDATE changes SET ${column} = ?
     WHERE id = ? AND promotion_waiting_sha = ? AND ${column} IS NULL
       AND status = 'accepted' AND evaluated_sha = promotion_waiting_sha`,
  )
    .bind(args.now, args.changeId, args.sha)
    .run();
  if ((claimed.meta?.changes ?? 0) === 0) return false;

  try {
    if (await deliver(env.EMAIL, from, env.DB, logger, args)) {
      await clearFailedAttempt(env.DB, logger, args.changeId);
      return true;
    }
  } catch (error) {
    // Name and code only: the mail binding's message can quote the address.
    logger.error("Promotion notice failed to send", undefined, {
      changeId: args.changeId,
      reminder: args.email.reminder,
      ...errorKind(error),
    });
  }
  // Not sent: give the claim back, so the next refusal or sweep tries again,
  // and stamp the attempt so the sweep tries others before this one again.
  try {
    await env.DB.prepare(
      `UPDATE changes SET ${column} = NULL, promotion_notice_attempted_at = ?
       WHERE id = ? AND ${column} = ?`,
    )
      .bind(args.now, args.changeId, args.now)
      .run();
  } catch (error) {
    logger.error("Could not release a promotion notice that was not sent", undefined, {
      changeId: args.changeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return false;
}

/** A notice went out: forget an earlier failed attempt. Best effort. */
async function clearFailedAttempt(db: D1Database, logger: Logger, changeId: string): Promise<void> {
  try {
    await db
      .prepare(
        "UPDATE changes SET promotion_notice_attempted_at = NULL WHERE id = ? AND promotion_notice_attempted_at IS NOT NULL",
      )
      .bind(changeId)
      .run();
  } catch (error) {
    logger.warn("Could not clear a promotion notice's failed attempt", {
      changeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Sends the claimed notice to the person the record names. False when there is nobody to send it to. */
async function deliver(
  email: NonNullable<Env["EMAIL"]>,
  from: string,
  db: D1Database,
  logger: Logger,
  args: Parameters<typeof sendOnce>[2],
): Promise<boolean> {
  // The recipient comes from the record, not the caller: a second writer's
  // retry for the same revision does not take over the first person's notice.
  const row = await db
    .prepare(
      "SELECT promotion_waiting_user_id AS user_id FROM changes WHERE id = ? AND promotion_waiting_sha = ?",
    )
    .bind(args.changeId, args.sha)
    .first<{ user_id: string | null }>();
  const userId = row?.user_id ?? null;
  const user = userId === null ? null : await getUser(db, userId, logger);
  if (user === null || !user.success) {
    logger.warn("Promotion notice not sent: recipient could not be resolved", {
      changeId: args.changeId,
      userId,
    });
    return false;
  }
  const content = getPromotionWaitingEmail(args.email);
  await email.send({
    to: user.data.email,
    from: { email: from, name: "Stratum" },
    subject: content.subject,
    text: content.text,
    html: content.html,
  });
  logger.info("Promotion notice sent", {
    changeId: args.changeId,
    userId,
    reminder: args.email.reminder,
  });
  return true;
}

interface WaitingRow {
  id: string;
  title: string | null;
  workspace: string;
  project: string;
  promotion_waiting_sha: string;
  promotion_waiting_reason: string;
  promotion_waiting_url: string;
}

/**
 * Two kinds of mail for changes still waiting on a person, for the
 * five-minute cron. First, a first notice that never went out (the send
 * failed, or email was not configured at the refusal) is retried, so the
 * person is told without waiting for another refusal. Second, a change still
 * waiting a day after its first notice gets its one reminder. Both only while
 * the change is still accepted at the same revision and not promoted (which
 * clears the record), and only for a recipient who still exists, so an erased
 * account cannot hold a batch slot. A change whose last attempt failed waits
 * `PROMOTION_NOTICE_RETRY_AFTER_MS` and goes behind changes never tried, so
 * notices that keep failing cannot crowd out the rest. One indexed query and a
 * bounded batch each.
 */
export async function sweepPromotionReminders(
  env: MailEnv,
  logger: Logger,
  now: Date = new Date(),
): Promise<{ notified: number; reminded: number }> {
  if (!env.EMAIL || !env.EMAIL_FROM_ADDRESS) return { notified: 0, reminded: 0 };
  const cutoff = new Date(now.getTime() - PROMOTION_REMINDER_AFTER_MS).toISOString();
  const retryCutoff = new Date(now.getTime() - PROMOTION_NOTICE_RETRY_AFTER_MS).toISOString();
  const stillWaiting = `promotion_waiting_since IS NOT NULL AND promotion_reminded_at IS NULL
       AND status = 'accepted' AND evaluated_sha = promotion_waiting_sha
       AND EXISTS (SELECT 1 FROM users u WHERE u.id = changes.promotion_waiting_user_id)
       AND (promotion_notice_attempted_at IS NULL OR promotion_notice_attempted_at <= ?)`;
  // Never tried first, then the longest since a failed attempt.
  const tried = "promotion_notice_attempted_at IS NOT NULL, promotion_notice_attempted_at";
  const columns = `id, title, workspace, project, promotion_waiting_sha, promotion_waiting_reason,
            promotion_waiting_url`;
  // A failed read is the cron's to log (runScheduledJobs); each send below
  // catches its own failures, so one bad row cannot stop the batch.
  const unsent = await env.DB.prepare(
    `SELECT ${columns} FROM changes
     WHERE ${stillWaiting} AND promotion_notified_at IS NULL
     ORDER BY ${tried}, promotion_waiting_since
     LIMIT ?`,
  )
    .bind(retryCutoff, REMINDER_BATCH)
    .all<WaitingRow>();
  const due = await env.DB.prepare(
    `SELECT ${columns} FROM changes
     WHERE ${stillWaiting} AND promotion_notified_at <= ?
     ORDER BY ${tried}, promotion_notified_at
     LIMIT ?`,
  )
    .bind(retryCutoff, cutoff, REMINDER_BATCH)
    .all<WaitingRow>();

  const nowIso = now.toISOString();
  const send = async (row: WaitingRow, reminder: boolean): Promise<boolean> => {
    const reason = row.promotion_waiting_reason;
    if (reason !== "github_workflows" && reason !== "protected_config") return false;
    return sendOnce(env, logger, {
      changeId: row.id,
      sha: row.promotion_waiting_sha,
      column: reminder ? "promotion_reminded_at" : "promotion_notified_at",
      now: nowIso,
      email: {
        changeTitle: row.title ?? row.workspace,
        projectRef: row.project,
        changeUrl: row.promotion_waiting_url,
        reason,
        reminder,
      },
    });
  };
  let notified = 0;
  for (const row of unsent.results ?? []) if (await send(row, false)) notified++;
  let reminded = 0;
  for (const row of due.results ?? []) if (await send(row, true)) reminded++;
  if (notified > 0 || reminded > 0) {
    logger.info("Promotion notices sent by the sweep", { notified, reminded });
  }
  return { notified, reminded };
}
