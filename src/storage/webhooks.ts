import { generateApiKey } from "../utils/crypto";
import { AppError, NotFoundError } from "../utils/errors";
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import {
  type WebhookKeyEnv,
  currentSealedPrefix,
  openWebhookSecret,
  sealWebhookSecret,
} from "../utils/webhook-secret-box";

export interface Webhook {
  id: string;
  project: string;
  /** Globally-unique project UUID, and the only thing project scoping consults.
   * Optional because rows written before dual-write carry NULL; such a row is
   * unreachable through every management and delivery path (#235). */
  projectId?: string;
  url: string;
  /**
   * The signing secret as stored: plaintext, or sealed (`enc:v1:...`) when
   * `WEBHOOK_SECRET_KEY` is set (SI-189). Open it with `openWebhookSecret`
   * before signing. Only {@link createWebhook} hands back the plaintext.
   */
  secret: string;
  /** Comma-separated event types, or "*" for all. */
  events: string;
  active: boolean;
  createdBy: string;
  createdAt: string;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  eventId: string;
  eventType: string;
  status: "success" | "failed";
  statusCode?: number;
  error?: string;
  durationMs?: number;
  createdAt: string;
}

interface WebhookRow {
  id: string;
  project: string;
  project_id: string | null;
  url: string;
  secret: string;
  events: string;
  active: number;
  created_by: string;
  created_at: string;
}

interface DeliveryRow {
  id: string;
  webhook_id: string;
  event_id: string;
  event_type: string;
  status: string;
  status_code: number | null;
  error: string | null;
  duration_ms: number | null;
  created_at: string;
}

