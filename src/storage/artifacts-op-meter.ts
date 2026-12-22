/**
 * Counts Stratum's own Cloudflare Artifacts operations by kind (SI-357), so
 * their cost can be read without a billing token.
 *
 * Artifacts bills per operation: 10,000 a month are included, then $0.15 per
 * 1,000. Not every call weighs the same: a read of repo content (files, trees,
 * commits, logs) counts as 1/100 of an operation, minting or revoking a token
 * as 1/5, and listing refs as nothing, since the pricing page does not list
 * it. {@link ARTIFACTS_OP_WEIGHTS} keeps those
 * figures in one table; nothing else here prices anything.
 *
 * Where the calls are counted:
 *
 * - The binding: {@link meteredEnv} wraps `env.ARTIFACTS` once where the
 *   environment enters the Worker (the `fetch`, `scheduled` and `queue`
 *   handlers in `src/index.ts`, and the constructors of the Durable Objects
 *   and the Workflow that read Artifacts: `RepoDO`, `MergeQueue`,
 *   `RepoEventsWorkflow`). The wrapped namespace counts `create`,
 *   `import` and `delete`, and every repo handle `get` returns counts its own calls.
 * - Git over HTTP: {@link fetchArtifactsGit} is the fetch every git request
 *   to an Artifacts remote goes through (the isomorphic-git client in
 *   `git-ops.ts` and the smart-HTTP proxy in `routes/git-http.ts`). It counts
 *   the `git-upload-pack` (clone or fetch) and `git-receive-pack` (push)
 *   requests to `*.artifacts.cloudflare.net`.
 *
 * One Analytics Engine data point per call, on the dataset already bound as
 * `ANALYTICS`; the daily evaluation health check reads them back through
 * Cloudflare's SQL API ({@link artifactsOpCounts}). A point holds only the
 * kind, the outcome, the weight and the environment: never a repo name, a
 * remote, a ref, a path or a token, since private projects' names must stay
 * out of analytics. No sampling. A write that fails is dropped and never
 * fails the call it counts. With `ANALYTICS` unbound nothing is wrapped and
 * nothing is written.
 */
import type { ArtifactsNamespace, ArtifactsRepo, Env } from "../types";

type AnalyticsEngineDataset = NonNullable<Env["ANALYTICS"]>;

/** The Artifacts operations Stratum counts. */
export type ArtifactsOpKind =
  | "repo-create"
  | "repo-delete"
  | "fork"
  | "token-mint"
  | "token-revoke"
  | "content-read"
  | "upload-pack"
  | "receive-pack"
  | "list-refs"
  | "tree-listing"
  | "log";

export type ArtifactsOpOutcome = "ok" | "error";

/**
 * Billed operations per call, from Cloudflare's Artifacts pricing page
 * (developers.cloudflare.com/artifacts/platform/pricing/): reads of repo
 * content (`readBlob`, `readCommit`, `readFile`, `readTree` in either form,
 * `readTreeAtPath` and `log`) count 100 to 1; minting or revoking a token 5 to
 * 1, so 1/5 each; creates, forks, deletes, pulls and pushes 1. `listRefs` is
 * not on the page, so it is counted at 0 and reported apart.
 */
export const ARTIFACTS_OP_WEIGHTS: Readonly<Record<ArtifactsOpKind, number>> = {
  "repo-create": 1,
  "repo-delete": 1,
  fork: 1,
  "token-mint": 0.2,
  "token-revoke": 0.2,
  "content-read": 0.01,
  "upload-pack": 1,
  "receive-pack": 1,
  "list-refs": 0,
  "tree-listing": 0.01,
  log: 0.01,
};

/** Operations included in a month before any is charged. */
export const ARTIFACTS_INCLUDED_OPS_PER_MONTH = 10_000;

/** Dollars per 1,000 billed operations past the included ones. */
export const ARTIFACTS_USD_PER_1000_OPS = 0.15;

/** The Analytics Engine index that marks an Artifacts operation's data point. */
export const ARTIFACTS_OP_INDEX = "artifacts-op";

