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
 * Once per revision (the review's commit, or the merge commit) and at most
 * once per change and kind an hour. Both are KV keys written before the send
 * and removed again if it fails, so a retried event does not send twice and a
 * failed send is not counted. KV has no compare-and-set, so two deliveries of
 * the same event in the same moment could both send; the event consumer's
 * per-handler progress makes that a redelivery race only.
 *
 * Everything here is best effort: a failure is logged and the event goes on.
 * Nothing about the person's address or the findings' text is logged.
 */
import { getChangeNotificationEmail } from "../email/templates";
import { REVIEW_FINISHED_EVENT_TYPE, nudgeEvent } from "../queue/events";
import { getChange } from "../storage/changes";
import { listEvalRuns } from "../storage/eval-runs";
import { type EventRecord, insertEvent } from "../storage/events";
import { projectForChange } from "../storage/project-for-change";
import { getUser } from "../storage/users";
import { type Change, type Env, type User, projectDisplayName } from "../types";
import { UNBOUND, canReadProject } from "../utils/authz";
import type { Logger } from "../utils/logger";
import { type ChangeNotificationKind, buildUnsubscribeUrl } from "./unsubscribe-links";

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

/** One key per person in `STATE`; versioned so a shape change is never misread. */
const PREFS_PREFIX = "change-notify-prefs:v1:";
/** One key per change, kind and revision: the email for that revision went out. */
const SENT_PREFIX = "change-notify-sent:v1:";
/** One key per change and kind for the hour after an email. */
const HOURLY_PREFIX = "change-notify-hour:v1:";

/** At most one email of each kind per change in this long. */
export const CHANGE_NOTIFICATION_INTERVAL_SECONDS = 60 * 60;
/** How long a revision is remembered as sent. Long past any re-delivery. */
const SENT_TTL_SECONDS = 30 * 24 * 60 * 60;

export function changeNotificationPrefsKey(userId: string): string {
  return `${PREFS_PREFIX}${userId}`;
}

export function changeNotificationSentKey(
  kind: ChangeNotificationKind,
  changeId: string,
  revision: string,
): string {
  return `${SENT_PREFIX}${kind}:${changeId}:${revision}`;
}

export function changeNotificationHourlyKey(
  kind: ChangeNotificationKind,
  changeId: string,
): string {
  return `${HOURLY_PREFIX}${kind}:${changeId}`;
}

function prefFor(kind: ChangeNotificationKind): keyof ChangeNotificationPrefs {
  return kind === "review_blocking" ? "reviewBlocking" : "merged";
}

/**
 * A person's settings, or null when they could not be read. A missing or
 * unreadable value reads as both off: an email nobody asked for is the
 * failure to avoid.
 */
export async function getChangeNotificationPrefs(
  kv: KVNamespace,
  userId: string,
  logger: Logger,
): Promise<ChangeNotificationPrefs | null> {
  let raw: string | null;
  try {
    raw = await kv.get(changeNotificationPrefsKey(userId));
  } catch (error) {
    logger.warn("Could not read change notification settings", {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  if (raw === null) return { ...DEFAULT_CHANGE_NOTIFICATION_PREFS };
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

/** Store a person's settings. False when the write failed. */
export async function setChangeNotificationPrefs(
  kv: KVNamespace,
  userId: string,
  prefs: ChangeNotificationPrefs,
  logger: Logger,
): Promise<boolean> {
  try {
    await kv.put(
      changeNotificationPrefsKey(userId),
      JSON.stringify({
        reviewBlocking: prefs.reviewBlocking === true,
        merged: prefs.merged === true,
      }),
    );
    return true;
  } catch (error) {
    logger.error("Could not save change notification settings", undefined, {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Turn one kind off and leave the other as it is (the unsubscribe link).
 * Idempotent: turning off a kind that is already off writes the same value.
 */
export async function turnOffChangeNotification(
  kv: KVNamespace,
  userId: string,
  kind: ChangeNotificationKind,
  logger: Logger,
): Promise<boolean> {
  const current = await getChangeNotificationPrefs(kv, userId, logger);
  if (current === null) return false;
  return setChangeNotificationPrefs(kv, userId, { ...current, [prefFor(kind)]: false }, logger);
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

  const prefs = await getChangeNotificationPrefs(env.STATE, ownerId, log);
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

  const sentKey = changeNotificationSentKey(args.kind, change.id, revision);
  if ((await env.STATE.get(sentKey)) !== null) return;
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

  // Claimed before the send, so a redelivery finds it. Every step from the
  // claim to the send is inside the try, so a failure anywhere in it (a KV
  // write, the link, the template, the send) gives both keys back.
  const hourEnds = now.getTime() + CHANGE_NOTIFICATION_INTERVAL_SECONDS * 1000;
  let extraSentKey: string | null = null;
  try {
    await env.STATE.put(sentKey, now.toISOString(), { expirationTtl: SENT_TTL_SECONDS });
    await env.STATE.put(hourlyKey, String(hourEnds), {
      expirationTtl: CHANGE_NOTIFICATION_INTERVAL_SECONDS,
    });

    // A newer review can finish while the steps above run. Read the latest
    // review again: if a clean one cleared the block, send nothing; if a newer
    // revision also blocks, this email reports that one (its own delivery
    // found this hour's key and stood back), and its revision is marked sent
    // too. KV has no compare-and-set, so this narrows the window rather than
    // closing it.
    if (args.kind === "review_blocking") {
      const current = await latestBlockingReview(env, log, change);
      if (current === null) {
        await Promise.allSettled([env.STATE.delete(sentKey), env.STATE.delete(hourlyKey)]);
        log.info("Change notification not sent: a newer review cleared the block");
        return;
      }
      if (current.sha !== revision) {
        extraSentKey = changeNotificationSentKey(args.kind, change.id, current.sha);
        await env.STATE.put(extraSentKey, now.toISOString(), {
          expirationTtl: SENT_TTL_SECONDS,
        });
        details = { blockingCount: current.count, sha: current.sha };
      }
    }

    // The link is a capability to change a setting, so it only goes out over
    // https; an instance on plain http links to Settings instead.
    const unsubscribeUrl = origin.startsWith("https:")
      ? await buildUnsubscribeUrl(env.DEPLOY_SECRET_KEY, origin, {
          userId: ownerId,
          kind: args.kind,
          now,
        })
      : null;
    const content = getChangeNotificationEmail({
      kind: args.kind,
      changeTitle: change.title ?? change.workspace,
      projectRef: projectDisplayName(project.data),
      changeUrl: `${origin}/changes/${encodeURIComponent(change.id)}`,
      settingsUrl: `${origin}/settings#notifications`,
      ...(unsubscribeUrl !== null ? { unsubscribeUrl } : {}),
      ...details,
    });
    await sender.mail.send({
      to: user.data.email,
      from: { email: sender.from, name: "Stratum" },
      subject: content.subject,
      text: content.text,
      html: content.html,
    });
  } catch (error) {
    await Promise.allSettled([
      env.STATE.delete(sentKey),
      env.STATE.delete(hourlyKey),
      ...(extraSentKey !== null ? [env.STATE.delete(extraSentKey)] : []),
    ]);
    log.error("Change notification failed to send", undefined, {
      ownerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  log.info("Change notification sent", { ownerId });
}
