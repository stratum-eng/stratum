/**
 * Refusal and failure branches of the project webhook management routes
 * (src/routes/webhooks.ts), driven through the router the way
 * tests/webhooks-routes.test.ts does. That file covers cross-tenant scoping and
 * the happy paths; this one covers what the routes answer when the project,
 * the caller, the body or the storage layer says no (SI-305).
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authMiddleware } from "../src/middleware/auth";
import { webhooksRouter } from "../src/routes/webhooks";
import type { CredentialBinding, Env, ProjectEntry } from "../src/types";
import { AppError } from "../src/utils/errors";

vi.mock("../src/storage/webhooks", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/webhooks")>();
  return {
    ...actual,
    createWebhook: vi.fn(),
    listWebhooks: vi.fn(),
    getWebhook: vi.fn(),
    listDeliveries: vi.fn(),
    deleteWebhook: vi.fn(),
    setWebhookActive: vi.fn(),
    regenerateWebhookSecret: vi.fn(),
  };
});
vi.mock("../src/storage/state", () => ({ getProjectByPath: vi.fn() }));
vi.mock("../src/storage/audit", () => ({ recordAudit: vi.fn(async () => {}) }));
vi.mock("../src/storage/users", () => ({ getUserByToken: vi.fn(), getUser: vi.fn() }));

import { recordAudit } from "../src/storage/audit";
import { getProjectByPath } from "../src/storage/state";
import { getUser, getUserByToken } from "../src/storage/users";
import { webhookHealthKey } from "../src/storage/webhook-health";
import {
  createWebhook,
  deleteWebhook,
  getWebhook,
  listDeliveries,
  listWebhooks,
  regenerateWebhookSecret,
  setWebhookActive,
  type Webhook,
  type WebhookDelivery,
} from "../src/storage/webhooks";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";

// Built at runtime so no token- or secret-shaped literal sits in the source.
const AUTH = { Authorization: `Bearer ${fakeCredential("stratum_user_", "0".repeat(32))}` };
const OLD_SECRET = fakeCredential("stm_whsec_", "old".repeat(4));
const JSON_HEADERS = { ...AUTH, "Content-Type": "application/json" };
const FORM_HEADERS = { ...AUTH, "Content-Type": "application/x-www-form-urlencoded" };

const PROJECT: ProjectEntry = {
  id: "proj_alice",
  name: "api",
  slug: "api",
  namespace: "@alice",
  ownerId: "user_test",
  ownerType: "user",
  remote: "https://acct.artifacts.cloudflare.net/git/@alice/api.git",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const USER = {
  id: "user_test",
  email: "t@x.io",
  username: "test",
  tokenHash: "h",
  createdAt: "2026-01-01T00:00:00.000Z",
};

function webhook(overrides: Partial<Webhook> = {}): Webhook {
  return {
    id: "wh_1",
    project: "api",
    projectId: "proj_alice",
    url: "https://alice.example.com/hook",
    secret: OLD_SECRET,
    events: "*",
    active: true,
    createdBy: "user_test",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function storageError(code: string, message = `storage said ${code}`) {
  return { success: false as const, error: new AppError(message, code) };
}

const env = { DB: {} as D1Database, STATE: {} as KVNamespace } as Env;

function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", authMiddleware);
  app.route("/", webhooksRouter);
  return app;
}

/** An app whose caller is already resolved, holding a token with this binding. */
function makeBoundApp(binding: CredentialBinding) {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", async (c, next) => {
    c.set("userId", "user_test");
    c.set("credentialBinding", binding);
    await next();
  });
  app.route("/", webhooksRouter);
  return app;
}

function send(path: string, init: RequestInit = {}) {
  return makeApp().fetch(new Request(`http://localhost${path}`, init), env);
}

function postJson(path: string, body: unknown) {
  return send(path, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
}

function postForm(path: string, fields: Record<string, string | string[]>) {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    for (const v of [value].flat()) form.append(key, v);
  }
  return send(path, { method: "POST", headers: FORM_HEADERS, body: form.toString() });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getUserByToken).mockResolvedValue({ success: true, data: USER });
  vi.mocked(getUser).mockResolvedValue({ success: true, data: USER });
  vi.mocked(getProjectByPath).mockResolvedValue({ success: true, data: PROJECT });
  vi.mocked(getWebhook).mockResolvedValue({ success: true, data: webhook() });
  vi.mocked(listWebhooks).mockResolvedValue({ success: true, data: [webhook()] });
  vi.mocked(listDeliveries).mockResolvedValue({ success: true, data: [] });
  vi.mocked(createWebhook).mockResolvedValue({ success: true, data: webhook() });
  vi.mocked(deleteWebhook).mockResolvedValue({ success: true, data: undefined });
  vi.mocked(setWebhookActive).mockResolvedValue({ success: true, data: undefined });
});

