/**
 * Writes to Cloudflare Flagship through its REST API (SI-264), for a flip on
 * `/admin/flags` while production reads flags from Flagship.
 *
 * Endpoints, from Cloudflare's API reference (developers.cloudflare.com/api/
 * resources/flagship, Flagship apps > flags):
 *   GET  /accounts/{account_id}/flagship/apps/{app_id}/flags/{flag_key}
 *   PUT  /accounts/{account_id}/flagship/apps/{app_id}/flags/{flag_key}   (replaces the whole flag)
 *   POST /accounts/{account_id}/flagship/apps/{app_id}/flags              (creates one)
 *
 * Setting a value means: serve that variation by default and enable the flag.
 * The flag's targeting rules are kept as they are; per-org overrides under
 * Flagship are edited in Flagship's dashboard. A value no variation holds yet
 * is added as a new variation.
 *
 * Concurrent edits (SI-267). The API has no PATCH and no precondition: no
 * version, ETag or If-Match on a flag (a flag carries only `updated_at` and
 * `updated_by`), and Wrangler's own `flags update` is the same read, change,
 * PUT-the-whole-flag cycle. So a PUT always sends back the rules it read. To
 * keep an edit made in Flagship's dashboard at the same moment from being lost
 * silently, the flag is read back after the PUT: when its rules are no longer
 * the ones this write read and sent, or it no longer serves this value by
 * default, the write still counts but carries a warning for the administrator
 * to check the flag in the dashboard. An edit that reaches Flagship inside the
 * one round trip between the read and the PUT is replaced by the PUT and cannot
 * be seen afterwards; the dashboard's own change history shows it.
 *
 * The host is a constant and every path segment is either configuration or a
 * registry flag name, so nothing a request carries chooses where this calls.
 * The token goes in the Authorization header and nowhere else: it is never
 * logged, returned or put in an error message.
 */
import type { StoredFlagValue } from "../storage/flag-store";

const FLAGSHIP_API_BASE = "https://api.cloudflare.com/client/v4";
const TIMEOUT_MS = 5_000;
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;
const APP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FLAG_KEY = /^[a-z0-9-]{1,64}$/;

export interface FlagshipApiConfig {
  accountId: string;
  appId: string;
  token: string;
}

/** Why a write that Flagship took still needs the administrator to look. */
export interface FlagshipWriteWarning {
  /**
   * `rules-changed`: the rules read back are not the ones this write sent.
   * `value-replaced`: Flagship no longer serves this value by default, or the flag is disabled.
   * `unverified`: the flag could not be read back.
   */
  kind: "rules-changed" | "value-replaced" | "unverified";
  /** Safe to show an administrator: names no secret and echoes no response body. */
  message: string;
}

export type FlagshipWriteResult =
  | { ok: true; warning?: FlagshipWriteWarning }
  | {
      ok: false;
      /** Safe to show an administrator: names no secret and echoes no response body. */
      message: string;
    };

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

interface FlagshipFlag {
  key: string;
  enabled: boolean;
  default_variation: string;
  variations: Record<string, unknown>;
  rules: unknown[];
  description?: string | null;
  metadata?: Record<string, unknown> | null;
  public?: boolean;
}

/** Whether the ids are usable in a Flagship API path. */
export function flagshipConfigUsable(accountId: string, appId: string): boolean {
  return ACCOUNT_ID.test(accountId) && APP_ID.test(appId);
}

function flagsUrl(config: FlagshipApiConfig, key?: string): string {
  const base = `${FLAGSHIP_API_BASE}/accounts/${encodeURIComponent(config.accountId)}/flagship/apps/${encodeURIComponent(config.appId)}/flags`;
  return key === undefined ? base : `${base}/${encodeURIComponent(key)}`;
}

function headers(config: FlagshipApiConfig): Record<string, string> {
  return { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" };
}

/** A variation name for a new value: readable where it can be, a hash where not. */
async function variationName(value: StoredFlagValue, taken: Set<string>): Promise<string> {
  if (typeof value === "boolean") {
    const name = value ? "on" : "off";
    if (!taken.has(name)) return name;
  }
  const text = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (text !== "" && text.length <= 48 && !taken.has(text)) return text;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value))),
  );
  const hex = [...digest.slice(0, 6)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `value-${hex}`;
}

function isFlag(value: unknown): value is FlagshipFlag {
  if (typeof value !== "object" || value === null) return false;
  const flag = value as Record<string, unknown>;
  return (
    typeof flag.key === "string" &&
    typeof flag.default_variation === "string" &&
    typeof flag.variations === "object" &&
    flag.variations !== null &&
    Array.isArray(flag.rules)
  );
}

