import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isWebhookRetryMessage, type WebhookRetryMessage } from "../src/queue/events";
import {
  deliverEventToWebhooks,
  handleWebhookRetry,
  isRetriableStatus,
  signPayload,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_PAUSE_AFTER_FAILED_EVENTS,
  WEBHOOK_RETRY_DELAYS_SECONDS,
} from "../src/queue/webhook-delivery";
import { webhooksRouter } from "../src/routes/webhooks";
import { setChangeNotificationPrefs } from "../src/services/change-notifications";
import { type EventRecord, insertEvent } from "../src/storage/events";
import { setProject } from "../src/storage/state";
import { createUser } from "../src/storage/users";
import { readWebhookHealth } from "../src/storage/webhook-health";
import type { Webhook } from "../src/storage/webhooks";
import {
  createWebhook,
  deleteWebhook,
  getWebhook,
  listDeliveries,
  listWebhooks,
  recordDelivery,
  regenerateWebhookSecret,
  setWebhookActive,
  webhookBelongsToProject,
  webhookMatchesEvent,
} from "../src/storage/webhooks";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { validateProjectWebhookUrl, validateWebhookUrl } from "../src/utils/validation";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";
import { makeWebhooksD1 } from "./helpers/webhooks-d1";

const mockLogger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => mockLogger),
};

