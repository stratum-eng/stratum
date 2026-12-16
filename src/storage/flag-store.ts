/**
 * The KV half of runtime feature flags (SI-264, SI-267), in the `STATE`
 * namespace. Each scope of a flag has its own key, so a flip writes only its
 * own scope's key and two flips of one flag at different scopes never undo
 * each other:
 *
 *   flag:<name>                          { "value": <instance-wide value> }
 *   flag:<name>:org:<org>                { "value": <value for that org> }
 *   flag:<name>:project:<org>/<slug>     { "value": <value for that project> }
 *
 * `<name>` comes only from the flag registry in `src/flags.ts`; `<org>` and
 * `<slug>` only from identifiers {@link isFlagOrg} / {@link isFlagProject}
 * accept, whose alphabets hold no `:` and no `/` (besides the one `/` between
 * org and slug), so two scopes can never share a key, and nothing a request
 * carries shapes a key beyond a validated slug.
 *
 * Legacy layout (before SI-267): one document per flag under `flag:<name>`,
 * `{ value, orgs: { <org>: v }, projects: { <org>/<slug>: v } }`. It is never
 * migrated: KV has no compare-and-set, so copying a legacy override into its
 * own key could land after, and overwrite, a flip of that scope made at the
 * same moment. Instead a legacy override stays where it is and is read as a
 * fallback: it applies when its scope has no key of its own. Nothing ever
 * writes a legacy value into a per-scope key, and nothing adds to or removes
 * from the legacy overrides: an instance-wide write rewrites `flag:<name>`
 * carrying them along unchanged.
 *
 * Tombstones: unsetting a scope that the legacy document names writes
 * `{ "unset": true }` to that scope's own key rather than deleting it, so the
 * legacy value cannot come back. A tombstone reads as "no override here, and
 * ignore the legacy value for this scope"; the admin listing hides it. A scope
 * the legacy document does not name is simply deleted.
 *
 * An evaluation reads the instance key plus, when the context has them, the
 * org key and the project key: never a KV list. The admin page lists a flag's
 * overrides by the `flag:<name>:` prefix.
 *
 * Reads are cached per isolate for {@link FLAG_CACHE_TTL_MS}, per key: a flag
 * is read on hot paths (every page for `browser-analytics`), and a flip taking
 * up to half a minute to reach every isolate is the same propagation window
 * Flagship has. The cache is keyed on the namespace object, so two
 * environments (two tests) never share an entry.
 */

/** A flag value as stored: booleans for on/off flags, strings for the rest. */
export type StoredFlagValue = boolean | string;

/**
 * What a flag key holds. `flag:<name>` and every override key hold `value`;
 * an override key may instead hold `unset` (a tombstone). `orgs` and
 * `projects` are the legacy single-document overrides in `flag:<name>`, read
 * as a fallback and carried along unchanged by every instance-wide write.
 */
export interface FlagDocument {
  /** The value for this key's scope. Absent: the next source decides. */
  value?: StoredFlagValue;
  /**
   * A tombstone on an override key: the scope was unset while the legacy
   * document names it, so neither this key nor the legacy entry applies.
   */
  unset?: true;
  /** Legacy per-org overrides, keyed by org slug (no `@`), lower case. */
  orgs?: Record<string, StoredFlagValue>;
  /** Legacy per-project overrides, keyed by `<org>/<slug>`, lower case. */
  projects?: Record<string, StoredFlagValue>;
}

export type FlagDocumentRead =
  | { ok: true; doc: FlagDocument | null }
  | { ok: false; error: "read_failed" | "malformed" };

/** Where a stored value applies. Org and project are normalized identifiers. */
export type FlagStoreScope =
  | { kind: "default" }
  | { kind: "org"; org: string }
  | { kind: "project"; project: string };

export const FLAG_CACHE_TTL_MS = 30_000;

/** An org slug as flags key it: lower case, no `@`, letters, digits and inner hyphens. */
const ORG_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** A project slug: lower case letters, digits, `_` and `-`. */
const PROJECT_SLUG = /^[a-z0-9_-]{1,64}$/;

/** Whether `org` is a normalized org slug. Such a slug never holds `:` or `/`. */
export function isFlagOrg(org: string): boolean {
  return ORG_SLUG.test(org);
}

/** Whether `project` is a normalized `<org>/<slug>`: exactly one `/`, no `:`. */
export function isFlagProject(project: string): boolean {
  const parts = project.split("/");
  return parts.length === 2 && isFlagOrg(parts[0] ?? "") && PROJECT_SLUG.test(parts[1] ?? "");
}

/** The KV key of a flag's instance-wide value. `name` must come from the flag registry. */
export function flagKey(name: string): string {
  return `flag:${name}`;
}

