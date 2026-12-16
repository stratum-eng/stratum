/**
 * The KV half of runtime feature flags (SI-264): one JSON document per flag in
 * the `STATE` namespace, under `flag:<name>`.
 *
 *   { "value": <default>, "orgs": { "<org>": <value> }, "projects": { "<org>/<slug>": <value> } }
 *
 * One document per flag, not one key per override, so an evaluation is one KV
 * read whatever the context, and org and project names never become part of a
 * KV key. Only names from the flag registry in `src/flags.ts` reach this
 * module, so the key is never built from request input either.
 *
 * Reads are cached per isolate for {@link FLAG_CACHE_TTL_MS}: a flag is read on
 * hot paths (every page for `browser-analytics`), and a flip taking up to half a
 * minute to reach every isolate is the same propagation window Flagship has.
 * The cache is keyed on the namespace object, so two environments (two tests)
 * never share an entry.
 */

/** A flag value as stored: booleans for on/off flags, strings for the rest. */
export type StoredFlagValue = boolean | string;

export interface FlagDocument {
  /** The instance-wide value. Absent: the env var decides. */
  value?: StoredFlagValue;
  /** Per-org overrides, keyed by org slug (no `@`), lower case. */
  orgs?: Record<string, StoredFlagValue>;
  /** Per-project overrides, keyed by `<org>/<slug>`, lower case. */
  projects?: Record<string, StoredFlagValue>;
}

export type FlagDocumentRead =
  | { ok: true; doc: FlagDocument | null }
  | { ok: false; error: "read_failed" | "malformed" };

export const FLAG_CACHE_TTL_MS = 30_000;

const cache = new WeakMap<
  KVNamespace,
  Map<string, { expires: number; doc: FlagDocument | null }>
>();

/** The KV key of a flag's document. `name` must come from the flag registry. */
export function flagKey(name: string): string {
  return `flag:${name}`;
}

function isStoredValue(value: unknown): value is StoredFlagValue {
  return typeof value === "boolean" || typeof value === "string";
}

function isValueMap(value: unknown): value is Record<string, StoredFlagValue> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every(isStoredValue);
}

/** Parses a stored document, or null when it is not one. */
export function parseFlagDocument(raw: string): FlagDocument | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.value !== undefined && !isStoredValue(record.value)) return null;
  if (record.orgs !== undefined && !isValueMap(record.orgs)) return null;
  if (record.projects !== undefined && !isValueMap(record.projects)) return null;
  return {
    ...(record.value !== undefined ? { value: record.value as StoredFlagValue } : {}),
    ...(record.orgs !== undefined ? { orgs: record.orgs as Record<string, StoredFlagValue> } : {}),
    ...(record.projects !== undefined
      ? { projects: record.projects as Record<string, StoredFlagValue> }
      : {}),
  };
}

/**
 * Reads a flag's document, from the isolate cache while it is fresh. A failed
 * or malformed read is never cached, so the next evaluation tries again.
 */
export async function readFlagDocument(
  kv: KVNamespace,
  name: string,
  opts: { fresh?: boolean; now?: number } = {},
): Promise<FlagDocumentRead> {
  const now = opts.now ?? Date.now();
  let entries = cache.get(kv);
  if (entries === undefined) {
    entries = new Map();
    cache.set(kv, entries);
  }
  const hit = entries.get(name);
  if (opts.fresh !== true && hit !== undefined && hit.expires > now) {
    return { ok: true, doc: hit.doc };
  }
  let raw: string | null;
  try {
    raw = await kv.get(flagKey(name));
  } catch {
    return { ok: false, error: "read_failed" };
  }
  if (raw !== null && typeof raw !== "string") return { ok: false, error: "malformed" };
  const doc = raw === null ? null : parseFlagDocument(raw);
  if (raw !== null && doc === null) return { ok: false, error: "malformed" };
  entries.set(name, { expires: now + FLAG_CACHE_TTL_MS, doc });
  return { ok: true, doc };
}

/**
 * Writes a flag's document (null deletes it) and refreshes this isolate's
 * cache, so the admin who flipped it sees the new value at once. Other
 * isolates see it when their entry expires. Throws when KV refuses the write.
 */
export async function writeFlagDocument(
  kv: KVNamespace,
  name: string,
  doc: FlagDocument | null,
  now: number = Date.now(),
): Promise<void> {
  const empty =
    doc === null ||
    (doc.value === undefined &&
      Object.keys(doc.orgs ?? {}).length === 0 &&
      Object.keys(doc.projects ?? {}).length === 0);
  if (empty) {
    await kv.delete(flagKey(name));
  } else {
    await kv.put(flagKey(name), JSON.stringify(doc));
  }
  let entries = cache.get(kv);
  if (entries === undefined) {
    entries = new Map();
    cache.set(kv, entries);
  }
  entries.set(name, { expires: now + FLAG_CACHE_TTL_MS, doc: empty ? null : doc });
}
