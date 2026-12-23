/**
 * Per-request timings (SI-453): a `Server-Timing` header on every response the
 * Worker's `fetch` handler returns, and one log line for a request slower than
 * {@link SLOW_REQUEST_MS}. See docs/developer/server-timing.md.
 *
 * How a request is scoped: the `fetch` handler in `src/index.ts` calls
 * {@link withServerTiming}, which makes one {@link ServerTiming} accumulator
 * for the request, keyed by its `Request` object. Bindings are wrapped per
 * request with the accumulator closed over ({@link timedEnv}: `DB` and
 * `ARTIFACTS`, the same way `meteredEnv` wraps Artifacts), so nothing global
 * is read for them. Global `fetch` cannot be wrapped per request, so
 * {@link installFetchTiming} wraps it once and the wrapper finds the request
 * it runs for through Hono's `contextStorage()` (an `AsyncLocalStorage` the
 * app already registers; `src/` may not import `node:async_hooks` itself):
 * `tryGetContext()` gives the Hono context, whose raw `Request` is the key.
 * Outside a request (scheduled jobs, queues) there is no context and nothing
 * is timed. The render timer ({@link serverTimingMiddleware}) has the context
 * in hand.
 *
 * Timing wraps the promises the code already makes: a wrapped call returns the
 * very promise the binding returned and only hangs a settle callback on it, so
 * no await is added to the request path.
 *
 * Each kind's figure is busy time: how long at least one call of that kind was
 * in flight, so calls run in parallel are not counted twice and a kind never
 * exceeds `total`. Kinds can overlap one another (an async component awaiting
 * D1 counts in both `render` and `d1`).
 *
 * Nothing per-user or per-resource goes in the header: names and numbers only.
 * A response with a status of 400 or more carries `total` alone (the latency
 * its caller measures anyway), so the breakdown cannot tell a hidden resource
 * from a missing one behind the same 404.
 */
import type { Context, MiddlewareHandler } from "hono";
import { tryGetContext } from "hono/context-storage";
import { routePath } from "hono/route";
import { createLogger, type Logger } from "./logger";

/** What a request's time is split into, besides its total. */
export type ServerTimingKind = "d1" | "artifacts" | "github" | "render";

export const SERVER_TIMING_KINDS: readonly ServerTimingKind[] = [
  "d1",
  "artifacts",
  "github",
  "render",
];

/** A request slower than this many milliseconds logs one line. */
export const SLOW_REQUEST_MS = 1000;

export const SERVER_TIMING_HEADER = "Server-Timing";

let slowLogger: Logger | undefined;

/**
 * The clock and the logger, as an object so tests can swap them. The clock is
 * `performance.now()`: in Workers it, like `Date.now()`, only advances across
 * I/O, so pure compute between two I/O calls reads as zero.
 */
export const serverTimingDeps: { now: () => number; logger: () => Logger } = {
  now: () => performance.now(),
  logger: () => {
    slowLogger ??= createLogger({ component: "server-timing" });
    return slowLogger;
  },
};

interface Busy {
  inFlight: number;
  since: number;
  total: number;
}

/** One request's accumulated timings. */
export class ServerTiming {
  readonly start: number;
  /** The matched route pattern, set once routing is done; never a raw path. */
  route = "*";
  /** D1 statements run (a batch counts each of its statements). */
  d1Queries = 0;
  private readonly clock: () => number;
  private readonly busy: Record<ServerTimingKind, Busy>;

  constructor(clock: () => number = serverTimingDeps.now) {
    this.clock = clock;
    this.start = clock();
    this.busy = {
      d1: { inFlight: 0, since: 0, total: 0 },
      artifacts: { inFlight: 0, since: 0, total: 0 },
      github: { inFlight: 0, since: 0, total: 0 },
      render: { inFlight: 0, since: 0, total: 0 },
    };
  }

