/**
 * Requiring SSO, and the credentials made before it (SI-440).
 *
 * "Require SSO for verified domains" (SI-411) holds browser sign-in to the
 * org's identity provider, but API tokens, agents, OAuth grants and legacy
 * account keys made before it keep working: a credential made outside the
 * IdP's controls would outlive the switch. So an org admin is shown how many of the credentials
 * that reach the org (SI-439's listing) belong to members the org's verified
 * domains cover, by kind and never by name or owner, and may revoke them:
 * when turning the setting on (an option, off by default), or at any time
 * after from the settings page or the API.
 *
 * ## Who is covered
 *
 * A member (the owner included) whose account address is on one of the
 * verified domains of the org's active connection, decided exactly as SI-411
 * decides who the requirement applies to (`emailCoveredByDomains`). With no
 * active connection nothing is covered, and both actions answer so.
 *
 * ## What revoking does
 *
 * Each credential is revoked exactly as an admin revoking it alone would
 * (`revokeListedOrgCredential`): an API token limited to the org or one of its
 * projects is revoked everywhere; anything wider is refused on the org's
 * projects only. One `org.credential_revoked` audit entry each, with
 * `reason: "sso_required"`. Each owner then gets ONE security email for the
 * batch, counting what was revoked (`org_sso_credentials_revoked`), rather
 * than one per credential. Credentials the org already refuses are neither
 * counted nor touched.
 *
 * Every covered member's legacy account key is counted (SI-443): Stratum
 * can't tell whether one is in use (storage/org-credentials.ts), and a key in
 * use is the widest credential there is, so it is refused with the rest.
 *
 * ## The owner's credentials (SI-443)
 *
 * Only the owner may revoke the owner's own credentials. When the actor is an
 * admin who is not the owner, the owner's covered credentials are skipped:
 * not touched, counted in `remaining`, and counted again in `ownerOnly`, so
 * the answer can say they are the owner's to revoke rather than "try again".
 *
 * At most {@link SSO_CREDENTIAL_REVOKE_BATCH} credentials are revoked per
 * request, so a large org can't run one request past the Worker's limits;
 * the answer says how many remain, and the action can be repeated.
 */
import type { Context } from "hono";
import { readOrgMemberEmails } from "../storage/org-credentials";
import type { Org } from "../storage/orgs";
import type { Env } from "../types";
import type { Logger } from "../utils/logger";
import {
  type ListedOrgCredential,
  listOrgCredentialsFor,
  mayRevokeOrgCredential,
  revokeListedOrgCredential,
} from "./org-credentials";
import {
  emailCoveredByDomains,
  readOrgSsoCoverage,
  type SsoConnectionState,
} from "./org-sso-required";
import { notifySecurityEvent } from "./security-notices";

type AppContext = Context<{ Bindings: Env }>;

/** How many credentials one request revokes at most. */
export const SSO_CREDENTIAL_REVOKE_BATCH = 100;

/** Credentials by kind. Counts only: never a name, an owner or an id. */
export interface SsoCredentialCounts {
  apiTokens: number;
  agents: number;
  oauthGrants: number;
  /** Legacy account keys, one per covered member at most (SI-443). */
  legacyKeys: number;
}

/** The covered credentials, counted; `truncated` when the listing hit its bound. */
export interface SsoCredentialImpact extends SsoCredentialCounts {
  truncated?: true;
}

type CoveredRead =
  | { kind: "covered"; credentials: ListedOrgCredential[]; truncated: boolean }
  | { kind: "no_active_connection"; state: Exclude<SsoConnectionState, "active"> }
  | { kind: "failed"; message: string };

/**
 * The credentials that reach the org, belong to a member its verified domains
 * cover, and are not already refused by it.
 */
async function readCoveredCredentials(
  env: Pick<Env, "DB" | "STATE">,
  org: Pick<Org, "id" | "slug" | "ownerId">,
  logger: Logger,
): Promise<CoveredRead> {
  const coverage = await readOrgSsoCoverage(env, logger, org.id);
  if (coverage === null) {
    return { kind: "failed", message: "The SSO connection could not be read" };
  }
  if (coverage.state !== "active") return { kind: "no_active_connection", state: coverage.state };
  const [view, emails] = await Promise.all([
    listOrgCredentialsFor(env, org, logger),
    readOrgMemberEmails(env.DB, logger, org.id),
  ]);
  if (view === undefined || !emails.success) {
    return { kind: "failed", message: "The org's credentials could not be read" };
  }
  const credentials = view.credentials.filter(
    (credential) =>
      credential.refusedForOrgAt === undefined &&
      emailCoveredByDomains(emails.data.get(credential.owner.id), coverage.domains),
  );
  return { kind: "covered", credentials, truncated: view.truncated === true };
}

/** No credentials of any kind. */
export function emptySsoCredentialCounts(): SsoCredentialCounts {
  return { apiTokens: 0, agents: 0, oauthGrants: 0, legacyKeys: 0 };
}

