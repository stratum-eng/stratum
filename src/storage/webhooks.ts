import { generateApiKey } from "../utils/crypto";
import { AppError, NotFoundError } from "../utils/errors";
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import {
  currentSealedPrefix,
  openWebhookSecret,
  previousSealedPrefix,
  SEALED_PREFIX,
  sealWebhookSecret,
  type WebhookKeyEnv,
} from "../utils/webhook-secret-box";
import { type AuditProjectRef, auditInsertStatement } from "./audit";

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
  /**
   * Which attempt at delivering this event to this webhook the row records
   * (SI-384): 1 for the first, up to the last retry. Rows from before retries
   * existed read as 1.
   */
  attempt: number;
  statusCode?: number;
  error?: string;
  durationMs?: number;
  createdAt: string;
}

/**
 * The delivery log has no attempt column, and SI-384 adds no migration, so
 * the attempt number rides at the front of the stored `error` text as
 * `[attempt N]` and is split off again on read. A first attempt that
 * succeeded stores nothing there, as before.
 */
const ATTEMPT_PREFIX = /^\[attempt (\d{1,3})\](?: |$)/;

function storedErrorText(attempt: number | undefined, error: string | undefined): string | null {
  if (attempt === undefined || (attempt <= 1 && error === undefined)) return error ?? null;
  return error === undefined ? `[attempt ${attempt}]` : `[attempt ${attempt}] ${error}`;
}

