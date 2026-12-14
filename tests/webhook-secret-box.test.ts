import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliverEventToWebhooks, signPayload } from "../src/queue/webhook-delivery";
import type { EventRecord } from "../src/storage/events";
import {
  createWebhook,
  regenerateWebhookSecret,
  sealStoredWebhookSecrets,
} from "../src/storage/webhooks";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import {
  isSealed,
  needsSealing,
  openWebhookSecret,
  sealWebhookSecret,
  sealedKeyId,
} from "../src/utils/webhook-secret-box";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

/** SI-189 — outbound webhook signing secrets sealed at rest with AES-GCM. */

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const KEY_A = "a".repeat(40);
const KEY_B = "b".repeat(40);

describe("webhook secret box", () => {
  it("stores plaintext when no key is set", async () => {
    expect(await sealWebhookSecret("stm_whsec_x", "wh_1", {})).toBe("stm_whsec_x");
    expect(await needsSealing("stm_whsec_x", {})).toBe(false);
  });

  it("round-trips a sealed secret, never storing the plaintext", async () => {
    const stored = await sealWebhookSecret("stm_whsec_x", "wh_1", { WEBHOOK_SECRET_KEY: KEY_A });
    expect(isSealed(stored)).toBe(true);
    expect(stored).not.toContain("stm_whsec_x");
    expect(await openWebhookSecret(stored, "wh_1", { WEBHOOK_SECRET_KEY: KEY_A })).toBe(
      "stm_whsec_x",
    );
  });

  it("uses a fresh IV each time", async () => {
    const env = { WEBHOOK_SECRET_KEY: KEY_A };
    const a = await sealWebhookSecret("same", "wh_1", env);
    const b = await sealWebhookSecret("same", "wh_1", env);
    expect(a).not.toBe(b);
  });

  it("binds the webhook id, so a ciphertext copied to another row doesn't open", async () => {
    const env = { WEBHOOK_SECRET_KEY: KEY_A };
    const stored = await sealWebhookSecret("stm_whsec_x", "wh_1", env);
    expect(await openWebhookSecret(stored, "wh_2", env)).toBeNull();
  });

  it("rejects a tampered or malformed value", async () => {
    const env = { WEBHOOK_SECRET_KEY: KEY_A };
    const stored = await sealWebhookSecret("stm_whsec_x", "wh_1", env);
    const last = stored.at(-2) === "A" ? "B" : "A";
    const tampered = `${stored.slice(0, -2)}${last}${stored.at(-1)}`;
    expect(await openWebhookSecret(tampered, "wh_1", env)).toBeNull();
    expect(await openWebhookSecret("enc:v1:", "wh_1", env)).toBeNull();
    expect(await openWebhookSecret("enc:v2:abcd:AAAA", "wh_1", env)).toBeNull();
    expect(await openWebhookSecret("enc:v1", "wh_1", env)).toBeNull();
    expect(await openWebhookSecret("enc:v1:deadbeef:!!!", "wh_1", env)).toBeNull();
    // Malformed payloads under the current key's own id resolve to null too,
    // so a delivery records a failure rather than throwing.
    const id = sealedKeyId(stored);
    expect(await openWebhookSecret(`enc:v1:${id}:!!!`, "wh_1", env)).toBeNull();
    expect(await openWebhookSecret(`enc:v1:${id}:`, "wh_1", env)).toBeNull();
    expect(await openWebhookSecret(`enc:v1:${id}:AAAA`, "wh_1", env)).toBeNull();
  });

  it("opens with the previous key during a rotation, and only names a key it has", async () => {
    const stored = await sealWebhookSecret("stm_whsec_x", "wh_1", { WEBHOOK_SECRET_KEY: KEY_A });
    const rotated = { WEBHOOK_SECRET_KEY: KEY_B, WEBHOOK_SECRET_KEY_PREVIOUS: KEY_A };
    expect(await openWebhookSecret(stored, "wh_1", rotated)).toBe("stm_whsec_x");
    expect(await needsSealing(stored, rotated)).toBe(true);
    expect(await openWebhookSecret(stored, "wh_1", { WEBHOOK_SECRET_KEY: KEY_B })).toBeNull();
    expect(await openWebhookSecret(stored, "wh_1", {})).toBeNull();
    const resealed = await sealWebhookSecret("stm_whsec_x", "wh_1", rotated);
    expect(sealedKeyId(resealed)).not.toBe(sealedKeyId(stored));
    expect(await needsSealing(resealed, rotated)).toBe(false);
  });

  it("refuses a key shorter than 32 characters", async () => {
    await expect(
      sealWebhookSecret("stm_whsec_x", "wh_1", { WEBHOOK_SECRET_KEY: "too-short" }),
    ).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" });
  });

  it("passes legacy plaintext rows through whether or not a key is set", async () => {
    expect(await openWebhookSecret("stm_whsec_old", "wh_1", {})).toBe("stm_whsec_old");
    expect(await openWebhookSecret("stm_whsec_old", "wh_1", { WEBHOOK_SECRET_KEY: KEY_A })).toBe(
      "stm_whsec_old",
    );
  });
});

