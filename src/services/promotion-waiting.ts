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
import type { Logger } from "../utils/logger";

/** How long a change waits before the one reminder. */
export const PROMOTION_REMINDER_AFTER_MS = 24 * 60 * 60 * 1000;
/** Reminders sent per sweep: the sweep runs every five minutes. */
const REMINDER_BATCH = 25;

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
 * revision keeps the first time and sends nothing more. Never throws: a
 * failure to record or send is logged and the refusal stands either way.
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
    // A new revision starts over: new time, not yet notified or reminded. In
    // an UPDATE every expression reads the row as it was, so the CASEs compare
    // against the old sha.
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
         promotion_waiting_sha = ?,
         promotion_waiting_reason = ?,
         promotion_waiting_user_id = ?,
         promotion_waiting_url = ?
       WHERE id = ? AND status = 'accepted' AND evaluated_sha = ?`,
    )
      .bind(
        args.sha,
        now,
        now,
        args.sha,
        args.sha,
        args.sha,
        args.reason,
        args.userId,
        args.changeUrl,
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
    userId: args.userId,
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
 * two sweeps) at once send one mail, then sends it. A send that fails gives
 * the claim back, so the next refusal or sweep tries again.
 */
async function sendOnce(
  env: MailEnv,
  logger: Logger,
  args: {
    changeId: string;
    sha: string;
    column: "promotion_notified_at" | "promotion_reminded_at";
    userId: string;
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
  const claimed = await env.DB.prepare(
    `UPDATE changes SET ${column} = ? WHERE id = ? AND promotion_waiting_sha = ? AND ${column} IS NULL`,
  )
    .bind(args.now, args.changeId, args.sha)
    .run();
  if ((claimed.meta?.changes ?? 0) === 0) return false;

  const release = () =>
    env.DB.prepare(`UPDATE changes SET ${column} = NULL WHERE id = ? AND ${column} = ?`)
      .bind(args.changeId, args.now)
      .run();

  const user = await getUser(env.DB, args.userId, logger);
  if (!user.success) {
    logger.warn("Promotion notice not sent: recipient could not be resolved", {
      changeId: args.changeId,
      userId: args.userId,
    });
    await release();
    return false;
  }
  const content = getPromotionWaitingEmail(args.email);
  try {
    await env.EMAIL.send({
      to: user.data.email,
      from: { email: from, name: "Stratum" },
      subject: content.subject,
      text: content.text,
      html: content.html,
    });
  } catch (error) {
    logger.error("Promotion notice failed to send", undefined, {
      changeId: args.changeId,
      error: error instanceof Error ? error.message : String(error),
    });
    await release();
    return false;
  }
  logger.info("Promotion notice sent", {
    changeId: args.changeId,
    userId: args.userId,
    reminder: args.email.reminder,
  });
  return true;
}

interface ReminderRow {
  id: string;
  title: string | null;
  workspace: string;
  project: string;
  promotion_waiting_sha: string;
  promotion_waiting_reason: string;
  promotion_waiting_user_id: string;
  promotion_waiting_url: string;
}

/**
 * Sends the one reminder for each change still waiting a day after its first
 * notice: still accepted, at the same revision, and not promoted (which clears
 * the record). One indexed query and a bounded batch, for the five-minute cron.
 */
export async function sweepPromotionReminders(
  env: MailEnv,
  logger: Logger,
  now: Date = new Date(),
): Promise<{ reminded: number }> {
  if (!env.EMAIL || !env.EMAIL_FROM_ADDRESS) return { reminded: 0 };
  const cutoff = new Date(now.getTime() - PROMOTION_REMINDER_AFTER_MS).toISOString();
  // A failed read is the cron's to log (runScheduledJobs); each send below
  // catches its own failures, so one bad row cannot stop the batch.
  const due = await env.DB.prepare(
    `SELECT id, title, workspace, project, promotion_waiting_sha, promotion_waiting_reason,
            promotion_waiting_user_id, promotion_waiting_url
     FROM changes
     WHERE promotion_waiting_since IS NOT NULL AND promotion_reminded_at IS NULL
       AND promotion_notified_at <= ?
       AND status = 'accepted' AND evaluated_sha = promotion_waiting_sha
     ORDER BY promotion_notified_at
     LIMIT ?`,
  )
    .bind(cutoff, REMINDER_BATCH)
    .all<ReminderRow>();
  let reminded = 0;
  for (const row of due.results ?? []) {
    const reason = row.promotion_waiting_reason;
    if (reason !== "github_workflows" && reason !== "protected_config") continue;
    const sent = await sendOnce(env, logger, {
      changeId: row.id,
      sha: row.promotion_waiting_sha,
      column: "promotion_reminded_at",
      userId: row.promotion_waiting_user_id,
      now: now.toISOString(),
      email: {
        changeTitle: row.title ?? row.workspace,
        projectRef: row.project,
        changeUrl: row.promotion_waiting_url,
        reason,
        reminder: true,
      },
    });
    if (sent) reminded++;
  }
  if (reminded > 0) logger.info("Promotion reminders sent", { reminded });
  return { reminded };
}