function makeEvent(overrides: Partial<EventRecord> = {}): EventRecord {
  return {
    id: "evt_1",
    type: "change.merged",
    project: "my-project",
    projectId: "proj_my_project",
    actorType: "user",
    actorId: "user_1",
    payload: { changeId: "chg_1", commit: "abc" },
    status: "pending",
    attempts: 0,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("webhook storage", () => {
  it("creates webhooks with a generated signing secret", async () => {
    const { db } = makeWebhooksD1();
    const result = await createWebhook(db, mockLogger, {
      project: "p",
      projectId: "proj_p",
      url: "https://example.com/hook",
      createdBy: "user_1",
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.secret).toMatch(/^stm_whsec_[0-9a-f]{32}$/);
    expect(result.data.events).toBe("*");
    expect(result.data.active).toBe(true);
  });

  it("scopes delivery lookup by project_id — no cross-tenant leak on a name collision", async () => {
    const { db } = makeWebhooksD1();
    // Two projects both named "api" in different namespaces, with distinct ids.
    await createWebhook(db, mockLogger, {
      project: "api",
      projectId: "proj_alice",
      url: "https://alice.example.com/hook",
      createdBy: "alice",
    });
    await createWebhook(db, mockLogger, {
      project: "api",
      projectId: "proj_bob",
      url: "https://bob.example.com/hook",
      createdBy: "bob",
    });

    // Delivery for alice's project must only find alice's webhook.
    const forAlice = await listWebhooks(db, mockLogger, "proj_alice", { activeOnly: true });
    expect(forAlice.success).toBe(true);
    if (!forAlice.success) return;
    expect(forAlice.data).toHaveLength(1);
    expect(forAlice.data[0]?.url).toBe("https://alice.example.com/hook");
  });

  it("webhookBelongsToProject scopes management by id, not the free-form name", () => {
    const base: Webhook = {
      id: "wh_1",
      project: "api",
      projectId: "proj_alice",
      url: "https://alice.example.com/hook",
      secret: "stm_whsec_x",
      events: "*",
      active: true,
      createdBy: "alice",
      createdAt: new Date().toISOString(),
    };

    // Same id → owned.
    expect(webhookBelongsToProject(base, { id: "proj_alice" })).toBe(true);
    // A different project that merely shares the name must NOT own it (the leak).
    expect(webhookBelongsToProject(base, { id: "proj_bob" })).toBe(false);
    // #235 step 3: a legacy row with no project_id belongs to NO project — it is
    // no longer name-matched into whichever tenant happens to share the name.
    const legacy: Webhook = { ...base, projectId: undefined };
    expect(webhookBelongsToProject(legacy, { id: "proj_alice" })).toBe(false);
    expect(webhookBelongsToProject(legacy, { id: "proj_bob" })).toBe(false);
  });

  it("#235: a legacy row with a NULL project_id is neither listed nor delivered to", async () => {
    const { db, webhooks } = makeWebhooksD1();
    // A row as the pre-migration-025 schema left it: named, but unstamped.
    webhooks.push({
      id: "wh_legacy",
      project: "api",
      project_id: null,
      url: "https://legacy.example.com/hook",
      secret: "stm_whsec_legacy",
      events: "*",
      active: 1,
      created_by: "alice",
      created_at: new Date().toISOString(),
    });

    const listed = await listWebhooks(db, mockLogger, "proj_api");
    expect(listed.success).toBe(true);
    if (!listed.success) return;
    expect(listed.data).toHaveLength(0);
  });

  it("lists, toggles, and deletes webhooks", async () => {
    const { db, deliveries } = makeWebhooksD1();
    const created = await createWebhook(db, mockLogger, {
      project: "p",
      projectId: "proj_p",
      url: "https://example.com/hook",
      createdBy: "user_1",
    });
    expect(created.success).toBe(true);
    if (!created.success) return;
    const id = created.data.id;

    await setWebhookActive(db, mockLogger, id, false);
    const activeOnly = await listWebhooks(db, mockLogger, "proj_p", { activeOnly: true });
    expect(activeOnly.success).toBe(true);
    if (!activeOnly.success) return;
    expect(activeOnly.data).toHaveLength(0);

    const all = await listWebhooks(db, mockLogger, "proj_p");
    expect(all.success).toBe(true);
    if (!all.success) return;
    expect(all.data).toHaveLength(1);
    expect(all.data[0]?.active).toBe(false);

    deliveries.push({
      id: "whd_1",
      webhook_id: id,
      event_id: "evt_1",
      event_type: "change.merged",
      status: "success",
      status_code: 200,
      error: null,
      duration_ms: 12,
      created_at: new Date().toISOString(),
    });
    await deleteWebhook(db, mockLogger, id);
    const afterDelete = await listWebhooks(db, mockLogger, "proj_p");
    expect(afterDelete.success).toBe(true);
    if (!afterDelete.success) return;
    expect(afterDelete.data).toHaveLength(0);
    expect(deliveries).toHaveLength(0);
  });

  it("matches events by exact type or wildcard", () => {
    const base = {
      id: "wh_1",
      project: "p",
      url: "https://example.com",
      secret: "s",
      active: true,
      createdBy: "u",
      createdAt: "",
    };
    expect(webhookMatchesEvent({ ...base, events: "*" }, "change.merged")).toBe(true);
    expect(
      webhookMatchesEvent({ ...base, events: "change.merged, change.rejected" }, "change.merged"),
    ).toBe(true);
    expect(webhookMatchesEvent({ ...base, events: "change.rejected" }, "change.merged")).toBe(
      false,
    );
  });
});

describe("signPayload", () => {
  it("produces a stable HMAC-SHA256 hex signature", async () => {
    const signature = await signPayload("secret", '{"a":1}');
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(await signPayload("secret", '{"a":1}')).toBe(signature);
    expect(await signPayload("other", '{"a":1}')).not.toBe(signature);
  });
});

describe("deliverEventToWebhooks", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function setup(events = "*") {
    const { db, deliveries } = makeWebhooksD1();
    const created = await createWebhook(db, mockLogger, {
      project: "my-project",
      projectId: "proj_my_project",
      url: "https://example.com/hook",
      events,
      createdBy: "user_1",
    });
    if (!created.success) throw new Error("setup failed");
    return { db, deliveries, webhook: created.data, env: { DB: db } as unknown as Env };
  }

  it("delivers a signed payload and records success", async () => {
    const { env, deliveries, webhook } = await setup();
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));

    const event = makeEvent();
    await deliverEventToWebhooks(env, event, mockLogger);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://example.com/hook");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Stratum-Event"]).toBe("change.merged");
    expect(headers["X-Stratum-Signature"]).toBe(
      await signPayload(webhook.secret, init.body as string),
    );
    const body = JSON.parse(init.body as string);
    expect(body.type).toBe("change.merged");
    expect(body.payload).toEqual({ changeId: "chg_1", commit: "abc" });

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.status).toBe("success");
    expect(deliveries[0]?.status_code).toBe(200);
  });

  it("signs with the regenerated secret, never the old one, after a rotation", async () => {
    const { env, webhook, db } = await setup();
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));
    const oldSecret = webhook.secret;

    const rotated = await regenerateWebhookSecret(db, mockLogger, webhook.id);
    expect(rotated.success).toBe(true);
    if (!rotated.success) return;
    const newSecret = rotated.data;
    // Same generator as creation, and genuinely a new value.
    expect(newSecret).toMatch(/^stm_whsec_[0-9a-f]{32}$/);
    expect(newSecret).not.toBe(oldSecret);

    await deliverEventToWebhooks(env, makeEvent(), mockLogger);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const signature = (init.headers as Record<string, string>)["X-Stratum-Signature"];
    expect(signature).toBe(await signPayload(newSecret, init.body as string));
    expect(signature).not.toBe(await signPayload(oldSecret, init.body as string));
  });

  it("reports NOT_FOUND, not a fresh secret, when the webhook is already gone", async () => {
    // Deleted between the route's lookup and the UPDATE: revealing a "new"
    // secret for a webhook that no longer exists would be a lie.
    const { db } = makeWebhooksD1();

    const rotated = await regenerateWebhookSecret(db, mockLogger, "wh_missing");

    expect(rotated.success).toBe(false);
    if (rotated.success) return;
    expect(rotated.error.code).toBe("NOT_FOUND");
  });

  it("records failure on non-2xx responses and network errors without throwing", async () => {
    const { env, deliveries } = await setup();
    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 500 }));
    await deliverEventToWebhooks(env, makeEvent({ id: "evt_a" }), mockLogger);

    fetchMock.mockRejectedValueOnce(new Error("connection refused"));
    await expect(
      deliverEventToWebhooks(env, makeEvent({ id: "evt_b" }), mockLogger),
    ).resolves.toBeUndefined();

    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]?.status).toBe("failed");
    expect(deliveries[0]?.status_code).toBe(500);
    expect(deliveries[1]?.status).toBe("failed");
    expect(deliveries[1]?.error).toContain("connection refused");
  });

  it("#235: skips delivery entirely for an event carrying no project_id", async () => {
    const { env, deliveries } = await setup();
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));

    // A legacy outbox row: named, but never stamped with the canonical id.
    // Resolving it by name would deliver to whichever same-named project
    // matched, across namespaces — so nothing is delivered at all.
    await deliverEventToWebhooks(env, makeEvent({ projectId: undefined }), mockLogger);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(deliveries).toHaveLength(0);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Skipping webhook delivery for an event with no project_id",
      expect.objectContaining({ eventId: "evt_1", project: "my-project" }),
    );
  });

  it("#235: does not deliver to a same-named project in another namespace", async () => {
    const { db, deliveries } = makeWebhooksD1();
    await createWebhook(db, mockLogger, {
      project: "my-project",
      projectId: "proj_other_tenant",
      url: "https://other.example.com/hook",
      createdBy: "bob",
    });
    const env = { DB: db } as unknown as Env;
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));

    // The event names the same project string but a different canonical id.
    await deliverEventToWebhooks(env, makeEvent(), mockLogger);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(deliveries).toHaveLength(0);
  });

  it("skips webhooks whose event filter does not match", async () => {
    const { env } = await setup("change.rejected");
    await deliverEventToWebhooks(env, makeEvent(), mockLogger);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("SEC-6: sends redirect:manual and records a 3xx as a failed delivery", async () => {
    const { env, deliveries } = await setup();
    fetchMock.mockResolvedValue(new Response(null, { status: 302 }));

    await deliverEventToWebhooks(env, makeEvent(), mockLogger);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.redirect).toBe("manual");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.status).toBe("failed");
    expect(deliveries[0]?.status_code).toBe(302);
  });

  it("skips inactive webhooks", async () => {
    const { env, db, webhook } = await setup();
    await setWebhookActive(db, mockLogger, webhook.id, false);
    await deliverEventToWebhooks(env, makeEvent(), mockLogger);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("isolates failures so one bad receiver does not block others", async () => {
    const { db, deliveries } = makeWebhooksD1();
    await createWebhook(db, mockLogger, {
      project: "my-project",
      projectId: "proj_my_project",
      url: "https://bad.example.com/hook",
      createdBy: "u",
    });
    await createWebhook(db, mockLogger, {
      project: "my-project",
      projectId: "proj_my_project",
      url: "https://good.example.com/hook",
      createdBy: "u",
    });
    const env = { DB: db } as unknown as Env;

    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith("https://bad")) throw new Error("boom");
      return new Response("ok", { status: 200 });
    });

    await deliverEventToWebhooks(env, makeEvent(), mockLogger);

    expect(deliveries).toHaveLength(2);
    const statuses = deliveries.map((d) => d.status).sort();
    expect(statuses).toEqual(["failed", "success"]);
  });

  it("records deliveries via listDeliveries", async () => {
    const { env, db, webhook } = await setup();
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));
    await deliverEventToWebhooks(env, makeEvent(), mockLogger);

    const result = await listDeliveries(db, mockLogger, webhook.id);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toHaveLength(1);
    expect(result.data[0]?.eventType).toBe("change.merged");
  });
});