/**
 * The dataset `ANALYTICS` writes to, as `wrangler.toml` names it in every
 * environment (the one native reads use too). Each point carries its
 * environment, since staging and production share it.
 */
export const ARTIFACTS_OP_DATASET = "stratum_requests";

interface Sink {
  dataset: AnalyticsEngineDataset;
  environment: string;
}

let sink: Sink | undefined;

/**
 * Where Artifacts operations are counted. Set by {@link meteredEnv} from the
 * environment's own binding; unset (tests, no `ANALYTICS`), nothing is counted.
 */
export function setArtifactsOpSink(
  dataset: AnalyticsEngineDataset | undefined,
  environment: string | undefined,
): void {
  sink = dataset ? { dataset, environment: environment?.trim() || "unknown" } : undefined;
}

/** Count one Artifacts operation. Never throws: counting must never change the call. */
export function recordArtifactsOp(kind: ArtifactsOpKind, outcome: ArtifactsOpOutcome): void {
  if (!sink) return;
  try {
    sink.dataset.writeDataPoint({
      indexes: [ARTIFACTS_OP_INDEX],
      blobs: [kind, outcome, sink.environment],
      doubles: [1, ARTIFACTS_OP_WEIGHTS[kind]],
    });
  } catch {
    // Analytics Engine drops a write it cannot take; so do we.
  }
}

/** Which kind a call is, from its arguments; null leaves it uncounted. */
type Classifier = (args: unknown[]) => ArtifactsOpKind | null;

const always =
  (kind: ArtifactsOpKind): Classifier =>
  () =>
    kind;

/** The namespace's counted methods. `get` and `list` are not counted. */
const NAMESPACE_OPS: Record<string, Classifier> = {
  create: always("repo-create"),
  // An import creates the repository it fills.
  import: always("repo-create"),
  delete: always("repo-delete"),
};

/** A repo handle's counted methods. `info` is not counted. */
const REPO_OPS: Record<string, Classifier> = {
  createToken: always("token-mint"),
  revokeToken: always("token-revoke"),
  fork: always("fork"),
  log: always("log"),
  readBlob: always("content-read"),
  readCommit: always("content-read"),
  readFile: always("content-read"),
  // One tree by hash and the path-and-ref listing (SI-349) are both tree
  // reads, billed alike; the kinds stay apart so the report shows which.
  readTree: (args) => (typeof args[0] === "string" ? "content-read" : "tree-listing"),
  readTreeAtPath: always("tree-listing"),
  listRefs: always("list-refs"),
};

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Calls `fn` on `target`, counting it once its result settles. A promise is
 * chained, so the caller sees the same value or the same rejection.
 */
function countedCall(
  target: object,
  fn: (...args: unknown[]) => unknown,
  args: unknown[],
  kind: ArtifactsOpKind,
  then?: (value: unknown) => unknown,
): unknown {
  let result: unknown;
  try {
    result = Reflect.apply(fn, target, args);
  } catch (error) {
    recordArtifactsOp(kind, "error");
    throw error;
  }
  if (isThenable(result)) {
    return Promise.resolve(result).then(
      (value) => {
        recordArtifactsOp(kind, "ok");
        return then ? then(value) : value;
      },
      (error: unknown) => {
        recordArtifactsOp(kind, "error");
        throw error;
      },
    );
  }
  recordArtifactsOp(kind, "ok");
  return then ? then(result) : result;
}

/** Wrappers this module made, so nothing is wrapped twice. */
const wrappers = new WeakSet<object>();

/**
 * `target` behind a Proxy that counts the methods `ops` names. Every other
 * method is called on `target` itself, so an RPC stub keeps its own `this`
 * (`Symbol.dispose` included); other properties read straight through, so a
 * method the target lacks still reads as missing. `wrap` post-processes a
 * method's result (the namespace's `get` wraps the repo it returns).
 *
 * An RPC stub's uncounted string-named property is returned as it is: on a
 * stub it is a callable that is also awaitable (`await handle.remote`), which
 * a plain wrapper function would not be, and it does not depend on `this`.
 */
