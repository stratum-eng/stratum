/**
 * Enforcing an org admin's refusal of a credential on the org's projects
 * (SI-439). What is listed and what revoking does is in
 * src/services/org-credentials.ts; this module is the request-time half, kept
 * apart so the authz helpers can import it without the listing's imports.
 *
 * The refusal is checked where every other org policy is, in
 * `effectiveOrgAccessLevel` (utils/authz.ts), so every route that reads or
 * writes an org project is covered by one decision: REST, MCP sub-requests
 * (which re-authenticate with the same credential), git smart-HTTP and the
 * HTML pages. The org's own `/api/orgs/:slug/*` routes, which decide admin
 * without authz, are guarded by `orgCredentialRefusalMiddleware`.
 *
 * The request's credentials are its API token (`apiTokenId`), its agent
 * (`agentId`, also set for a grant bound to an agent), its OAuth grant
 * (`oauthGrantId`) and its legacy account key (`legacyKeyId`, SI-443), all set
 * by `authMiddleware`. Git smart-HTTP, which owns its auth, records them
 * itself, including, for a workspace git credential, the credential that
 * minted it: a refused credential's workspace remote is refused with it.
 * Browser sessions are never refused: removing the person is the tool for
 * those.
 *
 * Fails CLOSED, as the maximum token lifetime check (SI-403) does: when the
 * refusals can't be read, a credential that could be refused gets none of the
 * access the org grants (a 503 that says to try again). Read from KV only for
 * a request made with such a credential, once per org per request.
 */
import type { Context } from "hono";
import { tryGetContext } from "hono/context-storage";
import { type CredentialRef, orgRefusesAnyCredential } from "../storage/org-credential-refusals";
import { findOrgSlugById } from "../storage/orgs";
import type { Env } from "../types";
import { createLogger } from "../utils/logger";

type AppContext = Context<{ Bindings: Env }>;

/** Why authz refused an org's resource to this credential. */
export interface CredentialRefusalDenial {
  orgId: string;
  /** The refusals could not be read, so the credential was refused without knowing. */
  unavailable: boolean;
}

type CachedRefusal = boolean | "unavailable";

declare module "hono" {
  interface ContextVariableMap {
    /**
     * Git smart-HTTP only (SI-439): the credentials the request presented,
     * including the one that minted a workspace git credential. Everywhere
     * else they are read from `apiTokenId`, `agentId` and `oauthGrantId`.
     */
    orgRefusableCredentials?: CredentialRef[];
    /** The org whose refusal of this credential denied the request. Set by
     * the authz check, answered by `orgCredentialRefusalMiddleware` (and
     * git-http) with an explicit refusal. */
    credentialRefusedByOrg?: CredentialRefusalDenial;
    /** Per-request cache of refusal lookups, by org id. */
    orgCredentialRefusalCache?: Map<string, CachedRefusal>;
  }
}

/** Machine-readable refusal code, for the JSON and git answers. */
export const CREDENTIAL_REFUSED_BY_ORG = "CREDENTIAL_REFUSED_BY_ORG";

/** The credentials this request presented that an org can refuse. No read. */
export function requestRefusableCredentials(c: { get: AppContext["get"] }): CredentialRef[] {
  const recorded = c.get("orgRefusableCredentials");
  if (recorded !== undefined) return recorded;
  const credentials: CredentialRef[] = [];
  const tokenId = c.get("apiTokenId");
  if (tokenId !== undefined) credentials.push({ kind: "api_token", id: tokenId });
  const agentId = c.get("agentId");
  if (agentId !== undefined) credentials.push({ kind: "agent", id: agentId });
  const grantId = c.get("oauthGrantId");
  if (grantId !== undefined) credentials.push({ kind: "oauth_grant", id: grantId });
  const legacyKeyId = c.get("legacyKeyId");
  if (legacyKeyId !== undefined) credentials.push({ kind: "legacy_key", id: legacyKeyId });
  return credentials;
}

/** Whether some org could refuse this request's credential at all. No read. */
export function requestCredentialMayBeRefused(c: { get: AppContext["get"] }): boolean {
  return requestRefusableCredentials(c).length > 0;
}

