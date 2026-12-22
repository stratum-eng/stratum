/**
 * SI-344: the two opt-in change emails on the Settings page. The checkboxes
 * save to D1, one row per person (SI-354), and load back into the page.
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/storage/users", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/storage/users")>()),
  getUser: vi.fn(),
}));
vi.mock("../src/storage/api-tokens", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/storage/api-tokens")>()),
  listApiTokens: vi.fn(async () => ({ success: true, data: [] })),
}));
vi.mock("../src/storage/audit", () => ({ recordAudit: vi.fn(async () => ({ success: true })) }));
vi.mock("../src/storage/agents", () => ({
  listAgents: vi.fn(async () => ({ success: true, data: [] })),
  createAgent: vi.fn(),
  deleteAgent: vi.fn(),
  getAgent: vi.fn(),
}));

import { uiRouter } from "../src/routes/ui";
import { recordAudit } from "../src/storage/audit";
import { getUser } from "../src/storage/users";

const liveUser = {
  id: "usr_1",
  email: "a@b.com",
  username: "alice",
  tokenHash: "h",
  createdAt: "2026-01-01T00:00:00.000Z",
};

let kv: ReturnType<typeof makeFakeKV>;
let db: D1Database;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let env: Env;

/** The saved row, or undefined when there is none. */
function savedRow(userId: string): { review_blocking: number; merged: number } | undefined {
  return raw
    .prepare("SELECT review_blocking, merged FROM change_notification_prefs WHERE user_id = ?")
    .get(userId) as { review_blocking: number; merged: number } | undefined;
}

function makeApp(userId: string | null = "usr_1", via: "session" | "token" = "session") {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", async (c, next) => {
    if (userId) {
      c.set("userId", userId);
      c.set("authVia", via);
    }
    await next();
  });
  app.route("/", uiRouter);
  return app;
}

function save(body: Record<string, string>): Request {
  return new Request("http://localhost/settings/notifications", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
}

async function settingsHtml(): Promise<string> {
  const res = await makeApp().fetch(new Request("http://localhost/settings"), env);
  expect(res.status).toBe(200);
  return res.text();
}

function checkbox(html: string, name: string): string {
  return new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(html)?.[0] ?? "";
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getUser).mockResolvedValue({ success: true, data: liveUser });
  kv = makeFakeKV();
  const made = makeSqliteD1();
  db = made.db;
  raw = made.raw;
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run(liveUser.id, liveUser.email, liveUser.username, liveUser.tokenHash);
  env = { ARTIFACTS: {} as Env["ARTIFACTS"], STATE: kv, DB: db } as Env;
});

describe("Settings › Notifications", () => {
  it("shows both boxes, unchecked, for someone who never saved", async () => {
    const html = await settingsHtml();
    expect(html).toContain('id="notifications"');
    expect(html).toContain('action="/settings/notifications"');
    expect(checkbox(html, "review_blocking")).not.toContain("checked");
    expect(checkbox(html, "merged")).not.toContain("checked");
    // Valueless, so a checked box submits "on".
    expect(checkbox(html, "review_blocking")).not.toContain("value=");
  });

  it("saves the two boxes and loads them back", async () => {
    const res = await makeApp().fetch(save({ review_blocking: "on" }), env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/settings?notice=notifications-saved#notifications");
    expect(savedRow("usr_1")).toEqual({ review_blocking: 1, merged: 0 });
    let html = await settingsHtml();
    expect(checkbox(html, "review_blocking")).toContain("checked");
    expect(checkbox(html, "merged")).not.toContain("checked");

    await makeApp().fetch(save({ merged: "on" }), env);
    html = await settingsHtml();
    expect(checkbox(html, "review_blocking")).not.toContain("checked");
    expect(checkbox(html, "merged")).toContain("checked");

    await makeApp().fetch(save({ review_blocking: "on", merged: "on" }), env);
    html = await settingsHtml();
    expect(checkbox(html, "review_blocking")).toContain("checked");
    expect(checkbox(html, "merged")).toContain("checked");
    expect(recordAudit).toHaveBeenCalledWith(
      env.DB,
      expect.anything(),
      expect.objectContaining({
        action: "notifications.preference_changed",
        actorId: "usr_1",
        detail: { reviewBlocking: true, merged: true },
      }),
    );
  });

  it("reads anything but 'on' as off", async () => {
    await makeApp().fetch(save({ review_blocking: "1", merged: "true" }), env);
    expect(savedRow("usr_1")).toEqual({ review_blocking: 0, merged: 0 });
  });

  it("refuses an API token, so an agent can't change its owner's email", async () => {
    const res = await makeApp("usr_1", "token").fetch(save({ merged: "on" }), env);
    expect(res.status).toBe(403);
    expect(savedRow("usr_1")).toBeUndefined();
  });

  it("keeps what was submitted on the page when the save fails, so Save retries it", async () => {
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("INSERT INTO change_notification_prefs")) throw new Error("D1 unavailable");
      return prepare(sql);
    });
    const res = await makeApp().fetch(save({ review_blocking: "on" }), env);
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toContain("Your notification settings could not be saved. Try again.");
    expect(checkbox(html, "review_blocking")).toContain("checked");
    expect(checkbox(html, "merged")).not.toContain("checked");
    expect(savedRow("usr_1")).toBeUndefined();
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it("says so when the settings could not be read, rather than showing them off", async () => {
    env = { ...env, DB: {} as D1Database };
    const html = await settingsHtml();
    expect(html).toContain("Your notification settings could not be loaded.");
  });
});
