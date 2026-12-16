/**
 * Copy one Workers KV namespace to another account's namespace (SI-170, plan step E2).
 *
 * Run locally, never in CI and never from the Worker:
 *
 *   node scripts/cf-migration/kv-copy.mjs [--dry-run | --verify] [--resume] [--show-keys]
 *
 * Environment (tokens are read here and nowhere else):
 *   SOURCE_ACCOUNT_ID, SOURCE_CF_API_TOKEN, SOURCE_KV_NAMESPACE_ID
 *   TARGET_ACCOUNT_ID, TARGET_CF_API_TOKEN, TARGET_KV_NAMESPACE_ID
 *   OLD_ARTIFACTS_HOST, NEW_ARTIFACTS_HOST   optional; default to
 *     <account id>.artifacts.cloudflare.net for each side. Confirm both before
 *     the real run (plan step E4).
 *
 * What it does:
 *   1. Lists every key in the source with its expiration and metadata.
 *   2. Skips short-lived caches that are rebuilt on demand (SKIP_PREFIXES) and
 *      keys that expire within a minute (KV refuses those writes).
 *   3. Reads each value as raw bytes and bulk-writes it to the target as base64,
 *      with the same absolute expiration and metadata, so nothing is re-encoded.
 *   4. In `project:*` and `workspace:*` entries, rewrites the `remote` field's
 *      host from the old account's Artifacts host to the new one. Nothing else
 *      in those entries changes. Any other value that names the old host is
 *      copied unchanged and counted, so it can be looked at.
 *
 * Modes:
 *   --dry-run  reads everything and reports what it would write; writes nothing.
 *   --verify   compares key counts per prefix (skipped prefixes excluded) and
 *              checks every target `project:*`/`workspace:*` remote names the
 *              new host. Reads no source values.
 *   --resume   allows a target that already has keys (a re-run overwrites them).
 *              Without it the copy refuses a non-empty target.
 *   --show-keys  also prints the keys of project/workspace entries whose remote
 *              could not be rewritten. Keys of other prefixes are never printed.
 *
 * Output is key prefixes and counts. Values and tokens are never printed.
 */
import { pathToFileURL } from "node:url";
import { cfClient, checkedAccountId, makePacer, requireEnv } from "./cf-api.mjs";

/** Short-lived caches the Worker rebuilds on demand; copying them is wasted work. */
export const SKIP_PREFIXES = Object.freeze([
  "github_inst_token", // GitHub App installation tokens, about an hour (src/github/app-auth.ts)
  "oauth_state", // sign-in state, minutes (src/routes/auth.ts)
  "ratelimit", // per-minute counters (src/middleware/rate-limit.ts)
]);

/** Entries whose `remote` field names an Artifacts repo (src/storage/state.ts, workspace-key.ts). */
export const REMOTE_PREFIXES = Object.freeze(["project", "workspace"]);

const ARTIFACTS_HOST = /^[0-9a-z][0-9a-z-]*\.artifacts\.cloudflare\.net$/;

/** KV refuses an absolute expiration less than 60 seconds ahead. */
const MIN_EXPIRATION_LEAD_SECONDS = 60;

/** Bulk write limits are 10,000 pairs and 100 MB; stay well under both. */
const BATCH_MAX_PAIRS = 1000;
const BATCH_MAX_BYTES = 40 * 1024 * 1024;

/**
 * The part of a key before its first colon, or the whole key.
 * @param {string} key
 */
export function keyPrefix(key) {
  const at = key.indexOf(":");
  return at === -1 ? key : key.slice(0, at);
}

/** @param {string} key */
export function shouldSkip(key) {
  return SKIP_PREFIXES.includes(keyPrefix(key));
}

/**
 * @param {string} host
 * @param {string} name Variable name, for the error.
 */
export function checkedArtifactsHost(host, name) {
  if (!ARTIFACTS_HOST.test(host)) {
    throw new Error(`${name} must be a host under .artifacts.cloudflare.net`);
  }
  return host;
}

/**
 * The expiration to write for a key, or null when the key expires too soon to copy.
 * @param {number | undefined} expiration Unix seconds, as `list` reports it.
 * @param {number} nowSeconds
 * @returns {{ expiration?: number } | null}
 */
