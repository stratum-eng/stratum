/**
 * Opt-in emails about a change (SI-344): its AI review found a blocking
 * problem, or its pull request merged on GitHub. Off unless the change's owner
 * turned that kind on in Settings.
 *
 * ## Who gets one
 *
 * Only the change's owner (`changes.created_by_user_id`: the person who opened
 * it, or the owner of the agent that did), and only when, at send time, their
 * account is live, its address is a verified one, and they can still read the
 * project. Access is read again for every email, not remembered from when the
 * change was opened, so someone removed from an org hears nothing more about
 * its changes.
 *
 * ## When
 *
 * From the events queue consumer, never from a request:
 * - `review_blocking`: on `change.evaluated` (an inline review, or a blocking
 *   review job, lands before it) and on the internal
 *   {@link REVIEW_FINISHED_EVENT_TYPE} an advisory review job emits when it
 *   fills its row in. Either way the change's latest AI review is read from
 *   `eval_runs`: one that is still pending or reported no blocking finding
 *   sends nothing.
 * - `merged`: on `change.merged` with `via: "github"` (SI-283).
 *
 * ## How often
 *
 * Once per revision (the review's commit, or the merge commit), ever, and at
 * most once per change and kind an hour. The revision is claimed with a row in
 * `change_notification_sent` that only one delivery can insert (SI-354), so a
 * retried or duplicated event never sends twice; the hour is a KV key. Both
 * are taken before the send and given back if a step before it fails. When
 * the send itself errors, the revision stays marked sent (the mail service may
 * have taken it) and only the hour is given back. A review that finishes after
 * the last review read and before the mail service accepts the email is not
 * reflected in it: only building the email sits in that window.
 *
 * Settings live in `change_notification_prefs`, one column per kind, so an
 * unsubscribe changes only its own kind (SI-354).
 *
 * Everything here is best effort: a failure is logged and the event goes on.
 * Nothing about the person's address or the findings' text is logged.
 */
import { getChangeNotificationEmail } from "../email/templates";
import { nudgeEvent, REVIEW_FINISHED_EVENT_TYPE } from "../queue/events";
import { getChange } from "../storage/changes";
import { listEvalRuns } from "../storage/eval-runs";
import { type EventRecord, insertEvent } from "../storage/events";
import { projectForChange } from "../storage/project-for-change";
import { getUser } from "../storage/users";
import { type Change, type Env, projectDisplayName, type User } from "../types";
import { canReadProject, UNBOUND } from "../utils/authz";
import type { Logger } from "../utils/logger";
import { buildUnsubscribeUrl, type ChangeNotificationKind } from "./unsubscribe-links";

export type { ChangeNotificationKind } from "./unsubscribe-links";

/** What a person has turned on. Both off unless they say otherwise. */
export interface ChangeNotificationPrefs {
  reviewBlocking: boolean;
  merged: boolean;
}

export const DEFAULT_CHANGE_NOTIFICATION_PREFS: ChangeNotificationPrefs = Object.freeze({
  reviewBlocking: false,
  merged: false,
});

/**
 * The settings' old home (SI-344): one KV record per person. Read only for a
 * person with no row in `change_notification_prefs` yet, and removed on their
 * next save (SI-354).
 */
const LEGACY_PREFS_PREFIX = "change-notify-prefs:v1:";
/**
 * The old per-revision sent marker, a KV key that expired after 30 days. Read
 * so a revision emailed before SI-354 is not emailed again; never written.
 */
const LEGACY_SENT_PREFIX = "change-notify-sent:v1:";
/** One key per change and kind for the hour after an email. */
const HOURLY_PREFIX = "change-notify-hour:v1:";

/** At most one email of each kind per change in this long. */
export const CHANGE_NOTIFICATION_INTERVAL_SECONDS = 60 * 60;

export function legacyChangeNotificationPrefsKey(userId: string): string {
  return `${LEGACY_PREFS_PREFIX}${userId}`;
}

export function legacyChangeNotificationSentKey(
  kind: ChangeNotificationKind,
  changeId: string,
  revision: string,
): string {
  return `${LEGACY_SENT_PREFIX}${kind}:${changeId}:${revision}`;
}

export function changeNotificationHourlyKey(
  kind: ChangeNotificationKind,
  changeId: string,
): string {
  return `${HOURLY_PREFIX}${kind}:${changeId}`;
}

/** The column that holds one kind's setting. Fixed strings, never input. */
function columnFor(kind: ChangeNotificationKind): "review_blocking" | "merged" {
  return kind === "review_blocking" ? "review_blocking" : "merged";
}

