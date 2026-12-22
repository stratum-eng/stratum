/**
 * Organization maximum API token lifetime (SI-403).
 *
 * An org admin may require that every API token able to reach the org's
 * projects expires within 30, 90 or 365 days of its creation. Two halves:
 *
 * - Minting: a token bound to the org, or to one of its projects, is refused
 *   unless its expiry keeps within the limit. An account-wide token is not
 *   refused at minting: it is the member's own, and also reaches their
 *   personal projects, which the org has no say over.
 * - Use: a scoped API token that breaks the limit (no expiry, or a longer
 *   one, whenever it was minted) gets none of the access the org grants. The
 *   check runs where every other org policy runs, in the authz helpers'
 *   `effectiveOrgAccessLevel`, so every route that reads or writes an org
 *   project (REST, MCP sub-requests, git smart-HTTP, the HTML pages) is
 *   covered by the one decision. The org's own `/api/orgs/:slug/*` routes are
 *   guarded by `orgTokenLifetimeMiddleware`.
 *
 * Only `api_tokens` rows minted as API tokens are subject to it. OAuth grants
 * (MCP connections, CLI sign-ins) already expire, and agent tokens and the
 * legacy account key are other credentials with their own controls.
 *
 * Scoped to the org's own resources, like the second-factor policy and the IP
 * allowlist: an org grants membership without the member's consent, so its
 * policy never reaches the member's personal projects or other orgs.
 */
import type { Context } from "hono";
import { tryGetContext } from "hono/context-storage";
import { recordAudit } from "../storage/audit";
import {
  countTokenLifetimeImpact,
  deleteOrgTokenLifetime,
  getOrgTokenLifetime,
  lifetimeWithin,
  type OrgTokenLifetime,
  putOrgTokenLifetime,
  TOKEN_LIFETIME_CHOICES,
  type TokenLifetimeDays,
  type TokenLifetimeImpact,
} from "../storage/org-token-lifetime";
import { findOrgSlugById } from "../storage/orgs";
import { listProjectsByNamespace } from "../storage/state";
import type { Env } from "../types";
import { createLogger, type Logger } from "../utils/logger";

/** A scoped API token's lifetime, as the request that presented it recorded it. */
export interface ApiTokenLifetime {
  createdAt: string;
  expiresAt: string | null;
}

/** Why authz refused an org's resource to this token. `maxDays` null: the
 * org's limit could not be read, so the token was refused without one. */
export interface TokenLifetimeDenial {
  orgId: string;
  maxDays: TokenLifetimeDays | null;
}

type CachedLimit = OrgTokenLifetime | null | "unavailable";

declare module "hono" {
  interface ContextVariableMap {
    /**
     * Scoped API tokens only (SI-403): when the token was minted and when it
     * expires. Set by `authMiddleware` and git smart-HTTP; absent for every
     * other credential, which no org token-lifetime limit applies to.
     */
    apiTokenLifetime?: ApiTokenLifetime;
    /** The org whose token lifetime limit refused this request access to one
     * of its resources. Set by the authz check, answered by
     * `orgTokenLifetimeMiddleware` (and git-http) with an explicit refusal. */
    tokenLifetimeDeniedOrg?: TokenLifetimeDenial;
    /** Per-request cache of org limits, by org id. */
    orgTokenLifetimeCache?: Map<string, CachedLimit>;
  }
}

type AppContext = Context<{ Bindings: Env }>;

/** Machine-readable refusal code, shared by the JSON and git answers and the mint refusal. */
export const TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT = "TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT";

/** The shortest limit an org can set: a token within it keeps within every limit. */
const SHORTEST_LIMIT = Math.min(...TOKEN_LIFETIME_CHOICES);

/**
 * Record the authenticating scoped token's lifetime on the request. Called by
 * the scoped-token branch of `authMiddleware`; nothing else sets it.
 */
export function applyApiTokenLifetime(
  c: { set: AppContext["set"] },
  lifetime: ApiTokenLifetime | undefined,
): void {
  if (lifetime !== undefined) c.set("apiTokenLifetime", lifetime);
}

/** {@link applyApiTokenLifetime} for git smart-HTTP, whose narrowed context has no `set`. */
export function applyApiTokenLifetimeToCurrentRequest(
  lifetime: ApiTokenLifetime | undefined,
): void {
  const c = tryGetContext<{ Bindings: Env }>();
  if (c !== undefined) applyApiTokenLifetime(c, lifetime);
}

/** Whether a token this long-lived could break some org's limit at all. */
function couldBreakAnyLimit(lifetime: ApiTokenLifetime): boolean {
  return !lifetimeWithin(lifetime, SHORTEST_LIMIT);
}

/** Whether this request's credential is one some org's limit could refuse:
 * a scoped API token living longer than the shortest limit. No read. */
