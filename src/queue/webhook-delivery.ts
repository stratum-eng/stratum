import type { AnalyticsTracker } from "../analytics/tracker";
import { trackerForSystem } from "../analytics/tracker";
import { publicOrigin } from "../services/change-notifications";
import { chatBody, webhookFormat } from "../services/webhook-chat";
import { emailWebhookPaused } from "../services/webhook-paused-email";
import { type EventRecord, getEvent } from "../storage/events";
import { getProjectById } from "../storage/state";
import {
  markWebhookPaused,
  recordDeliveredEvent,
  recordFailedEvent,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_PAUSE_AFTER_FAILED_EVENTS,
} from "../storage/webhook-health";
import {
  getWebhook,
  listWebhooks,
  pauseWebhookForFailures,
  recordDelivery,
  type Webhook,
  webhookBelongsToProject,
  webhookMatchesEvent,
} from "../storage/webhooks";
import type { Env, ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";
import { validateProjectWebhookUrl } from "../utils/validation";
import { openWebhookSecret } from "../utils/webhook-secret-box";
import type { WebhookRetryMessage } from "./events";

export { WEBHOOK_MAX_ATTEMPTS, WEBHOOK_PAUSE_AFTER_FAILED_EVENTS };

/** Per-delivery timeout. A slow receiver must not stall event processing. */
const DELIVERY_TIMEOUT_MS = 10_000;

/** Truncated error text stored in the delivery log. */
const MAX_ERROR_LENGTH = 300;

/**
 * How long the queue holds each retry before it runs: before attempt 2, 3, 4
 * and 5. About a minute, five minutes, half an hour and two hours, so a
 * receiver that is down for a deploy catches up and one that is gone stops
 * costing a request per event within a few hours. The longest is well inside
 * the queue's 12-hour cap on a message delay.
 */
export const WEBHOOK_RETRY_DELAYS_SECONDS: readonly number[] = [60, 300, 1800, 7200];

export interface WebhookPayload {
  id: string;
  type: string;
  project: string;
  actorType: string;
  actorId?: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** How one attempt ended. */
type AttemptResult =
  | { delivered: true }
  /**
   * Nothing was sent, and nothing is recorded: the event is not one the
   * webhook's chat format carries (SI-385). Neither a delivery nor a failure.
   */
  | { delivered: false; skipped: true }
  | {
      delivered: false;
      skipped?: false;
      /** Worth another attempt: a network error, a timeout, a 5xx, 408 or 429. */
      retriable: boolean;
      statusCode?: number;
    };

/** What goes out for one attempt: the body and its headers. */
interface OutgoingRequest {
  body: string;
  headers: Record<string, string>;
}

export async function signPayload(secret: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  const hex = Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

/**
 * Whether an answer from the receiver is worth trying again: a 5xx, 408
 * (Request Timeout) or 429 (Too Many Requests). Any other 4xx says the
 * request itself was refused, and a redirect is never followed (SEC-6), so
 * neither is retried.
 */
export function isRetriableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function payloadFor(event: EventRecord): WebhookPayload {
  return {
    id: event.id,
    type: event.type,
    project: event.project,
    actorType: event.actorType,
    ...(event.actorId !== undefined ? { actorId: event.actorId } : {}),
    payload: event.payload,
    createdAt: event.createdAt,
  };
}

/**
 * One attempt at delivering an event to a webhook, recorded in the delivery
 * log as its own row with its attempt number. Never throws.
 *
 * Every attempt checks the URL again and opens the secret as stored now, so a
 * retry signs with the webhook's current secret (a rotation between attempts
 * is honoured) and never calls an address the URL rules refuse today. The
 * event id goes in `X-Stratum-Delivery-Event` on every attempt, so a receiver
 * that saw an earlier attempt land can drop the repeat.
 *
 * A webhook whose URL is a Slack or Discord incoming webhook gets that
 * service's message body instead, unsigned and without the `X-Stratum-*`
 * headers, and an event its format has no message for is skipped without a
 * row (SI-385; see `services/webhook-chat.ts`). Retries and pausing work the
 * same for both.
 */
async function attemptDelivery(
  env: Env,
  webhook: Webhook,
  event: EventRecord,
  attempt: number,
  logger: Logger,
  tracker: AnalyticsTracker,
): Promise<AttemptResult> {
  const db = env.DB;
  const base = {
    webhookId: webhook.id,
    eventId: event.id,
    eventType: event.type,
    attempt,
  };

  // A Slack or Discord incoming webhook gets a readable line, and only for the
  // events that have one (SI-385). Decided before anything is recorded, so an
  // event it does not carry leaves no row and counts as no failure.
  const format = webhookFormat(webhook.url);
  const chat = format === "json" ? null : chatBody(format, event, publicOrigin(env));
  if (format !== "json" && chat === null) return { delivered: false, skipped: true };

  // Checked at create time too; checked again here because the rules can
  // tighten after a webhook was saved, and a retry runs hours later.
  const url = validateProjectWebhookUrl(webhook.url, logger);
  if (!url.success) {
    logger.warn("Webhook URL no longer passes validation; not delivering", {
      webhookId: webhook.id,
      eventId: event.id,
    });
    await recordDelivery(db, logger, {
      ...base,
      status: "failed",
      error: "The webhook URL is no longer accepted (it must be a public https address).",
    });
    await trackDelivery(tracker, false);
    return { delivered: false, retriable: false };
  }

  let request: OutgoingRequest;
  if (chat !== null) {
    // Not signed: chat services don't check it, and the secret stays here.
    request = {
      body: chat,
      headers: { "Content-Type": "application/json", "User-Agent": "stratum-webhooks" },
    };
  } else {
    const body = JSON.stringify(payloadFor(event));
    // The secret may be sealed at rest (SI-189); it is opened only here, to sign.
    const secret = await openWebhookSecret(webhook.secret, webhook.id, env);
    if (secret === null) {
      // Sealed under a key this instance no longer has. Nothing unsigned goes
      // out; the log says why, and regenerating the secret fixes it. Not
      // retried: no wait makes the key come back.
      logger.error("Webhook signing secret could not be opened", undefined, {
        webhookId: webhook.id,
      });
      await recordDelivery(db, logger, {
        ...base,
        status: "failed",
        error: "The signing secret could not be decrypted on this instance; regenerate it.",
      });
      await trackDelivery(tracker, false);
      return { delivered: false, retriable: false };
    }
    request = {
      body,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "stratum-webhooks",
        "X-Stratum-Event": event.type,
        // The same on every attempt: the receiver's key for dropping a repeat.
        "X-Stratum-Delivery-Event": event.id,
        "X-Stratum-Delivery-Attempt": String(attempt),
        "X-Stratum-Signature": await signPayload(secret, body),
      },
    };
  }
  const startedAt = Date.now();

  try {
    const response = await fetch(url.data, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      // Don't follow a redirect that could point at an internal address after
      // the URL check; an opaque-redirect response is `ok === false` and
      // recorded as a failed delivery below.
      redirect: "manual",
    });

    await recordDelivery(db, logger, {
      ...base,
      status: response.ok ? "success" : "failed",
      statusCode: response.status,
      durationMs: Date.now() - startedAt,
      ...(response.ok ? {} : { error: `Receiver responded ${response.status}` }),
    });
    // The delivery log answers "did MY webhook fire" for one project owner.
    // This answers the operator's version — "is outbound delivery healthy on
    // this instance" — which the per-project log cannot, because nobody reads
    // every project's log. Carries no URL, no ids, and no receiver response.
    await trackDelivery(tracker, response.ok);
    if (response.ok) return { delivered: true };
    return {
      delivered: false,
      retriable: isRetriableStatus(response.status),
      statusCode: response.status,
    };
  } catch (error) {
    // A network error, or the timeout: the receiver may be back in a minute.
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("Webhook delivery failed", {
      webhookId: webhook.id,
      eventId: event.id,
      attempt,
      error: message,
    });
    await recordDelivery(db, logger, {
      ...base,
      status: "failed",
      error: message.slice(0, MAX_ERROR_LENGTH),
      durationMs: Date.now() - startedAt,
    });
    await trackDelivery(tracker, false);
    return { delivered: false, retriable: true };
  }
}

/** One personless delivery outcome. The receiver's identity never leaves the instance. */
function trackDelivery(tracker: AnalyticsTracker, ok: boolean): Promise<void> {
  return tracker.capture("background_job_completed", {
    job: "webhook-delivery",
    outcome: ok ? "succeeded" : "failed",
  });
}

/**
 * Queue the next attempt with the queue's delay. The message carries ids and
 * the attempt number only (see {@link WebhookRetryMessage}). False when there
 * is no queue to put it on or the send failed: the event's delivery then
 * counts as finally failed.
 */
async function queueRetry(
  env: Env,
  webhookId: string,
  eventId: string,
  attempt: number,
  logger: Logger,
): Promise<boolean> {
  const queue = env.EVENTS_QUEUE;
  const delaySeconds = WEBHOOK_RETRY_DELAYS_SECONDS[attempt - 2];
  if (!queue || delaySeconds === undefined) return false;
  const message: WebhookRetryMessage = { kind: "webhook.retry", webhookId, eventId, attempt };
  try {
    await queue.send(message, { delaySeconds });
    return true;
  } catch (error) {
    logger.warn("Could not queue a webhook retry; the delivery counts as failed", {
      webhookId,
      eventId,
      attempt,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * What an attempt means for the event: delivered ends a failure streak; a
 * retriable failure with attempts left queues the next one; anything else is
 * the event's final failure, which counts toward pausing the webhook.
 */
async function settleAttempt(
  env: Env,
  webhook: Webhook,
  event: EventRecord,
  attempt: number,
  result: AttemptResult,
  logger: Logger,
): Promise<void> {
  if (result.delivered) {
    await recordDeliveredEvent(env.STATE, webhook.id);
    return;
  }
  if (result.skipped === true) return;
  if (result.retriable && attempt < WEBHOOK_MAX_ATTEMPTS) {
    if (await queueRetry(env, webhook.id, event.id, attempt + 1, logger)) return;
  }
  const streak = await recordFailedEvent(env.STATE, webhook.id);
  if (streak === null || streak < WEBHOOK_PAUSE_AFTER_FAILED_EVENTS) return;
  await pauseForFailures(env, webhook, streak, result.statusCode, logger);
}

/**
 * Set a webhook that keeps failing inactive, with an audit entry, and tell its
 * creator. Only the delivery whose UPDATE flipped it does the rest, so the
 * entry and the email happen once per pause.
 */
async function pauseForFailures(
  env: Env,
  webhook: Webhook,
  failedEvents: number,
  lastStatusCode: number | undefined,
  logger: Logger,
): Promise<void> {
  let project: ProjectEntry | null = null;
  if (webhook.projectId !== undefined) {
    const found = await getProjectById(env.STATE, webhook.projectId, logger).catch(() => null);
    if (found?.success) project = found.data;
  }
  const paused = await pauseWebhookForFailures(env.DB, logger, webhook, {
    ...(project !== null ? { project } : {}),
    detail: {
      reason: `${failedEvents} events in a row could not be delivered`,
      failedEvents,
      ...(lastStatusCode !== undefined ? { lastStatusCode } : {}),
    },
  });
  if (!paused.success || !paused.data) return;
  await markWebhookPaused(env.STATE, webhook.id, failedEvents, new Date().toISOString());
  await emailWebhookPaused(env, webhook, project, failedEvents, logger);
}

/**
 * Deliver an event to every active, matching webhook on its project.
 *
 * Per-webhook failures are recorded in the delivery log and never thrown:
 * retrying the whole event would re-deliver to receivers that already
 * succeeded. A failure worth retrying queues a retry for that webhook alone
 * (SI-384); see {@link handleWebhookRetry}.
 */
export async function deliverEventToWebhooks(
  env: Env,
  event: EventRecord,
  logger: Logger,
): Promise<void> {
  // Delivery is scoped by the canonical project_id only (#235). An outbox row
  // that carries no project_id cannot be scoped to a tenant: resolving its
  // free-form `project` name would deliver to whichever same-named project
  // happened to match, across namespaces. Drop it loudly instead — every
  // current emitter threads the id through `emitEvent`, so a row without one is
  // legacy, and a missed delivery is recoverable where a cross-tenant one is
  // not.
  if (event.projectId === undefined) {
    logger.warn("Skipping webhook delivery for an event with no project_id", {
      eventId: event.id,
      eventType: event.type,
      project: event.project,
    });
    return;
  }

  const webhooksResult = await listWebhooks(env.DB, logger, event.projectId, {
    activeOnly: true,
  });
  if (!webhooksResult.success) return;

  const matching = webhooksResult.data.filter((webhook) =>
    webhookMatchesEvent(webhook, event.type),
  );
  if (matching.length === 0) return;

  // One tracker for the whole fan-out: it holds no per-delivery state, and
  // building it per webhook would re-read the environment for each receiver.
  const tracker = trackerForSystem(env);
  await Promise.all(
    matching.map(async (webhook) => {
      const result = await attemptDelivery(env, webhook, event, 1, logger, tracker);
      await settleAttempt(env, webhook, event, 1, result, logger);
    }),
  );
}

/**
 * Run one queued retry (SI-384). Everything is read again first: the event
 * from the outbox, the webhook from D1. A webhook deleted, set inactive or
 * moved off the event's project since the last attempt is not called, and
 * neither is one whose subscription no longer covers the event.
 *
 * `"retry"` asks the queue to redeliver this message: only for a failed read
 * before anything was sent. Everything else, delivered or not, is `"done"`.
 */
export async function handleWebhookRetry(
  env: Env,
  message: WebhookRetryMessage,
  logger: Logger,
  /** Event types never delivered to a webhook (internal outbox rows). */
  isInternalEventType: (type: string) => boolean = () => false,
): Promise<"done" | "retry"> {
  const { webhookId, eventId, attempt } = message;
  if (attempt < 2 || attempt > WEBHOOK_MAX_ATTEMPTS) {
    logger.warn("Webhook retry with an attempt out of range; dropping", {
      webhookId,
      eventId,
      attempt,
    });
    return "done";
  }

  const eventResult = await getEvent(env.DB, logger, eventId);
  if (!eventResult.success) {
    if (eventResult.error.code === "NOT_FOUND") return "done";
    return "retry";
  }
  const event = eventResult.data;
  if (event.projectId === undefined || isInternalEventType(event.type)) return "done";

  const webhookResult = await getWebhook(env.DB, logger, webhookId);
  if (!webhookResult.success) {
    if (webhookResult.error.code === "NOT_FOUND") {
      logger.info("Webhook deleted before its retry; not delivering", { webhookId, eventId });
      return "done";
    }
    return "retry";
  }
  const webhook = webhookResult.data;
  // The message names both ids; delivery still requires the webhook to belong
  // to the event's own project, as the first attempt did (#235).
  if (!webhookBelongsToProject(webhook, { id: event.projectId })) {
    logger.warn("Webhook retry names a webhook outside the event's project; dropping", {
      webhookId,
      eventId,
    });
    return "done";
  }
  if (!webhook.active) {
    logger.info("Webhook inactive before its retry; not delivering", { webhookId, eventId });
    return "done";
  }
  if (!webhookMatchesEvent(webhook, event.type)) return "done";

  const tracker = trackerForSystem(env);
  const result = await attemptDelivery(env, webhook, event, attempt, logger, tracker);
  await settleAttempt(env, webhook, event, attempt, result, logger);
  return "done";
}