export function expirationToWrite(expiration, nowSeconds) {
  if (expiration === undefined || expiration === null) return {};
  if (expiration < nowSeconds + MIN_EXPIRATION_LEAD_SECONDS) return null;
  return { expiration };
}

/**
 * Rewrite the `remote` host in a project or workspace entry.
 *
 * Returns the bytes to write and what happened. Only an https remote whose host
 * is exactly `oldHost` changes, and only its host: the path (namespace and repo
 * name) stays as it is. Every other field of the entry is written back as parsed.
 *
 * @param {string} key
 * @param {Uint8Array} bytes
 * @param {string} oldHost
 * @param {string} newHost
 * @returns {{ bytes: Uint8Array, outcome: "not-applicable" | "rewritten" | "already-new" |
 *   "unexpected-host" | "no-remote" | "not-json" }}
 */
export function rewriteRemote(key, bytes, oldHost, newHost) {
  if (!REMOTE_PREFIXES.includes(keyPrefix(key))) return { bytes, outcome: "not-applicable" };
  let entry;
  try {
    entry = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { bytes, outcome: "not-json" };
  }
  if (entry === null || typeof entry !== "object" || typeof entry.remote !== "string") {
    return { bytes, outcome: "no-remote" };
  }
  let url;
  try {
    url = new URL(entry.remote);
  } catch {
    return { bytes, outcome: "unexpected-host" };
  }
  if (url.protocol !== "https:") return { bytes, outcome: "unexpected-host" };
  if (url.hostname === newHost) return { bytes, outcome: "already-new" };
  if (url.hostname !== oldHost) return { bytes, outcome: "unexpected-host" };
  url.hostname = newHost;
  const rewritten = { ...entry, remote: url.href };
  return { bytes: new TextEncoder().encode(JSON.stringify(rewritten)), outcome: "rewritten" };
}

/**
 * Whether a value that is not a project or workspace entry still names the old host.
 * @param {Uint8Array} bytes
 * @param {string} oldHost
 */
export function mentionsHost(bytes, oldHost) {
  return Buffer.from(bytes).includes(oldHost);
}

/** @param {Map<string, number>} counts @param {string} prefix */
function bump(counts, prefix, by = 1) {
  counts.set(prefix, (counts.get(prefix) ?? 0) + by);
}

/**
 * Every key in a namespace with its expiration and metadata.
 * @param {ReturnType<typeof cfClient>} client
 * @param {string} namespaceId
 */
async function listKeys(client, namespaceId) {
  const keys = [];
  let cursor = "";
  for (;;) {
    const qs = new URLSearchParams({ limit: "1000" });
    if (cursor) qs.set("cursor", cursor);
    const page = await client.request(
      "GET",
      `/storage/kv/namespaces/${namespaceId}/keys?${qs.toString()}`,
    );
    for (const k of page.result ?? []) keys.push(k);
    cursor = page.result_info?.cursor ?? "";
    if (!cursor) break;
  }
  return keys;
}