/** The prefix every override key of a flag starts with. */
export function flagOverridePrefix(name: string): string {
  return `${flagKey(name)}:`;
}

/** The KV key of one scope of a flag. Throws on an identifier that is not one. */
export function flagScopeKey(name: string, scope: FlagStoreScope): string {
  if (scope.kind === "default") return flagKey(name);
  if (scope.kind === "org") {
    if (!isFlagOrg(scope.org)) throw new Error("Not an org slug");
    return `${flagOverridePrefix(name)}org:${scope.org}`;
  }
  if (!isFlagProject(scope.project)) throw new Error("Not a project reference");
  return `${flagOverridePrefix(name)}project:${scope.project}`;
}

/** The scope an override key names, or null for a key that is not one. */
function scopeOfKey(name: string, key: string): FlagStoreScope | null {
  const prefix = flagOverridePrefix(name);
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  if (rest.startsWith("org:")) {
    const org = rest.slice("org:".length);
    return isFlagOrg(org) ? { kind: "org", org } : null;
  }
  if (rest.startsWith("project:")) {
    const project = rest.slice("project:".length);
    return isFlagProject(project) ? { kind: "project", project } : null;
  }
  return null;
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
  if (record.unset !== undefined && record.unset !== true) return null;
  if (record.orgs !== undefined && !isValueMap(record.orgs)) return null;
  if (record.projects !== undefined && !isValueMap(record.projects)) return null;
  return {
    ...(record.value !== undefined ? { value: record.value as StoredFlagValue } : {}),
    ...(record.unset === true ? { unset: true as const } : {}),
    ...(record.orgs !== undefined ? { orgs: record.orgs as Record<string, StoredFlagValue> } : {}),
    ...(record.projects !== undefined
      ? { projects: record.projects as Record<string, StoredFlagValue> }
      : {}),
  };
}

/** Whether a document carries legacy overrides. */
export function hasLegacyOverrides(doc: FlagDocument | null): boolean {
  return (
    doc !== null &&
    (Object.keys(doc.orgs ?? {}).length > 0 || Object.keys(doc.projects ?? {}).length > 0)
  );
}

// --- The per-isolate cache --------------------------------------------------

type CacheEntry = { expires: number; doc: FlagDocument | null };
const cache = new WeakMap<KVNamespace, Map<string, CacheEntry>>();

function entriesFor(kv: KVNamespace): Map<string, CacheEntry> {
  let entries = cache.get(kv);
  if (entries === undefined) {
    entries = new Map();
    cache.set(kv, entries);
  }
  return entries;
}

/**
 * Reads one key's document, from the isolate cache while it is fresh. A failed
 * or malformed read is never cached, so the next evaluation tries again.
 */
async function readKey(
  kv: KVNamespace,
  key: string,
  opts: { fresh?: boolean; now?: number } = {},
): Promise<FlagDocumentRead> {
  const now = opts.now ?? Date.now();
  const entries = entriesFor(kv);
  const hit = entries.get(key);
  if (opts.fresh !== true && hit !== undefined && hit.expires > now) {
    return { ok: true, doc: hit.doc };
  }
  let raw: string | null;
  try {
    raw = await kv.get(key);
  } catch {
    return { ok: false, error: "read_failed" };
  }
  if (raw !== null && typeof raw !== "string") return { ok: false, error: "malformed" };
  const doc = raw === null ? null : parseFlagDocument(raw);
  if (raw !== null && doc === null) return { ok: false, error: "malformed" };
  entries.set(key, { expires: now + FLAG_CACHE_TTL_MS, doc });
  return { ok: true, doc };
}

/** Reads a flag's instance key, with any legacy overrides in it. */
export function readFlagDocument(
  kv: KVNamespace,
  name: string,
  opts: { fresh?: boolean; now?: number } = {},
): Promise<FlagDocumentRead> {
  return readKey(kv, flagKey(name), opts);
}

/** Everything one evaluation needs: the instance key plus the context's own scope keys. */
export type FlagValuesRead =
  | {
      ok: true;
      /** `flag:<name>`: the instance-wide value and any legacy overrides. */
      doc: FlagDocument | null;
      /** The context's org key, when it has one. */
      org?: StoredFlagValue;
      /** The context's project key, when it has one. */
      project?: StoredFlagValue;
      /** The context's org key is a tombstone: ignore that org's legacy override. */
      orgUnset?: true;
      /** The context's project key is a tombstone: ignore that project's legacy override. */
      projectUnset?: true;
    }
  | { ok: false; error: "read_failed" | "malformed" };

/**
 * Reads what an evaluation for this context needs: the instance key, and the
 * org and project keys when the context names them (in parallel, each cached).
 * An identifier that is not a normalized slug is not read at all.
 */