// Every route resolves the project and checks write access first, the same
// way, so the project-level refusals are checked once per route.
const ROUTES: Array<{ name: string; method: string; path: string }> = [
  { name: "create", method: "POST", path: "/@alice/api/webhooks" },
  { name: "list", method: "GET", path: "/@alice/api/webhooks" },
  { name: "deliveries", method: "GET", path: "/@alice/api/webhooks/wh_1/deliveries" },
  { name: "toggle", method: "POST", path: "/@alice/api/webhooks/wh_1/toggle" },
  { name: "resume", method: "POST", path: "/@alice/api/webhooks/wh_1/resume" },
  { name: "regenerate", method: "POST", path: "/@alice/api/webhooks/wh_1/regenerate-secret" },
  { name: "delete", method: "DELETE", path: "/@alice/api/webhooks/wh_1" },
  { name: "form delete", method: "POST", path: "/@alice/api/webhooks/wh_1/delete" },
];

function expectNoWrites() {
  expect(createWebhook).not.toHaveBeenCalled();
  expect(setWebhookActive).not.toHaveBeenCalled();
  expect(regenerateWebhookSecret).not.toHaveBeenCalled();
  expect(deleteWebhook).not.toHaveBeenCalled();
  expect(recordAudit).not.toHaveBeenCalled();
}

describe("project access refusals, on every webhook route", () => {
  for (const route of ROUTES) {
    describe(route.name, () => {
      const request = (app = makeApp()) =>
        app.fetch(
          new Request(`http://localhost${route.path}`, {
            method: route.method,
            headers: JSON_HEADERS,
            ...(route.method === "POST"
              ? { body: JSON.stringify({ url: "https://hooks.example.com/x" }) }
              : {}),
          }),
          env,
        );

      it("404s a project that does not exist", async () => {
        vi.mocked(getProjectByPath).mockResolvedValue(storageError("NOT_FOUND"));

        const res = await request();

        expect(res.status).toBe(404);
        expectNoWrites();
      });

      it("500s when the project lookup itself fails, without leaking past it", async () => {
        vi.mocked(getProjectByPath).mockResolvedValue(storageError("KV_ERROR", "kv unavailable"));

        const res = await request();

        expect(res.status).toBe(500);
        expect(getWebhook).not.toHaveBeenCalled();
        expect(listWebhooks).not.toHaveBeenCalled();
        expectNoWrites();
      });

      it("403s a signed-in caller who can see the project but cannot write it", async () => {
        vi.mocked(getUserByToken).mockResolvedValue({
          success: true,
          data: { ...USER, id: "user_mallory", username: "mallory" },
        });
        vi.mocked(getProjectByPath).mockResolvedValue({
          success: true,
          data: { ...PROJECT, visibility: "public" },
        });

        const res = await request();

        expect(res.status).toBe(403);
        expect(getWebhook).not.toHaveBeenCalled();
        expect(listWebhooks).not.toHaveBeenCalled();
        expectNoWrites();
      });

      it("404s a signed-in caller who cannot see the project (SI-433)", async () => {
        vi.mocked(getUserByToken).mockResolvedValue({
          success: true,
          data: { ...USER, id: "user_mallory", username: "mallory" },
        });

        const res = await request();

        expect(res.status).toBe(404);
        expect(getWebhook).not.toHaveBeenCalled();
        expect(listWebhooks).not.toHaveBeenCalled();
        expectNoWrites();
      });

      it("404s (not 403s) for a token bound to a different project, so it cannot probe", async () => {
        const res = await request(makeBoundApp({ kind: "project", projectId: "proj_other" }));

        expect(res.status).toBe(404);
        expect(getWebhook).not.toHaveBeenCalled();
        expect(listWebhooks).not.toHaveBeenCalled();
        expectNoWrites();
      });

      it("serves a token bound to this very project", async () => {
        vi.mocked(regenerateWebhookSecret).mockResolvedValue({
          success: true,
          data: fakeCredential("stm_whsec_", "new".repeat(4)),
        });

        const res = await request(makeBoundApp({ kind: "project", projectId: "proj_alice" }));

        expect(res.status).toBeLessThan(400);
      });
    });
  }
});