async function createIn(db: D1Database, keys = {}) {
  const created = await createWebhook(
    db,
    logger,
    {
      project: "p",
      projectId: "proj_p",
      url: "https://example.com/hook",
      createdBy: "user_1",
    },
    keys,
  );
  if (!created.success) throw created.error;
  return created.data;
}

function storedSecret(raw: ReturnType<typeof makeSqliteD1>["raw"], id: string): string {
  const row = raw.prepare("SELECT secret FROM webhooks WHERE id = ?").get(id) as {
    secret: string;
  };
  return row.secret;
}

describe("webhook storage with a key", () => {
  it("stores a new secret sealed and hands back the plaintext once", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await createIn(db, { WEBHOOK_SECRET_KEY: KEY_A });
    expect(webhook.secret.startsWith("stm_whsec")).toBe(true);
    const stored = storedSecret(raw, webhook.id);
    expect(isSealed(stored)).toBe(true);
    expect(await openWebhookSecret(stored, webhook.id, { WEBHOOK_SECRET_KEY: KEY_A })).toBe(
      webhook.secret,
    );
  });

  it("seals a regenerated secret", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await createIn(db, { WEBHOOK_SECRET_KEY: KEY_A });
    const regenerated = await regenerateWebhookSecret(db, logger, webhook.id, {
      WEBHOOK_SECRET_KEY: KEY_A,
    });
    if (!regenerated.success) throw regenerated.error;
    const stored = storedSecret(raw, webhook.id);
    expect(isSealed(stored)).toBe(true);
    expect(await openWebhookSecret(stored, webhook.id, { WEBHOOK_SECRET_KEY: KEY_A })).toBe(
      regenerated.data,
    );
  });

  it("returns an error rather than storing plaintext when the key is too short", async () => {
    const { db, raw } = makeSqliteD1();
    const created = await createWebhook(
      db,
      logger,
      { project: "p", projectId: "proj_p", url: "https://example.com/hook", createdBy: "u" },
      { WEBHOOK_SECRET_KEY: "too-short" },
    );
    expect(created.success).toBe(false);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM webhooks").get()).toEqual({ n: 0 });
  });
});