describe("validateProjectWebhookUrl (SI-390)", () => {
  it("takes a public https URL", () => {
    expect(validateProjectWebhookUrl("https://hooks.example.com/x")).toEqual({
      success: true,
      data: "https://hooks.example.com/x",
    });
  });

  it("refuses a public http URL that validateWebhookUrl alone would take", () => {
    const result = validateProjectWebhookUrl("http://hooks.example.com/x");
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error[0]?.message).toBe("Must use https");
    expect(validateWebhookUrl("http://hooks.example.com/x").success).toBe(true);
  });

  it("keeps every other refusal of validateWebhookUrl", () => {
    expect(validateProjectWebhookUrl("https://127.0.0.1/hook").success).toBe(false);
    expect(validateProjectWebhookUrl("ftp://hooks.example.com/x").success).toBe(false);
    expect(validateProjectWebhookUrl(42).success).toBe(false);
  });
});

describe("validateWebhookUrl", () => {
  it("accepts public http(s) URLs", () => {
    expect(validateWebhookUrl("https://example.com/hook").success).toBe(true);
    expect(validateWebhookUrl("http://ci.example.io/path?x=1").success).toBe(true);
  });

  it("rejects non-http schemes and malformed URLs", () => {
    expect(validateWebhookUrl("ftp://example.com").success).toBe(false);
    expect(validateWebhookUrl("javascript:alert(1)").success).toBe(false);
    expect(validateWebhookUrl("not a url").success).toBe(false);
    expect(validateWebhookUrl(42).success).toBe(false);
  });

  it("rejects private and loopback hosts", () => {
    expect(validateWebhookUrl("http://localhost/hook").success).toBe(false);
    expect(validateWebhookUrl("http://127.0.0.1/hook").success).toBe(false);
    expect(validateWebhookUrl("http://10.1.2.3/hook").success).toBe(false);
    expect(validateWebhookUrl("http://192.168.1.1/hook").success).toBe(false);
    expect(validateWebhookUrl("http://172.16.0.1/hook").success).toBe(false);
    expect(validateWebhookUrl("http://169.254.169.254/latest/meta-data").success).toBe(false);
    expect(validateWebhookUrl("http://[::1]/hook").success).toBe(false);
    expect(validateWebhookUrl("http://[fd00::1]/hook").success).toBe(false);
    // Webhook delivery and the BYOK provider allowlist share one filter, so the
    // non-global v6 ranges must be refused on this side too — asserted here
    // rather than assumed, because these two callers have drifted apart before.
    expect(validateWebhookUrl("http://[100::1]/hook").success).toBe(false);
    expect(validateWebhookUrl("http://[2001:2::1]/hook").success).toBe(false);
    expect(validateWebhookUrl("http://[2002:7f00:1::1]/hook").success).toBe(false);
    expect(validateWebhookUrl("http://[64:ff9b::7f00:1]/hook").success).toBe(false);
    expect(validateWebhookUrl("http://internal-service/hook").success).toBe(false);
    expect(validateWebhookUrl("http://api.corp.internal/hook").success).toBe(false);
  });

  it("does not reject public hosts that resemble IPv6 prefixes", () => {
    expect(validateWebhookUrl("https://fcc.gov/hook").success).toBe(true);
    expect(validateWebhookUrl("https://fe80.example.com/hook").success).toBe(true);
  });

  it("SSRF: rejects obfuscated IP encodings of loopback/private", () => {
    // Integer, hex, octal, dotted-hex/octal, all resolve to 127.0.0.1 / private.
    expect(validateWebhookUrl("http://2130706433/hook").success).toBe(false);
    expect(validateWebhookUrl("http://0x7f000001/hook").success).toBe(false);
    expect(validateWebhookUrl("http://0x7f.0.0.1/hook").success).toBe(false);
    expect(validateWebhookUrl("http://0177.0.0.1/hook").success).toBe(false);
    expect(validateWebhookUrl("http://127.1/hook").success).toBe(false);
    // IPv6 unspecified and expanded loopback.
    expect(validateWebhookUrl("http://[::]/hook").success).toBe(false);
    expect(validateWebhookUrl("http://[0:0:0:0:0:0:0:1]/hook").success).toBe(false);
    // IPv4-mapped loopback.
    expect(validateWebhookUrl("http://[::ffff:127.0.0.1]/hook").success).toBe(false);
  });

  it("SSRF: still accepts legitimate public IPv4 and hex-word domains", () => {
    expect(validateWebhookUrl("https://8.8.8.8/hook").success).toBe(true);
    expect(validateWebhookUrl("https://beef.cafe/hook").success).toBe(true);
    // Contains "0x" but is a DNS name, not a hex IP literal.
    expect(validateWebhookUrl("https://0xdeadbeef.example.com/hook").success).toBe(true);
    expect(validateWebhookUrl("https://api-0xff.example.net/hook").success).toBe(true);
  });
});