function prefFor(kind: ChangeNotificationKind): keyof ChangeNotificationPrefs {
  return kind === "review_blocking" ? "reviewBlocking" : "merged";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The KV record written before SI-354, or null when there is none. */
export async function readLegacyPrefs(
  kv: KVNamespace,
  userId: string,
): Promise<ChangeNotificationPrefs | null> {
  const raw = await kv.get(legacyChangeNotificationPrefsKey(userId));
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return { ...DEFAULT_CHANGE_NOTIFICATION_PREFS };
    }
    const value = parsed as Record<string, unknown>;
    return { reviewBlocking: value.reviewBlocking === true, merged: value.merged === true };
  } catch {
    return { ...DEFAULT_CHANGE_NOTIFICATION_PREFS };
  }
}

/**
 * A person's settings, or null when they could not be read. A missing or
 * unreadable value reads as both off: an email nobody asked for is the
 * failure to avoid.
 */
export async function getChangeNotificationPrefs(
  env: Pick<Env, "DB" | "STATE">,
  userId: string,
  logger: Logger,
): Promise<ChangeNotificationPrefs | null> {
  try {
    const row = await env.DB.prepare(
      "SELECT review_blocking, merged FROM change_notification_prefs WHERE user_id = ?",
    )
      .bind(userId)
      .first<{ review_blocking: number; merged: number }>();
    if (row) return { reviewBlocking: row.review_blocking === 1, merged: row.merged === 1 };
    return (await readLegacyPrefs(env.STATE, userId)) ?? { ...DEFAULT_CHANGE_NOTIFICATION_PREFS };
  } catch (error) {
    logger.warn("Could not read change notification settings", {
      userId,
      error: errorText(error),
    });
    return null;
  }
}

/** Forget the old KV record once a row holds the settings. Best effort. */
async function dropLegacyPrefs(kv: KVNamespace, userId: string, logger: Logger): Promise<void> {
  try {
    await kv.delete(legacyChangeNotificationPrefsKey(userId));
  } catch (error) {
    logger.warn("Could not remove old change notification settings", {
      userId,
      error: errorText(error),
    });
  }
}

/** Store both settings, as the Settings form sends them. False when the write failed. */
export async function setChangeNotificationPrefs(
  env: Pick<Env, "DB" | "STATE">,
  userId: string,
  prefs: ChangeNotificationPrefs,
  logger: Logger,
  now: Date = new Date(),
): Promise<boolean> {
  try {
    await env.DB.prepare(
      `INSERT INTO change_notification_prefs (user_id, review_blocking, merged, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         review_blocking = excluded.review_blocking,
         merged = excluded.merged,
         updated_at = excluded.updated_at`,
    )
      .bind(
        userId,
        prefs.reviewBlocking === true ? 1 : 0,
        prefs.merged === true ? 1 : 0,
        now.toISOString(),
      )
      .run();
  } catch (error) {
    logger.error("Could not save change notification settings", undefined, {
      userId,
      error: errorText(error),
    });
    return false;
  }
  await dropLegacyPrefs(env.STATE, userId, logger);
  return true;
}

/**
 * Turn one kind off and leave the other as it is (the unsubscribe link).
 * One statement that sets only this kind's column, so two unsubscribes cannot
 * undo each other and an unsubscribe never changes the other kind. A Settings
 * save writes both kinds as its form shows them: that is the person choosing
 * both, so a save after an unsubscribe wins. KV is read only for
 * a person with no row yet, to seed the other kind from their old record; if
 * that read fails the other kind is seeded off, since an email nobody asked for
 * is the failure to avoid. A row made meanwhile wins, and only this kind's
 * column changes in it. Idempotent.
 */
export async function turnOffChangeNotification(
  env: Pick<Env, "DB" | "STATE">,
  userId: string,
  kind: ChangeNotificationKind,
  logger: Logger,
  now: Date = new Date(),
): Promise<boolean> {
  const column = columnFor(kind);
  try {
    const updated = await env.DB.prepare(
      `UPDATE change_notification_prefs SET ${column} = 0, updated_at = ? WHERE user_id = ?`,
    )
      .bind(now.toISOString(), userId)
      .run();
    if ((updated.meta?.changes ?? 0) === 0) {
      let legacy: ChangeNotificationPrefs | null = null;
      try {
        legacy = await readLegacyPrefs(env.STATE, userId);
      } catch (error) {
        logger.warn("Could not read old change notification settings; the other kind stays off", {
          userId,
          error: errorText(error),
        });
      }
      const seed = { ...(legacy ?? DEFAULT_CHANGE_NOTIFICATION_PREFS), [prefFor(kind)]: false };
      await env.DB.prepare(
        `INSERT INTO change_notification_prefs (user_id, review_blocking, merged, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET ${column} = 0, updated_at = excluded.updated_at`,
      )
        .bind(userId, seed.reviewBlocking ? 1 : 0, seed.merged ? 1 : 0, now.toISOString())
        .run();
    }
  } catch (error) {
    logger.error("Could not turn off a change notification", undefined, {
      userId,
      kind,
      error: errorText(error),
    });
    return false;
  }
  await dropLegacyPrefs(env.STATE, userId, logger);
  return true;
}

