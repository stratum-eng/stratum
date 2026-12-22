/**
 * A webhook's delivery health (SI-384): how many events in a row have finally
 * failed to reach it, and whether Stratum paused it for that.
 *
 * Kept in KV, one small record per webhook, because the `webhooks` table has
 * no column for either and this change adds no migration. The record holds a
 * count and a time, nothing about the receiver.
 *
 * KV has no compare-and-set, so the count is a read-modify-write: two events
 * for the same webhook that settle in the same moment can lose an increment
 * (the pause comes an event or so later) or a reset (a streak that a success
 * should have cleared keeps counting, so a webhook that failed 19 events in a
 * row can be paused by a 20th that settles beside a success). Either way it
 * takes a run of failures, a Resume puts the webhook back, and the pause itself is
 * decided in D1 (`pauseWebhookForFailures`), whose conditional UPDATE lets
 * only one delivery flip the webhook and write the audit entry. KV reads in
 * another location can also lag a write by up to a minute, which only makes
 * the page show "Disabled" rather than "Paused" for that long.
 *
 * Every function here is best effort and never throws: health tracking must
 * not stop a delivery or a page from working.
 */

/** Attempts at delivering one event to one webhook, the first included. */
export const WEBHOOK_MAX_ATTEMPTS = 5;

/** Consecutive finally-failed events after which a webhook is paused. */
export const WEBHOOK_PAUSE_AFTER_FAILED_EVENTS = 20;

/** A record nobody touches for this long expires, so a deleted webhook's goes away. */
const HEALTH_TTL_SECONDS = 90 * 24 * 60 * 60;

const PREFIX = "webhook-failures:v1:";

export interface WebhookHealth {
  /** Events in a row whose delivery finally failed (attempts are not counted). */
  failedEvents: number;
  /** When Stratum paused the webhook for repeated failures, if it did. */
  pausedAt?: string;
}

export function webhookHealthKey(webhookId: string): string {
  return `${PREFIX}${webhookId}`;
}

function parse(raw: string | null): WebhookHealth | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const record = value as Record<string, unknown>;
    const failedEvents =
      typeof record.failedEvents === "number" && Number.isFinite(record.failedEvents)
        ? Math.max(0, Math.floor(record.failedEvents))
        : 0;
    const health: WebhookHealth = { failedEvents };
    if (typeof record.pausedAt === "string") health.pausedAt = record.pausedAt;
    return health;
  } catch {
    return null;
  }
}

async function write(
  kv: KVNamespace | undefined,
  webhookId: string,
  health: WebhookHealth,
): Promise<boolean> {
  if (!kv) return false;
  try {
    await kv.put(webhookHealthKey(webhookId), JSON.stringify(health), {
      expirationTtl: HEALTH_TTL_SECONDS,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The record as stored: `null` when there is none, `undefined` when KV could
 * not be read. Writers tell the two apart, so a failed read never overwrites
 * a streak (or a pause) with a fresh record.
 */
async function readStored(
  kv: KVNamespace,
  webhookId: string,
): Promise<WebhookHealth | null | undefined> {
  try {
    return parse(await kv.get(webhookHealthKey(webhookId)));
  } catch {
    return undefined;
  }
}

/** The webhook's health record, or null when there is none or it can't be read. */
export async function readWebhookHealth(
  kv: KVNamespace | undefined,
  webhookId: string,
): Promise<WebhookHealth | null> {
  if (!kv) return null;
  return (await readStored(kv, webhookId)) ?? null;
}

/**
 * Count one more finally-failed event. Returns the new streak, or null when
 * the record could not be read or written (the delivery goes on uncounted).
 */
export async function recordFailedEvent(
  kv: KVNamespace | undefined,
  webhookId: string,
): Promise<number | null> {
  if (!kv) return null;
  const current = await readStored(kv, webhookId);
  // An unreadable record is left as it is: counting from zero would erase the streak.
  if (current === undefined) return null;
  const next: WebhookHealth = {
    ...(current ?? {}),
    failedEvents: (current?.failedEvents ?? 0) + 1,
  };
  return (await write(kv, webhookId, next)) ? next.failedEvents : null;
}

/**
 * A delivery got through: the streak is over. Reads first so the usual case,
 * a healthy webhook with no record, costs a read and no write.
 *
 * A record that says Stratum paused the webhook is left alone: a delivery that
 * was already under way when the pause landed must not erase the reason the
 * page shows. Only Resume, turning the webhook back on, or deleting it clears
 * a pause.
 */
export async function recordDeliveredEvent(
  kv: KVNamespace | undefined,
  webhookId: string,
): Promise<void> {
  if (!kv) return;
  const current = await readStored(kv, webhookId);
  if (current == null || current.pausedAt !== undefined) return;
  await clearWebhookHealth(kv, webhookId);
}

/** Remember that Stratum paused the webhook, so the page can say why. */
export async function markWebhookPaused(
  kv: KVNamespace | undefined,
  webhookId: string,
  failedEvents: number,
  pausedAt: string,
): Promise<boolean> {
  return write(kv, webhookId, { failedEvents, pausedAt });
}

/** Forget the streak and any pause: on resume, re-enable or delete. */
export async function clearWebhookHealth(
  kv: KVNamespace | undefined,
  webhookId: string,
): Promise<boolean> {
  if (!kv) return false;
  try {
    await kv.delete(webhookHealthKey(webhookId));
    return true;
  } catch {
    return false;
  }
}