// SI-384: retries with backoff, and pausing a webhook that keeps failing. These
// run against a real SQLite D1 with every migration, an in-memory KV and a
// queue that keeps what it was sent, so the retry is driven the way the
// events consumer drives it: one queued message at a time.
describe("webhook retries and pausing (SI-384)", () => {
  const fetchMock = vi.fn();
  const APP_URL = "https://stratum.example.com";

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  interface Queued {
    body: WebhookRetryMessage;
    delaySeconds: number | undefined;
  }

  async function retrySetup(opts: { optedIn?: boolean; queue?: boolean } = {}) {
    const { db, raw } = makeSqliteD1();
    const kv = makeFakeKV();
    const queued: Queued[] = [];
    const queue = {
      send: vi.fn(async (body: WebhookRetryMessage, sendOpts?: { delaySeconds?: number }) => {
        queued.push({ body, delaySeconds: sendOpts?.delaySeconds });
      }),
    };
    const mail = { send: vi.fn(async (_message: unknown) => ({ messageId: "m_1" })) };

    const created = await createUser(db, "creator@example.com", mockLogger, "creator");
    if (!created.success) throw new Error("user setup failed");
    const creator = created.data.user;
    const project: ProjectEntry = {
      id: "proj_my_project",
      name: "my-project",
      slug: "my-project",
      namespace: "@creator",
      ownerId: creator.id,
      ownerType: "user",
      remote: "https://acct.artifacts.cloudflare.net/git/@creator/my-project.git",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await setProject(kv, project, mockLogger);
    const env = {
      DB: db,
      STATE: kv,
      ...(opts.queue === false ? {} : { EVENTS_QUEUE: queue }),
      EMAIL: mail,
      EMAIL_FROM_ADDRESS: "noreply@stratum.example.com",
      APP_URL,
    } as unknown as Env;
    if (opts.optedIn) {
      await setChangeNotificationPrefs(
        env,
        creator.id,
        { reviewBlocking: true, merged: false },
        mockLogger,
      );
    }

    const hook = await createWebhook(db, mockLogger, {
      project: "my-project",
      projectId: project.id,
      url: "https://receiver.example.com/hooks/abc123-path-credential",
      createdBy: creator.id,
    });
    if (!hook.success) throw new Error("webhook setup failed");

    const inserted = await insertEvent(db, mockLogger, {
      type: "change.merged",
      project: "my-project",
      projectId: project.id,
      actorType: "user",
      actorId: creator.id,
      payload: { changeId: "chg_1", commit: "abc" },
    });
    if (!inserted.success) throw new Error("event setup failed");

    /** Run the oldest queued retry, as the events consumer would. */
    const runNextRetry = async () => {
      const next = queued.shift();
      if (!next) throw new Error("nothing queued");
      expect(isWebhookRetryMessage(next.body)).toBe(true);
      return handleWebhookRetry(env, next.body, mockLogger);
    };
    const rows = async () => {
      const listed = await listDeliveries(db, mockLogger, hook.data.id, 100);
      if (!listed.success) throw listed.error;
      // Oldest first, by attempt within one event.
      return [...listed.data].sort((a, b) => a.attempt - b.attempt);
    };
    const auditRows = (action: string) =>
      raw.prepare("SELECT * FROM audit_log WHERE action = ?").all(action) as Array<{
        actor_type: string;
        subject: string;
        detail: string;
        project_id: string | null;
      }>;
    const isActive = async () => {
      const found = await getWebhook(db, mockLogger, hook.data.id);
      if (!found.success) throw found.error;
      return found.data.active;
    };

    return {
      db,
      raw,
      kv,
      env,
      queue,
      queued,
      mail,
      creator,
      project,
      webhook: hook.data,
      event: inserted.data,
      runNextRetry,
      rows,
      auditRows,
      isActive,
    };
  }

  const headersOf = (call: number) =>
    ((fetchMock.mock.calls[call] as [string, RequestInit])[1].headers ?? {}) as Record<
      string,
      string
    >;

  /** Fail `count` separate events finally: a 404 is never retried. */
  async function failEvents(env: Env, count: number, from = 0) {
    fetchMock.mockResolvedValue(new Response("gone", { status: 404 }));
    for (let i = from; i < from + count; i++) {
      await deliverEventToWebhooks(env, makeEvent({ id: `evt_fail_${i}` }), mockLogger);
    }
  }

  it("retries a 503 and delivers on the second attempt, with the same delivery id and two log rows", async () => {
    const s = await retrySetup();
    fetchMock
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(s.env, s.event, mockLogger);

    // One retry, for this webhook only, a minute out, carrying ids only.
    expect(s.queued).toHaveLength(1);
    expect(s.queued[0]?.delaySeconds).toBe(WEBHOOK_RETRY_DELAYS_SECONDS[0]);
    expect(s.queued[0]?.body).toEqual({
      kind: "webhook.retry",
      webhookId: s.webhook.id,
      eventId: s.event.id,
      attempt: 2,
    });

    expect(await s.runNextRetry()).toBe("done");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(headersOf(0)["X-Stratum-Delivery-Event"]).toBe(s.event.id);
    expect(headersOf(1)["X-Stratum-Delivery-Event"]).toBe(s.event.id);
    expect(headersOf(0)["X-Stratum-Delivery-Attempt"]).toBe("1");
    expect(headersOf(1)["X-Stratum-Delivery-Attempt"]).toBe("2");
    // The same body, signed with the webhook's secret, on both attempts.
    const [, second] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(headersOf(1)["X-Stratum-Signature"]).toBe(
      await signPayload(s.webhook.secret, second.body as string),
    );

    const log = await s.rows();
    expect(log.map((row) => [row.attempt, row.status, row.statusCode])).toEqual([
      [1, "failed", 503],
      [2, "success", 200],
    ]);
    expect(log[0]?.error).toBe("Receiver responded 503");
    expect(log[1]?.error).toBeUndefined();
    expect(s.queued).toHaveLength(0);
    expect(await readWebhookHealth(s.kv, s.webhook.id)).toBeNull();
  });

  it("does not retry a 404", async () => {
    const s = await retrySetup();
    fetchMock.mockResolvedValue(new Response("nope", { status: 404 }));

    await deliverEventToWebhooks(s.env, s.event, mockLogger);

    expect(s.queue.send).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const log = await s.rows();
    expect(log).toHaveLength(1);
    expect(log[0]?.status).toBe("failed");
    // The event failed for good, so it counts toward a pause.
    expect((await readWebhookHealth(s.kv, s.webhook.id))?.failedEvents).toBe(1);
  });

  it("retries 408 and 429 but no other 4xx or a redirect", () => {
    expect(isRetriableStatus(408)).toBe(true);
    expect(isRetriableStatus(429)).toBe(true);
    expect(isRetriableStatus(500)).toBe(true);
    expect(isRetriableStatus(599)).toBe(true);
    for (const status of [301, 302, 400, 401, 403, 404, 410, 422]) {
      expect(isRetriableStatus(status)).toBe(false);
    }
  });

  it("retries a timeout", async () => {
    const s = await retrySetup();
    fetchMock
      .mockRejectedValueOnce(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      )
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(s.env, s.event, mockLogger);

    expect(s.queued).toHaveLength(1);
    expect(s.queued[0]?.body.attempt).toBe(2);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);

    await s.runNextRetry();
    const log = await s.rows();
    expect(log.map((row) => row.status)).toEqual(["failed", "success"]);
    expect(log[0]?.error).toContain("timeout");
  });

  it("stops after five attempts, backing off 1 minute, 5 minutes, 30 minutes and 2 hours", async () => {
    const s = await retrySetup();
    fetchMock.mockResolvedValue(new Response("down", { status: 500 }));

    await deliverEventToWebhooks(s.env, s.event, mockLogger);
    const delays: Array<number | undefined> = [];
    while (s.queued.length > 0) {
      delays.push(s.queued[0]?.delaySeconds);
      await s.runNextRetry();
    }

    expect(delays).toEqual([60, 300, 1800, 7200]);
    expect(fetchMock).toHaveBeenCalledTimes(WEBHOOK_MAX_ATTEMPTS);
    expect(s.queue.send).toHaveBeenCalledTimes(WEBHOOK_MAX_ATTEMPTS - 1);
    const log = await s.rows();
    expect(log.map((row) => row.attempt)).toEqual([1, 2, 3, 4, 5]);
    expect(log.every((row) => row.status === "failed")).toBe(true);
    // Five attempts are one failed event, not five.
    expect((await readWebhookHealth(s.kv, s.webhook.id))?.failedEvents).toBe(1);
  });

  it("does not call a webhook deleted between attempts", async () => {
    const s = await retrySetup();
    fetchMock.mockResolvedValue(new Response("down", { status: 502 }));
    await deliverEventToWebhooks(s.env, s.event, mockLogger);
    expect(s.queued).toHaveLength(1);

    await deleteWebhook(s.db, mockLogger, s.webhook.id);
    expect(await s.runNextRetry()).toBe("done");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(s.queued).toHaveLength(0);
  });

  it("does not call a webhook deactivated between attempts", async () => {
    const s = await retrySetup();
    fetchMock.mockResolvedValue(new Response("down", { status: 502 }));
    await deliverEventToWebhooks(s.env, s.event, mockLogger);

    await setWebhookActive(s.db, mockLogger, s.webhook.id, false);
    expect(await s.runNextRetry()).toBe("done");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await s.rows()).toHaveLength(1);
  });

  it("re-signs a retry with the webhook's current secret after a rotation", async () => {
    const s = await retrySetup();
    fetchMock
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    await deliverEventToWebhooks(s.env, s.event, mockLogger);

    const rotated = await regenerateWebhookSecret(s.db, mockLogger, s.webhook.id);
    if (!rotated.success) throw rotated.error;
    await s.runNextRetry();

    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(headersOf(1)["X-Stratum-Signature"]).toBe(
      await signPayload(rotated.data, init.body as string),
    );
    expect(headersOf(1)["X-Stratum-Signature"]).not.toBe(
      await signPayload(s.webhook.secret, init.body as string),
    );
  });

  it("checks the URL again at send time, and does not retry one the rules now refuse", async () => {
    const s = await retrySetup();
    fetchMock.mockResolvedValue(new Response("down", { status: 503 }));
    await deliverEventToWebhooks(s.env, s.event, mockLogger);

    s.raw
      .prepare("UPDATE webhooks SET url = ? WHERE id = ?")
      .run("http://169.254.169.254/latest/meta-data", s.webhook.id);
    await s.runNextRetry();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(s.queued).toHaveLength(0);
    const log = await s.rows();
    expect(log[1]?.attempt).toBe(2);
    expect(log[1]?.error).toContain("no longer accepted");
  });

  it("does not deliver to a webhook saved with a public http URL, and says why (SI-390)", async () => {
    const s = await retrySetup();
    s.raw
      .prepare("UPDATE webhooks SET url = ? WHERE id = ?")
      .run("http://hooks.example.com/legacy", s.webhook.id);

    await deliverEventToWebhooks(s.env, s.event, mockLogger);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(s.queued).toHaveLength(0);
    const log = await s.rows();
    expect(log[0]?.status).toBe("failed");
    expect(log[0]?.error).toBe(
      "The webhook URL is no longer accepted (it must be a public https address).",
    );
  });

  it("drops a retry that names another project's webhook", async () => {
    const s = await retrySetup();
    const other = await createWebhook(s.db, mockLogger, {
      project: "my-project",
      projectId: "proj_other_tenant",
      url: "https://other.example.com/hook",
      createdBy: "bob",
    });
    if (!other.success) throw other.error;

    const outcome = await handleWebhookRetry(
      s.env,
      { kind: "webhook.retry", webhookId: other.data.id, eventId: s.event.id, attempt: 2 },
      mockLogger,
    );

    expect(outcome).toBe("done");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("drops a retry whose attempt is out of range, and ignores a malformed message", async () => {
    const s = await retrySetup();
    const outcome = await handleWebhookRetry(
      s.env,
      { kind: "webhook.retry", webhookId: s.webhook.id, eventId: s.event.id, attempt: 6 },
      mockLogger,
    );
    expect(outcome).toBe("done");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(isWebhookRetryMessage({ eventId: s.event.id })).toBe(false);
    expect(isWebhookRetryMessage({ kind: "webhook.retry", webhookId: "wh", eventId: "e" })).toBe(
      false,
    );
  });

  it("counts the failure without a retry when no queue is bound", async () => {
    const s = await retrySetup({ queue: false });
    fetchMock.mockResolvedValue(new Response("down", { status: 503 }));

    await deliverEventToWebhooks(s.env, s.event, mockLogger);

    expect((await readWebhookHealth(s.kv, s.webhook.id))?.failedEvents).toBe(1);
  });

  it("pauses a webhook after 20 consecutive failed events, with one audit entry", async () => {
    const s = await retrySetup();

    await failEvents(s.env, WEBHOOK_PAUSE_AFTER_FAILED_EVENTS - 1);
    expect(await s.isActive()).toBe(true);
    expect(s.auditRows("webhook.paused")).toHaveLength(0);

    await failEvents(s.env, 1, WEBHOOK_PAUSE_AFTER_FAILED_EVENTS - 1);
    expect(await s.isActive()).toBe(false);
    const audit = s.auditRows("webhook.paused");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor_type).toBe("system");
    expect(audit[0]?.subject).toBe(s.webhook.id);
    expect(audit[0]?.project_id).toBe(s.project.id);
    expect(JSON.parse(audit[0]?.detail ?? "{}")).toMatchObject({
      failedEvents: WEBHOOK_PAUSE_AFTER_FAILED_EVENTS,
      lastStatusCode: 404,
    });
    expect((await readWebhookHealth(s.kv, s.webhook.id))?.pausedAt).toBeDefined();

    // Paused: the next event is not sent, and no second entry is written.
    fetchMock.mockClear();
    await failEvents(s.env, 1, 100);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(s.auditRows("webhook.paused")).toHaveLength(1);
    // Not opted in to change emails: nothing is mailed, the page shows it.
    expect(s.mail.send).not.toHaveBeenCalled();
  });

  it("emails the creator once when they have change emails on, naming only the host", async () => {
    const s = await retrySetup({ optedIn: true });

    await failEvents(s.env, WEBHOOK_PAUSE_AFTER_FAILED_EVENTS + 3);

    expect(s.mail.send).toHaveBeenCalledTimes(1);
    const sent = s.mail.send.mock.calls[0]?.[0] as unknown as {
      to: string;
      subject: string;
      text: string;
      html: string;
    };
    expect(sent.to).toBe(s.creator.email);
    expect(sent.subject).toContain("Webhook paused");
    expect(sent.text).toContain("receiver.example.com");
    expect(sent.text).toContain(`${APP_URL}/@creator/my-project/webhooks`);
    // The URL's path can carry a credential, so it never goes in the email.
    expect(sent.text).not.toContain("abc123-path-credential");
    expect(sent.html).not.toContain("abc123-path-credential");
  });

  it("resets the count when a delivery gets through in between", async () => {
    const s = await retrySetup();

    await failEvents(s.env, WEBHOOK_PAUSE_AFTER_FAILED_EVENTS - 1);
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));
    await deliverEventToWebhooks(s.env, makeEvent({ id: "evt_ok" }), mockLogger);
    expect(await readWebhookHealth(s.kv, s.webhook.id)).toBeNull();

    await failEvents(s.env, WEBHOOK_PAUSE_AFTER_FAILED_EVENTS - 1, 1000);
    expect(await s.isActive()).toBe(true);
    expect((await readWebhookHealth(s.kv, s.webhook.id))?.failedEvents).toBe(
      WEBHOOK_PAUSE_AFTER_FAILED_EVENTS - 1,
    );
    expect(s.auditRows("webhook.paused")).toHaveLength(0);
  });

  it("does not count a retry that later succeeds as a failed event", async () => {
    const s = await retrySetup();
    await failEvents(s.env, 5);
    fetchMock
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(s.env, s.event, mockLogger);
    expect((await readWebhookHealth(s.kv, s.webhook.id))?.failedEvents).toBe(5);
    await s.runNextRetry();

    expect(await readWebhookHealth(s.kv, s.webhook.id)).toBeNull();
  });

  it("resuming makes a paused webhook active again and starts the count over", async () => {
    const s = await retrySetup();
    await failEvents(s.env, WEBHOOK_PAUSE_AFTER_FAILED_EVENTS);
    expect(await s.isActive()).toBe(false);

    const app = new Hono<{ Bindings: Env }>();
    app.use("*", async (c, next) => {
      c.set("userId", s.creator.id);
      await next();
    });
    app.route("/", webhooksRouter);
    const res = await app.fetch(
      new Request(`http://localhost/@creator/my-project/webhooks/${s.webhook.id}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      }),
      s.env,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: s.webhook.id, active: true });
    expect(await s.isActive()).toBe(true);
    expect(await readWebhookHealth(s.kv, s.webhook.id)).toBeNull();
    const resumed = s.auditRows("webhook.resumed");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.actor_type).toBe("user");

    // Delivering again, from a count of zero.
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));
    await deliverEventToWebhooks(s.env, makeEvent({ id: "evt_after" }), mockLogger);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("delivery log attempt numbers (SI-384)", () => {
  it("stores the attempt in the error text and reads it back out", async () => {
    const { db, deliveries } = makeWebhooksD1();
    await recordDelivery(db, mockLogger, {
      webhookId: "wh_1",
      eventId: "evt_1",
      eventType: "change.merged",
      status: "failed",
      attempt: 3,
      statusCode: 503,
      error: "Receiver responded 503",
    });
    await recordDelivery(db, mockLogger, {
      webhookId: "wh_1",
      eventId: "evt_1",
      eventType: "change.merged",
      status: "success",
      attempt: 4,
      statusCode: 200,
    });
    await recordDelivery(db, mockLogger, {
      webhookId: "wh_1",
      eventId: "evt_2",
      eventType: "change.merged",
      status: "success",
      attempt: 1,
      statusCode: 200,
    });
    // A row from before retries existed: no prefix at all.
    deliveries.push({
      id: "whd_legacy",
      webhook_id: "wh_1",
      event_id: "evt_0",
      event_type: "change.merged",
      status: "failed",
      status_code: null,
      error: "connection refused",
      duration_ms: null,
      created_at: "2020-01-01T00:00:00.000Z",
    });

    expect(deliveries.map((row) => row.error)).toEqual([
      "[attempt 3] Receiver responded 503",
      "[attempt 4]",
      null,
      "connection refused",
    ]);
    const listed = await listDeliveries(db, mockLogger, "wh_1");
    if (!listed.success) throw listed.error;
    const byId = new Map(listed.data.map((row) => [row.eventId + row.status, row]));
    expect(byId.get("evt_1failed")).toMatchObject({
      attempt: 3,
      error: "Receiver responded 503",
    });
    expect(byId.get("evt_1success")?.attempt).toBe(4);
    expect(byId.get("evt_1success")?.error).toBeUndefined();
    expect(byId.get("evt_2success")?.attempt).toBe(1);
    expect(byId.get("evt_0failed")).toMatchObject({ attempt: 1, error: "connection refused" });
  });
});

describe("webhook health record (SI-384)", () => {
  it("a delivery clears a failure streak but never a pause", async () => {
    const { markWebhookPaused, recordDeliveredEvent, recordFailedEvent } = await import(
      "../src/storage/webhook-health"
    );
    const kv = makeFakeKV() as unknown as KVNamespace;
    expect(await recordFailedEvent(kv, "wh_1")).toBe(1);
    await recordDeliveredEvent(kv, "wh_1");
    expect(await readWebhookHealth(kv, "wh_1")).toBeNull();

    await markWebhookPaused(kv, "wh_1", 20, "2026-12-22T00:00:00.000Z");
    await recordDeliveredEvent(kv, "wh_1");
    expect(await readWebhookHealth(kv, "wh_1")).toEqual({
      failedEvents: 20,
      pausedAt: "2026-12-22T00:00:00.000Z",
    });
  });
});

describe("webhook health record when KV can't be read (SI-384)", () => {
  it("leaves the stored streak alone instead of starting a new one", async () => {
    const { recordDeliveredEvent, recordFailedEvent } = await import(
      "../src/storage/webhook-health"
    );
    const put = vi.fn(async () => {});
    const del = vi.fn(async () => {});
    const kv = {
      get: vi.fn(async () => {
        throw new Error("KV unavailable");
      }),
      put,
      delete: del,
    } as unknown as KVNamespace;
    expect(await recordFailedEvent(kv, "wh_1")).toBeNull();
    await recordDeliveredEvent(kv, "wh_1");
    expect(put).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(await readWebhookHealth(kv, "wh_1")).toBeNull();
  });
});