export function requestTokenMayBreakOrgLimit(c: AppContext): boolean {
  const lifetime = c.get("apiTokenLifetime");
  return lifetime !== undefined && couldBreakAnyLimit(lifetime);
}

/** The org's limit, read once per request. */
async function cachedLimit(c: AppContext, orgId: string): Promise<CachedLimit> {
  let cache = c.get("orgTokenLifetimeCache");
  if (cache === undefined) {
    cache = new Map();
    c.set("orgTokenLifetimeCache", cache);
  }
  const hit = cache.get(orgId);
  if (hit !== undefined) return hit;
  const logger = createLogger({ component: "OrgTokenLifetime", orgId });
  const read = await getOrgTokenLifetime(c.env.STATE, orgId, logger);
  const value: CachedLimit = read.success ? read.data : "unavailable";
  cache.set(orgId, value);
  return value;
}

/**
 * Does org `orgId`'s token lifetime limit refuse the token this request
 * authenticated with? False for every credential but a scoped API token, and
 * for a token short-lived enough to keep within any limit, without a read.
 *
 * Fails CLOSED: a limit that can't be read refuses a token that could break
 * one. Callers ask only for an org the caller is a member of, so a refusal
 * never tells a stranger anything.
 *
 * @param record When true (single-resource checks), remember the denial so the
 *   response can say why. List filters pass false.
 */
export async function orgRefusesTokenLifetime(
  c: AppContext,
  orgId: string,
  record = true,
): Promise<boolean> {
  const lifetime = c.get("apiTokenLifetime");
  if (lifetime === undefined || !couldBreakAnyLimit(lifetime)) return false;
  const limit = await cachedLimit(c, orgId);
  if (limit === null) return false;
  if (limit !== "unavailable" && lifetimeWithin(lifetime, limit.maxDays)) return false;
  if (record) {
    c.set("tokenLifetimeDeniedOrg", {
      orgId,
      maxDays: limit === "unavailable" ? null : limit.maxDays,
    });
  }
  return true;
}

/**
 * {@link orgRefusesTokenLifetime} for the authz helpers, which have no handle
 * on the request. Outside a request (queue consumers, scheduled jobs) there is
 * no token and nothing to refuse.
 */
export async function orgRefusesTokenLifetimeForCurrentRequest(
  orgId: string,
  record = true,
): Promise<boolean> {
  const c = tryGetContext<{ Bindings: Env }>();
  return c ? orgRefusesTokenLifetime(c, orgId, record) : false;
}

/** A refusal ready to render: the org by slug, and its limit. */
export interface TokenLifetimeRefusal {
  slug: string;
  maxDays: TokenLifetimeDays | null;
}

/** Resolve a recorded denial for the answer, and clear it so it is answered once. */
export async function tokenLifetimeRefusalFor(
  c: AppContext,
  denial: TokenLifetimeDenial,
): Promise<TokenLifetimeRefusal> {
  c.set("tokenLifetimeDeniedOrg", undefined);
  const logger = createLogger({ component: "OrgTokenLifetime", orgId: denial.orgId });
  const found = await findOrgSlugById(c.env.DB, logger, denial.orgId);
  const slug = found.success && found.data !== null ? found.data : denial.orgId;
  return { slug, maxDays: denial.maxDays };
}

/**
 * The denial authz recorded on the current request, if any, for git
 * smart-HTTP, whose narrowed context type has no `get`.
 */
export async function takeRecordedTokenLifetimeDenial(): Promise<TokenLifetimeRefusal | undefined> {
  const c = tryGetContext<{ Bindings: Env }>();
  const denial = c?.get("tokenLifetimeDeniedOrg");
  if (c === undefined || denial === undefined) return undefined;
  return tokenLifetimeRefusalFor(c, denial);
}

/** What a token refused on use is told. */
export function tokenLifetimeRefusalMessage(refusal: TokenLifetimeRefusal): string {
  if (refusal.maxDays === null) {
    return `The organization '${refusal.slug}' limits how long API tokens may live, and that limit could not be checked just now. Try again in a moment.`;
  }
  return `The organization '${refusal.slug}' requires API tokens that reach its projects to expire within ${refusal.maxDays} days of their creation, and this token does not. Create a token that expires within ${refusal.maxDays} days at /settings/tokens and use it instead. Access to anything outside '${refusal.slug}' is not affected.`;
}

/** What a member creating a token that breaks the limit is told. */
export function tokenLifetimeMintRefusalMessage(slug: string, maxDays: number): string {
  return `The organization '${slug}' requires API tokens that reach it to expire within ${maxDays} days. Set an expiry of ${maxDays} days or less.`;
}

