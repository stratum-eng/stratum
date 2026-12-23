/**
 * Org admins see and revoke the credentials that reach the org's projects
 * (SI-439).
 *
 * ## What is listed
 *
 * `readOrgCredentials` (storage/org-credentials.ts): the live API tokens,
 * agents and OAuth grants of the org's live members (its owner included) that
 * can reach the org's projects, and each member's legacy account key (SI-443).
 * Never a token value, hash or prefix.
 *
 * ## The owner's credentials (SI-443)
 *
 * Only the org's owner (`orgs.owner_id`) may revoke or refuse the owner's own
 * credentials on the org: an admin could otherwise cut the owner off the
 * org's projects, and the owner is the one person an admin can't remove. The
 * listing marks those `revocable: false` for anyone else, and revoking one
 * answers `owner_only` without reading or writing anything more. The owner
 * may revoke anyone's, their own included.
 *
 * ## What revoking does
 *
 * It depends on how far the credential reaches:
 *
 * - An API token bound to the org or one of its projects is revoked (soft,
 *   as its owner would revoke it), so it stops everywhere it could reach,
 *   which is the org alone, and so does any workspace git credential it
 *   minted. The same statement member removal uses for org-bound tokens
 *   (SI-428) is not reused as is: that one revokes only once the person is no
 *   longer a member, and also covers project-bound tokens nowhere.
 * - Anything wider is refused on the org's projects only, not deleted: an
 *   account-wide API token (it also reaches its owner's personal projects and
 *   other orgs), an agent, an OAuth grant, and the legacy account key. Agents and grants carry no
 *   binding at all (they act wherever their owner can), so none of them is
 *   ever "limited to the org" and deleting one would take away access the org
 *   has no say over. The refusal is a KV record per (org, credential)
 *   (storage/org-credential-refusals.ts); refusing an agent also refuses every
 *   OAuth grant bound to that agent, since those act as it.
 *
 * Each revocation writes one `org.credential_revoked` audit entry and sends
 * the credential's owner one security email (SI-387). Revoking a credential
 * the org already refuses changes nothing and writes nothing.
 *
 * ## Enforcement
 *
 * In src/services/org-credential-refusal.ts, through the authz helpers.
 */
import type { Context } from "hono";
import { recordAudit } from "../storage/audit";
import {
  type CredentialRef,
  credentialRefKey,
  listOrgCredentialRefusals,
  type OrgCredentialKind,
  orgRefusesAnyCredential,
  putOrgCredentialRefusal,
} from "../storage/org-credential-refusals";
import {
  type OrgCredential,
  readOrgCredentials,
  revokeOrgLimitedApiToken,
} from "../storage/org-credentials";
import type { Org } from "../storage/orgs";
import { listProjectsByNamespace } from "../storage/state";
import type { Env } from "../types";
import type { Logger } from "../utils/logger";
import { notifySecurityEvent } from "./security-notices";

type AppContext = Context<{ Bindings: Env }>;

/** A credential as the API and the page show it, with whether the org refuses it. */
export interface ListedOrgCredential extends OrgCredential {
  /** Set when the org refuses this credential on its projects (it still works elsewhere). */
  refusedForOrgAt?: string;
  /** Whether the person listing may revoke it: false for the owner's own
   * credentials when they are not the owner (SI-443). */
  revocable: boolean;
}

/** What anyone but the owner is told about the owner's own credential (SI-443). */
export const OWNER_CREDENTIAL_MESSAGE =
  "Only the organization's owner can revoke or refuse the owner's own credentials.";

/**
 * Whether `actorId` may revoke or refuse `credential` on the org (SI-443):
 * anyone's but the owner's, and the owner's only when the actor is the owner.
 * The caller has checked that the actor is an org admin or the owner.
 */
export function mayRevokeOrgCredential(
  org: Pick<Org, "ownerId">,
  actorId: string | undefined,
  credential: Pick<OrgCredential, "owner">,
): boolean {
  return credential.owner.id !== org.ownerId || actorId === org.ownerId;
}

export interface OrgCredentialsView {
  credentials: ListedOrgCredential[];
  truncated?: true;
}

/** The ids of the projects the org owns, or null when they can't be read. */
async function orgProjectIds(
  env: Pick<Env, "STATE">,
  org: { id: string; slug: string },
  logger: Logger,
): Promise<Set<string> | null> {
  const projects = await listProjectsByNamespace(env.STATE, `@${org.slug}`, logger);
  if (!projects.success) return null;
  return new Set(
    projects.data
      .filter((project) => project.ownerType === "org" && project.ownerId === org.id)
      .map((project) => project.id),
  );
}