describe("POST /webhooks — create", () => {
  const PATH = "/@alice/api/webhooks";

  it("answers malformed JSON with a 400 INVALID_BODY (SI-414)", async () => {
    const res = await send(PATH, { method: "POST", headers: JSON_HEADERS, body: "{not json" });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; code?: string };
    expect(body.code).toBe("INVALID_BODY");
    expect(createWebhook).not.toHaveBeenCalled();
  });

  it("413s a JSON body over the size cap before it is parsed", async () => {
    const huge = JSON.stringify({
      url: "https://hooks.example.com/x",
      pad: "x".repeat(1024 * 1024),
    });

    const res = await send(PATH, { method: "POST", headers: JSON_HEADERS, body: huge });

    expect(res.status).toBe(413);
    expect(createWebhook).not.toHaveBeenCalled();
  });

  it.each([
    ["a non-URL string", "not a url"],
    ["a non-http scheme", "ftp://hooks.example.com/x"],
    ["a private address", "http://10.0.0.5/hook"],
    ["a public http address (SI-390)", "http://hooks.example.com/x"],
    ["a number", 42],
  ])("refuses %s as the URL over JSON", async (_label, url) => {
    const res = await postJson(PATH, { url });

    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(createWebhook).not.toHaveBeenCalled();
  });

  it("says why a public http URL is refused (SI-390)", async () => {
    const res = await postJson(PATH, { url: "http://hooks.example.com/x" });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("Must use https");
    expect(createWebhook).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown event name", "change.exploded"],
    ["a known and an unknown event", "change.merged,push"],
    ["a list holding a non-string", ["change.merged", 7]],
    ["an object", { "change.merged": true }],
    ["a number", 3],
  ])("refuses %s as the events over JSON and names the allowed events", async (_label, events) => {
    const res = await postJson(PATH, { url: "https://hooks.example.com/x", events });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("change.merged");
    expect(body.error).toContain("branch.resynced");
    expect(createWebhook).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["empty", ""],
    ["a star", "*"],
    ["only commas and spaces", " , ,"],
    ["a list containing a star", ["change.merged", "*"]],
  ])("subscribes to every event when events is %s", async (_label, events) => {
    const res = await postJson(PATH, { url: "https://hooks.example.com/x", events });

    expect(res.status).toBe(201);
    expect(createWebhook).toHaveBeenCalledWith(
      env.DB,
      expect.any(Object),
      expect.objectContaining({ events: "*" }),
      env,
    );
  });

  it("normalises a spaced comma list and a string array to the same stored subset", async () => {
    await postJson(PATH, {
      url: "https://hooks.example.com/x",
      events: " change.merged , issue.opened ",
    });
    await postJson(PATH, {
      url: "https://hooks.example.com/x",
      events: ["change.merged", "issue.opened,"],
    });

    const stored = vi.mocked(createWebhook).mock.calls.map((call) => call[2].events);
    expect(stored).toEqual(["change.merged,issue.opened", "change.merged,issue.opened"]);
  });

  it("stores the project id, the validated URL and the creator, and audits without the secret", async () => {
    const res = await postJson(PATH, { url: "https://hooks.example.com/x" });

    expect(res.status).toBe(201);
    expect(createWebhook).toHaveBeenCalledWith(
      env.DB,
      expect.any(Object),
      {
        project: "api",
        projectId: "proj_alice",
        url: "https://hooks.example.com/x",
        events: "*",
        createdBy: "user_test",
      },
      env,
    );
    expect(recordAudit).toHaveBeenCalledWith(
      env.DB,
      expect.any(Object),
      expect.objectContaining({ action: "webhook.created", subject: "wh_1" }),
    );
    expect(JSON.stringify(vi.mocked(recordAudit).mock.calls)).not.toContain(OLD_SECRET);
  });

  it("500s when storage refuses the new webhook, and records nothing", async () => {
    vi.mocked(createWebhook).mockResolvedValue(storageError("D1_ERROR", "insert failed"));

    const res = await postJson(PATH, { url: "https://hooks.example.com/x" });

    expect(res.status).toBe(500);
    expect(recordAudit).not.toHaveBeenCalled();
    expect(await res.text()).not.toContain(OLD_SECRET);
  });

  describe("from the management page's form", () => {
    it("re-renders the page with the events error and the user's own ticks", async () => {
      const res = await postForm(PATH, {
        url: "https://hooks.example.com/x",
        events: ["change.merged", "change.exploded"],
      });

      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      const html = await res.text();
      expect(html).toMatch(/value="change\.merged" checked/);
      expect(html).toContain("https://hooks.example.com/x");
      expect(html).not.toContain(OLD_SECRET);
      expect(createWebhook).not.toHaveBeenCalled();
    });

    it("re-renders a missing URL with no events ticked", async () => {
      const res = await postForm(PATH, {});

      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toMatch(/<input[^>]*id="webhook-url"[^>]*aria-invalid="true"/);
      expect(html).not.toMatch(/value="change\.merged" checked/);
      expect(createWebhook).not.toHaveBeenCalled();
    });

    it("500s instead of a half-rendered page when the page's webhook list fails", async () => {
      vi.mocked(listWebhooks).mockResolvedValue(storageError("D1_ERROR"));

      const res = await postForm(PATH, { url: "http://127.0.0.1/hook" });

      expect(res.status).toBe(500);
      expect(createWebhook).not.toHaveBeenCalled();
    });

    it("treats any non-JSON content type as a form, and shows the secret once", async () => {
      const boundary = "stratum-test-boundary";
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="url"',
        "",
        "https://hooks.example.com/x",
        `--${boundary}`,
        'Content-Disposition: form-data; name="events"',
        "",
        "change.merged",
        `--${boundary}`,
        'Content-Disposition: form-data; name="events"',
        "",
        "issue.closed",
        `--${boundary}--`,
        "",
      ].join("\r\n");

      const res = await send(PATH, {
        method: "POST",
        headers: { ...AUTH, "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
      });

      expect(res.status).toBe(201);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.text()).toContain(OLD_SECRET);
      expect(vi.mocked(createWebhook).mock.calls[0]?.[2].events).toBe("change.merged,issue.closed");
    });
  });
});