function meter<T extends object>(
  target: T,
  ops: Record<string, Classifier>,
  wrap: Record<string, (value: unknown) => unknown> = {},
): T {
  const cache = new Map<PropertyKey, unknown>();
  const proxy = new Proxy(target, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop);
      if (typeof value !== "function") return value;
      // A frozen own method must read as itself (a Proxy invariant).
      const own = Object.getOwnPropertyDescriptor(obj, prop);
      if (own && !own.configurable && !own.writable) return value;
      const classify = typeof prop === "string" ? ops[prop] : undefined;
      const post = typeof prop === "string" ? wrap[prop] : undefined;
      if (!classify && !post && typeof prop === "string" && isThenable(value)) return value;
      const cached = cache.get(prop) as { fn: unknown; wrapper: unknown } | undefined;
      if (cached && cached.fn === value) return cached.wrapper;
      const fn = value as (...args: unknown[]) => unknown;
      const wrapper = (...args: unknown[]): unknown => {
        const kind = classify?.(args) ?? null;
        if (kind === null) {
          const result = Reflect.apply(fn, obj, args);
          if (!post) return result;
          return isThenable(result) ? Promise.resolve(result).then(post) : post(result);
        }
        return countedCall(obj, fn, args, kind, post);
      };
      cache.set(prop, { fn: value, wrapper });
      return wrapper;
    },
  });
  wrappers.add(proxy);
  return proxy;
}

/** A repo handle whose billed calls are counted. A missing handle is returned as is. */
export function meteredRepo<T>(repo: T): T {
  if (typeof repo !== "object" || repo === null || wrappers.has(repo)) return repo;
  return meter(repo as unknown as ArtifactsRepo, REPO_OPS) as unknown as T;
}

/** The Artifacts binding, counting its billed calls and those of the repos it hands out. */
export function meteredArtifacts(artifacts: ArtifactsNamespace): ArtifactsNamespace {
  if (wrappers.has(artifacts)) return artifacts;
  return meter(artifacts, NAMESPACE_OPS, { get: meteredRepo });
}

/**
 * `env` with its Artifacts binding counted, and the counts' sink set to its
 * `ANALYTICS` dataset. Without `ANALYTICS` (or without `ARTIFACTS`) `env`
 * comes back unchanged. The copy is shallow: every other binding is the same
 * object.
 */
export function meteredEnv<
  E extends Partial<Pick<Env, "ARTIFACTS" | "ANALYTICS" | "STRATUM_ENVIRONMENT">>,
>(env: E): E;
export function meteredEnv<
  E extends Partial<Pick<Env, "ARTIFACTS" | "ANALYTICS" | "STRATUM_ENVIRONMENT">>,
>(env: E | undefined): E | undefined;
export function meteredEnv<
  E extends Partial<Pick<Env, "ARTIFACTS" | "ANALYTICS" | "STRATUM_ENVIRONMENT">>,
>(env: E | undefined): E | undefined {
  if (!env) return env;
  setArtifactsOpSink(env.ANALYTICS, env.STRATUM_ENVIRONMENT);
  if (!env.ANALYTICS || !env.ARTIFACTS || wrappers.has(env.ARTIFACTS)) return env;
  return { ...env, ARTIFACTS: meteredArtifacts(env.ARTIFACTS) };
}

/**
 * The git service a request to an Artifacts remote calls, if it is one Stratum
 * counts: a POST to `…/git-upload-pack` or `…/git-receive-pack` on an
 * `*.artifacts.cloudflare.net` host. The ref advertisement (`GET …/info/refs`)
 * is not counted.
 */
export function artifactsGitOp(url: string, method: string | undefined): ArtifactsOpKind | null {
  if ((method ?? "GET").toUpperCase() !== "POST") return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || !parsed.hostname.endsWith(".artifacts.cloudflare.net")) {
    return null;
  }
  if (parsed.pathname.endsWith("/git-upload-pack")) return "upload-pack";
  if (parsed.pathname.endsWith("/git-receive-pack")) return "receive-pack";
  return null;
}

