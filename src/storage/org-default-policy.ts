/**
 * An organization's default policy (SI-388), kept in KV under the org's id:
 * the YAML an org admin set, who set it and when. One key per org, so no
 * migration; the gates read it only for a project of that org whose base
 * branch has no policy file.
 */
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";

/** The KV key for one org's default policy. Keyed by id, so a renamed org keeps it. */
export function orgDefaultPolicyKey(orgId: string): string {
  return `org-default-policy:${orgId}`;
}

export interface OrgDefaultPolicy {
  /** The policy's YAML, exactly as saved after it passed the policy loader. */
  content: string;
  /** The user id of the org admin who last set it. */
  setBy: string;
  /** When it was last set, as an ISO-8601 time. */
  setAt: string;
}

/**
 * The stored record, or null when it is not one this code wrote. A value that
 * fails this check is an error to the reader, never "no default": the org
 * meant to have gates, and the gate must not quietly open.
 */
export function parseOrgDefaultPolicy(raw: unknown): OrgDefaultPolicy | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { content, setBy, setAt } = raw as Record<string, unknown>;
  if (typeof content !== "string" || typeof setBy !== "string" || typeof setAt !== "string") {
    return null;
  }
  return { content, setBy, setAt };
}

/** The org's default policy, null when none is set, or an error when it can't be read. */
export async function getOrgDefaultPolicy(
  kv: KVNamespace,
  orgId: string,
  logger: Logger,
): Promise<Result<OrgDefaultPolicy | null, Error>> {
  let text: string | null;
  try {
    text = await kv.get(orgDefaultPolicyKey(orgId));
  } catch (error) {
    const e = error instanceof Error ? error : new Error(String(error));
    logger.error("Failed to read an org default policy", e, { orgId });
    return err(e);
  }
  if (text === null) return ok(null);
  let raw: unknown = null;
  try {
    raw = JSON.parse(text);
  } catch {
    // Not JSON at all: reported below as unreadable.
  }
  const parsed = parseOrgDefaultPolicy(raw);
  if (parsed === null) {
    logger.error("Stored org default policy is not a record this code wrote", undefined, {
      orgId,
    });
    return err(new Error("The stored default policy is unreadable"));
  }
  return ok(parsed);
}

/** Store the org's default policy, replacing any earlier one. */
export async function putOrgDefaultPolicy(
  kv: KVNamespace,
  orgId: string,
  policy: OrgDefaultPolicy,
): Promise<void> {
  await kv.put(orgDefaultPolicyKey(orgId), JSON.stringify(policy));
}

/** Remove the org's default policy. Removing one that is not set is not an error. */
export async function deleteOrgDefaultPolicy(kv: KVNamespace, orgId: string): Promise<void> {
  await kv.delete(orgDefaultPolicyKey(orgId));
}