describe("GET /webhooks — list", () => {
  it("500s when the list cannot be read", async () => {
    vi.mocked(listWebhooks).mockResolvedValue(storageError("D1_ERROR", "select failed"));

    const res = await send("/@alice/api/webhooks", { headers: AUTH });

    expect(res.status).toBe(500);
  });
});

// The per-webhook routes share a lookup-then-ownership preamble; each must
// stop at it rather than act on a webhook it could not confirm.
const PER_WEBHOOK: Array<{ name: string; init: RequestInit; suffix: string }> = [
  { name: "deliveries", init: { headers: AUTH }, suffix: "/deliveries" },
  { name: "toggle", init: { method: "POST", headers: JSON_HEADERS }, suffix: "/toggle" },
  { name: "resume", init: { method: "POST", headers: JSON_HEADERS }, suffix: "/resume" },
  {
    name: "regenerate",
    init: { method: "POST", headers: JSON_HEADERS },
    suffix: "/regenerate-secret",
  },
  { name: "delete", init: { method: "DELETE", headers: AUTH }, suffix: "" },
  { name: "form delete", init: { method: "POST", headers: FORM_HEADERS }, suffix: "/delete" },
];

describe("per-webhook lookup refusals", () => {
  for (const route of PER_WEBHOOK) {
    describe(route.name, () => {
      const request = (id = "wh_1") =>
        send(`/@alice/api/webhooks/${id}${route.suffix}`, route.init);

      it("404s an unknown webhook id", async () => {
        vi.mocked(getWebhook).mockResolvedValue(storageError("NOT_FOUND"));

        const res = await request("wh_missing");

        expect(res.status).toBe(404);
        expect(listDeliveries).not.toHaveBeenCalled();
        expectNoWrites();
      });

      it("500s when the webhook lookup fails", async () => {
        vi.mocked(getWebhook).mockResolvedValue(storageError("D1_ERROR", "select failed"));

        const res = await request();

        expect(res.status).toBe(500);
        expect(listDeliveries).not.toHaveBeenCalled();
        expectNoWrites();
      });
    });
  }
});