/**
 * `fetch`, counting a clone, fetch or push to an Artifacts remote
 * ({@link artifactsGitOp}): "ok" on a 2xx answer, "error" on any other answer
 * or a fetch that throws. Any other request is fetched uncounted.
 */
export async function fetchArtifactsGit(url: string, init: RequestInit): Promise<Response> {
  const kind = artifactsGitOp(url, init.method);
  if (kind === null) return fetch(url, init);
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    recordArtifactsOp(kind, "error");
    throw error;
  }
  recordArtifactsOp(kind, response.status >= 200 && response.status < 300 ? "ok" : "error");
  return response;
}

/** One kind's calls over the window the health check reads. */
export interface ArtifactsOpCount {
  kind: ArtifactsOpKind;
  calls: number;
  errors: number;
  /** Billed operations: calls times the kind's weight. */
  billed: number;
}

/**
 * Dollars for a 30-day month at `dailyBilledOps` a day: the month's billed
 * operations past the included 10,000, at $0.15 per 1,000. Never negative.
 */
export function projectArtifactsMonthlyUsd(dailyBilledOps: number): number {
  const monthly = Math.max(0, dailyBilledOps) * 30;
  const charged = Math.max(0, monthly - ARTIFACTS_INCLUDED_OPS_PER_MONTH);
  return (charged / 1000) * ARTIFACTS_USD_PER_1000_OPS;
}

const SQL_URL = (accountId: string) =>
  `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/analytics_engine/sql`;

const REQUEST_TIMEOUT_MS = 15_000;

const ENVIRONMENT_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

const KINDS = new Set<string>(Object.keys(ARTIFACTS_OP_WEIGHTS));

/**
 * The last day's Artifacts operations per kind for `environment`, from
 * Analytics Engine's SQL API. Needs the account id and a token with Account
 * Analytics Read; answers `{ ok: false, why }` without them or when the API
 * fails, so the health check can say why it has no numbers. Billed operations
 * are computed from the counts and {@link ARTIFACTS_OP_WEIGHTS}.
 */
export async function artifactsOpCounts(
  opts: { accountId: string; apiToken: string; environment: string },
  fetcher: typeof fetch = fetch,
): Promise<{ ok: true; counts: ArtifactsOpCount[] } | { ok: false; why: string }> {
  // The environment goes into the query text: the endpoint takes raw SQL with
  // no bound parameters, so it is checked against a narrow pattern first.
  if (!ENVIRONMENT_PATTERN.test(opts.environment)) {
    return { ok: false, why: "the environment name is not one the query can use" };
  }
  const query = `SELECT blob1 AS kind, blob2 AS outcome, SUM(_sample_interval) AS n
    FROM ${ARTIFACTS_OP_DATASET}
    WHERE index1 = '${ARTIFACTS_OP_INDEX}' AND blob3 = '${opts.environment}'
      AND timestamp > NOW() - INTERVAL '1' DAY
    GROUP BY kind, outcome
    FORMAT JSON`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher(SQL_URL(opts.accountId), {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.apiToken}` },
      body: query,
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, why: `analytics API answered HTTP ${response.status}` };
    const body = (await response.json()) as {
      data?: Array<{ kind?: unknown; outcome?: unknown; n?: unknown }>;
    };
    if (!Array.isArray(body.data)) return { ok: false, why: "analytics API answered without data" };
    const byKind = new Map<ArtifactsOpKind, ArtifactsOpCount>();
    for (const row of body.data) {
      const kind = String(row.kind ?? "");
      const n = Number(row.n);
      if (!KINDS.has(kind) || !Number.isFinite(n) || n < 0) continue;
      const known = kind as ArtifactsOpKind;
      const count = byKind.get(known) ?? { kind: known, calls: 0, errors: 0, billed: 0 };
      count.calls += n;
      if (row.outcome === "error") count.errors += n;
      count.billed = count.calls * ARTIFACTS_OP_WEIGHTS[known];
      byKind.set(known, count);
    }
    return {
      ok: true,
      counts: [...byKind.values()].sort((a, b) => a.kind.localeCompare(b.kind)),
    };
  } catch (error) {
    return {
      ok: false,
      why: `analytics API unreachable: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
