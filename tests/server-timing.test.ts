/**
 * SI-453: the Server-Timing header on every response, and the one log line a
 * request slower than a second writes.
 */
import { Hono } from "hono";
import { contextStorage } from "hono/context-storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import {
  currentServerTiming,
  fetchTimingKind,
  finishServerTiming,
  formatServerTiming,
  installFetchTiming,
  requestRoute,
  SERVER_TIMING_HEADER,
  ServerTiming,
  serverTimingDeps,
  serverTimingFor,
  serverTimingMiddleware,
  shareServerTiming,
  timedArtifacts,
  timedD1,
  timedEnv,
  untimed,
  withServerTiming,
} from "../src/utils/server-timing";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const ORIGIN = "https://stratum.test";

/** Every kind and the total, names and numbers only, at most one decimal. */
const FULL_HEADER =
  /^d1;dur=\d+(\.\d)?, artifacts;dur=\d+(\.\d)?, github;dur=\d+(\.\d)?, render;dur=\d+(\.\d)?, total;dur=\d+(\.\d)?$/;
const TOTAL_ONLY = /^total;dur=\d+(\.\d)?$/;

function durs(header: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (header ?? "").split(", ")) {
    const [name, dur] = part.split(";dur=");
    if (name && dur !== undefined) out[name] = Number(dur);
  }
  return out;
}

const realDeps = { ...serverTimingDeps };
let warn: ReturnType<typeof vi.fn>;

function fakeLogger(): Logger {
  const noop = vi.fn();
  const logger: Logger = {
    trace: noop,
    debug: noop,
    info: noop,
    warn: warn as unknown as Logger["warn"],
    error: noop,
    fatal: noop,
    child: () => logger,
  };
  return logger;
}

/** A clock that moves `step` ms every time it is read. */
function steppingClock(step: number): () => number {
  let t = 0;
  return () => {
    t += step;
    return t;
  };
}

function makeEnv(extra: Record<string, unknown> = {}): Env {
  const { db } = makeSqliteD1();
  return { DB: db, STATE: makeFakeKV(), APP_URL: ORIGIN, ...extra } as unknown as Env;
}

async function get(path: string, env: Env, headers: Record<string, string> = {}) {
  return await worker.fetch(new Request(`${ORIGIN}${path}`, { headers }), env);
}

beforeEach(() => {
  warn = vi.fn();
  serverTimingDeps.logger = fakeLogger;
});

afterEach(() => {
  serverTimingDeps.now = realDeps.now;
  serverTimingDeps.logger = realDeps.logger;
});

