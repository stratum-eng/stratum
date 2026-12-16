/**
 * Small Cloudflare REST client shared by the account-move scripts (SI-170).
 *
 * Tokens come only from the caller (who reads them from environment
 * variables). They go in the Authorization header and nowhere else: never in a
 * URL, never in a log line, never in an error message. Errors carry the HTTP
 * status and Cloudflare's own error codes and messages, which do not echo the
 * token.
 */

export const API_BASE = "https://api.cloudflare.com/client/v4";

/** Cloudflare account ids are 32 lowercase hex characters. */
const ACCOUNT_ID = /^[0-9a-f]{32}$/;

/**
 * Read a required environment variable, or throw naming the variable (never
 * its value).
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @returns {string}
 */
export function requireEnv(env, name) {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing environment variable ${name}`);
  }
  return value.trim();
}

/**
 * @param {string} value
 * @param {string} name Variable name, for the error message.
 * @returns {string}
 */
export function checkedAccountId(value, name) {
  if (!ACCOUNT_ID.test(value)) {
    throw new Error(`${name} must be a 32-character lowercase hex Cloudflare account id`);
  }
  return value;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One request every 260 ms is about 1,150 per five minutes, under the REST API's 1,200. */
export const DEFAULT_MIN_INTERVAL_MS = 260;

/**
 * A request pacer. The REST API limit (1,200 requests per five minutes) is per
 * user, not per token or account, so every client a script makes must share
 * one pacer: the source and target tokens may well belong to the same person.
 *
 * @param {number} [minIntervalMs]
 * @returns {() => Promise<void>} Resolves when the next request may go.
 */
export function makePacer(minIntervalMs = DEFAULT_MIN_INTERVAL_MS) {
  // Callers queue on one chain and each is released at least minIntervalMs
  // after the previous release actually happened. Reserving slots in advance
  // instead would let a timer that fires late bunch the next requests together.
  let lastRelease = Number.NEGATIVE_INFINITY;
  let chain = Promise.resolve();
  return function paced() {
    const turn = chain.then(async () => {
      const wait = lastRelease + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastRelease = Date.now();
    });
    chain = turn.catch(() => {});
    return turn;
  };
}

/**
 * A client bound to one account and one token.
 *
 * Waits on `pacer` before every request (pass the same pacer to every client of
 * a run), and retries 429 and 5xx answers with backoff.
 *
 * @param {{ accountId: string, token: string, label: string,
 *   pacer: () => Promise<void>, fetchImpl?: typeof fetch }} opts
 */
export function cfClient({ accountId, token, label, pacer, fetchImpl = fetch }) {
  if (typeof pacer !== "function") throw new Error("cfClient needs a shared pacer");
  const paced = pacer;

  /**
   * @param {string} method
   * @param {string} path Path under /accounts/<id>, starting with "/".
   * @param {{ json?: unknown, raw?: boolean, allow404?: boolean }} [opts]
   */
  async function request(method, path, opts = {}) {
    const url = `${API_BASE}/accounts/${accountId}${path}`;
    const headers = { Authorization: `Bearer ${token}` };
    let body;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    }
    for (let attempt = 0; ; attempt++) {
      await paced();
      let res;
      try {
        res = await fetchImpl(url, { method, headers, body, redirect: "error" });
      } catch (error) {
        if (attempt < 4) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new Error(`${label}: ${method} request failed (${errorName(error)})`);
      }
      if (opts.allow404 && res.status === 404) return null;
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        const retryAfter = Number(res.headers.get("retry-after"));
        await sleep(
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt,
        );
        continue;
      }
      if (opts.raw) {
        if (!res.ok) throw new Error(`${label}: ${method} answered HTTP ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
      }
      let parsed;
      try {
        parsed = await res.json();
      } catch {
        throw new Error(`${label}: ${method} answered HTTP ${res.status} without JSON`);
      }
      if (!res.ok || parsed?.success === false) {
        throw new Error(`${label}: ${method} answered HTTP ${res.status}${describeErrors(parsed)}`);
      }
      return parsed;
    }
  }

  return { accountId, label, request };
}

/** Cloudflare's error codes and messages, which never contain the caller's token. */
export function describeErrors(parsed) {
  const errors = Array.isArray(parsed?.errors) ? parsed.errors : [];
  if (errors.length === 0) return "";
  const parts = errors
    .slice(0, 3)
    .map((e) => `${e?.code ?? "?"} ${String(e?.message ?? "").slice(0, 200)}`);
  return `: ${parts.join("; ")}`;
}

function errorName(error) {
  return error instanceof Error ? error.name : "unknown error";
}