export async function readFlagValues(
  kv: KVNamespace,
  name: string,
  context: { org?: string | undefined; project?: string | undefined },
  opts: { now?: number } = {},
): Promise<FlagValuesRead> {
  const org = context.org !== undefined && isFlagOrg(context.org) ? context.org : undefined;
  const project =
    context.project !== undefined && isFlagProject(context.project) ? context.project : undefined;
  const [instance, orgRead, projectRead] = await Promise.all([
    readKey(kv, flagKey(name), opts),
    org !== undefined ? readKey(kv, flagScopeKey(name, { kind: "org", org }), opts) : undefined,
    project !== undefined
      ? readKey(kv, flagScopeKey(name, { kind: "project", project }), opts)
      : undefined,
  ]);
  if (!instance.ok) return instance;
  if (orgRead !== undefined && !orgRead.ok) return orgRead;
  if (projectRead !== undefined && !projectRead.ok) return projectRead;
  const orgValue = orgRead?.doc?.value;
  const projectValue = projectRead?.doc?.value;
  return {
    ok: true,
    doc: instance.doc,
    ...(orgValue !== undefined ? { org: orgValue } : {}),
    ...(projectValue !== undefined ? { project: projectValue } : {}),
    ...(orgValue === undefined && orgRead?.doc?.unset === true ? { orgUnset: true as const } : {}),
    ...(projectValue === undefined && projectRead?.doc?.unset === true
      ? { projectUnset: true as const }
      : {}),
  };
}

// --- Listing overrides, for the admin page ------------------------------------

/**
 * Keys this isolate wrote recently, laid over a KV list: KV's list is
 * eventually consistent and can lag a write by up to a minute, and the admin
 * who just flipped an override should see it on the page they land on.
 */
const RECENT_WRITE_TTL_MS = 60_000;

/** What a write left in an override key: a value, a tombstone, or nothing (deleted). */
type OverrideState = StoredFlagValue | typeof TOMBSTONE | null;
const TOMBSTONE = Symbol("unset");

const recentWrites = new WeakMap<
  KVNamespace,
  Map<string, { expires: number; state: OverrideState }>
>();

function noteWrite(kv: KVNamespace, key: string, state: OverrideState, now: number) {
  let writes = recentWrites.get(kv);
  if (writes === undefined) {
    writes = new Map();
    recentWrites.set(kv, writes);
  }
  writes.set(key, { expires: now + RECENT_WRITE_TTL_MS, state });
  entriesFor(kv).set(key, {
    expires: now + FLAG_CACHE_TTL_MS,
    doc: state === null ? null : state === TOMBSTONE ? { unset: true } : { value: state },
  });
}

export type FlagOverridesRead =
  | {
      ok: true;
      orgs: Record<string, StoredFlagValue>;
      projects: Record<string, StoredFlagValue>;
    }
  | { ok: false };

/**
 * A flag's per-org and per-project overrides: its own override keys (listed by
 * prefix), over any legacy ones in `flag:<name>` (`legacy`). A tombstone hides
 * its scope's legacy entry and is not listed itself. For the admin page only,
 * never per request.
 */