  /** Marks one call of `kind` started; the returned function marks it done (once). */
  begin(kind: ServerTimingKind): () => void {
    const busy = this.busy[kind];
    if (busy.inFlight === 0) busy.since = this.clock();
    busy.inFlight += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      busy.inFlight -= 1;
      if (busy.inFlight === 0) busy.total += this.clock() - busy.since;
    };
  }

  /** Milliseconds per kind and in total, so far. A call still in flight counts up to now. */
  totals(): Record<ServerTimingKind | "total", number> {
    const now = this.clock();
    const out = { total: Math.max(0, now - this.start) } as Record<
      ServerTimingKind | "total",
      number
    >;
    for (const kind of SERVER_TIMING_KINDS) {
      const busy = this.busy[kind];
      out[kind] = Math.max(0, busy.total + (busy.inFlight > 0 ? now - busy.since : 0));
    }
    return out;
  }
}

/** Each request's accumulator, by the `Request` the `fetch` handler was given. */
const timings = new WeakMap<Request, ServerTiming>();

/** The accumulator of the request `c` answers, if it is timed. */
export function serverTimingFor(c: Context | undefined): ServerTiming | undefined {
  const raw = c?.req?.raw;
  return raw ? timings.get(raw) : undefined;
}

/**
 * The accumulator of the request this code runs for, if any: read through
 * Hono's context storage, so only inside the app after `contextStorage()`.
 */
export function currentServerTiming(): ServerTiming | undefined {
  return serverTimingFor(tryGetContext());
}

/**
 * Times a sub-request the app dispatches to another Hono app with its own
 * context store (the MCP tool calls in `mcp/dispatch.ts`) on the request it
 * was dispatched from, so its GitHub and Artifacts git fetches still count.
 */
export function shareServerTiming(subRequest: Request): void {
  const timing = currentServerTiming();
  if (timing) timings.set(subRequest, timing);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Runs `call`, timing it as `kind`. A promise result is returned as it is,
 * with a settle callback hung on it, so the caller awaits exactly what it
 * would have awaited.
 */
function timed<T>(timing: ServerTiming, kind: ServerTimingKind, call: () => T): T {
  const end = timing.begin(kind);
  let result: T;
  try {
    result = call();
  } catch (error) {
    end();
    throw error;
  }
  if (isThenable(result)) result.then(end, end);
  else end();
  return result;
}

/** Every timing Proxy this module made, mapped to the object it wraps. */
const timedTargets = new WeakMap<object, object>();

/**
 * The binding (or statement, or repo handle) a timing Proxy wraps; anything
 * else comes back as it is. For a check that a value is "the request's `DB`".
 */
export function untimed<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  return (timedTargets.get(value) ?? value) as T;
}

/**
 * `target` behind a Proxy whose methods named in `methods` go through
 * `methods[name](fn, args)`; every other method is called on `target` itself,
 * so a class with private fields or an RPC stub keeps its own `this`.
 * A string-named property of an RPC stub that is callable and awaitable is
 * returned as it is (see `meter` in storage/artifacts-op-meter.ts).
 */
function intercept<T extends object>(
  target: T,
  methods: Record<string, (fn: (...args: unknown[]) => unknown, args: unknown[]) => unknown>,
): T {
  const cache = new Map<PropertyKey, { fn: unknown; wrapper: unknown }>();
  const proxy = new Proxy(target, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop);
      if (typeof value !== "function") return value;
      // A frozen own method must read as itself (a Proxy invariant).
      const own = Object.getOwnPropertyDescriptor(obj, prop);
      if (own && !own.configurable && !own.writable) return value;
      const handler = typeof prop === "string" ? methods[prop] : undefined;
      if (!handler && typeof prop === "string" && isThenable(value)) return value;
      const cached = cache.get(prop);
      if (cached && cached.fn === value) return cached.wrapper;
      const fn = (...args: unknown[]): unknown => Reflect.apply(value, obj, args);
      const wrapper = handler ? (...args: unknown[]) => handler(fn, args) : fn;
      cache.set(prop, { fn: value, wrapper });
      return wrapper;
    },
  });
  timedTargets.set(proxy, target);
  return proxy;
}

// --- D1 ---------------------------------------------------------------------