describe("sealStoredWebhookSecrets", () => {
  it("does nothing without a key", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await createIn(db);
    const result = await sealStoredWebhookSecrets(db, logger, {});
    expect(result).toEqual({ success: true, data: { sealed: 0, unreadable: 0, remaining: 0 } });
    expect(storedSecret(raw, webhook.id)).toBe(webhook.secret);
  });

  it("seals legacy plaintext rows in place, and is idempotent", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await createIn(db);
    const keys = { WEBHOOK_SECRET_KEY: KEY_A };
    expect(await sealStoredWebhookSecrets(db, logger, keys)).toEqual({
      success: true,
      data: { sealed: 1, unreadable: 0, remaining: 0 },
    });
    const stored = storedSecret(raw, webhook.id);
    expect(isSealed(stored)).toBe(true);
    expect(await openWebhookSecret(stored, webhook.id, keys)).toBe(webhook.secret);
    expect(await sealStoredWebhookSecrets(db, logger, keys)).toEqual({
      success: true,
      data: { sealed: 0, unreadable: 0, remaining: 0 },
    });
  });

  it("re-seals rows under the new key during a rotation", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await createIn(db, { WEBHOOK_SECRET_KEY: KEY_A });
    const rotated = { WEBHOOK_SECRET_KEY: KEY_B, WEBHOOK_SECRET_KEY_PREVIOUS: KEY_A };
    expect(await sealStoredWebhookSecrets(db, logger, rotated)).toEqual({
      success: true,
      data: { sealed: 1, unreadable: 0, remaining: 0 },
    });
    expect(
      await openWebhookSecret(storedSecret(raw, webhook.id), webhook.id, {
        WEBHOOK_SECRET_KEY: KEY_B,
      }),
    ).toBe(webhook.secret);
  });

  it("reads in bounded pages: seals at most 200 a run and carries on the next", async () => {
    const { db, raw } = makeSqliteD1();
    const insert = raw.prepare(
      "INSERT INTO webhooks (id, project, project_id, url, secret, events, active, created_by, created_at) VALUES (?, 'p', 'proj_p', 'https://example.com/hook', ?, '*', 1, 'u', '2026-12-13')",
    );
    for (let i = 0; i < 450; i++) {
      insert.run(`wh_${String(i).padStart(4, "0")}`, `stm_whsec_${i}`);
    }
    const keys = { WEBHOOK_SECRET_KEY: KEY_A };
    const counts: number[] = [];
    for (let run = 0; run < 4; run++) {
      const result = await sealStoredWebhookSecrets(db, logger, keys);
      if (!result.success) throw result.error;
      counts.push(result.data.sealed);
    }
    expect(counts).toEqual([200, 200, 50, 0]);
    expect(await openWebhookSecret(storedSecret(raw, "wh_0449"), "wh_0449", keys)).toBe(
      "stm_whsec_449",
    );
  });

  it("leaves and counts a row sealed under a key it doesn't have", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await createIn(db, { WEBHOOK_SECRET_KEY: KEY_A });
    const before = storedSecret(raw, webhook.id);
    expect(await sealStoredWebhookSecrets(db, logger, { WEBHOOK_SECRET_KEY: KEY_B })).toEqual({
      success: true,
      data: { sealed: 0, unreadable: 1, remaining: 0 },
    });
    expect(storedSecret(raw, webhook.id)).toBe(before);
  });

  // SI-200: rows under a key that is gone used to be read and skipped one by
  // one, so 2,000 of them sorting first used up a run's ten pages and the
  // readable rows behind them were never reached.
  it("never stalls behind rows sealed under a key it no longer has", async () => {
    const { db, raw } = makeSqliteD1();
    const insert = raw.prepare(
      "INSERT INTO webhooks (id, project, project_id, url, secret, events, active, created_by, created_at) VALUES (?, 'p', 'proj_p', 'https://example.com/hook', ?, '*', 1, 'u', '2026-12-14')",
    );
    for (let i = 0; i < 2100; i++) {
      insert.run(`wh_a${String(i).padStart(4, "0")}`, `enc:v1:0123456789abcdef:${"A".repeat(40)}`);
    }
    insert.run("wh_z0001", "stm_whsec_late");
    const keys = { WEBHOOK_SECRET_KEY: KEY_A };
    expect(await sealStoredWebhookSecrets(db, logger, keys)).toEqual({
      success: true,
      data: { sealed: 1, unreadable: 2100, remaining: 0 },
    });
    expect(await openWebhookSecret(storedSecret(raw, "wh_z0001"), "wh_z0001", keys)).toBe(
      "stm_whsec_late",
    );
  });

  it("starts each run at a random point, so rows that fail to open can't block the same rows every day (SI-204)", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await createIn(db, { WEBHOOK_SECRET_KEY: KEY_A });
    const sealedUnderA = storedSecret(raw, webhook.id);
    const tampered = `${sealedUnderA.slice(0, sealedUnderA.lastIndexOf(":") + 1)}${"B".repeat(40)}`;
    const insert = raw.prepare(
      "INSERT INTO webhooks (id, project, project_id, url, secret, events, active, created_by, created_at) VALUES (?, 'p', 'proj_p', 'https://example.com/hook', ?, '*', 1, 'u', '2026-12-14')",
    );
    // More rows that name the previous key but can't open than a run has pages for.
    for (let i = 0; i < 2100; i++) insert.run(`wh_0${String(i).padStart(4, "0")}`, tampered);
    // A sealed value is bound to its row's id, so the readable row is a plaintext one.
    raw.prepare("DELETE FROM webhooks WHERE id = ?").run(webhook.id);
    insert.run("wh_f0001", "stm_whsec_late");
    const rotated = { WEBHOOK_SECRET_KEY: KEY_B, WEBHOOK_SECRET_KEY_PREVIOUS: KEY_A };

    // From the very start of the id space the run spends every page on them.
    expect(await sealStoredWebhookSecrets(db, logger, rotated, { startAfter: "wh_" })).toEqual({
      success: true,
      data: { sealed: 0, unreadable: 2000, remaining: 2101 },
    });
    // From a start past them, the readable row is sealed first, and the rest of
    // the run's pages go on the rows before the start point.
    expect(await sealStoredWebhookSecrets(db, logger, rotated, { startAfter: "wh_8" })).toEqual({
      success: true,
      data: { sealed: 1, unreadable: 1800, remaining: 2100 },
    });
    expect(await openWebhookSecret(storedSecret(raw, "wh_f0001"), "wh_f0001", rotated)).toBe(
      "stm_whsec_late",
    );
  });

  it("wraps around to the rows before its start point", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await createIn(db);
    const keys = { WEBHOOK_SECRET_KEY: KEY_A };
    expect(await sealStoredWebhookSecrets(db, logger, keys, { startAfter: "wh_~" })).toEqual({
      success: true,
      data: { sealed: 1, unreadable: 0, remaining: 0 },
    });
    expect(await openWebhookSecret(storedSecret(raw, webhook.id), webhook.id, keys)).toBe(
      webhook.secret,
    );
  });

  it("never reports a rotation finished while a previous-key row fails to open", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await createIn(db, { WEBHOOK_SECRET_KEY: KEY_A });
    const sealedUnderA = storedSecret(raw, webhook.id);
    // Same key id, broken ciphertext: names the previous key but can't open.
    raw
      .prepare("UPDATE webhooks SET secret = ? WHERE id = ?")
      .run(
        `${sealedUnderA.slice(0, sealedUnderA.lastIndexOf(":") + 1)}${"B".repeat(40)}`,
        webhook.id,
      );
    const rotated = { WEBHOOK_SECRET_KEY: KEY_B, WEBHOOK_SECRET_KEY_PREVIOUS: KEY_A };
    const info = vi.spyOn(logger, "info");
    expect(await sealStoredWebhookSecrets(db, logger, rotated)).toEqual({
      success: true,
      data: { sealed: 0, unreadable: 1, remaining: 1 },
    });
    expect(info.mock.calls.some(([msg]) => String(msg).includes("rotation complete"))).toBe(false);
    info.mockRestore();
  });

  it("reports what is left of a rotation and logs when it has finished", async () => {
    const { db, raw } = makeSqliteD1();
    const insert = raw.prepare(
      "INSERT INTO webhooks (id, project, project_id, url, secret, events, active, created_by, created_at) VALUES (?, 'p', 'proj_p', 'https://example.com/hook', ?, '*', 1, 'u', '2026-12-14')",
    );
    for (let i = 0; i < 250; i++) insert.run(`wh_${String(i).padStart(4, "0")}`, `stm_whsec_${i}`);
    const first = await sealStoredWebhookSecrets(db, logger, { WEBHOOK_SECRET_KEY: KEY_A });
    expect(first).toEqual({ success: true, data: { sealed: 200, unreadable: 0, remaining: 50 } });
    await sealStoredWebhookSecrets(db, logger, { WEBHOOK_SECRET_KEY: KEY_A });

    const rotated = { WEBHOOK_SECRET_KEY: KEY_B, WEBHOOK_SECRET_KEY_PREVIOUS: KEY_A };
    const info = vi.spyOn(logger, "info");
    const a = await sealStoredWebhookSecrets(db, logger, rotated);
    expect(a).toEqual({ success: true, data: { sealed: 200, unreadable: 0, remaining: 50 } });
    expect(info.mock.calls.some(([msg]) => String(msg).includes("rotation complete"))).toBe(false);
    const b = await sealStoredWebhookSecrets(db, logger, rotated);
    expect(b).toEqual({ success: true, data: { sealed: 50, unreadable: 0, remaining: 0 } });
    expect(info.mock.calls.some(([msg]) => String(msg).includes("rotation complete"))).toBe(true);
    info.mockRestore();
    expect(
      await openWebhookSecret(storedSecret(raw, "wh_0249"), "wh_0249", {
        WEBHOOK_SECRET_KEY: KEY_B,
      }),
    ).toBe("stm_whsec_249");
  });
});