/** JSON with object keys sorted, so two equal rule sets compare equal as text. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === "object" && inner !== null && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : inner,
  );
}

const WARNINGS: Record<FlagshipWriteWarning["kind"], string> = {
  "rules-changed":
    "Saved in Flagship, but this flag's targeting rules there changed while it was being saved. Check them in the Flagship dashboard.",
  "value-replaced":
    "Saved in Flagship, but the flag was changed there at the same moment and no longer serves this value by default. Check it in the Flagship dashboard, then save again if needed.",
  unverified:
    "Saved in Flagship, but the flag could not be read back to check that nothing else changed it at the same moment. Check it in the Flagship dashboard.",
};

function warning(kind: FlagshipWriteWarning["kind"]): FlagshipWriteWarning {
  return { kind, message: WARNINGS[kind] };
}

/**
 * Reads the flag back after a PUT and compares it with what the PUT sent. Any
 * failure here is a warning, never an error: the write itself succeeded.
 */
async function verifyWrite(
  config: FlagshipApiConfig,
  key: string,
  sent: { rules: unknown[]; defaultVariation: string },
  fetchImpl: Fetch,
): Promise<FlagshipWriteWarning | undefined> {
  try {
    const after = await fetchImpl(flagsUrl(config, key), {
      method: "GET",
      headers: headers(config),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!after.ok) return warning("unverified");
    const body = (await after.json()) as { result?: unknown };
    if (!isFlag(body.result)) return warning("unverified");
    if (body.result.default_variation !== sent.defaultVariation || body.result.enabled !== true) {
      return warning("value-replaced");
    }
    if (canonical(body.result.rules) !== canonical(sent.rules)) return warning("rules-changed");
    return undefined;
  } catch {
    return warning("unverified");
  }
}

/**
 * Makes Flagship serve `value` for `key` by default. One clearly named seam,
 * so tests replace `fetchImpl` and nothing else.
 */
export async function setFlagshipFlagValue(
  config: FlagshipApiConfig,
  key: string,
  value: StoredFlagValue,
  fetchImpl: Fetch = (input, init) => fetch(input, init),
): Promise<FlagshipWriteResult> {
  if (!flagshipConfigUsable(config.accountId, config.appId) || !FLAG_KEY.test(key)) {
    return { ok: false, message: "The Flagship account or app id is not valid." };
  }
  try {
    const current = await fetchImpl(flagsUrl(config, key), {
      method: "GET",
      headers: headers(config),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (current.status === 404) {
      const name = await variationName(value, new Set());
      const variations: Record<string, StoredFlagValue> =
        typeof value === "boolean" ? { off: false, on: true } : { [name]: value };
      const created = await fetchImpl(flagsUrl(config), {
        method: "POST",
        headers: headers(config),
        body: JSON.stringify({
          key,
          enabled: true,
          default_variation: typeof value === "boolean" ? (value ? "on" : "off") : name,
          variations,
          rules: [],
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return created.ok
        ? { ok: true }
        : { ok: false, message: `Flagship refused to create the flag (HTTP ${created.status}).` };
    }
    if (!current.ok) {
      return { ok: false, message: `Flagship could not read the flag (HTTP ${current.status}).` };
    }
    const body = (await current.json()) as { result?: unknown };
    if (!isFlag(body.result)) {
      return { ok: false, message: "Flagship answered with a flag this page cannot read." };
    }
    const flag = body.result;
    const existing = Object.entries(flag.variations).find(
      ([, variation]) => variation === value,
    )?.[0];
    const sample = Object.values(flag.variations)[0];
    if (existing === undefined && sample !== undefined && typeof sample !== typeof value) {
      return {
        ok: false,
        message: `The flag in Flagship holds ${typeof sample} values, not ${typeof value} ones.`,
      };
    }
    const name = existing ?? (await variationName(value, new Set(Object.keys(flag.variations))));
    const updated = await fetchImpl(flagsUrl(config, key), {
      method: "PUT",
      headers: headers(config),
      body: JSON.stringify({
        key: flag.key,
        enabled: true,
        default_variation: name,
        variations: { ...flag.variations, [name]: value },
        rules: flag.rules,
        ...(flag.description !== undefined ? { description: flag.description } : {}),
        ...(flag.metadata !== undefined ? { metadata: flag.metadata } : {}),
        ...(flag.public !== undefined ? { public: flag.public } : {}),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!updated.ok) {
      return { ok: false, message: `Flagship refused the change (HTTP ${updated.status}).` };
    }
    const problem = await verifyWrite(
      config,
      key,
      { rules: flag.rules, defaultVariation: name },
      fetchImpl,
    );
    return problem === undefined ? { ok: true } : { ok: true, warning: problem };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return {
      ok: false,
      message: timedOut ? "Flagship did not answer in time." : "Flagship could not be reached.",
    };
  }
}