describe("GET /webhooks/:id/deliveries", () => {
  const PATH = "/@alice/api/webhooks/wh_1/deliveries";

  it("returns the delivery log of a webhook the project owns", async () => {
    const delivery: WebhookDelivery = {
      id: "dlv_1",
      webhookId: "wh_1",
      eventId: "evt_1",
      eventType: "change.merged",
      status: "success",
      attempt: 1,
      statusCode: 200,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    vi.mocked(listDeliveries).mockResolvedValue({ success: true, data: [delivery] });

    const res = await send(PATH, { headers: AUTH });

    expect(res.status).toBe(200);
    expect(listDeliveries).toHaveBeenCalledWith(env.DB, expect.any(Object), "wh_1");
    expect(((await res.json()) as { deliveries: unknown[] }).deliveries).toEqual([delivery]);
  });

  it("500s when the delivery log cannot be read", async () => {
    vi.mocked(listDeliveries).mockResolvedValue(storageError("D1_ERROR"));

    const res = await send(PATH, { headers: AUTH });

    expect(res.status).toBe(500);
  });
});

describe("POST /webhooks/:id/toggle", () => {
  const PATH = "/@alice/api/webhooks/wh_1/toggle";

  it("flips an active webhook off over JSON and audits the new state", async () => {
    const res = await send(PATH, { method: "POST", headers: JSON_HEADERS });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "wh_1", active: false });
    expect(setWebhookActive).toHaveBeenCalledWith(env.DB, expect.any(Object), "wh_1", false);
    expect(recordAudit).toHaveBeenCalledWith(
      env.DB,
      expect.any(Object),
      expect.objectContaining({
        action: "webhook.toggled",
        detail: { project: "api", active: false },
      }),
    );
  });

  it("flips an inactive webhook on and sends a form post back to the management page", async () => {
    vi.mocked(getWebhook).mockResolvedValue({ success: true, data: webhook({ active: false }) });

    const res = await send(PATH, { method: "POST", headers: FORM_HEADERS });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/@alice/api/webhooks");
    expect(setWebhookActive).toHaveBeenCalledWith(env.DB, expect.any(Object), "wh_1", true);
  });

  it("500s when the new state cannot be saved, and audits nothing", async () => {
    vi.mocked(setWebhookActive).mockResolvedValue(storageError("D1_ERROR"));

    const res = await send(PATH, { method: "POST", headers: JSON_HEADERS });

    expect(res.status).toBe(500);
    expect(recordAudit).not.toHaveBeenCalled();
  });
});