function timedStatement<S>(statement: S, timing: ServerTiming): S {
  if (typeof statement !== "object" || statement === null) return statement;
  const query = (fn: (...args: unknown[]) => unknown, args: unknown[]) => {
    timing.d1Queries += 1;
    return timed(timing, "d1", () => fn(...args));
  };
  return intercept(statement as unknown as object, {
    bind: (fn, args) => timedStatement(fn(...args), timing),
    first: query,
    all: query,
    run: query,
    raw: query,
  }) as unknown as S;
}

/**
 * A D1 database (or a session from its `withSession`) whose statements are
 * timed as `d1` on `timing`, and counted. A batch is handed the real
 * statements, since D1 reads their internals.
 */
export function timedD1<D>(db: D, timing: ServerTiming): D {
  if (typeof db !== "object" || db === null) return db;
  return intercept(db as unknown as object, {
    prepare: (fn, args) => timedStatement(fn(...args), timing),
    batch: (fn, args) => {
      const [statements, ...rest] = args;
      const real = Array.isArray(statements) ? statements.map(untimed) : statements;
      timing.d1Queries += Array.isArray(statements) ? statements.length : 1;
      return timed(timing, "d1", () => fn(real, ...rest));
    },
    exec: (fn, args) => {
      timing.d1Queries += 1;
      return timed(timing, "d1", () => fn(...args));
    },
    withSession: (fn, args) => timedD1(fn(...args), timing),
  }) as unknown as D;
}

// --- Artifacts --------------------------------------------------------------

const ARTIFACTS_REPO_METHODS = [
  "info",
  "log",
  "readTree",
  "readTreeAtPath",
  "readBlob",
  "readCommit",
  "readFile",
  "listRefs",
  "createToken",
  "revokeToken",
  "fork",
];

function timedRepo<R>(repo: R, timing: ServerTiming): R {
  if (typeof repo !== "object" || repo === null) return repo;
  const methods: Record<string, (fn: (...args: unknown[]) => unknown, args: unknown[]) => unknown> =
    {};
  for (const name of ARTIFACTS_REPO_METHODS) {
    methods[name] = (fn, args) => timed(timing, "artifacts", () => fn(...args));
  }
  return intercept(repo as unknown as object, methods) as unknown as R;
}

/**
 * The Artifacts binding with its calls timed as `artifacts` on `timing`: the
 * namespace's `get`, `create`, `delete`, `import` and `list`, and the calls on
 * the repo handles `get` hands out.
 */
export function timedArtifacts<A>(artifacts: A, timing: ServerTiming): A {
  if (typeof artifacts !== "object" || artifacts === null) return artifacts;
  const call = (fn: (...args: unknown[]) => unknown, args: unknown[]) =>
    timed(timing, "artifacts", () => fn(...args));
  return intercept(artifacts as unknown as object, {
    get: (fn, args) => {
      const result = timed(timing, "artifacts", () => fn(...args));
      return isThenable(result)
        ? Promise.resolve(result).then((repo) => timedRepo(repo, timing))
        : timedRepo(result, timing);
    },
    create: call,
    delete: call,
    import: call,
    list: call,
  }) as unknown as A;
}

/** `env` with `DB` and `ARTIFACTS` timed on `timing`. A shallow copy; `env` itself is untouched. */
export function timedEnv<E extends { DB?: unknown; ARTIFACTS?: unknown }>(
  env: E | undefined,
  timing: ServerTiming,
): E | undefined {
  if (!env) return env;
  const out = { ...env };
  if (env.DB) out.DB = timedD1(env.DB, timing);
  if (env.ARTIFACTS) out.ARTIFACTS = timedArtifacts(env.ARTIFACTS, timing);
  return out;
}

// --- fetch ------------------------------------------------------------------

const GITHUB_HOSTS = new Set(["github.com", "api.github.com"]);

/** Which kind a fetch to `input` is timed as, from its host alone; null leaves it untimed. */
export function fetchTimingKind(input: unknown): ServerTimingKind | null {
  let url: string;
  if (typeof input === "string") url = input;
  else if (input instanceof URL) url = input.href;
  else if (input instanceof Request) url = input.url;
  else return null;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (GITHUB_HOSTS.has(host)) return "github";
  if (host.endsWith(".artifacts.cloudflare.net")) return "artifacts";
  return null;
}