describe("the header on the worker's responses", () => {
  it("carries every kind and the total on a normal route", async () => {
    const res = await get("/health", makeEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get(SERVER_TIMING_HEADER)).toMatch(FULL_HEADER);
    expect(warn).not.toHaveBeenCalled();
  });

  it("times an HTML render as render, and a JSON answer as none", async () => {
    serverTimingDeps.now = steppingClock(5);
    const env = makeEnv({ LEGAL_PAGES_ENABLED: "true" });
    const page = await get("/terms", env, { Accept: "text/html" });
    expect(page.status).toBe(200);
    expect(page.headers.get(SERVER_TIMING_HEADER)).toMatch(FULL_HEADER);
    expect(durs(page.headers.get(SERVER_TIMING_HEADER)).render).toBeGreaterThan(0);

    const json = await get("/health", env);
    expect(durs(json.headers.get(SERVER_TIMING_HEADER)).render).toBe(0);
  });

  it("names no path, query, id or SQL, and carries only the total on a refusal", async () => {
    const res = await get("/@secret-ns/secret-repo/blob/main/private.ts?token=hunter2", makeEnv(), {
      Accept: "application/json",
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const header = res.headers.get(SERVER_TIMING_HEADER) ?? "";
    expect(header).toMatch(TOTAL_ONLY);
    for (const leak of ["secret", "private", "hunter2", "SELECT", "/"]) {
      expect(header).not.toContain(leak);
    }
  });

  it("counts D1 time and queries for the request through the worker", async () => {
    const clock = { t: 0 };
    serverTimingDeps.now = () => clock.t;
    const { db } = makeSqliteD1();
    // Every D1 statement this request runs takes 1200 ms on the fake clock.
    const slowDb = {
      prepare: (sql: string) => slowStatement(db.prepare(sql)),
      batch: db.batch.bind(db),
    };
    function slowStatement(stmt: D1PreparedStatement): D1PreparedStatement {
      const slow =
        <T>(call: () => T) =>
        () => {
          clock.t += 1200;
          return call();
        };
      return {
        bind: (...args: unknown[]) => slowStatement(stmt.bind(...args)),
        first: slow(() => stmt.first()),
        all: slow(() => stmt.all()),
        run: slow(() => stmt.run()),
        raw: slow(() => stmt.raw()),
      } as unknown as D1PreparedStatement;
    }
    const env = { DB: slowDb, STATE: makeFakeKV(), APP_URL: ORIGIN } as unknown as Env;
    // A session cookie makes the auth middleware look the session up in D1.
    const res = await get("/health", env, { Cookie: "stratum_session=nope" });
    const timings = durs(res.headers.get(SERVER_TIMING_HEADER));
    expect(timings.d1).toBeGreaterThanOrEqual(1200);
    expect(timings.d1).toBeLessThanOrEqual(Number(timings.total));
    expect(warn).toHaveBeenCalledTimes(1);
    const [, fields] = warn.mock.calls[0] as [string, Record<string, number>];
    expect(fields.d1_queries).toBeGreaterThan(0);
    expect(fields.d1_ms).toBe(timings.d1);
  });
});

describe("the slow-request log line", () => {
  it("logs exactly one line with the route pattern and the totals", async () => {
    serverTimingDeps.now = steppingClock(1100);
    const res = await get("/health?probe=1", makeEnv());
    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
    const [msg, fields] = warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(msg).toBe("Slow request");
    expect(fields).toEqual({
      route: "/health",
      method: "GET",
      status: 200,
      total_ms: expect.any(Number),
      d1_ms: expect.any(Number),
      artifacts_ms: expect.any(Number),
      github_ms: expect.any(Number),
      render_ms: expect.any(Number),
      d1_queries: expect.any(Number),
    });
    expect(fields.total_ms as number).toBeGreaterThan(1000);
    expect(JSON.stringify(fields)).not.toContain("probe");
  });

  it("logs a route pattern, never the raw path", async () => {
    serverTimingDeps.now = steppingClock(1100);
    await get("/@ada/hidden-project", makeEnv(), { Accept: "text/html" });
    expect(warn).toHaveBeenCalledTimes(1);
    const [, fields] = warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(String(fields.route)).not.toContain("ada");
    expect(String(fields.route)).not.toContain("hidden-project");
  });

  it("logs nothing for a fast request", async () => {
    serverTimingDeps.now = steppingClock(0);
    await get("/health", makeEnv());
    expect(warn).not.toHaveBeenCalled();
  });

  it("uses the module's own logger by default", () => {
    serverTimingDeps.logger = realDeps.logger;
    const logger = serverTimingDeps.logger();
    expect(serverTimingDeps.logger()).toBe(logger);
    expect(typeof logger.warn).toBe("function");
  });
});

describe("finishServerTiming", () => {
  function fastTiming(): ServerTiming {
    return new ServerTiming(() => 0);
  }

  it("leaves an existing Server-Timing header alone", () => {
    const res = new Response("x", { headers: { [SERVER_TIMING_HEADER]: "upstream;dur=1" } });
    const out = finishServerTiming(res, fastTiming(), "GET");
    expect(out.headers.get(SERVER_TIMING_HEADER)).toBe("upstream;dur=1");
  });

  it("copies a response whose headers are immutable, keeping its status", () => {
    const res = Response.redirect("https://stratum.test/elsewhere", 302);
    const out = finishServerTiming(res, fastTiming(), "GET");
    expect(out).not.toBe(res);
    expect(out.status).toBe(302);
    expect(out.headers.get("Location")).toBe("https://stratum.test/elsewhere");
    expect(out.headers.get(SERVER_TIMING_HEADER)).toMatch(FULL_HEADER);
  });

  it("leaves WebSocket upgrades untouched", () => {
    const upgrade = { status: 101, headers: new Headers() } as unknown as Response;
    expect(finishServerTiming(upgrade, fastTiming(), "GET")).toBe(upgrade);
    expect(upgrade.headers.has(SERVER_TIMING_HEADER)).toBe(false);
    const socket = { status: 200, webSocket: {}, headers: new Headers() } as unknown as Response;
    expect(finishServerTiming(socket, fastTiming(), "GET")).toBe(socket);
    expect(socket.headers.has(SERVER_TIMING_HEADER)).toBe(false);
  });

  it("formats at most one decimal, and the total alone at 400 and up", () => {
    const totals = { d1: 12.345, artifacts: 0, github: 3.05, render: 1, total: 20.06 };
    expect(formatServerTiming(totals, 200)).toBe(
      "d1;dur=12.3, artifacts;dur=0, github;dur=3.1, render;dur=1, total;dur=20.1",
    );
    expect(formatServerTiming(totals, 302)).toMatch(FULL_HEADER);
    expect(formatServerTiming(totals, 404)).toBe("total;dur=20.1");
    expect(formatServerTiming(totals, 500)).toMatch(TOTAL_ONLY);
  });
});

describe("ServerTiming", () => {
  it("counts busy time, so parallel calls are not counted twice", () => {
    let t = 0;
    const timing = new ServerTiming(() => t);
    const a = timing.begin("d1");
    t = 10;
    const b = timing.begin("d1");
    t = 30;
    a();
    a(); // ending twice changes nothing
    t = 50;
    b();
    t = 60;
    expect(timing.totals()).toEqual({ d1: 50, artifacts: 0, github: 0, render: 0, total: 60 });
  });

  it("counts a call still in flight up to now", () => {
    let t = 0;
    const timing = new ServerTiming(() => t);
    timing.begin("github");
    t = 25;
    expect(timing.totals().github).toBe(25);
  });

  it("defaults to the module clock", () => {
    serverTimingDeps.now = () => 7;
    expect(new ServerTiming().start).toBe(7);
  });
});

describe("timedD1", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("times first/all/run/raw and counts each as a query, returning the same promise", async () => {
    let t = 0;
    const timing = new ServerTiming(() => t);
    const pending = deferred<{ n: number }>();
    interface FakeStmt {
      bind: (...args: unknown[]) => FakeStmt;
      first: () => Promise<{ n: number }>;
      all: () => Promise<unknown>;
      run: () => Promise<unknown>;
      raw: () => Promise<unknown>;
    }
    const stmt: FakeStmt = {
      bind: vi.fn((..._args: unknown[]) => stmt),
      first: vi.fn(() => pending.promise),
      all: vi.fn(async () => ({ results: [] })),
      run: vi.fn(async () => ({ success: true })),
      raw: vi.fn(async () => []),
    };
    const db = { prepare: vi.fn((_sql: string) => stmt) };
    const timed = timedD1(db, timing);
    const first = timed.prepare("SELECT 1").bind(1).first();
    expect(first).toBe(pending.promise);
    t = 30;
    pending.resolve({ n: 1 });
    expect(await first).toEqual({ n: 1 });
    const s = timed.prepare("SELECT 2");
    await s.all();
    await s.run();
    await s.raw();
    expect(timing.d1Queries).toBe(4);
    expect(timing.totals().d1).toBe(30);
    expect(db.prepare).toHaveBeenCalledWith("SELECT 1");
  });

  it("stops the clock on a rejected or throwing statement and passes the error on", async () => {
    let t = 0;
    const timing = new ServerTiming(() => t);
    const pending = deferred<never>();
    const stmt = {
      first: () => pending.promise,
      run: () => {
        t += 5;
        throw new Error("boom");
      },
    };
    const timed = timedD1({ prepare: (_sql: string) => stmt }, timing);
    const first = timed.prepare("x").first();
    t = 10;
    pending.reject(new Error("no such table"));
    await expect(first).rejects.toThrow("no such table");
    expect(() => timed.prepare("y").run()).toThrow("boom");
    expect(timing.totals().d1).toBe(15);
    expect(timing.d1Queries).toBe(2);
  });

  it("hands a batch the real statements and counts each one", async () => {
    const timing = new ServerTiming(() => 0);
    const real = [{ id: 1 }, { id: 2 }];
    let i = 0;
    const db = {
      prepare: (_sql: string) => real[i++],
      batch: vi.fn(async (stmts: unknown) =>
        Array.isArray(stmts) ? stmts.map(() => ({ success: true })) : [],
      ),
      exec: vi.fn(async (_sql: string) => ({ count: 1 })),
    };
    const timed = timedD1(db, timing);
    const a = timed.prepare("A");
    const b = timed.prepare("B");
    expect(a).not.toBe(real[0]);
    await timed.batch([a, b, { raw: true }]);
    expect(db.batch).toHaveBeenCalledWith([real[0], real[1], { raw: true }]);
    await timed.exec("CREATE TABLE t (x)");
    expect(timing.d1Queries).toBe(4);
    await (timed.batch as unknown as (x: unknown) => Promise<unknown>)("not an array");
    expect(timing.d1Queries).toBe(5);
  });

  it("works against the real SQLite-backed D1, batch included", async () => {
    const timing = new ServerTiming(() => 0);
    const { db } = makeSqliteD1();
    const timed = timedD1(db, timing);
    const row = await timed.prepare("SELECT ? AS n").bind(2).first<{ n: number }>();
    expect(row).toEqual({ n: 2 });
    const results = await timed.batch([timed.prepare("SELECT 1 AS one")]);
    expect(results).toHaveLength(1);
    expect(timing.d1Queries).toBe(2);
  });

  it("times a session from withSession", async () => {
    const timing = new ServerTiming(() => 0);
    const stmt = { first: async () => null };
    const session = { prepare: (_sql: string) => stmt };
    const db = { withSession: vi.fn(() => session) };
    const timed = timedD1(db, timing);
    await timed.withSession().prepare("SELECT 1").first();
    expect(timing.d1Queries).toBe(1);
  });

  it("calls every other method on the database itself, private fields intact", () => {
    class FakeD1 {
      #secret = "inside";
      dump() {
        return this.#secret;
      }
      prepare() {
        return "not an object";
      }
      readonly label = "plain";
    }
    const timing = new ServerTiming(() => 0);
    const timed = timedD1(new FakeD1(), timing);
    expect(timed.dump()).toBe("inside");
    expect(timed.dump).toBe(timed.dump); // cached wrapper
    expect(timed.label).toBe("plain");
    expect(timed.prepare()).toBe("not an object");
    expect(timedD1(undefined, timing)).toBeUndefined();
  });

  it("returns a frozen own method as itself", () => {
    const method = () => "x";
    const db = {};
    Object.defineProperty(db, "frozen", { value: method, configurable: false, writable: false });
    const timed = timedD1(db, new ServerTiming(() => 0)) as { frozen: () => string };
    expect(timed.frozen).toBe(method);
  });
});

describe("timedArtifacts", () => {
  it("times namespace calls and the calls on the repo handles get returns", async () => {
    let t = 0;
    const timing = new ServerTiming(() => t);
    const disposed = vi.fn();
    class Repo {
      #name = "r";
      readFile() {
        t += 7;
        return Promise.resolve(new Blob(["x"]));
      }
      [Symbol.dispose]() {
        disposed(this.#name);
      }
    }
    // biome-ignore lint/suspicious/noThenProperty: an RPC property is thenable
    const remote = Object.assign(() => "callable", { then: () => undefined });
    const repo = Object.assign(new Repo(), { remote });
    const ns = {
      get: vi.fn(async (_name: string) => repo),
      create: vi.fn(async (_name: string) => {
        t += 3;
        return { name: "n" };
      }),
      delete: vi.fn(async (_name: string) => true),
      import: vi.fn(async () => ({ name: "i" })),
      list: vi.fn(async () => []),
    };
    const timed = timedArtifacts(ns, timing);
    const handle = await timed.get("r");
    expect(handle).not.toBe(repo);
    await handle.readFile();
    handle[Symbol.dispose]();
    expect(disposed).toHaveBeenCalledWith("r");
    // An RPC stub's callable-and-awaitable property is handed back as it is.
    expect(handle.remote).toBe(remote);
    await timed.create("n");
    await timed.delete("n");
    await timed.import();
    await timed.list();
    expect(timing.totals().artifacts).toBe(10);
  });

  it("wraps a repo handed back without a promise, and leaves a missing one", () => {
    const timing = new ServerTiming(() => 0);
    const repo = { info: () => "info" };
    const timed = timedArtifacts({ get: (name: string) => (name ? repo : null) }, timing);
    expect(timed.get("r")?.info()).toBe("info");
    expect(timed.get("")).toBeNull();
    expect(timedArtifacts(null, timing)).toBeNull();
  });
});

describe("untimed", () => {
  it("gives the object behind a timing wrapper, and anything else as it is", () => {
    const timing = new ServerTiming(() => 0);
    const db = { prepare: () => ({ first: async () => null }) };
    const timed = timedD1(db, timing);
    expect(untimed(timed)).toBe(db);
    expect(untimed(db)).toBe(db);
    expect(untimed(null)).toBeNull();
    expect(untimed("text")).toBe("text");
  });
});

describe("timedEnv", () => {
  it("wraps DB and ARTIFACTS on a shallow copy", () => {
    const timing = new ServerTiming(() => 0);
    const env = { DB: { prepare: () => null }, ARTIFACTS: { get: () => null }, OTHER: 1 };
    const out = timedEnv(env, timing);
    expect(out).not.toBe(env);
    expect(out?.DB).not.toBe(env.DB);
    expect(out?.ARTIFACTS).not.toBe(env.ARTIFACTS);
    expect(out?.OTHER).toBe(1);
    expect(timedEnv({ OTHER: 2 } as { OTHER: number; DB?: unknown }, timing)).toEqual({
      OTHER: 2,
    });
    expect(timedEnv(undefined, timing)).toBeUndefined();
  });
});

describe("fetch timing", () => {
  it("classifies GitHub and Artifacts git hosts only", () => {
    expect(fetchTimingKind("https://api.github.com/repos/a/b")).toBe("github");
    expect(fetchTimingKind(new URL("https://GitHub.com/login/oauth"))).toBe("github");
    expect(fetchTimingKind(new Request("https://x.artifacts.cloudflare.net/r.git"))).toBe(
      "artifacts",
    );
    expect(fetchTimingKind("https://evil-github.com/")).toBeNull();
    expect(fetchTimingKind("https://api.github.com.evil.test/")).toBeNull();
    expect(fetchTimingKind("https://example.com/")).toBeNull();
    expect(fetchTimingKind("not a url")).toBeNull();
    expect(fetchTimingKind({ url: "https://api.github.com/" })).toBeNull();
  });

  it("times GitHub fetches made during a request, and nothing else", async () => {
    let t = 0;
    serverTimingDeps.now = () => t;
    const calls: unknown[] = [];
    const target = {
      fetch: vi.fn(async function (this: unknown, input: unknown) {
        calls.push(this);
        t += String(input).includes("github") ? 40 : 1000;
        return new Response("ok");
      }) as unknown as typeof fetch,
    };
    const original = target.fetch;
    installFetchTiming(target);
    const installed = target.fetch;
    installFetchTiming(target); // idempotent
    expect(target.fetch).toBe(installed);
    expect(installed).not.toBe(original);

    // The wrapper finds the request through Hono's context storage, as in the app.
    const app = new Hono();
    app.use("*", contextStorage());
    app.get("/x", async (c) => {
      await target.fetch("https://api.github.com/user");
      await target.fetch("https://example.com/other");
      await target.fetch("https://r.artifacts.cloudflare.net/git-upload-pack", {
        method: "POST",
      });
      return c.text("done");
    });
    const request = new Request(`${ORIGIN}/x`);
    const res = await withServerTiming(request, () => app.fetch(request));
    const timings = durs(res.headers.get(SERVER_TIMING_HEADER));
    expect(timings.github).toBe(40);
    expect(timings.artifacts).toBe(1000);
    expect(calls.every((self) => self === target)).toBe(true);

    // Outside a request the wrapper calls straight through.
    expect(currentServerTiming()).toBeUndefined();
    const before = t;
    await target.fetch("https://api.github.com/user");
    expect(t).toBe(before + 40);
    expect(original).toHaveBeenCalledTimes(4);
  });

  it("times a sub-request's fetches on the request it was dispatched from", async () => {
    let t = 0;
    serverTimingDeps.now = () => t;
    const target = {
      fetch: vi.fn(async () => {
        t += 15;
        return new Response("ok");
      }) as unknown as typeof fetch,
    };
    installFetchTiming(target);
    // A second app with its own context store, as mcp/dispatch.ts has.
    const api = new Hono();
    api.use("*", contextStorage());
    api.get("/sub", async (c) => {
      await target.fetch("https://api.github.com/repos/a/b");
      return c.text("sub");
    });
    const app = new Hono();
    app.use("*", contextStorage());
    app.get("/outer", async (c) => {
      const sub = new Request(`${ORIGIN}/sub`);
      shareServerTiming(sub);
      await api.fetch(sub);
      return c.text("outer");
    });
    const request = new Request(`${ORIGIN}/outer`);
    const res = await withServerTiming(request, () => app.fetch(request));
    expect(durs(res.headers.get(SERVER_TIMING_HEADER)).github).toBe(15);
    // Outside a request there is nothing to share.
    expect(() => shareServerTiming(new Request(`${ORIGIN}/sub`))).not.toThrow();
  });

  it("does nothing to a target without fetch", () => {
    const target = {} as { fetch: typeof fetch };
    installFetchTiming(target);
    expect(target.fetch).toBeUndefined();
  });
});

describe("serverTimingMiddleware and requestRoute", () => {
  it("passes straight through outside a timed request", async () => {
    const app = new Hono();
    app.use("*", serverTimingMiddleware);
    app.get("/p/:id", (c) => c.html("<p>hi</p>"));
    const res = await app.request("/p/1");
    expect(await res.text()).toBe("<p>hi</p>");
    expect(res.headers.has(SERVER_TIMING_HEADER)).toBe(false);
  });

  it("records the route pattern inside a timed request", async () => {
    const app = new Hono();
    app.use("*", serverTimingMiddleware);
    app.get("/p/:id", (c) => c.html("<p>hi</p>"));
    let route = "";
    const request = new Request(`${ORIGIN}/p/42`);
    await withServerTiming(request, async (timing) => {
      const res = await app.fetch(request);
      route = timing.route;
      return res;
    });
    expect(route).toBe("/p/:id");
  });

  it("falls back to * when routing never matched", () => {
    expect(requestRoute({} as never)).toBe("*");
  });

  it("finds no accumulator for a context it was not given", () => {
    expect(serverTimingFor(undefined)).toBeUndefined();
    expect(serverTimingFor({ req: {} } as never)).toBeUndefined();
  });
});

describe("scheduled and queue handlers", () => {
  it("still run, untimed", async () => {
    const waitUntil = vi.fn();
    await worker.scheduled(
      { cron: "0 0 31 2 *", scheduledTime: 0 } as unknown as ScheduledEvent,
      {} as Env,
      { waitUntil, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    const batch = {
      queue: "some-other-queue",
      messages: [],
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    };
    await worker.queue(batch as never, {} as Env);
    expect(batch.ackAll).toHaveBeenCalled();
    expect(currentServerTiming()).toBeUndefined();
  });
});