function printCounts(title, counts) {
  const rows = [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
  console.log(title);
  if (rows.length === 0) console.log("  (none)");
  for (const [prefix, n] of rows) console.log(`  ${prefix}: ${n}`);
}

function readConfig(env) {
  const source = {
    accountId: checkedAccountId(requireEnv(env, "SOURCE_ACCOUNT_ID"), "SOURCE_ACCOUNT_ID"),
    token: requireEnv(env, "SOURCE_CF_API_TOKEN"),
    namespaceId: requireEnv(env, "SOURCE_KV_NAMESPACE_ID"),
  };
  const target = {
    accountId: checkedAccountId(requireEnv(env, "TARGET_ACCOUNT_ID"), "TARGET_ACCOUNT_ID"),
    token: requireEnv(env, "TARGET_CF_API_TOKEN"),
    namespaceId: requireEnv(env, "TARGET_KV_NAMESPACE_ID"),
  };
  if (source.accountId === target.accountId && source.namespaceId === target.namespaceId) {
    throw new Error("Source and target are the same namespace");
  }
  const oldHost = checkedArtifactsHost(
    env.OLD_ARTIFACTS_HOST?.trim() || `${source.accountId}.artifacts.cloudflare.net`,
    "OLD_ARTIFACTS_HOST",
  );
  const newHost = checkedArtifactsHost(
    env.NEW_ARTIFACTS_HOST?.trim() || `${target.accountId}.artifacts.cloudflare.net`,
    "NEW_ARTIFACTS_HOST",
  );
  return { source, target, oldHost, newHost };
}

async function verify(cfg, sourceClient, targetClient, showKeys) {
  const [sourceKeys, targetKeys] = await Promise.all([
    listKeys(sourceClient, cfg.source.namespaceId),
    listKeys(targetClient, cfg.target.namespaceId),
  ]);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expected = new Map();
  for (const k of sourceKeys) {
    if (shouldSkip(k.name) || expirationToWrite(k.expiration, nowSeconds) === null) continue;
    bump(expected, keyPrefix(k.name));
  }
  const actual = new Map();
  for (const k of targetKeys) if (!shouldSkip(k.name)) bump(actual, keyPrefix(k.name));

  let mismatches = 0;
  console.log("Keys per prefix (source -> target):");
  for (const prefix of [...new Set([...expected.keys(), ...actual.keys()])].sort()) {
    const a = expected.get(prefix) ?? 0;
    const b = actual.get(prefix) ?? 0;
    // Keys that expire between the two lists make the target smaller by a few;
    // anything else is a real gap.
    const mark = a === b ? "ok" : "DIFFERENT";
    if (a !== b) mismatches++;
    console.log(`  ${prefix}: ${a} -> ${b} ${mark}`);
  }

  const remoteOutcomes = new Map();
  const problemKeys = [];
  for (const k of targetKeys) {
    if (!REMOTE_PREFIXES.includes(keyPrefix(k.name))) continue;
    const bytes = await targetClient.request(
      "GET",
      `/storage/kv/namespaces/${cfg.target.namespaceId}/values/${encodeURIComponent(k.name)}`,
      { raw: true },
    );
    const { outcome } = rewriteRemote(k.name, bytes, cfg.oldHost, cfg.newHost);
    // In the target, "already-new" is the good outcome and "rewritten" means the
    // old host is still there.
    const label =
      outcome === "already-new" ? "new host" : outcome === "rewritten" ? "OLD HOST" : outcome;
    bump(remoteOutcomes, label);
    if (outcome !== "already-new" && outcome !== "no-remote") problemKeys.push(k.name);
  }
  printCounts("Target project/workspace remotes:", remoteOutcomes);
  if (showKeys && problemKeys.length > 0) {
    console.log("Keys to look at:");
    for (const key of problemKeys) console.log(`  ${key}`);
  }
  const ok = mismatches === 0 && problemKeys.length === 0;
  console.log(ok ? "Verify: PASS" : "Verify: FAIL");
  return ok;
}

async function copy(cfg, sourceClient, targetClient, { dryRun, resume, showKeys }) {
  if (!dryRun && !resume) {
    const existing = await targetClient.request(
      "GET",
      `/storage/kv/namespaces/${cfg.target.namespaceId}/keys?limit=10`,
    );
    if ((existing.result ?? []).length > 0) {
      throw new Error("Target namespace already has keys; re-run with --resume to overwrite them");
    }
  }

  const keys = await listKeys(sourceClient, cfg.source.namespaceId);
  console.log(`Source keys: ${keys.length}`);
  const nowSeconds = Math.floor(Date.now() / 1000);

  const copied = new Map();
  const skipped = new Map();
  const expiring = new Map();
  const remoteOutcomes = new Map();
  const otherMentions = new Map();
  const problemKeys = [];
  let batch = [];
  let batchBytes = 0;
  let written = 0;
  const failedKeys = [];

  async function flush() {
    if (batch.length === 0) return;
    if (!dryRun) {
      let pending = batch;
      for (let attempt = 0; pending.length > 0 && attempt < 3; attempt++) {
        const res = await targetClient.request(
          "PUT",
          `/storage/kv/namespaces/${cfg.target.namespaceId}/bulk`,
          { json: pending },
        );
        const unsuccessful = new Set(res.result?.unsuccessful_keys ?? []);
        written += pending.length - unsuccessful.size;
        pending = pending.filter((p) => unsuccessful.has(p.key));
      }
      for (const p of pending) failedKeys.push(p.key);
    } else {
      written += batch.length;
    }
    batch = [];
    batchBytes = 0;
  }

  for (const k of keys) {
    const prefix = keyPrefix(k.name);
    if (shouldSkip(k.name)) {
      bump(skipped, prefix);
      continue;
    }
    const exp = expirationToWrite(k.expiration, nowSeconds);
    if (exp === null) {
      bump(expiring, prefix);
      continue;
    }
    const raw = await sourceClient.request(
      "GET",
      `/storage/kv/namespaces/${cfg.source.namespaceId}/values/${encodeURIComponent(k.name)}`,
      { raw: true, allow404: true },
    );
    if (raw === null) {
      // Deleted or expired between list and read.
      bump(expiring, prefix);
      continue;
    }
    const { bytes, outcome } = rewriteRemote(k.name, raw, cfg.oldHost, cfg.newHost);
    if (outcome === "not-applicable") {
      if (mentionsHost(bytes, cfg.oldHost)) bump(otherMentions, prefix);
    } else {
      bump(remoteOutcomes, outcome);
      if (outcome === "unexpected-host" || outcome === "not-json") problemKeys.push(k.name);
    }
    const value = Buffer.from(bytes).toString("base64");
    const pair = { key: k.name, value, base64: true, ...exp };
    if (k.metadata !== undefined && k.metadata !== null) pair.metadata = k.metadata;
    const size = value.length + k.name.length + 64;
    if (batch.length >= BATCH_MAX_PAIRS || batchBytes + size > BATCH_MAX_BYTES) await flush();
    batch.push(pair);
    batchBytes += size;
    bump(copied, prefix);
  }
  await flush();

  printCounts(dryRun ? "Would copy, per prefix:" : "Copied, per prefix:", copied);
  printCounts("Skipped (short-lived caches):", skipped);
  printCounts("Not copied (expiring within a minute or gone):", expiring);
  printCounts("Project/workspace remotes:", remoteOutcomes);
  printCounts(
    "Other values that still name the old Artifacts host (copied unchanged):",
    otherMentions,
  );
  if (showKeys && problemKeys.length > 0) {
    console.log("Project/workspace keys whose remote was not rewritten:");
    for (const key of problemKeys) console.log(`  ${key}`);
  }
  console.log(`${dryRun ? "Would write" : "Written"}: ${written}`);
  if (failedKeys.length > 0) {
    console.log(`Failed after retries: ${failedKeys.length} (re-run with --resume)`);
    return false;
  }
  return true;
}

/**
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @param {{ fetchImpl?: typeof fetch, minIntervalMs?: number }} [deps] For tests.
 */
export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const flags = new Set(argv);
  for (const flag of flags) {
    if (!["--dry-run", "--verify", "--resume", "--show-keys"].includes(flag)) {
      throw new Error(`Unknown option ${flag}`);
    }
  }
  if (flags.has("--dry-run") && flags.has("--verify")) {
    throw new Error("Use --dry-run or --verify, not both");
  }
  const cfg = readConfig(env);
  console.log(`Artifacts host rewrite: ${cfg.oldHost} -> ${cfg.newHost}`);
  // One pacer for both: the API's rate limit is per user, and both tokens may be one user's.
  const pacer = makePacer(deps.minIntervalMs);
  const fetchImpl = deps.fetchImpl;
  const sourceClient = cfClient({ ...cfg.source, label: "source", pacer, fetchImpl });
  const targetClient = cfClient({ ...cfg.target, label: "target", pacer, fetchImpl });
  if (flags.has("--verify")) {
    return verify(cfg, sourceClient, targetClient, flags.has("--show-keys"));
  }
  return copy(cfg, sourceClient, targetClient, {
    dryRun: flags.has("--dry-run"),
    resume: flags.has("--resume"),
    showKeys: flags.has("--show-keys"),
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (ok) => process.exit(ok ? 0 : 1),
    (error) => {
      console.error(error instanceof Error ? error.message : "kv-copy failed");
      process.exit(1);
    },
  );
}