/** The outcome of checking a token about to be minted against its org's limit. */
export type TokenLifetimeMintCheck =
  | { outcome: "allowed" }
  | { outcome: "refused"; slug: string; maxDays: TokenLifetimeDays }
  /** The org's limit could not be read: refuse (fail closed), naming the org. */
  | { outcome: "unavailable"; slug: string };

/**
 * Check a token about to be minted against the limit of the org it reaches
 * (`reachesOrgId`: the bound org, or the org owning the bound project). A
 * token that reaches no org, or reaches one with no limit, is allowed. The
 * minter can already reach the org, so naming it tells them nothing new.
 */
export async function checkTokenLifetimeForMint(
  env: Pick<Env, "STATE" | "DB">,
  logger: Logger,
  reachesOrgId: string | undefined,
  expiresInDays: number | undefined,
): Promise<TokenLifetimeMintCheck> {
  if (reachesOrgId === undefined) return { outcome: "allowed" };
  const limit = await getOrgTokenLifetime(env.STATE, reachesOrgId, logger);
  if (!limit.success) {
    return { outcome: "unavailable", slug: await orgSlugOrId(env, logger, reachesOrgId) };
  }
  if (limit.data === null) return { outcome: "allowed" };
  if (expiresInDays !== undefined && expiresInDays <= limit.data.maxDays) {
    return { outcome: "allowed" };
  }
  const slug = await orgSlugOrId(env, logger, reachesOrgId);
  return { outcome: "refused", slug, maxDays: limit.data.maxDays };
}

/** The org's slug for an answer, or its id when the slug can't be read. */
async function orgSlugOrId(env: Pick<Env, "DB">, logger: Logger, orgId: string): Promise<string> {
  const found = await findOrgSlugById(env.DB, logger, orgId);
  return found.success && found.data !== null ? found.data : orgId;
}

/** What a write of the limit did. */
export type OrgTokenLifetimeWrite =
  | { outcome: "changed"; previous: TokenLifetimeDays | null }
  | { outcome: "unchanged" }
  | { outcome: "failed"; message: string };

/**
 * Set (`maxDays` a choice) or turn off (`maxDays` null) the org's limit, and
 * audit the change. Writing the value already in force changes nothing and
 * writes no audit entry. The caller has checked that the actor is an org admin.
 */
export async function writeOrgTokenLifetime(
  env: Pick<Env, "STATE" | "DB">,
  logger: Logger,
  args: {
    org: { id: string; slug: string };
    actorId: string;
    maxDays: TokenLifetimeDays | null;
    via: "api" | "page";
    now?: Date;
  },
): Promise<OrgTokenLifetimeWrite> {
  const { org, actorId, maxDays, via } = args;
  const current = await getOrgTokenLifetime(env.STATE, org.id, logger);
  // An unreadable record can still be replaced or removed: that is the fix.
  const previous = current.success ? (current.data?.maxDays ?? null) : null;
  if (current.success && previous === maxDays) return { outcome: "unchanged" };
  try {
    if (maxDays === null) {
      await deleteOrgTokenLifetime(env.STATE, org.id);
    } else {
      await putOrgTokenLifetime(env.STATE, org.id, {
        maxDays,
        setBy: actorId,
        setAt: (args.now ?? new Date()).toISOString(),
      });
    }
  } catch (error) {
    logger.error(
      "Failed to store an org token lifetime limit",
      error instanceof Error ? error : undefined,
      { orgId: org.id },
    );
    return { outcome: "failed", message: "The token lifetime limit could not be saved" };
  }
  await recordAudit(env.DB, logger, {
    action: "org.token_lifetime_changed",
    actorType: "user",
    actorId,
    subject: org.id,
    orgId: org.id,
    detail: { slug: org.slug, maxTokenLifetimeDays: maxDays, previous, via },
  });
  return { outcome: "changed", previous };
}

/**
 * The live tokens a limit of `maxDays` refuses in `org` (SI-403), for an org
 * admin: counts only, never names. Undefined on a failed count: a wrong zero
 * would be worse than no number.
 */
export async function tokenLifetimeImpactFor(
  env: Pick<Env, "STATE" | "DB">,
  org: { id: string; slug: string },
  maxDays: TokenLifetimeDays,
  logger: Logger,
): Promise<TokenLifetimeImpact | undefined> {
  const projects = await listProjectsByNamespace(env.STATE, `@${org.slug}`, logger);
  if (!projects.success) return undefined;
  const orgProjectIds = new Set(
    projects.data
      .filter((project) => project.ownerType === "org" && project.ownerId === org.id)
      .map((project) => project.id),
  );
  const impact = await countTokenLifetimeImpact(env.DB, logger, org.id, orgProjectIds, maxDays);
  return impact.success ? impact.data : undefined;
}