export async function listFlagOverrides(
  kv: KVNamespace,
  name: string,
  legacy: FlagDocument | null,
  opts: { now?: number } = {},
): Promise<FlagOverridesRead> {
  const now = opts.now ?? Date.now();
  const found = new Map<string, StoredFlagValue | typeof TOMBSTONE>();
  try {
    let cursor: string | undefined;
    do {
      const page = await kv.list<{ value?: unknown; unset?: unknown }>({
        prefix: flagOverridePrefix(name),
        ...(cursor !== undefined ? { cursor } : {}),
      });
      for (const key of page.keys) {
        if (scopeOfKey(name, key.name) === null) continue;
        const listed = key.metadata?.value;
        if (isStoredValue(listed)) {
          found.set(key.name, listed);
          continue;
        }
        if (key.metadata?.unset === true) {
          found.set(key.name, TOMBSTONE);
          continue;
        }
        // Written without metadata: read the key itself.
        const read = await readKey(kv, key.name, { now });
        if (!read.ok) continue;
        if (read.doc?.value !== undefined) found.set(key.name, read.doc.value);
        else if (read.doc?.unset === true) found.set(key.name, TOMBSTONE);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor !== undefined);
  } catch {
    return { ok: false };
  }
  for (const [key, write] of recentWrites.get(kv) ?? []) {
    if (write.expires <= now || scopeOfKey(name, key) === null) continue;
    if (write.state === null) found.delete(key);
    else found.set(key, write.state);
  }
  const orgs: Record<string, StoredFlagValue> = { ...(legacy?.orgs ?? {}) };
  const projects: Record<string, StoredFlagValue> = { ...(legacy?.projects ?? {}) };
  for (const [key, value] of found) {
    const scope = scopeOfKey(name, key);
    if (scope?.kind === "org") {
      if (value === TOMBSTONE) delete orgs[scope.org];
      else orgs[scope.org] = value;
    }
    if (scope?.kind === "project") {
      if (value === TOMBSTONE) delete projects[scope.project];
      else projects[scope.project] = value;
    }
  }
  return { ok: true, orgs, projects };
}

// --- Writing ----------------------------------------------------------------

/** Writes one override key: a value, a tombstone, or (null) nothing. */
async function putOverride(
  kv: KVNamespace,
  key: string,
  state: OverrideState,
  now: number,
): Promise<void> {
  if (state === null) {
    await kv.delete(key);
  } else if (state === TOMBSTONE) {
    // The marker rides in metadata too, so the listing can hide it without a read.
    await kv.put(key, JSON.stringify({ unset: true }), { metadata: { unset: true } });
  } else {
    // The value rides in metadata too, so listing overrides needs no read per key.
    await kv.put(key, JSON.stringify({ value: state }), { metadata: { value: state } });
  }
  noteWrite(kv, key, state, now);
}

/** Whether the legacy document names this org or project scope. */
function legacyNames(doc: FlagDocument | null, scope: FlagStoreScope): boolean {
  if (scope.kind === "org") return Object.hasOwn(doc?.orgs ?? {}, scope.org);
  if (scope.kind === "project") return Object.hasOwn(doc?.projects ?? {}, scope.project);
  return false;
}

/**
 * Sets (or, with null, unsets) one scope of a flag, writing that scope's key
 * and no other. Nothing here ever copies a legacy override into a per-scope
 * key, so a flip of one scope can never be overwritten by a stale legacy value
 * written for another flip at the same moment.
 *
 * - An org or project value: written to its own key, without reading anything.
 * - Unsetting an org or project: when the legacy document in `flag:<name>`
 *   names that scope, a tombstone (`{ unset: true }`) in the scope's own key,
 *   so the legacy value cannot resurface; otherwise the key is deleted.
 * - The instance-wide value: `flag:<name>` is rewritten with the new value and
 *   the legacy overrides it held, carried along unchanged (never added to or
 *   removed from), so an instance flip neither drops nor resurrects a scope.
 *   Two instance flips at the same moment are the same scope: last one wins.
 *
 * The legacy overrides are never changed by any write, so reading them (past
 * the cache) before writing is never stale in a way that matters.
 *
 * Throws when KV refuses a read or a write.
 */
export async function writeFlagScope(
  kv: KVNamespace,
  name: string,
  scope: FlagStoreScope,
  value: StoredFlagValue | null,
  now: number = Date.now(),
): Promise<void> {
  const target = flagScopeKey(name, scope);

  if (scope.kind !== "default" && value !== null) {
    await putOverride(kv, target, value, now);
    return;
  }

  // Read past the cache: the legacy overrides decide what this write leaves.
  const read = await readFlagDocument(kv, name, { fresh: true, now });
  if (!read.ok) throw new Error(`Could not read flag ${name} before writing it`);
  const doc = read.doc;

  if (scope.kind !== "default") {
    await putOverride(kv, target, legacyNames(doc, scope) ? TOMBSTONE : null, now);
    return;
  }

  const next: FlagDocument = {
    ...(value !== null ? { value } : {}),
    ...(doc?.orgs !== undefined && Object.keys(doc.orgs).length > 0 ? { orgs: doc.orgs } : {}),
    ...(doc?.projects !== undefined && Object.keys(doc.projects).length > 0
      ? { projects: doc.projects }
      : {}),
  };
  await writeFlagDocument(kv, name, next, now);
}

/**
 * Writes `flag:<name>` as a whole document (null, or one with no value and no
 * legacy overrides, deletes it), refreshing this isolate's cache. Flips go
 * through {@link writeFlagScope}, which uses this for the instance-wide value;
 * tests use it to set up a legacy document.
 */
export async function writeFlagDocument(
  kv: KVNamespace,
  name: string,
  doc: FlagDocument | null,
  now: number = Date.now(),
): Promise<void> {
  const empty = doc === null || (doc.value === undefined && !hasLegacyOverrides(doc));
  if (empty) {
    await kv.delete(flagKey(name));
  } else {
    await kv.put(flagKey(name), JSON.stringify(doc));
  }
  entriesFor(kv).set(flagKey(name), {
    expires: now + FLAG_CACHE_TTL_MS,
    doc: empty ? null : doc,
  });
}
