/**
 * SI-364: the session-management routes (`/auth/sessions`), end to end.
 *
 * Runs the whole Worker (`src/index.ts`) against a real SQLite D1, so the
 * global auth and CSRF middleware sit in front of the router exactly as in
 * production. Alice has three sessions and a legacy API key; Bob has one
 * session. Every check that refuses a request also confirms that no session
 * row changed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { createAgent } from "../src/storage/agents";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const ORIGIN = "https://stratum.test";
const DAY_MS = 24 * 60 * 60 * 1000;
// Made per run, so the file carries no credential-shaped literal.
const ALICE_KEY = `stratum_user_${crypto.randomUUID().replaceAll("-", "")}`;

interface Fixture {
  env: Env;
  raw: ReturnType<typeof makeSqliteD1>["raw"];
  /** Raw cookie values (what the browser holds). */
  alice: [string, string, string];
  bob: string;
  agentToken: string;
}

let fx: Fixture;

/**
 * A D1 whose statements matching `pattern` reject when executed; every other
 * statement runs against the real database. Lets a test break exactly one
 * storage call while authentication still works.
 */
function failingOn(db: D1Database, pattern: RegExp): D1Database {
  const fail = async (): Promise<never> => {
    throw new Error("D1 unavailable");
  };
  const broken = (): D1PreparedStatement =>
    ({
      bind: () => broken(),
      run: fail,
      first: fail,
      all: fail,
      raw: fail,
    }) as unknown as D1PreparedStatement;
  return {
    ...db,
    prepare: (sql: string) => (pattern.test(sql) ? broken() : db.prepare(sql)),
  } as D1Database;
}

async function setup(): Promise<Fixture> {
  const sqlite = makeSqliteD1();
  const env = { DB: sqlite.db, STATE: makeFakeKV() } as unknown as Env;
  await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .bind("usr_alice", "alice@test", "alice", await hashToken(ALICE_KEY))
    .run();
  await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .bind("usr_bob", "bob@test", "bob", await hashToken(crypto.randomUUID()))
    .run();

  const raws: string[] = [];
  for (const userId of ["usr_alice", "usr_alice", "usr_alice", "usr_bob"]) {
    const s = await createSession(env.DB, userId, logger);
    if (!s.success) throw new Error("session setup");
    raws.push(s.data.id);
  }
  const agent = await createAgent(env.DB, "usr_alice", "bot", logger);
  if (!agent.success) throw new Error("agent setup");

  return {
    env,
    raw: sqlite.raw,
    alice: [raws[0] as string, raws[1] as string, raws[2] as string],
    bob: raws[3] as string,
    agentToken: agent.data.plaintext,
  };
}

beforeEach(async () => {
  fx = await setup();
});

interface CallOptions {
  method?: string;
  cookie?: string;
  bearer?: string;
  /** Origin header for a state-changing request; `null` sends none. */
  origin?: string | null;
  referer?: string;
  accept?: string;
  env?: Env;
}

async function call(path: string, opts: CallOptions = {}): Promise<Response> {
  const method = opts.method ?? "GET";
  const headers = new Headers({ Accept: opts.accept ?? "application/json" });
  if (opts.cookie !== undefined) headers.set("Cookie", `stratum_session=${opts.cookie}`);
  if (opts.bearer !== undefined) headers.set("Authorization", `Bearer ${opts.bearer}`);
  const origin = opts.origin === undefined && method !== "GET" ? ORIGIN : opts.origin;
  if (origin) headers.set("Origin", origin);
  if (opts.referer !== undefined) headers.set("Referer", opts.referer);
  return app.fetch(new Request(`${ORIGIN}${path}`, { method, headers }), opts.env ?? fx.env);
}

function sessionRows(): Array<{ id: string; user_id: string; expires_at: string }> {
  return fx.raw.prepare("SELECT id, user_id, expires_at FROM sessions ORDER BY id").all() as Array<{
    id: string;
    user_id: string;
    expires_at: string;
  }>;
}

async function storedId(rawId: string): Promise<string> {
  return hashToken(rawId);
}

/** True when the response tells the browser to drop the session cookie. */
function clearsCookie(res: Response): boolean {
  const header = res.headers.get("Set-Cookie") ?? "";
  return /stratum_session=;/.test(header) && /Max-Age=0/i.test(header);
}

interface SessionList {
  sessions: Array<{ id: string; expiresAt: string; isCurrent: boolean }>;
  count: number;
}