function rowToWebhook(row: WebhookRow): Webhook {
  const webhook: Webhook = {
    id: row.id,
    project: row.project,
    url: row.url,
    secret: row.secret,
    events: row.events,
    active: row.active === 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
  if (row.project_id !== null) webhook.projectId = row.project_id;
  return webhook;
}

function rowToDelivery(row: DeliveryRow): WebhookDelivery {
  const delivery: WebhookDelivery = {
    id: row.id,
    webhookId: row.webhook_id,
    eventId: row.event_id,
    eventType: row.event_type,
    status: row.status as WebhookDelivery["status"],
    createdAt: row.created_at,
  };
  if (row.status_code !== null) delivery.statusCode = row.status_code;
  if (row.error !== null) delivery.error = row.error;
  if (row.duration_ms !== null) delivery.durationMs = row.duration_ms;
  return delivery;
}

function toAppError(error: unknown, operation: string, context: Record<string, unknown>) {
  return error instanceof AppError
    ? error
    : new AppError(
        error instanceof Error ? error.message : `Failed in ${operation}`,
        "DATABASE_ERROR",
        500,
        { operation, ...context },
      );
}

/**
 * Does this webhook belong to the given project?
 *
 * Scopes on the globally-unique project id and nothing else (#235, step 3).
 * The free-form `project` name is deliberately not consulted: a bare name can
 * collide across namespaces, so matching on it lets a same-named project in
 * another tenant read or mutate this webhook.
 *
 * A row with no `projectId` therefore belongs to NO project and is unreachable
 * through every management path. That is the intended fail-closed outcome: the
 * admin backfill (`POST /api/admin/backfill/webhooks/apply`) stamps every
 * legacy row first, and reports `remainingNullRows` so the operator can verify
 * it read zero before this scoping took effect.
 */
export function webhookBelongsToProject(webhook: Webhook, project: { id: string }): boolean {
  return webhook.projectId === project.id;
}

/** Does this webhook subscribe to the given event type? */
export function webhookMatchesEvent(webhook: Webhook, eventType: string): boolean {
  if (webhook.events === "*") return true;
  return webhook.events
    .split(",")
    .map((entry) => entry.trim())
    .includes(eventType);
}

/**
 * Creates a webhook for a project, returning it with its generated signing
 * secret — the only time the plaintext secret is returned to a client. It stays
 * readable to internal callers (`rowToWebhook` keeps it, which is how delivery
 * signs), but no other route serializes it into a response.
 *
 * `projectId` is required (#235): a row written without one is unreachable
 * through every management and delivery path the moment it exists, so making it
 * structural is what stops a new NULL row from undoing the backfill.
 */
export async function createWebhook(
  db: D1Database,
  logger: Logger,
  // `projectId` is required: a row written without one would be unreachable
  // through every management path (see `webhookBelongsToProject`) the moment it
  // was created. Making it structural means the backfill can never be undone by
  // a new NULL row.
  opts: { project: string; projectId: string; url: string; events?: string; createdBy: string },
  keys: WebhookKeyEnv = {},
): Promise<Result<Webhook, AppError>> {
  const id = newId("wh");
  const secret = await generateApiKey("stm_whsec");
  const createdAt = new Date().toISOString();
  const events = opts.events?.trim() || "*";

  try {
    const stored = await sealWebhookSecret(secret, id, keys);
    await db
      .prepare(
        "INSERT INTO webhooks (id, project, project_id, url, secret, events, active, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)",
      )
      .bind(id, opts.project, opts.projectId, opts.url, stored, events, opts.createdBy, createdAt)
      .run();

    logger.info("Webhook created", { webhookId: id, project: opts.project });
    const webhook: Webhook = {
      id,
      project: opts.project,
      url: opts.url,
      secret,
      events,
      active: true,
      createdBy: opts.createdBy,
      createdAt,
    };
    webhook.projectId = opts.projectId;
    return ok(webhook);
  } catch (error) {
    const appError = toAppError(error, "createWebhook", { project: opts.project });
    logger.error("Failed to create webhook", appError, { project: opts.project });
    return err(appError);
  }
}

export async function getWebhook(
  db: D1Database,
  logger: Logger,
  id: string,
): Promise<Result<Webhook, NotFoundError | AppError>> {
  try {
    const row = await db
      .prepare("SELECT * FROM webhooks WHERE id = ?")
      .bind(id)
      .first<WebhookRow>();
    if (!row) {
      logger.debug("Webhook not found", { webhookId: id });
      return err(new NotFoundError("Webhook", id));
    }
    return ok(rowToWebhook(row));
  } catch (error) {
    const appError = toAppError(error, "getWebhook", { webhookId: id });
    logger.error("Failed to get webhook", appError, { webhookId: id });
    return err(appError);
  }
}

/**
 * Lists a project's webhooks, scoped by the canonical project id.
 *
 * Takes the project **id**, not its name, so a name-scoped lookup is not
 * expressible here (#235, step 3). Both callers of this function — management
 * and queue delivery — previously reached a name-only branch, which would hand
 * one tenant's events to a same-named project in another namespace.
 *
 * A legacy row whose `project_id` was never backfilled matches nothing and is
 * neither listed nor delivered to. See {@link webhookBelongsToProject} for why
 * that fail-closed outcome is preferred to a name match.
 */
export async function listWebhooks(
  db: D1Database,
  logger: Logger,
  projectId: string,
  opts?: { activeOnly?: boolean },
): Promise<Result<Webhook[], AppError>> {
  try {
    const activeClause = opts?.activeOnly ? " AND active = 1" : "";
    const result = await db
      .prepare(`SELECT * FROM webhooks WHERE project_id = ?${activeClause}`)
      .bind(projectId)
      .all<WebhookRow>();
    return ok(result.results.map(rowToWebhook));
  } catch (error) {
    const appError = toAppError(error, "listWebhooks", { projectId });
    logger.error("Failed to list webhooks", appError, { projectId });
    return err(appError);
  }
}

export async function deleteWebhook(
  db: D1Database,
  logger: Logger,
  id: string,
): Promise<Result<void, AppError>> {
  try {
    await db.prepare("DELETE FROM webhook_deliveries WHERE webhook_id = ?").bind(id).run();
    await db.prepare("DELETE FROM webhooks WHERE id = ?").bind(id).run();
    logger.info("Webhook deleted", { webhookId: id });
    return ok(undefined);
  } catch (error) {
    const appError = toAppError(error, "deleteWebhook", { webhookId: id });
    logger.error("Failed to delete webhook", appError, { webhookId: id });
    return err(appError);
  }
}

export async function setWebhookActive(
  db: D1Database,
  logger: Logger,
  id: string,
  active: boolean,
): Promise<Result<void, AppError>> {
  try {
    await db
      .prepare("UPDATE webhooks SET active = ? WHERE id = ?")
      .bind(active ? 1 : 0, id)
      .run();
    logger.info("Webhook active state updated", { webhookId: id, active });
    return ok(undefined);
  } catch (error) {
    const appError = toAppError(error, "setWebhookActive", { webhookId: id });
    logger.error("Failed to update webhook", appError, { webhookId: id });
    return err(appError);
  }
}

/**
 * Replaces a webhook's signing secret with a freshly generated one and returns
 * it — alongside {@link createWebhook}, the only other time a plaintext secret
 * is handed back to a client. Uses the same generator as creation, so a rotated
 * secret is indistinguishable in shape from an original one.
 *
 * The old secret stops working immediately: delivery reads the secret from the
 * row on every attempt, so the next delivery signs with the new value. There
 * is no overlap window — receivers must be updated with the new secret.
 */
export async function regenerateWebhookSecret(
  db: D1Database,
  logger: Logger,
  id: string,
  keys: WebhookKeyEnv = {},
): Promise<Result<string, NotFoundError | AppError>> {
  const secret = await generateApiKey("stm_whsec");
  try {
    const stored = await sealWebhookSecret(secret, id, keys);
    const result = await db
      .prepare("UPDATE webhooks SET secret = ? WHERE id = ?")
      .bind(stored, id)
      .run();
    // Deleted since the caller looked it up: there is no secret to reveal.
    if ((result.meta?.changes ?? 0) === 0) return err(new NotFoundError("Webhook", id));
    logger.info("Webhook secret regenerated", { webhookId: id });
    return ok(secret);
  } catch (error) {
    const appError = toAppError(error, "regenerateWebhookSecret", { webhookId: id });
    logger.error("Failed to regenerate webhook secret", appError, { webhookId: id });
    return err(appError);
  }
}

/** Rows one query of the sealing job reads, and the most it seals per run. */
const SEAL_BATCH = 200;
/** Pages one run of the sealing job reads at most, so a run stays bounded. */
const SEAL_MAX_PAGES = 10;

/**
 * Seal webhook signing secrets that are still plaintext, or sealed under a
 * key other than the current `WEBHOOK_SECRET_KEY` (SI-189). The daily
 * `webhook-secret-seal` job runs it. Rows already sealed under the current key
 * are skipped in SQL, and the rest are read in pages of {@link SEAL_BATCH} by
 * id, at most {@link SEAL_MAX_PAGES} pages and {@link SEAL_BATCH} seals a run,
 * so no run reads the whole table. A row is rewritten only if its secret is
 * still what was read, so a regeneration racing this is never overwritten. A
 * row sealed under a key that is no longer configured can't be opened and is
 * left (and counted) for an operator. No-op without a key.
 */
export async function sealStoredWebhookSecrets(
  db: D1Database,
  logger: Logger,
  keys: WebhookKeyEnv,
): Promise<Result<{ sealed: number; unreadable: number }, AppError>> {
  if (!keys.WEBHOOK_SECRET_KEY?.trim()) return ok({ sealed: 0, unreadable: 0 });
  try {
    const prefix = await currentSealedPrefix(keys);
    if (prefix === null) return ok({ sealed: 0, unreadable: 0 });
    let sealed = 0;
    let unreadable = 0;
    let cursor = "";
    for (let page = 0; page < SEAL_MAX_PAGES && sealed < SEAL_BATCH; page++) {
      const rows = await db
        .prepare(
          "SELECT id, secret FROM webhooks WHERE id > ? AND substr(secret, 1, ?) != ? ORDER BY id LIMIT ?",
        )
        .bind(cursor, prefix.length, prefix, SEAL_BATCH)
        .all<{ id: string; secret: string }>();
      for (const row of rows.results) {
        cursor = row.id;
        if (sealed >= SEAL_BATCH) break;
        const plaintext = await openWebhookSecret(row.secret, row.id, keys);
        if (plaintext === null) {
          unreadable += 1;
          continue;
        }
        const result = await db
          .prepare("UPDATE webhooks SET secret = ? WHERE id = ? AND secret = ?")
          .bind(await sealWebhookSecret(plaintext, row.id, keys), row.id, row.secret)
          .run();
        sealed += result.meta?.changes ?? 0;
      }
      if (rows.results.length < SEAL_BATCH) break;
    }
    if (sealed > 0 || unreadable > 0) {
      logger.info("Sealed webhook signing secrets", { sealed, unreadable });
    }
    return ok({ sealed, unreadable });
  } catch (error) {
    const appError = toAppError(error, "sealStoredWebhookSecrets", {});
    logger.error("Failed to seal webhook signing secrets", appError);
    return err(appError);
  }
}

export async function recordDelivery(
  db: D1Database,
  logger: Logger,
  opts: {
    webhookId: string;
    eventId: string;
    eventType: string;
    status: "success" | "failed";
    statusCode?: number;
    error?: string;
    durationMs?: number;
  },
): Promise<Result<WebhookDelivery, AppError>> {
  const id = newId("whd");
  const createdAt = new Date().toISOString();

  try {
    await db
      .prepare(
        "INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status, status_code, error, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        id,
        opts.webhookId,
        opts.eventId,
        opts.eventType,
        opts.status,
        opts.statusCode ?? null,
        opts.error ?? null,
        opts.durationMs ?? null,
        createdAt,
      )
      .run();

    const delivery: WebhookDelivery = {
      id,
      webhookId: opts.webhookId,
      eventId: opts.eventId,
      eventType: opts.eventType,
      status: opts.status,
      createdAt,
    };
    if (opts.statusCode !== undefined) delivery.statusCode = opts.statusCode;
    if (opts.error !== undefined) delivery.error = opts.error;
    if (opts.durationMs !== undefined) delivery.durationMs = opts.durationMs;
    return ok(delivery);
  } catch (error) {
    const appError = toAppError(error, "recordDelivery", { webhookId: opts.webhookId });
    logger.error("Failed to record webhook delivery", appError, { webhookId: opts.webhookId });
    return err(appError);
  }
}

export async function listDeliveries(
  db: D1Database,
  logger: Logger,
  webhookId: string,
  limit = 30,
): Promise<Result<WebhookDelivery[], AppError>> {
  try {
    const result = await db
      .prepare(
        "SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC LIMIT ?",
      )
      .bind(webhookId, limit)
      .all<DeliveryRow>();
    return ok(result.results.map(rowToDelivery));
  } catch (error) {
    const appError = toAppError(error, "listDeliveries", { webhookId });
    logger.error("Failed to list webhook deliveries", appError, { webhookId });
    return err(appError);
  }
}