function countOne(counts: SsoCredentialCounts, kind: ListedOrgCredential["kind"]): void {
  switch (kind) {
    case "api_token":
      counts.apiTokens += 1;
      return;
    case "agent":
      counts.agents += 1;
      return;
    case "oauth_grant":
      counts.oauthGrants += 1;
      return;
    case "legacy_key":
      counts.legacyKeys += 1;
      return;
  }
}

function countAll(credentials: ReadonlyArray<ListedOrgCredential>): SsoCredentialCounts {
  const counts = emptySsoCredentialCounts();
  for (const credential of credentials) countOne(counts, credential.kind);
  return counts;
}

/** The total of a count. */
export function totalCredentials(counts: SsoCredentialCounts): number {
  return counts.apiTokens + counts.agents + counts.oauthGrants + counts.legacyKeys;
}

/**
 * How many credentials of covered members reach the org, by kind, for an org
 * admin. "no_active_connection" without an active connection (nothing is
 * covered); undefined when they can't be read.
 */
export async function ssoCredentialImpactFor(
  env: Pick<Env, "DB" | "STATE">,
  org: Pick<Org, "id" | "slug" | "ownerId">,
  logger: Logger,
): Promise<SsoCredentialImpact | "no_active_connection" | undefined> {
  const covered = await readCoveredCredentials(env, org, logger);
  if (covered.kind === "failed") return undefined;
  if (covered.kind === "no_active_connection") return "no_active_connection";
  return { ...countAll(covered.credentials), ...(covered.truncated ? { truncated: true } : {}) };
}

/** What revoking the covered credentials did. */
export type SsoCredentialRevocation =
  | {
      outcome: "done";
      revoked: SsoCredentialCounts;
      /** Covered credentials still working on the org: past the batch, after a
       * failure, or the owner's when the actor is not the owner. */
      remaining: SsoCredentialImpact;
      /** The owner's covered credentials, left because only the owner may
       * revoke them (SI-443); also counted in `remaining`. Absent when none. */
      ownerOnly?: SsoCredentialCounts;
      /** Set when a revocation failed part way; the ones before it stand. */
      failed?: string;
    }
  | { outcome: "no_active_connection"; state: Exclude<SsoConnectionState, "active"> }
  | { outcome: "failed"; message: string };

/**
 * Revoke the credentials of covered members that reach the org (see the module
 * comment), audit each, and email each owner once. The caller has checked that
 * the actor is an org admin. The owner's credentials are skipped unless the
 * actor is the owner.
 */
export async function revokeSsoCoveredCredentials(
  c: AppContext,
  logger: Logger,
  args: {
    org: Pick<Org, "id" | "slug" | "ownerId">;
    actorId: string;
    via: "api" | "page";
    batch?: number;
  },
): Promise<SsoCredentialRevocation> {
  const { org, actorId, via } = args;
  const covered = await readCoveredCredentials(c.env, org, logger);
  if (covered.kind === "failed") return { outcome: "failed", message: covered.message };
  if (covered.kind === "no_active_connection") {
    return { outcome: "no_active_connection", state: covered.state };
  }
  const batch = Math.max(1, args.batch ?? SSO_CREDENTIAL_REVOKE_BATCH);
  const revocable = covered.credentials.filter((credential) =>
    mayRevokeOrgCredential(org, actorId, credential),
  );
  const ownerOnly = covered.credentials.filter(
    (credential) => !mayRevokeOrgCredential(org, actorId, credential),
  );
  const now = new Date();
  const revoked = emptySsoCredentialCounts();
  const byOwner = new Map<string, SsoCredentialCounts>();
  let failed: string | undefined;
  let done = 0;
  for (const credential of revocable.slice(0, batch)) {
    const result = await revokeListedOrgCredential(c, logger, {
      org,
      actorId,
      credential,
      via,
      now,
      notifyOwner: false,
      reason: "sso_required",
    });
    if (result.outcome === "failed") {
      failed = result.message;
      break;
    }
    done += 1;
    // Unchanged (refused already, say through its agent) or gone since the
    // read: nothing was revoked, and nothing is left to revoke.
    if (result.outcome !== "revoked" && result.outcome !== "refused_for_org") continue;
    countOne(revoked, credential.kind);
    const owned = byOwner.get(credential.owner.id) ?? emptySsoCredentialCounts();
    countOne(owned, credential.kind);
    byOwner.set(credential.owner.id, owned);
  }
  for (const [ownerId, counts] of byOwner) {
    await notifySecurityEvent(c, logger, ownerId, {
      kind: "org_sso_credentials_revoked",
      orgSlug: org.slug,
      ...counts,
    });
  }
  return {
    outcome: "done",
    revoked,
    remaining: {
      ...countAll([...revocable.slice(done), ...ownerOnly]),
      ...(covered.truncated ? { truncated: true } : {}),
    },
    ...(ownerOnly.length > 0 ? { ownerOnly: countAll(ownerOnly) } : {}),
    ...(failed !== undefined ? { failed } : {}),
  };
}