describe("GET /auth/sessions", () => {
  it("lists only the caller's unexpired sessions, with the current one marked", async () => {
    // An expired row of Alice's that cleanup has not reached yet.
    fx.raw
      .prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)")
      .run("expired-stored-id", "usr_alice", new Date(Date.now() - DAY_MS).toISOString());

    const res = await call("/auth/sessions", { cookie: fx.alice[1] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionList;

    const expected = await Promise.all(fx.alice.map(storedId));
    expect(body.count).toBe(3);
    expect(body.sessions.map((s) => s.id).sort()).toEqual([...expected].sort());
    expect(body.sessions.map((s) => s.id)).not.toContain(await storedId(fx.bob));
    expect(body.sessions.map((s) => s.id)).not.toContain("expired-stored-id");

    const current = body.sessions.filter((s) => s.isCurrent);
    expect(current).toEqual([expect.objectContaining({ id: expected[1] })]);
    // The listed handle is the stored hash, never the cookie value itself.
    expect(JSON.stringify(body)).not.toContain(fx.alice[1]);
  });

  it("marks no session current for a caller using an API key", async () => {
    const res = await call("/auth/sessions", { bearer: ALICE_KEY });
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionList;
    expect(body.count).toBe(3);
    expect(body.sessions.every((s) => !s.isCurrent)).toBe(true);
  });

  it("sends a browser to the security settings page", async () => {
    const res = await call("/auth/sessions", { cookie: fx.alice[0], accept: "text/html" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/settings/security#sessions");
  });

  it("refuses a caller with no credential", async () => {
    const res = await call("/auth/sessions");
    expect(res.status).toBe(401);
  });

  it("refuses an agent credential", async () => {
    const res = await call("/auth/sessions", { bearer: fx.agentToken });
    expect(res.status).toBe(401);
  });

  it("answers 500 when the sessions cannot be read", async () => {
    const env = {
      ...fx.env,
      DB: failingOn(fx.env.DB, /^SELECT id, user_id, expires_at FROM sessions WHERE user_id/),
    };
    const res = await call("/auth/sessions", { cookie: fx.alice[0], env });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to fetch sessions" });
  });
});

describe("DELETE /auth/sessions/:id", () => {
  it("revokes another of the caller's sessions and keeps the current one", async () => {
    const target = await storedId(fx.alice[2]);
    const res = await call(`/auth/sessions/${target}`, { method: "DELETE", cookie: fx.alice[0] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, message: "Session deleted" });
    expect(clearsCookie(res)).toBe(false);

    expect(sessionRows().map((r) => r.id)).not.toContain(target);
    // The revoked cookie no longer authenticates; the current one still does.
    expect((await call("/auth/sessions", { cookie: fx.alice[2] })).status).toBe(401);
    expect((await call("/auth/sessions", { cookie: fx.alice[0] })).status).toBe(200);
  });

  it("revoking the current session signs the caller out", async () => {
    const target = await storedId(fx.alice[0]);
    const res = await call(`/auth/sessions/${target}`, { method: "DELETE", cookie: fx.alice[0] });
    expect(res.status).toBe(200);
    expect(clearsCookie(res)).toBe(true);
    expect((await call("/auth/sessions", { cookie: fx.alice[0] })).status).toBe(401);
    // Alice's other sessions are untouched.
    expect(sessionRows().filter((r) => r.user_id === "usr_alice")).toHaveLength(2);
  });

  it("revokes by API key without touching any cookie", async () => {
    const target = await storedId(fx.alice[1]);
    const res = await call(`/auth/sessions/${target}`, { method: "DELETE", bearer: ALICE_KEY });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(sessionRows().map((r) => r.id)).not.toContain(target);
  });

  it("answers someone else's session id exactly as an unknown one", async () => {
    const before = sessionRows();
    const theirs = await call(`/auth/sessions/${await storedId(fx.bob)}`, {
      method: "DELETE",
      cookie: fx.alice[0],
    });
    const unknown = await call(`/auth/sessions/${await hashToken("no-such-session")}`, {
      method: "DELETE",
      cookie: fx.alice[0],
    });

    expect(theirs.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await theirs.json()).toEqual(await unknown.json());
    expect(sessionRows()).toEqual(before);
    // Bob is still signed in.
    expect((await call("/auth/sessions", { cookie: fx.bob })).status).toBe(200);
  });

  it("does not revoke by the raw cookie value, only by the listed handle", async () => {
    const before = sessionRows();
    const res = await call(`/auth/sessions/${fx.alice[1]}`, {
      method: "DELETE",
      cookie: fx.alice[0],
    });
    expect(res.status).toBe(404);
    expect(sessionRows()).toEqual(before);
  });

  it.each([
    ["a word", "not-a-session"],
    ["an SQL fragment", encodeURIComponent("' OR '1'='1")],
    ["a wildcard", "%25"],
    ["a very long id", "a".repeat(2048)],
  ])("answers 404 for a malformed id (%s)", async (_label, id) => {
    const before = sessionRows();
    const res = await call(`/auth/sessions/${id}`, { method: "DELETE", cookie: fx.alice[0] });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Session not found" });
    expect(sessionRows()).toEqual(before);
  });

  it("refuses an agent credential", async () => {
    const before = sessionRows();
    const res = await call(`/auth/sessions/${await storedId(fx.alice[1])}`, {
      method: "DELETE",
      bearer: fx.agentToken,
    });
    expect(res.status).toBe(401);
    expect(sessionRows()).toEqual(before);
  });

  it("refuses a caller with no session", async () => {
    const before = sessionRows();
    const res = await call(`/auth/sessions/${await storedId(fx.alice[1])}`, { method: "DELETE" });
    expect(res.status).toBe(401);
    expect(sessionRows()).toEqual(before);
  });

  it("refuses an unknown session cookie", async () => {
    const before = sessionRows();
    const res = await call(`/auth/sessions/${await storedId(fx.alice[1])}`, {
      method: "DELETE",
      cookie: "sess_not_a_real_one",
    });
    expect(res.status).toBe(401);
    expect(sessionRows()).toEqual(before);
  });

  it("refuses an expired session and clears its row", async () => {
    const expiredStored = await storedId(fx.alice[2]);
    fx.raw
      .prepare("UPDATE sessions SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), expiredStored);

    const res = await call(`/auth/sessions/${await storedId(fx.alice[1])}`, {
      method: "DELETE",
      cookie: fx.alice[2],
    });
    expect(res.status).toBe(401);
    const ids = sessionRows().map((r) => r.id);
    expect(ids).not.toContain(expiredStored);
    expect(ids).toContain(await storedId(fx.alice[1]));
  });

  it("refuses a cookie-authenticated request with no Origin or Referer", async () => {
    const before = sessionRows();
    const res = await call(`/auth/sessions/${await storedId(fx.alice[1])}`, {
      method: "DELETE",
      cookie: fx.alice[0],
      origin: null,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "CSRF" });
    expect(sessionRows()).toEqual(before);
  });

  it("refuses a cookie-authenticated request from another site", async () => {
    const before = sessionRows();
    const res = await call(`/auth/sessions/${await storedId(fx.alice[1])}`, {
      method: "DELETE",
      cookie: fx.alice[0],
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
    expect(sessionRows()).toEqual(before);
  });

  it("accepts a same-site Referer in place of Origin", async () => {
    const res = await call(`/auth/sessions/${await storedId(fx.alice[1])}`, {
      method: "DELETE",
      cookie: fx.alice[0],
      origin: null,
      referer: `${ORIGIN}/settings/security`,
    });
    expect(res.status).toBe(200);
  });

  it("answers 500 when the delete fails", async () => {
    const env = {
      ...fx.env,
      DB: failingOn(fx.env.DB, /^DELETE FROM sessions WHERE id = \? AND user_id = \?/),
    };
    const res = await call(`/auth/sessions/${await storedId(fx.alice[1])}`, {
      method: "DELETE",
      cookie: fx.alice[0],
      env,
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to delete session" });
    expect(sessionRows()).toHaveLength(4);
  });
});

describe("DELETE /auth/sessions/all", () => {
  it("signs the caller out on every device, and no one else", async () => {
    const res = await call("/auth/sessions/all", { method: "DELETE", cookie: fx.alice[0] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      message: "Logged out from 3 device(s)",
      deletedCount: 3,
    });
    expect(clearsCookie(res)).toBe(true);

    expect(sessionRows().map((r) => r.user_id)).toEqual(["usr_bob"]);
    for (const cookie of fx.alice) {
      expect((await call("/auth/sessions", { cookie })).status).toBe(401);
    }
    expect((await call("/auth/sessions", { cookie: fx.bob })).status).toBe(200);
  });

  it("refuses an agent credential", async () => {
    const res = await call("/auth/sessions/all", { method: "DELETE", bearer: fx.agentToken });
    expect(res.status).toBe(401);
    expect(sessionRows()).toHaveLength(4);
  });

  it("refuses a caller with no session", async () => {
    const res = await call("/auth/sessions/all", { method: "DELETE" });
    expect(res.status).toBe(401);
    expect(sessionRows()).toHaveLength(4);
  });

  it("refuses a cookie-authenticated request with no Origin", async () => {
    const res = await call("/auth/sessions/all", {
      method: "DELETE",
      cookie: fx.alice[0],
      origin: null,
    });
    expect(res.status).toBe(403);
    expect(sessionRows()).toHaveLength(4);
  });

  it("answers 500 when the delete fails", async () => {
    const env = { ...fx.env, DB: failingOn(fx.env.DB, /^DELETE FROM sessions WHERE user_id = \?/) };
    const res = await call("/auth/sessions/all", { method: "DELETE", cookie: fx.alice[0], env });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to logout from all devices" });
    expect(sessionRows()).toHaveLength(4);
  });
});

describe("POST /auth/sessions/refresh", () => {
  function maxAge(res: Response): number | undefined {
    const m = /Max-Age=(\d+)/i.exec(res.headers.get("Set-Cookie") ?? "");
    return m ? Number(m[1]) : undefined;
  }

  it("extends the current session by 30 days by default", async () => {
    const res = await call("/auth/sessions/refresh", { method: "POST", cookie: fx.alice[0] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; expiresAt: string; rememberMe: boolean };
    expect(body).toMatchObject({ success: true, rememberMe: true });
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(29 * DAY_MS);
    expect(maxAge(res)).toBe(2592000);
    const stored = await storedId(fx.alice[0]);
    expect(sessionRows().find((r) => r.id === stored)?.expires_at).toBe(body.expiresAt);
  });

  it("extends by one day when remember-me is off", async () => {
    const res = await call("/auth/sessions/refresh?rememberMe=false", {
      method: "POST",
      cookie: fx.alice[0],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { expiresAt: string; rememberMe: boolean };
    expect(body.rememberMe).toBe(false);
    const left = Date.parse(body.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(DAY_MS - 60_000);
    expect(left).toBeLessThanOrEqual(DAY_MS);
    expect(maxAge(res)).toBe(86400);
    const stored = await storedId(fx.alice[0]);
    expect(sessionRows().find((r) => r.id === stored)?.expires_at).toBe(body.expiresAt);
  });

  it("refuses a caller with no credential", async () => {
    const res = await call("/auth/sessions/refresh", { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("refuses a key-authenticated caller with no session cookie", async () => {
    const res = await call("/auth/sessions/refresh", { method: "POST", bearer: ALICE_KEY });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "No active session" });
  });

  it("clears a cookie that names no session", async () => {
    const res = await call("/auth/sessions/refresh", {
      method: "POST",
      bearer: ALICE_KEY,
      cookie: "sess_not_a_real_one",
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Session not found" });
    expect(clearsCookie(res)).toBe(true);
  });

  it("answers another user's session cookie as a missing session and leaves it unchanged (SI-375)", async () => {
    const before = sessionRows();
    const res = await call("/auth/sessions/refresh", {
      method: "POST",
      bearer: ALICE_KEY,
      cookie: fx.bob,
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Session not found" });
    expect(clearsCookie(res)).toBe(true);
    expect(sessionRows()).toEqual(before);
  });

  it("answers another user's expired session as a missing one, not as expired", async () => {
    const stored = await storedId(fx.bob);
    const past = new Date(Date.now() - 1000).toISOString();
    fx.raw.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").run(past, stored);
    const before = sessionRows();

    const res = await call("/auth/sessions/refresh", {
      method: "POST",
      bearer: ALICE_KEY,
      cookie: fx.bob,
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Session not found" });
    expect(sessionRows()).toEqual(before);
  });

  it("does not extend an expired session", async () => {
    const stored = await storedId(fx.alice[2]);
    const past = new Date(Date.now() - 1000).toISOString();
    fx.raw.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").run(past, stored);

    const res = await call("/auth/sessions/refresh", {
      method: "POST",
      bearer: ALICE_KEY,
      cookie: fx.alice[2],
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Session expired" });
    expect(clearsCookie(res)).toBe(true);
    expect(sessionRows().find((r) => r.id === stored)?.expires_at).toBe(past);
  });

  it("refuses a cookie-authenticated refresh from another site", async () => {
    const res = await call("/auth/sessions/refresh", {
      method: "POST",
      cookie: fx.alice[0],
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
  });

  it("answers 500 when the new expiry cannot be written", async () => {
    const env = { ...fx.env, DB: failingOn(fx.env.DB, /^UPDATE sessions SET expires_at/) };
    const res = await call("/auth/sessions/refresh", {
      method: "POST",
      cookie: fx.alice[0],
      env,
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to refresh session" });
  });
});

describe("when D1 cannot read sessions", () => {
  it("fails closed: a valid cookie does not authenticate", async () => {
    const env = { ...fx.env, DB: failingOn(fx.env.DB, /FROM sessions s WHERE s\.id = \?/) };
    const before = sessionRows();

    expect((await call("/auth/sessions", { cookie: fx.alice[0], env })).status).toBe(401);
    const del = await call(`/auth/sessions/${await storedId(fx.alice[1])}`, {
      method: "DELETE",
      cookie: fx.alice[0],
      env,
    });
    expect(del.status).toBe(401);
    expect(
      (await call("/auth/sessions/all", { method: "DELETE", cookie: fx.alice[0], env })).status,
    ).toBe(401);
    expect(sessionRows()).toEqual(before);
  });
});