/**
 * The credentials that can reach the org's projects, for an org admin, each
 * marked when the org already refuses it and whether `actorId` may revoke it
 * (without an actor, as for anyone but the owner). Undefined when they can't
 * be read.
 */
export async function listOrgCredentialsFor(
  env: Pick<Env, "STATE" | "DB">,
  org: Pick<Org, "id" | "slug" | "ownerId">,
  logger: Logger,
  actorId?: string,
): Promise<OrgCredentialsView | undefined> {
  const projectIds = await orgProjectIds(env, org, logger);
  if (projectIds === null) return undefined;
  const [listing, refusals] = await Promise.all([
    readOrgCredentials(env.DB, logger, org.id, projectIds),
    listOrgCredentialRefusals(env.STATE, org.id, logger),
  ]);
  if (!listing.success || !refusals.success) return undefined;
  return {
    credentials: listing.data.credentials.map((credential) => {
      const refusal = refusals.data.get(credentialRefKey(credential));
      // A refused agent refuses the grants that act as it, too.
      const viaAgent =
        credential.actsAsAgent !== undefined
          ? refusals.data.get(credentialRefKey({ kind: "agent", id: credential.actsAsAgent.id }))
          : undefined;
      const refused = refusal ?? viaAgent;
      const revocable = mayRevokeOrgCredential(org, actorId, credential);
      return refused !== undefined && credential.reach === "wider"
        ? { ...credential, refusedForOrgAt: refused.refusedAt, revocable }
        : { ...credential, revocable };
    }),
    ...(listing.data.truncated ? { truncated: true as const } : {}),
  };
}

/** What revoking one credential did. */
export type OrgCredentialRevocation =
  /** Limited to the org: revoked everywhere. */
  | { outcome: "revoked"; credential: OrgCredential }
  /** Wider than the org: refused on the org's projects, working elsewhere. */
  | { outcome: "refused_for_org"; credential: OrgCredential }
  /** Already refused on the org: nothing changed, nothing written. */
  | { outcome: "unchanged"; credential: OrgCredential }
  /** No such credential reaches the org (whoever's it is). */
  | { outcome: "not_found" }
  /** The org owner's own credential, and the actor is not the owner (SI-443):
   * nothing changed, nothing written. */
  | { outcome: "owner_only" }
  | { outcome: "failed"; message: string };

/**
 * Revoke one credential that reaches the org (see the module comment for what
 * that does), audit it and email its owner. The caller has checked that the
 * actor is an org admin. A credential that does not reach this org is
 * `not_found`, so an admin of one org can't touch another org's credentials or
 * a member's purely personal ones; the owner's, for anyone but the owner, is
 * `owner_only`.
 */
export async function revokeOrgCredential(
  c: AppContext,
  logger: Logger,
  args: {
    org: Pick<Org, "id" | "slug" | "ownerId">;
    actorId: string;
    credential: { kind: OrgCredentialKind; id: string };
    via: "api" | "page";
    now?: Date;
  },
): Promise<OrgCredentialRevocation> {
  const { org, actorId, via } = args;
  const now = args.now ?? new Date();
  const projectIds = await orgProjectIds(c.env, org, logger);
  if (projectIds === null)
    return { outcome: "failed", message: "Could not read the org's projects" };
  const found = await readOrgCredentials(c.env.DB, logger, org.id, projectIds, args.credential);
  if (!found.success) return { outcome: "failed", message: "Could not read the credential" };
  const credential = found.data.credentials[0];
  if (credential === undefined) return { outcome: "not_found" };
  return revokeListedOrgCredential(c, logger, { org, actorId, credential, via, now });
}

/**
 * Revoke one credential already read from {@link readOrgCredentials} as
 * reaching the org: {@link revokeOrgCredential} after its read, and the
 * revocation of the credentials an org's verified SSO domains cover (SI-440),
 * which reads them all at once. Each write checks again (the binding in the
 * UPDATE, the refusal before it is stored), so a credential that changed since
 * the read is `not_found` or `unchanged`, never wrongly revoked.
 *
 * `notifyOwner: false` leaves the owner's email to the caller, which sends one
 * per owner for a batch; `reason` is recorded in the audit entry. The org
 * owner's own credential is `owner_only` unless the actor is the owner.
 */