const timedFetches = new WeakSet<object>();

/**
 * Wraps `target.fetch` once so a fetch to GitHub or to an Artifacts git remote
 * made during a request is timed on that request's accumulator. Outside a
 * request, and for every other host, the call goes straight through. The
 * original is called with `target` as `this`, as Workers requires.
 */
export function installFetchTiming(target: { fetch: typeof fetch } = globalThis): void {
  const inner = target.fetch;
  if (typeof inner !== "function" || timedFetches.has(inner)) return;
  const wrapper = function fetch(
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> {
    const call = () => Reflect.apply(inner, target, [input, init]) as Promise<Response>;
    const timing = currentServerTiming();
    if (!timing) return call();
    const kind = fetchTimingKind(input);
    return kind ? timed(timing, kind, call) : call();
  };
  timedFetches.add(wrapper);
  target.fetch = wrapper as typeof fetch;
}

// --- render and route ---------------------------------------------------------

/** The matched route pattern, or `"*"` when routing never matched one. */
export function requestRoute(c: Context): string {
  try {
    return routePath(c) || "*";
  } catch {
    return "*";
  }
}

/**
 * Times `c.html` (the JSX and HTML render, async components included) as
 * `render`, and records the route pattern once the request is answered.
 * Registered first, so its `finally` runs after every other middleware.
 */
export const serverTimingMiddleware: MiddlewareHandler = async (c, next) => {
  const timing = serverTimingFor(c);
  if (!timing) return next();
  const html = c.html;
  c.html = ((...args: Parameters<typeof html>) =>
    timed(timing, "render", () => html(...args))) as typeof html;
  try {
    await next();
  } finally {
    timing.route = requestRoute(c);
  }
};

// --- the header and the log line ----------------------------------------------

function ms(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * The header's value: every kind and `total` for a response below 400, `total`
 * alone otherwise. Names and numbers only.
 */
export function formatServerTiming(
  totals: Record<ServerTimingKind | "total", number>,
  status: number,
): string {
  const names: Array<ServerTimingKind | "total"> =
    status < 400 ? [...SERVER_TIMING_KINDS, "total"] : ["total"];
  return names.map((name) => `${name};dur=${ms(totals[name])}`).join(", ");
}

/**
 * Logs the slow-request line if the request took over {@link SLOW_REQUEST_MS},
 * then returns `response` with the header set. A WebSocket upgrade (101) and a
 * response that already carries the header are returned untouched; a response
 * with immutable headers is copied first.
 */
export function finishServerTiming(
  response: Response,
  timing: ServerTiming,
  method: string,
): Response {
  const totals = timing.totals();
  if (totals.total > SLOW_REQUEST_MS) {
    serverTimingDeps.logger().warn("Slow request", {
      route: timing.route,
      method,
      status: response.status,
      total_ms: ms(totals.total),
      d1_ms: ms(totals.d1),
      artifacts_ms: ms(totals.artifacts),
      github_ms: ms(totals.github),
      render_ms: ms(totals.render),
      d1_queries: timing.d1Queries,
    });
  }
  if (response.status === 101 || (response as { webSocket?: unknown }).webSocket) return response;
  if (response.headers.has(SERVER_TIMING_HEADER)) return response;
  const value = formatServerTiming(totals, response.status);
  try {
    response.headers.set(SERVER_TIMING_HEADER, value);
    return response;
  } catch {
    const copy = new Response(response.body, response);
    copy.headers.set(SERVER_TIMING_HEADER, value);
    return copy;
  }
}

/**
 * Runs one request's handling with a fresh accumulator in scope, then finishes
 * its response ({@link finishServerTiming}). `run` gets the accumulator to
 * wrap the request's bindings with ({@link timedEnv}).
 */
export function withServerTiming(
  request: Request,
  run: (timing: ServerTiming) => Response | Promise<Response>,
): Promise<Response> {
  const timing = new ServerTiming();
  timings.set(request, timing);
  return Promise.resolve(run(timing)).then((response) =>
    finishServerTiming(response, timing, request.method),
  );
}