describe("POST /webhooks/:id/resume (SI-384)", () => {
  const PATH = "/@alice/api/webhooks/wh_1/resume";

  it("turns a paused webhook back on over JSON, clears its failure count and audits it", async () => {
    vi.mocked(getWebhook).mockResolvedValue({ success: true, data: webhook({ active: false }) });
    const kv = makeFakeKV();
    await kv.put(
      webhookHealthKey("wh_1"),
      JSON.stringify({ failedEvents: 20, pausedAt: "2026-12-01T00:00:00.000Z" }),
    );

    const res = await makeApp().fetch(
      new Request(`http://localhost${PATH}`, { method: "POST", headers: JSON_HEADERS }),
      { ...env, STATE: kv } as Env,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "wh_1", active: true });
    expect(setWebhookActive).toHaveBeenCalledWith(env.DB, expect.any(Object), "wh_1", true);
    expect(kv.store.has(webhookHealthKey("wh_1"))).toBe(false);
    expect(recordAudit).toHaveBeenCalledWith(
      env.DB,
      expect.any(Object),
      expect.objectContaining({
        action: "webhook.resumed",
        actorType: "user",
        actorId: "user_test",
        subject: "wh_1",
        detail: { project: "api", pausedAt: "2026-12-01T00:00:00.000Z" },
      }),
    );
  });

  it("sends the page's form post back to the management page", async () => {
    vi.mocked(getWebhook).mockResolvedValue({ success: true, data: webhook({ active: false }) });

    const res = await send(PATH, { method: "POST", headers: FORM_HEADERS });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/@alice/api/webhooks");
  });

  it("writes no audit entry for a webhook that was already active", async () => {
    const res = await send(PATH, { method: "POST", headers: JSON_HEADERS });

    expect(res.status).toBe(200);
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it("404s a webhook that belongs to another project, without touching it", async () => {
    vi.mocked(getWebhook).mockResolvedValue({
      success: true,
      data: webhook({ projectId: "proj_other", active: false }),
    });

    const res = await send(PATH, { method: "POST", headers: JSON_HEADERS });

    expect(res.status).toBe(404);
    expectNoWrites();
  });

  it("500s when the new state cannot be saved, and audits nothing", async () => {
    vi.mocked(getWebhook).mockResolvedValue({ success: true, data: webhook({ active: false }) });
    vi.mocked(setWebhookActive).mockResolvedValue(storageError("D1_ERROR"));

    const res = await send(PATH, { method: "POST", headers: JSON_HEADERS });

    expect(res.status).toBe(500);
    expect(recordAudit).not.toHaveBeenCalled();
  });
});

describe("GET /webhooks — paused state (SI-384)", () => {
  it("says when Stratum paused an inactive webhook, and nothing for one turned off by hand", async () => {
    vi.mocked(listWebhooks).mockResolvedValue({
      success: true,
      data: [
        webhook({ id: "wh_paused", active: false }),
        webhook({ id: "wh_off", active: false }),
        webhook({ id: "wh_on" }),
      ],
    });
    const kv = makeFakeKV();
    await kv.put(
      webhookHealthKey("wh_paused"),
      JSON.stringify({ failedEvents: 20, pausedAt: "2026-12-01T00:00:00.000Z" }),
    );

    const res = await makeApp().fetch(
      new Request("http://localhost/@alice/api/webhooks", { headers: AUTH }),
      { ...env, STATE: kv } as Env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { webhooks: Array<Record<string, unknown>> };
    expect(body.webhooks.map((w) => [w.id, w.pausedAt])).toEqual([
      ["wh_paused", "2026-12-01T00:00:00.000Z"],
      ["wh_off", undefined],
      ["wh_on", undefined],
    ]);
    expect(body.webhooks.every((w) => !("secret" in w))).toBe(true);
  });
});

describe("POST /webhooks/:id/regenerate-secret", () => {
  const PATH = "/@alice/api/webhooks/wh_1/regenerate-secret";

  it("404s a webhook deleted between the lookup and the rotation", async () => {
    vi.mocked(regenerateWebhookSecret).mockResolvedValue(storageError("NOT_FOUND"));

    const res = await send(PATH, { method: "POST", headers: JSON_HEADERS });

    expect(res.status).toBe(404);
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it("500s when the rotation fails, and neither audits nor returns a secret", async () => {
    vi.mocked(regenerateWebhookSecret).mockResolvedValue(storageError("D1_ERROR"));

    const res = await send(PATH, { method: "POST", headers: JSON_HEADERS });

    expect(res.status).toBe(500);
    expect(recordAudit).not.toHaveBeenCalled();
    expect(await res.text()).not.toContain(OLD_SECRET);
  });
});

describe("deleting a webhook", () => {
  it("500s a DELETE whose storage delete fails, and audits nothing", async () => {
    vi.mocked(deleteWebhook).mockResolvedValue(storageError("D1_ERROR"));

    const res = await send("/@alice/api/webhooks/wh_1", { method: "DELETE", headers: AUTH });

    expect(res.status).toBe(500);
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it("audits a DELETE that succeeds", async () => {
    const res = await send("/@alice/api/webhooks/wh_1", { method: "DELETE", headers: AUTH });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, id: "wh_1" });
    expect(recordAudit).toHaveBeenCalledWith(
      env.DB,
      expect.any(Object),
      expect.objectContaining({ action: "webhook.deleted", subject: "wh_1" }),
    );
  });

  it("deletes from the form, audits, and redirects to the management page", async () => {
    const res = await send("/@alice/api/webhooks/wh_1/delete", {
      method: "POST",
      headers: FORM_HEADERS,
    });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/@alice/api/webhooks");
    expect(deleteWebhook).toHaveBeenCalledWith(env.DB, expect.any(Object), "wh_1");
    expect(recordAudit).toHaveBeenCalledWith(
      env.DB,
      expect.any(Object),
      expect.objectContaining({ action: "webhook.deleted", subject: "wh_1" }),
    );
  });

  it("500s a form delete whose storage delete fails, without redirecting", async () => {
    vi.mocked(deleteWebhook).mockResolvedValue(storageError("D1_ERROR"));

    const res = await send("/@alice/api/webhooks/wh_1/delete", {
      method: "POST",
      headers: FORM_HEADERS,
    });

    expect(res.status).toBe(500);
    expect(res.headers.get("location")).toBeNull();
    expect(recordAudit).not.toHaveBeenCalled();
  });
});