export async function revokeListedOrgCredential(
  c: AppContext,
  logger: Logger,
  args: {
    org: Pick<Org, "id" | "slug" | "ownerId">;
    actorId: string;
    credential: OrgCredential;
    via: "api" | "page";
    now?: Date;
    notifyOwner?: boolean;
    reason?: "sso_required";
  },
): Promise<OrgCredentialRevocation> {
  const { org, actorId, credential, via } = args;
  const now = args.now ?? new Date();
  if (!mayRevokeOrgCredential(org, actorId, credential)) return { outcome: "owner_only" };
  let outcome: "revoked" | "refused_for_org";
  if (credential.reach === "org" && credential.limitedTo !== undefined) {
    let revoked: boolean;
    try {
      revoked = await revokeOrgLimitedApiToken(c.env.DB, {
        tokenId: credential.id,
        userId: credential.owner.id,
        limitedTo:
          credential.limitedTo.kind === "org"
            ? { kind: "org", orgId: org.id }
            : { kind: "project", projectId: credential.limitedTo.projectId },
        now,
      });
    } catch (error) {
      logger.error(
        "Failed to revoke an org-limited API token",
        error instanceof Error ? error : undefined,
        { orgId: org.id, tokenId: credential.id },
      );
      return { outcome: "failed", message: "The credential could not be revoked" };
    }
    // Revoked by someone else between the read and the write.
    if (!revoked) return { outcome: "not_found" };
    outcome = "revoked";
  } else {
    // A grant that acts as an agent the org refuses is refused already.
    const self: CredentialRef = { kind: credential.kind, id: credential.id };
    const refusable: CredentialRef[] = [self];
    if (credential.actsAsAgent !== undefined) {
      refusable.push({ kind: "agent", id: credential.actsAsAgent.id });
    }
    const already = await orgRefusesAnyCredential(c.env.STATE, org.id, refusable, logger);
    if (!already.success) {
      return { outcome: "failed", message: "Could not read the org's refusals" };
    }
    if (already.data) return { outcome: "unchanged", credential };
    try {
      await putOrgCredentialRefusal(c.env.STATE, org.id, self, {
        refusedAt: now.toISOString(),
      });
    } catch (error) {
      logger.error(
        "Failed to store an org credential refusal",
        error instanceof Error ? error : undefined,
        { orgId: org.id, kind: credential.kind },
      );
      return { outcome: "failed", message: "The credential could not be refused" };
    }
    outcome = "refused_for_org";
  }

  await recordAudit(c.env.DB, logger, {
    action: "org.credential_revoked",
    actorType: "user",
    actorId,
    subject: credential.id,
    orgId: org.id,
    detail: {
      slug: org.slug,
      kind: credential.kind,
      name: credential.name,
      userId: credential.owner.id,
      outcome,
      via,
      ...(args.reason !== undefined ? { reason: args.reason } : {}),
    },
  });
  if (args.notifyOwner !== false) {
    await notifySecurityEvent(c, logger, credential.owner.id, {
      kind: "org_credential_revoked",
      orgSlug: org.slug,
      credentialKind: credential.kind,
      credentialName: credential.name,
      outcome,
    });
  }
  return { outcome, credential };
}

/** The listing as the JSON answer carries it. */
export function credentialsBody(view: OrgCredentialsView): {
  credentials: Array<Record<string, unknown>>;
  truncated?: true;
} {
  return {
    credentials: view.credentials.map(credentialBody),
    ...(view.truncated ? { truncated: true as const } : {}),
  };
}

/** One credential as the JSON answer carries it: never a secret or any part of one. */
export function credentialBody(credential: ListedOrgCredential): Record<string, unknown> {
  return {
    kind: credential.kind,
    id: credential.id,
    owner: { id: credential.owner.id, username: credential.owner.username },
    name: credential.name,
    scope: credential.scope,
    createdAt: credential.createdAt,
    lastUsedAt: credential.lastUsedAt,
    expiresAt: credential.expiresAt,
    reach: credential.reach,
    ...(credential.limitedTo !== undefined ? { limitedTo: credential.limitedTo } : {}),
    ...(credential.actsAsAgent !== undefined ? { actsAsAgent: credential.actsAsAgent } : {}),
    refusedForOrg: credential.refusedForOrgAt !== undefined,
    revocable: credential.revocable,
    ...(credential.refusedForOrgAt !== undefined && credential.refusedForOrgAt !== ""
      ? { refusedForOrgAt: credential.refusedForOrgAt }
      : {}),
  };
}