function splitStoredError(stored: string | null): { attempt: number; error?: string } {
  if (stored === null) return { attempt: 1 };
  const match = ATTEMPT_PREFIX.exec(stored);
  if (!match) return { attempt: 1, error: stored };
  const rest = stored.slice(match[0].length);
  return rest.length > 0
    ? { attempt: Number(match[1]), error: rest }
    : { attempt: Number(match[1]) };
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
  const stored = splitStoredError(row.error);
  const delivery: WebhookDelivery = {
    id: row.id,
    webhookId: row.webhook_id,
    eventId: row.event_id,
    eventType: row.event_type,
    status: row.status as WebhookDelivery["status"],
    attempt: stored.attempt,
    createdAt: row.created_at,
  };
  if (row.status_code !== null) delivery.statusCode = row.status_code;
  if (stored.error !== undefined) delivery.error = stored.error;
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

/** A webhook whose creator is no longer an active member of the org (SI-428). */
export interface FormerMemberWebhook {
  webhook: Webhook;
  /** The creator's username, or null when no account has that id any more. */
  creatorUsername: string | null;
  /**
   * `former`: the creator is no longer in the org. `deactivated`: they still
   * are, but their account is disabled (SCIM deactivation keeps the
   * membership).
   */
  creatorState: "former" | "deactivated";
}

/** D1 refuses a statement with more than 100 bound values. */
const PROJECT_IDS_PER_QUERY = 90;

/**
 * The webhooks on the given projects (an org's own) whose creator is no longer
 * an active member of the org: out of it, or still in it with a disabled
 * account. Such a webhook keeps delivering, since it belongs to the project;
 * the org's members page lists them so an admin can see and review them.
 * Oldest first.
 */
export async function listFormerMemberWebhooks(
  db: D1Database,
  orgId: string,
  projectIds: string[],
): Promise<FormerMemberWebhook[]> {
  type Row = WebhookRow & { creator_username: string | null; is_member: number };
  const rows: Row[] = [];
  for (let i = 0; i < projectIds.length; i += PROJECT_IDS_PER_QUERY) {
    const chunk = projectIds.slice(i, i + PROJECT_IDS_PER_QUERY);
    const result = await db
      .prepare(
        `SELECT w.*, u.username AS creator_username, (m.user_id IS NOT NULL) AS is_member
           FROM webhooks w
           LEFT JOIN users u ON u.id = w.created_by
           LEFT JOIN org_members m ON m.org_id = ? AND m.user_id = w.created_by
          WHERE w.project_id IN (${chunk.map(() => "?").join(", ")})
            AND (m.user_id IS NULL OR u.disabled_at IS NOT NULL)`,
      )
      .bind(orgId, ...chunk)
      .all<Row>();
    rows.push(...(result.results ?? []));
  }
  rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  return rows.map((row) => ({
    webhook: rowToWebhook(row),
    creatorUsername: row.creator_username,
    creatorState: row.is_member === 1 ? "deactivated" : "former",
  }));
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
 * Pause a webhook that keeps failing (SI-384): set it inactive and record why
 * in the audit log, in one D1 batch, so the two land together or not at all.
 * The UPDATE only matches a webhook that is still active, and the audit row
 * is written only when it changed one, so when several deliveries reach the
 * limit at once exactly one pauses the webhook and writes the entry. Returns
 * whether this call was that one.
 */
export async function pauseWebhookForFailures(
  db: D1Database,
  logger: Logger,
  webhook: Pick<Webhook, "id" | "project">,
  audit: { project?: AuditProjectRef; detail: Record<string, unknown> },
): Promise<Result<boolean, AppError>> {
  try {
    const [updated] = await db.batch([
      db.prepare("UPDATE webhooks SET active = 0 WHERE id = ? AND active = 1").bind(webhook.id),
      auditInsertStatement(
        db,
        {
          action: "webhook.paused",
          actorType: "system",
          subject: webhook.id,
          ...(audit.project !== undefined ? { project: audit.project } : {}),
          detail: { project: webhook.project, ...audit.detail },
        },
        { previousStatementChangedRows: true },
      ),
    ]);
    const paused = (updated?.meta?.changes ?? 0) > 0;
    if (paused) logger.warn("Webhook paused after repeated failures", { webhookId: webhook.id });
    return ok(paused);
  } catch (error) {
    const appError = toAppError(error, "pauseWebhookForFailures", { webhookId: webhook.id });
    logger.error("Failed to pause webhook", appError, { webhookId: webhook.id });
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

/** What one run of the sealing job did, and what it left. */
export interface SealRunResult {
  /** Rows sealed (or re-sealed) under the current key this run. */
  sealed: number;
  /**
   * Rows that can't be opened: sealed under a key that is no longer
   * configured, or naming the previous key but failing authentication. Their
   * deliveries fail until each project regenerates its secret.
   */
  unreadable: number;
  /**
   * Rows still plaintext or naming `WEBHOOK_SECRET_KEY_PREVIOUS` after this
   * run, including any of those that failed to open. Zero is the only state
   * reported as a finished rotation.
   */
  remaining: number;
}

/**
 * A random point in the webhook id space, where a sealing run starts its scan
 * (SI-204). Ids are `wh_` and 32 hex digits; `wh_` and 8 hex digits sorts
 * between them, which is all a start point needs.
 */
function randomWebhookIdStart(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return `wh_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Seal webhook signing secrets that are still plaintext, or sealed under
 * `WEBHOOK_SECRET_KEY_PREVIOUS`, under the current `WEBHOOK_SECRET_KEY`
 * (SI-189). The daily `webhook-secret-seal` job runs it.
 *
 * Only rows it can open are read: plaintext, and values whose prefix names the
 * previous key (SI-200). A row under a key that is no longer configured is
 * counted, never scanned, so however many of those sort first they can't use
 * up the run's page budget and stall the rows behind them. The rest are read
 * in pages of {@link SEAL_BATCH} by id, at most {@link SEAL_MAX_PAGES} pages
 * and {@link SEAL_BATCH} seals a run. Each run starts at a random id and wraps
 * around (SI-204): rows that name the previous key but fail to open are still
 * scanned, and from a fixed start enough of them sorting first would use up
 * every run's pages on the same rows. A row is rewritten only if its secret is
 * still what was read, so a regeneration racing this is never overwritten.
 *
 * When a rotation has finished (no row is left under the previous key), the
 * run says so in the log, which is the operator's cue that
 * `WEBHOOK_SECRET_KEY_PREVIOUS` can be removed and that rotating again is
 * safe. No-op without a key.
 */
export async function sealStoredWebhookSecrets(
  db: D1Database,
  logger: Logger,
  keys: WebhookKeyEnv,
  /** Where the scan starts; a random webhook id unless a test fixes it. */
  opts: { startAfter?: string } = {},
): Promise<Result<SealRunResult, AppError>> {
  const none = { sealed: 0, unreadable: 0, remaining: 0 };
  if (!keys.WEBHOOK_SECRET_KEY?.trim()) return ok(none);
  try {
    const current = await currentSealedPrefix(keys);
    if (current === null) return ok(none);
    const previous = await previousSealedPrefix(keys);
    // Openable: plaintext, or sealed under the previous key. Its two `?` take
    // the previous key's prefix; without a previous key they take a prefix no
    // real key id produces (ids are hex), so that arm matches nothing. Plain
    // `?` slots only: Node 22.13's SQLite (our engines floor) can't bind
    // numbered `?NNN` slots from positional arguments.
    const openable = "(substr(secret, 1, 4) != 'enc:' OR substr(secret, 1, length(?)) = ?)";
    const previousOrNone = previous ?? `${SEALED_PREFIX}-:`;
    let sealed = 0;
    let failedToOpen = 0;
    let page = 0;
    // Two stretches of the id space: from the start point to the end, then
    // from the beginning up to the start point.
    const start = opts.startAfter ?? randomWebhookIdStart();
    for (const upTo of [null, start]) {
      let cursor = upTo === null ? start : "";
      let more = true;
      while (more && page < SEAL_MAX_PAGES && sealed < SEAL_BATCH) {
        page += 1;
        const rows = await db
          .prepare(
            `SELECT id, secret FROM webhooks WHERE id > ?${upTo === null ? "" : " AND id <= ?"} AND ${openable} ORDER BY id LIMIT ?`,
          )
          .bind(
            ...(upTo === null ? [cursor] : [cursor, upTo]),
            previousOrNone,
            previousOrNone,
            SEAL_BATCH,
          )
          .all<{ id: string; secret: string }>();
        for (const row of rows.results) {
          cursor = row.id;
          if (sealed >= SEAL_BATCH) break;
          const plaintext = await openWebhookSecret(row.secret, row.id, keys);
          if (plaintext === null) {
            // Named the previous key but didn't authenticate: tampered or
            // malformed. Still counted in `remaining`, so the rotation is never
            // reported finished while it is there, and in `unreadable`.
            failedToOpen += 1;
            continue;
          }
          const result = await db
            .prepare("UPDATE webhooks SET secret = ? WHERE id = ? AND secret = ?")
            .bind(await sealWebhookSecret(plaintext, row.id, keys), row.id, row.secret)
            .run();
          sealed += result.meta?.changes ?? 0;
        }
        more = rows.results.length === SEAL_BATCH;
      }
    }

    // Two counts over a table with one row per webhook, once a day.
    const left = await db
      .prepare(
        `SELECT
           SUM(CASE WHEN ${openable} THEN 1 ELSE 0 END) AS remaining,
           SUM(CASE WHEN substr(secret, 1, 4) = 'enc:' AND substr(secret, 1, length(?)) != ?
                     AND NOT ${openable} THEN 1 ELSE 0 END) AS stranded
         FROM webhooks`,
      )
      .bind(previousOrNone, previousOrNone, current, current, previousOrNone, previousOrNone)
      .first<{ remaining: number | null; stranded: number | null }>();
    const remaining = left?.remaining ?? 0;
    const unreadable = (left?.stranded ?? 0) + failedToOpen;

    if (sealed > 0) logger.info("Sealed webhook signing secrets", { sealed, remaining });
    if (unreadable > 0) {
      logger.warn(
        "Webhook signing secrets that can't be opened (sealed under a key that is no longer set, or failing authentication); their deliveries fail until each project regenerates its secret",
        { unreadable, failedToOpen },
      );
    }
    if (previous !== null && remaining === 0) {
      logger.info(
        "Webhook secret rotation complete: no row is left under WEBHOOK_SECRET_KEY_PREVIOUS, so it can be removed",
      );
    }
    return ok({ sealed, unreadable, remaining });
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
    /** Which attempt this is (SI-384); omitted means a first attempt. */
    attempt?: number;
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
        storedErrorText(opts.attempt, opts.error),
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
      attempt: opts.attempt ?? 1,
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
