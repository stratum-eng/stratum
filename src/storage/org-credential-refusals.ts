/**
 * Per-org refusals of a credential (SI-439), kept in KV: an org admin stopped
 * a credential whose reach is wider than the org (an account-wide API token,
 * an agent, an OAuth grant, the legacy account key) from reaching the org's
 * projects, without deleting it. No migration: one key per (org, credential),
 * so a refusal is a single idempotent write and two admins refusing at once
 * can't lose each other's.
 *
 * The key's presence is the refusal. Its value (and the key's metadata, so a
 * listing needs no second read) holds only when it was made; who made it is in
 * the org's audit log, so nothing here names a person.
 *
 * Credential ids are random and never given again, so a refusal of a credential
 * that is later deleted can never apply to another one. A legacy key's id is
 * derived from the key it holds (`legacyKeyCredentialId`), so a rotated key
 * gets a new one.
 */
import { hashToken } from "../utils/crypto";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

/**
 * The credentials an org admin can see and stop (SI-439), and the legacy
 * account key (`users.token_hash`, SI-443).
 */
export const ORG_CREDENTIAL_KINDS = ["api_token", "agent", "oauth_grant", "legacy_key"] as const;
export type OrgCredentialKind = (typeof ORG_CREDENTIAL_KINDS)[number];

/** Hex characters of the legacy key's derived fingerprint. */
const LEGACY_KEY_FINGERPRINT_LENGTH = 16;

/**
 * The id the org credentials listing gives a member's legacy account key
 * (SI-443): `lk_<fingerprint>_<user id>`. The legacy key has no row of its own,
 * so its id names the account and the key it holds now. The fingerprint is
 * derived from the stored hash through a second, domain-separated hash, so it
 * is no part of the hash (nor of the slice a workspace git credential records)
 * and can't be matched against either. Rotating or disabling the key changes
 * it: the new key is a new credential, and a refusal of the old one never
 * applies to it.
 */
export async function legacyKeyCredentialId(userId: string, tokenHash: string): Promise<string> {
  const derived = await hashToken(`stratum:org-credential:legacy-key:v1:${tokenHash}`);
  return `lk_${derived.slice(0, LEGACY_KEY_FINGERPRINT_LENGTH)}_${userId}`;
}

/** The account a legacy key id names, or null when it is not one. */
export function legacyKeyCredentialOwner(id: string): string | null {
  const match = /^lk_[0-9a-f]{16}_(.+)$/.exec(id);
  return match?.[1] ?? null;
}

/** Narrow any value to a kind, or null when it is not one. */
export function asOrgCredentialKind(value: unknown): OrgCredentialKind | null {
  return ORG_CREDENTIAL_KINDS.find((kind) => kind === value) ?? null;
}

/** One credential, by kind and row id. */
export interface CredentialRef {
  kind: OrgCredentialKind;
  id: string;
}

export interface OrgCredentialRefusal {
  /** When it was refused, as an ISO-8601 time. */
  refusedAt: string;
}

const PREFIX = "org-credential-refusal:v1:";

/** Every refusal of one org starts with this. Keyed by org id, so a renamed org keeps them. */
export function orgCredentialRefusalPrefix(orgId: string): string {
  return `${PREFIX}${orgId}:`;
}

/** The key of one refusal. */
export function orgCredentialRefusalKey(orgId: string, credential: CredentialRef): string {
  return `${orgCredentialRefusalPrefix(orgId)}${credential.kind}:${credential.id}`;
}

/** `kind:id`, the map key a listing uses. */
export function credentialRefKey(credential: CredentialRef): string {
  return `${credential.kind}:${credential.id}`;
}

/**
 * Whether org `orgId` refuses any of these credentials. An error when a key
 * can't be read: the caller decides how to fail (enforcement fails closed).
 * A key holding anything at all is a refusal, whatever its value.
 */
export async function orgRefusesAnyCredential(
  kv: KVNamespace,
  orgId: string,
  credentials: readonly CredentialRef[],
  logger: Logger,
): Promise<Result<boolean, Error>> {
  try {
    const found = await Promise.all(
      credentials.map((credential) => kv.get(orgCredentialRefusalKey(orgId, credential))),
    );
    return ok(found.some((value) => value !== null));
  } catch (error) {
    const e = error instanceof Error ? error : new Error(String(error));
    logger.error("Failed to read an org's credential refusals", e, { orgId });
    return err(e);
  }
}

/** Record a refusal. Writing one that exists only moves its time. */
export async function putOrgCredentialRefusal(
  kv: KVNamespace,
  orgId: string,
  credential: CredentialRef,
  record: OrgCredentialRefusal,
): Promise<void> {
  await kv.put(orgCredentialRefusalKey(orgId, credential), JSON.stringify(record), {
    metadata: record,
  });
}

/** One page of a KV list, at most. A cap on the loop, not on what an org may hold. */
const MAX_LIST_PAGES = 50;

/**
 * Every refusal of the org, by `kind:id` ({@link credentialRefKey}), with when
 * it was made (empty when the key carries no readable time). An error when the
 * list can't be read in full, including when it runs past the page cap.
 */
export async function listOrgCredentialRefusals(
  kv: KVNamespace,
  orgId: string,
  logger: Logger,
): Promise<Result<Map<string, OrgCredentialRefusal>, Error>> {
  const prefix = orgCredentialRefusalPrefix(orgId);
  const refusals = new Map<string, OrgCredentialRefusal>();
  try {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const listed = await kv.list(cursor ? { prefix, cursor } : { prefix });
      for (const key of listed.keys) {
        const ref = key.name.slice(prefix.length);
        const meta = key.metadata as { refusedAt?: unknown } | undefined;
        refusals.set(ref, {
          refusedAt: typeof meta?.refusedAt === "string" ? meta.refusedAt : "",
        });
      }
      if (listed.list_complete) return ok(refusals);
      cursor = (listed as { cursor?: string }).cursor;
      if (!cursor) return ok(refusals);
    }
    // Past the cap the list is incomplete: an error, never a partial answer
    // passed off as the whole.
    throw new Error(`More than ${MAX_LIST_PAGES} pages of credential refusals`);
  } catch (error) {
    const e = error instanceof Error ? error : new Error(String(error));
    logger.error("Failed to list an org's credential refusals", e, { orgId });
    return err(e);
  }
}

/**
 * Delete every refusal of an org that is being deleted. Throws when keys are
 * left (the list failed, or ran past the page cap), so the caller can report
 * them.
 */
export async function deleteOrgCredentialRefusals(kv: KVNamespace, orgId: string): Promise<void> {
  const prefix = orgCredentialRefusalPrefix(orgId);
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const listed = await kv.list(cursor ? { prefix, cursor } : { prefix });
    for (const key of listed.keys) await kv.delete(key.name);
    if (listed.list_complete) return;
    cursor = (listed as { cursor?: string }).cursor;
    if (!cursor) return;
  }
  // Keys left past the cap: thrown, so the org's deletion reports them.
  throw new Error(`More than ${MAX_LIST_PAGES} pages of credential refusals`);
}