describe("delivery with a sealed secret", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const event: EventRecord = {
    id: "evt_1",
    type: "change.merged",
    project: "p",
    projectId: "proj_p",
    actorType: "user",
    actorId: "user_1",
    payload: { changeId: "chg_1" },
    createdAt: "2026-12-13T00:00:00.000Z",
    status: "pending",
    attempts: 0,
  } as unknown as EventRecord;

  it("signs with the opened plaintext, not the stored ciphertext", async () => {
    const { db } = makeSqliteD1();
    const webhook = await createIn(db, { WEBHOOK_SECRET_KEY: KEY_A });
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));
    const env = { DB: db, WEBHOOK_SECRET_KEY: KEY_A } as unknown as Env;
    await deliverEventToWebhooks(env, event, logger);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Stratum-Signature"]).toBe(
      await signPayload(webhook.secret, init.body as string),
    );
  });

  it("sends nothing and records a failure when the secret can't be opened", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await createIn(db, { WEBHOOK_SECRET_KEY: KEY_A });
    const env = { DB: db, WEBHOOK_SECRET_KEY: KEY_B } as unknown as Env;
    await deliverEventToWebhooks(env, event, logger);
    expect(fetchMock).not.toHaveBeenCalled();
    const rows = raw
      .prepare("SELECT status, error FROM webhook_deliveries WHERE webhook_id = ?")
      .all(webhook.id) as Array<{ status: string; error: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("failed");
    expect(rows[0]?.error).toContain("could not be decrypted");
  });
});