/**
 * Claim the email for one change, kind and revision. True only for the one
 * claim that made the row: every later claim, now or in a year, finds it. The
 * row is made only while the change exists, so a claim cannot outlive a
 * project deletion that removed the change first.
 */
async function claimSent(
  db: D1Database,
  kind: ChangeNotificationKind,
  changeId: string,
  revision: string,
  now: Date,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO change_notification_sent (change_id, kind, revision, sent_at)
       SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM changes WHERE id = ?)
       ON CONFLICT(change_id, kind, revision) DO NOTHING`,
    )
    .bind(changeId, kind, revision, now.toISOString(), changeId)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/** Give a claim back after a send that did not happen. */
async function releaseSent(
  db: D1Database,
  kind: ChangeNotificationKind,
  changeId: string,
  revision: string,
): Promise<void> {
  await db
    .prepare(
      "DELETE FROM change_notification_sent WHERE change_id = ? AND kind = ? AND revision = ?",
    )
    .bind(changeId, kind, revision)
    .run();
}

/** Whether this revision was emailed under the old KV marker (before SI-354). */
async function sentBeforeMigration(
  kv: KVNamespace,
  kind: ChangeNotificationKind,
  changeId: string,
  revision: string,
): Promise<boolean> {
  return (await kv.get(legacyChangeNotificationSentKey(kind, changeId, revision))) !== null;
}

/** Whether the email for this change, kind and revision already went out. */
async function alreadySent(
  env: Pick<Env, "DB" | "STATE">,
  kind: ChangeNotificationKind,
  changeId: string,
  revision: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS sent FROM change_notification_sent WHERE change_id = ? AND kind = ? AND revision = ?",
  )
    .bind(changeId, kind, revision)
    .first<{ sent: number }>();
  if (row) return true;
  return sentBeforeMigration(env.STATE, kind, changeId, revision);
}

/**
 * Whether the account's address is one it has proven it holds. Stratum keeps
 * no separate flag because every way an account comes to exist proves it: a
 * magic link to the address, a GitHub or Google address the provider marks
 * verified (`routes/auth.ts`), an SSO claim with `email_verified` not false
 * (`routes/sso.tsx`), or an org's own identity provider over SCIM. What is
 * refused here is an account that is disabled or being deleted, whose address
 * nobody should be mailing, and a stored value that is not an address at all.
 */
export function hasVerifiedEmail(user: Pick<User, "email" | "disabledAt" | "deletingAt">): boolean {
  if (user.disabledAt || user.deletingAt) return false;
  const email = user.email.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

/** The instance's public origin, from `APP_URL` only: a queue consumer has no request. */
function publicOrigin(env: Pick<Env, "APP_URL">): string | null {
  const configured = env.APP_URL?.trim();
  if (!configured) return null;
  try {
    const url = new URL(configured);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Tell the event consumer an advisory review job filled in its row (SI-344).
 * Internal, so it reaches no webhook. No project id on the row, so it is not
 * listed in the project's activity either. Never throws.
 */
export async function recordReviewFinished(
  env: Pick<Env, "DB" | "EVENTS_QUEUE">,
  logger: Logger,
  change: Pick<Change, "id" | "project">,
): Promise<void> {
  try {
    const inserted = await insertEvent(env.DB, logger, {
      type: REVIEW_FINISHED_EVENT_TYPE,
      project: change.project,
      actorType: "system",
      payload: { changeId: change.id },
    });
    if (!inserted.success) return;
    await nudgeEvent(env.EVENTS_QUEUE, inserted.data.id, REVIEW_FINISHED_EVENT_TYPE, logger);
  } catch (error) {
    logger.warn("Could not record that an AI review finished", {
      changeId: change.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The events this handler reads. */
export function isChangeNotificationEvent(event: Pick<EventRecord, "type" | "payload">): boolean {
  if (event.type === "change.evaluated" || event.type === REVIEW_FINISHED_EVENT_TYPE) return true;
  return event.type === "change.merged" && event.payload.via === "github";
}

/**
 * The event consumer's handler. Never throws: an email is not worth holding
 * the event, or the handlers after it, for.
 */
export async function handleChangeNotificationEvent(
  env: Env,
  event: EventRecord,
  logger: Logger,
  now: Date = new Date(),
): Promise<void> {
  if (!isChangeNotificationEvent(event)) return;
  // Unconfigured email is the usual self-hosted state: nothing to do, and
  // nothing worth reading D1 for.
  const mail = env.EMAIL;
  const from = env.EMAIL_FROM_ADDRESS;
  if (!mail || !from) return;
  const sender: Sender = { mail, from };
  const changeId = event.payload.changeId;
  if (typeof changeId !== "string" || changeId.length === 0) return;
  try {
    if (event.type === "change.merged") {
      const commit = event.payload.commit;
      const mergedBy = event.payload.githubMergedBy;
      await notifyOwner(env, sender, logger, now, {
        kind: "merged",
        changeId,
        revision: typeof commit === "string" && commit.length > 0 ? commit : "merged",
        ...(typeof mergedBy === "string" && mergedBy.length > 0 ? { mergedBy } : {}),
      });
      return;
    }
    await notifyOwner(env, sender, logger, now, { kind: "review_blocking", changeId });
  } catch (error) {
    logger.error("Change notification failed", undefined, {
      eventId: event.id,
      changeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The change's latest finished AI review, if it reported blocking findings. */
async function latestBlockingReview(
  env: Pick<Env, "DB">,
  logger: Logger,
  change: Change,
): Promise<{ sha: string; count: number } | null> {
  const runs = await listEvalRuns(env.DB, logger, change.id);
  if (!runs.success) throw runs.error;
  const reviews = runs.data.filter((run) => run.evaluatorType === "llm");
  if (reviews.length === 0) return null;
  // Round ids start with the round's ISO time, so they sort as strings. Rows
  // from before rounds existed fall back to their own time.
  const roundOf = (run: (typeof reviews)[number]) => run.roundId ?? run.ranAt;
  const latest = reviews.reduce((a, b) => (roundOf(b) > roundOf(a) ? b : a));
  const round = reviews.filter((run) => roundOf(run) === roundOf(latest));
  // A review still running as a job has no verdict yet; its finish says so.
  if (round.some((run) => run.outcome?.kind === "pending")) return null;
  const blocking = new Set<string>();
  let sha: string | undefined;
  for (const run of round) {
    for (const finding of run.review?.blocking ?? []) blocking.add(finding);
    sha ??= run.review?.toSha;
  }
  if (blocking.size === 0) return null;
  const revision = sha ?? change.evaluatedSha;
  if (revision === undefined) return null;
  return { sha: revision, count: blocking.size };
}

interface Sender {
  mail: NonNullable<Env["EMAIL"]>;
  from: string;
}

type NotifyArgs =
  | { kind: "review_blocking"; changeId: string }
  | { kind: "merged"; changeId: string; revision: string; mergedBy?: string };

async function notifyOwner(
  env: Env,
  sender: Sender,
  logger: Logger,
  now: Date,
  args: NotifyArgs,
): Promise<void> {
  const log = logger.child
    ? logger.child({ changeId: args.changeId, notification: args.kind })
    : logger;
  const read = await getChange(env.DB, log, args.changeId);
  if (!read.success) return;
  const change = read.data;
  const ownerId = change.createdByUserId;
  if (ownerId === undefined) return;

  const prefs = await getChangeNotificationPrefs(env, ownerId, log);
  if (prefs === null || !prefs[prefFor(args.kind)]) return;

  let revision: string;
  let details: { blockingCount?: number; sha?: string; mergedBy?: string };
  if (args.kind === "review_blocking") {
    const review = await latestBlockingReview(env, log, change);
    if (review === null) return;
    revision = review.sha;
    details = { blockingCount: review.count, sha: review.sha };
  } else {
    revision = args.revision;
    details = args.mergedBy !== undefined ? { mergedBy: args.mergedBy } : {};
  }

  if (await alreadySent(env, args.kind, change.id, revision)) return;
  const hourlyKey = changeNotificationHourlyKey(args.kind, change.id);
  const hourly = await env.STATE.get(hourlyKey);
  // The value is when the hour ends, so the limit holds even where KV keeps a
  // key a little past its TTL, and ends on time where it is read early.
  if (hourly !== null && Number(hourly) > now.getTime()) {
    log.info("Change notification held back: one already sent this hour");
    return;
  }

  const user = await getUser(env.DB, ownerId, log);
  if (!user.success || !hasVerifiedEmail(user.data)) {
    log.info("Change notification not sent: no verified address for the owner", { ownerId });
    return;
  }
  const project = await projectForChange(env.STATE, change, log);
  if (!project.success) return;
  // Read now, not when the change was opened: someone removed from the
  // project since then is told nothing more about it.
  if (!(await canReadProject(env.DB, project.data, UNBOUND, ownerId))) {
    log.info("Change notification not sent: the owner can no longer read the project", {
      ownerId,
    });
    return;
  }
  const origin = publicOrigin(env);
  if (origin === null) {
    log.warn("Change notification not sent: APP_URL is not set, so there is no link to give");
    return;
  }
  // The link is a capability to change a setting, so it only goes out over
  // https; an instance on plain http links to Settings instead. Signed before
  // the claim, so nothing slow sits between the last review read and the send.
  const unsubscribeUrl = origin.startsWith("https:")
    ? await buildUnsubscribeUrl(env.DEPLOY_SECRET_KEY, origin, {
        userId: ownerId,
        kind: args.kind,
        now,
      })
    : null;

  // The claim is one INSERT that only one delivery can win, so a redelivery
  // in the same moment sends nothing. Every step from the claim to the send is
  // inside the try, so a failure anywhere in it gives every claim back.
  if (!(await claimSent(env.DB, args.kind, change.id, revision, now))) return;
  const claimed = [revision];
  const hourEnds = now.getTime() + CHANGE_NOTIFICATION_INTERVAL_SECONDS * 1000;
  // Gives back what this delivery took. The hourly key goes only while it
  // still holds this delivery's value, so a give-back never lifts the hour
  // another delivery started.
  const releaseHour = async () => {
    if ((await env.STATE.get(hourlyKey)) === String(hourEnds)) {
      await env.STATE.delete(hourlyKey);
    }
  };
  // A release that fails is logged with its revision: until that row is
  // removed by hand, the revision is treated as sent and gets no email.
  const giveBack = () =>
    Promise.allSettled([
      releaseHour(),
      ...claimed.map((sha) =>
        releaseSent(env.DB, args.kind, change.id, sha).catch((error: unknown) => {
          log.error("Could not give back a change notification claim", undefined, {
            revision: sha,
            error: errorText(error),
          });
        }),
      ),
    ]);
  let content: ReturnType<typeof getChangeNotificationEmail>;
  try {
    await env.STATE.put(hourlyKey, String(hourEnds), {
      expirationTtl: CHANGE_NOTIFICATION_INTERVAL_SECONDS,
    });

    // A newer review can finish while the steps above run, so the latest
    // review is read again here, right before the email is built and sent:
    // a clean one means no email; a newer blocking revision is reported
    // instead (its own delivery found this hour's key and stood back), unless
    // that revision was already emailed, in which case nothing is sent.
    if (args.kind === "review_blocking") {
      const current = await latestBlockingReview(env, log, change);
      if (current === null) {
        await giveBack();
        log.info("Change notification not sent: a newer review cleared the block");
        return;
      }
      if (current.sha !== revision) {
        if (
          (await sentBeforeMigration(env.STATE, args.kind, change.id, current.sha)) ||
          !(await claimSent(env.DB, args.kind, change.id, current.sha, now))
        ) {
          await giveBack();
          log.info("Change notification not sent: the newer revision was already emailed");
          return;
        }
        claimed.push(current.sha);
        details = { blockingCount: current.count, sha: current.sha };
      }
    }

    content = getChangeNotificationEmail({
      kind: args.kind,
      changeTitle: change.title ?? change.workspace,
      projectRef: projectDisplayName(project.data),
      changeUrl: `${origin}/changes/${encodeURIComponent(change.id)}`,
      settingsUrl: `${origin}/settings#notifications`,
      ...(unsubscribeUrl !== null ? { unsubscribeUrl } : {}),
      ...details,
    });
  } catch (error) {
    await giveBack();
    log.error("Change notification failed before sending", undefined, {
      ownerId,
      error: errorText(error),
    });
    return;
  }

  try {
    await sender.mail.send({
      to: user.data.email,
      from: { email: sender.from, name: "Stratum" },
      subject: content.subject,
      text: content.text,
      html: content.html,
    });
  } catch (error) {
    // The mail service may have accepted the email before the error reached
    // us (a timeout, a dropped answer), so the revision stays marked sent: at
    // most one email per revision, even at the cost of one lost to a refusal.
    // The hour is given back, so the next revision is not held up by an email
    // that may never have gone.
    await Promise.allSettled([releaseHour()]);
    log.error("Change notification send failed; not retried, as it may have gone out", undefined, {
      ownerId,
      error: errorText(error),
    });
    return;
  }
  log.info("Change notification sent", { ownerId });
}