/**
 * For git smart-HTTP, whose narrowed context has no `set`: record the
 * credentials its own authentication resolved.
 */
export function applyRefusableCredentialsToCurrentRequest(credentials: CredentialRef[]): void {
  const c = tryGetContext<{ Bindings: Env }>();
  if (c !== undefined) c.set("orgRefusableCredentials", credentials);
}

/** Whether org `orgId` refuses one of the request's credentials, read once per request. */
async function cachedRefusal(
  c: AppContext,
  orgId: string,
  credentials: CredentialRef[],
): Promise<CachedRefusal> {
  let cache = c.get("orgCredentialRefusalCache");
  if (cache === undefined) {
    cache = new Map();
    c.set("orgCredentialRefusalCache", cache);
  }
  const hit = cache.get(orgId);
  if (hit !== undefined) return hit;
  const logger = createLogger({ component: "OrgCredentialRefusal", orgId });
  const read = await orgRefusesAnyCredential(c.env.STATE, orgId, credentials, logger);
  const value: CachedRefusal = read.success ? read.data : "unavailable";
  cache.set(orgId, value);
  return value;
}

/**
 * Does org `orgId` refuse the credential this request authenticated with?
 * False, without a read, for a request with no API token, agent, OAuth grant
 * or legacy key (a browser session, an anonymous caller).
 *
 * Fails CLOSED: refusals that can't be read refuse the credential. Callers
 * ask only for an org the caller is a member of, so a refusal never tells a
 * stranger anything.
 *
 * @param record When true (single-resource checks), remember the denial so the
 *   response can say why. List filters pass false.
 */
export async function orgRefusesCredential(
  c: AppContext,
  orgId: string,
  record = true,
): Promise<boolean> {
  const credentials = requestRefusableCredentials(c);
  if (credentials.length === 0) return false;
  const refusal = await cachedRefusal(c, orgId, credentials);
  if (refusal === false) return false;
  if (record) {
    c.set("credentialRefusedByOrg", { orgId, unavailable: refusal === "unavailable" });
  }
  return true;
}

/**
 * {@link orgRefusesCredential} for the authz helpers, which have no handle on
 * the request. Outside a request (queue consumers, scheduled jobs) there is no
 * credential and nothing to refuse.
 */
export async function orgRefusesCredentialForCurrentRequest(
  orgId: string,
  record = true,
): Promise<boolean> {
  const c = tryGetContext<{ Bindings: Env }>();
  return c ? orgRefusesCredential(c, orgId, record) : false;
}

/** A refusal ready to render: the org by slug. */
export interface CredentialRefusal {
  slug: string;
  unavailable: boolean;
}

/** Resolve a recorded denial for the answer, and clear it so it is answered once. */
export async function credentialRefusalFor(
  c: AppContext,
  denial: CredentialRefusalDenial,
): Promise<CredentialRefusal> {
  c.set("credentialRefusedByOrg", undefined);
  const logger = createLogger({ component: "OrgCredentialRefusal", orgId: denial.orgId });
  const found = await findOrgSlugById(c.env.DB, logger, denial.orgId);
  const slug = found.success && found.data !== null ? found.data : denial.orgId;
  return { slug, unavailable: denial.unavailable };
}

/** The denial authz recorded on the current request, for git smart-HTTP. */
export async function takeRecordedCredentialRefusal(): Promise<CredentialRefusal | undefined> {
  const c = tryGetContext<{ Bindings: Env }>();
  const denial = c?.get("credentialRefusedByOrg");
  if (c === undefined || denial === undefined) return undefined;
  return credentialRefusalFor(c, denial);
}

/** What a refused credential is told. */
export function credentialRefusalMessage(refusal: CredentialRefusal): string {
  if (refusal.unavailable) {
    return `Could not check whether the organization '${refusal.slug}' allows this credential just now. Try again in a moment.`;
  }
  return `An admin of the organization '${refusal.slug}' has stopped this credential from reaching its projects. It still works outside '${refusal.slug}'. Ask an admin of '${refusal.slug}' if you need access, and use another credential.`;
}
