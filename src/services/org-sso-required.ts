/**
 * Organization "Require SSO for verified domains" (SI-411).
 *
 * An org admin with an enabled, domain-verified OIDC connection may require
 * that people whose email is on one of the connection's verified domains sign
 * in to the web app through the org's identity provider, so the IdP's MFA and
 * conditional access cannot be skipped by a magic link, GitHub or Google.
 *
 * ## Who it applies to
 *
 * Decided by email domain, not by org membership: a verified domain is proven
 * by DNS to be the org's, and verified domains are unique across connections,
 * so each domain names at most one org. The emails that count are:
 *
 * - the account's own address (`users.email`), the address the sign-in
 *   resolves to, read live at every sign-in and on every session use; and
 * - the address the provider asserted for THIS sign-in, when it differs (a
 *   GitHub account linked by id whose verified email is a corporate one).
 *
 * The domain is the part after the last "@", lowercased, with one trailing
 * dot dropped and converted to its ASCII (punycode) form (`emailDomainOf`),
 * compared EXACTLY: `acme.com` covers neither `evilacme.com` nor
 * `sub.acme.com` (a subdomain must be verified as a domain of its own, exactly
 * as SSO sign-in itself checks). The session check matches the stored
 * address's domain in SQL, which can do neither conversion, and for an address
 * those steps change it looks the normalised domain up in TypeScript, so an
 * account stored as `dev@acme.example.` or with a Unicode domain is covered
 * on every session use too.
 * Addresses a provider asserted at earlier sign-ins (the `identities` table)
 * do not count: an account whose own address is a personal one, such as a
 * contractor's, keeps its usual sign-in. Stratum has no way to change an
 * account's address, and should one be added, both checks read the address
 * in force at the time.
 *
 * ## What it refuses
 *
 * - Every browser sign-in (magic link, GitHub, Google, completing a parked
 *   OAuth sign-up, finishing a passkey step) for such an account, unless it is
 *   the org's own OIDC sign-in. Checked in `completeBrowserSignIn` and again in
 *   `mintBrowserSession`, the one place every browser session is minted, so
 *   the policy cannot change between the primary factor and the passkey.
 * - Creating a new account on such an address any way but SSO (sign-up by
 *   magic link or by GitHub/Google), refused before the account exists.
 * - An existing browser session of such an account that did not sign in
 *   through the org's SSO: ended the next time it is used (`authMiddleware`).
 *
 * Every refusal sends the person to `/auth/sso/<org slug>/required`, built
 * from the org's stored slug, never from input.
 *
 * ## What it leaves alone
 *
 * API tokens, agent tokens, OAuth grants already given (MCP clients, CLI
 * sign-ins) and git credentials are not browser sessions and keep working;
 * their own org rules (second factor, IP allowlist, SI-403 token lifetime)
 * still apply. Turning the setting on does not by itself revoke any of them:
 * the admin may choose to revoke the ones covered people made, then or later
 * (SI-440, src/services/org-sso-credentials.ts).
 *
 * Refusing GitHub or Google by the address they assert is not a boundary for
 * an account whose own address is on another domain: such an account is not
 * covered, and can sign in with any provider whose address is not covered.
 *
 * ## Break-glass
 *
 * The org's owner (the `orgs.owner_id` account, not any admin) may still sign
 * in by magic link, for when the IdP is down. Each such sign-in writes an
 * `org.sso_break_glass_sign_in` audit entry in the org's log and sends a
 * security email (SI-387) every time, outside the rate limit, to the owner and
 * to every other admin of the org, however many (so a stolen mailbox alone is
 * not silent),
 * and the session is marked in KV as the owner's break-glass session for that
 * org. The session lives 12 hours whatever "remember me" said, can't be
 * refreshed, and its marker lives exactly as long. The marker is re-checked
 * against the org's current owner on every use, so it cannot keep any other
 * session alive, and ownership moving away ends it.
 *
 * Break-glass needs a second factor (SI-440): the owner's passkey is asked
 * for like any other sign-in (`completeBrowserSignIn` parks the sign-in behind
 * `/auth/2fa`), and `mintBrowserSession` mints a break-glass session only for
 * a sign-in that passed it (a passkey or a recovery code). An owner with no
 * passkey is refused, no session is made, and the attempt is audited
 * (`org.sso_break_glass_refused`) and emailed like a break-glass sign-in, so
 * the owner's mailbox alone never opens the org. To keep that true, the
 * setting can be turned on only while the owner has a passkey.
 *
 * ## When the connection stops being active
 *
 * Enforcement needs an enabled connection with verified domains at the moment
 * it is checked, so a disabled, deleted or re-domained connection stops it at
 * once rather than locking everyone out. The stored setting is also bound to
 * the connection's version (id, domains-verified time, last update) as it was
 * when the setting was turned on, and a setting bound to another version is
 * off: whatever order a disable and the setting's write landed in, enabling
 * the connection again does not silently bring enforcement back; an admin
 * turns it on again. The SSO admin routes turn the setting off when the
 * connection changes and write an `org.sso_required_changed` audit entry
 * saying why; a mismatch found any other way is turned off and audited the
 * first time it is seen. Rotating the SCIM token or saving the connection
 * with the same domains carries the setting over to the new version.
 *
 * ## Failure
 *
 * Fails CLOSED: when the setting or the connections cannot be read, a sign-in
 * for an address an active connection covers is refused with a "try again"
 * answer and a session request gets a 503 (the session is kept). So does a
 * break-glass marker that can't be read. The enforcement path reads the
 * setting with a 30-second KV edge cache, so a change can take that long
 * longer to reach every location.
 */
import type { Context } from "hono";
import { recordAudit } from "../storage/audit";
import {
  type ActiveSsoDomains,
  deleteOrgSsoRequired,
  emailDomainOf,
  getBreakGlassSession,
  getOrgSlugAndOwner,
  getOrgSsoRequired,
  listActiveSsoDomains,
  listOrgAdminIdsExcept,
  needsDomainNormalising,
  normalizedEmailForSso,
  ORG_ADMIN_PAGE_SIZE,
  type OrgSsoRequired,
  putBreakGlassSession,
  putOrgSsoRequired,
  SSO_REQUIRED_CACHE_TTL_SECONDS,
  type SsoConnectionVersion,
  type SsoDomainConnection,
  sameConnectionVersion,
} from "../storage/org-sso-required";
import { getSsoConnectionByOrgId } from "../storage/sso";
import { getUser } from "../storage/users";
import { countPasskeys } from "../storage/webauthn";
import type { Env } from "../types";
import { acceptsMediaType } from "../utils/accept";
import { auditAuthFailure } from "../utils/auth-audit";
import { hashToken } from "../utils/crypto";
import { NotFoundError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { notifySecurityEvent } from "./security-notices";

type AppContext = Context<{ Bindings: Env }>;

/** Machine-readable refusal code, for JSON answers. */
export const SSO_REQUIRED = "SSO_REQUIRED";

/** The org as an enforcement decision names it. */
export interface EnforcingOrg {
  id: string;
  slug: string;
  ownerId: string;
}

/**
 * Where a refused sign-in or ended session is sent: the org's SSO page, built
 * from its stored slug (never from request input, so never an open redirect).
 */
export function ssoRequiredPath(slug: string): string {
  return `/auth/sso/${encodeURIComponent(slug)}/required`;
}

export type SsoEnforcement =
  { kind: "none" } | { kind: "required"; orgs: EnforcingOrg[] } | { kind: "unavailable" };

/**
 * The orgs that require SSO for any of `emails`, in the order the emails are
 * given (the account's own address first). Fails closed: "unavailable" when
 * the connections, a setting or an org cannot be read.
 */
export async function findSsoEnforcement(
  env: Pick<Env, "DB" | "STATE">,
  logger: Logger,
  emails: ReadonlyArray<string | undefined>,
): Promise<SsoEnforcement> {
  const domains: string[] = [];
  for (const email of emails) {
    if (email === undefined) continue;
    const domain = emailDomainOf(email);
    if (domain !== "" && !domains.includes(domain)) domains.push(domain);
  }
  if (domains.length === 0) return { kind: "none" };

  const active = await listActiveSsoDomains(env.DB, logger);
  if (!active.success) return { kind: "unavailable" };
  const candidates: ActiveSsoDomains[] = [];
  for (const domain of domains) {
    const covering = coveringConnection(active.data, domain);
    if (covering !== undefined && !candidates.includes(covering)) candidates.push(covering);
  }
  if (candidates.length === 0) return { kind: "none" };

  const orgs: EnforcingOrg[] = [];
  for (const candidate of candidates) {
    if (orgs.some((org) => org.id === candidate.orgId)) continue;
    const setting = await getOrgSsoRequired(env.STATE, candidate.orgId, logger, {
      cacheTtl: SSO_REQUIRED_CACHE_TTL_SECONDS,
    });
    if (!setting.success) return { kind: "unavailable" };
    if (setting.data === null) continue;
    if (!sameConnectionVersion(setting.data.connection, candidate.version)) {
      await stopStaleOrgSsoRequired(env, logger, candidate.orgId, setting.data);
      continue;
    }
    const org = await getOrgSlugAndOwner(env.DB, logger, candidate.orgId);
    if (!org.success) return { kind: "unavailable" };
    if (org.data === null) continue;
    orgs.push(org.data);
  }
  return orgs.length === 0 ? { kind: "none" } : { kind: "required", orgs };
}

/** The active connection whose verified domains include `domain` exactly, if any. */
function coveringConnection(
  active: ReadonlyArray<ActiveSsoDomains>,
  domain: string,
): ActiveSsoDomains | undefined {
  return active.find((connection) => domainCoveredBy(domain, connection.domains));
}

/** Whether a normalised domain is one of `domains`, exactly (never a parent or a suffix). */
function domainCoveredBy(domain: string, domains: ReadonlyArray<string>): boolean {
  return domain !== "" && domains.includes(domain);
}

/**
 * Whether the org's verified domains cover an account's own address, as the
 * requirement decides who it applies to: the address's normalised domain
 * ({@link emailDomainOf}) is one of them exactly. Used for whose credentials
 * the org may revoke when it requires SSO (SI-440).
 */
export function emailCoveredByDomains(
  email: string | undefined,
  domains: ReadonlyArray<string>,
): boolean {
  return email !== undefined && domainCoveredBy(emailDomainOf(email), domains);
}

/**
 * The verified domains of the org's connection when it is active (enabled,
 * domains verified), read where enforcement reads them; otherwise the
 * connection's state. Null when it can't be read.
 */
export async function readOrgSsoCoverage(
  env: Pick<Env, "DB">,
  logger: Logger,
  orgId: string,
): Promise<
  { state: "active"; domains: string[] } | { state: Exclude<SsoConnectionState, "active"> } | null
> {
  const active = await listActiveSsoDomains(env.DB, logger);
  if (!active.success) return null;
  const mine = active.data.find((connection) => connection.orgId === orgId);
  if (mine !== undefined) return { state: "active", domains: mine.domains };
  const state = await ssoConnectionState(env, logger, orgId);
  if (state === null) return null;
  // Became active between the two reads: it covers nothing this request saw.
  return state === "active" ? { state: "active", domains: [] } : { state };
}

/** What a browser sign-in is, as the SSO rule judges it. */
export interface SsoSignInSubject {
  userId: string;
  /** `magic-link`, `github-oauth`, `google-oauth`, `oidc`, … */
  method: string;
  /** The org whose IdP authenticated it (OIDC SSO only). */
  ssoOrgId?: string;
  /** The address the provider asserted for this sign-in, when it has one. */
  assertedEmail?: string;
}

export type SsoSignInDecision =
  | { outcome: "allow" }
  /** The org owner's magic link while their org requires SSO. */
  | { outcome: "break_glass"; org: EnforcingOrg }
  | { outcome: "refuse"; org: EnforcingOrg }
  | { outcome: "unavailable" };

/**
 * Judge a browser sign-in. Allowed when no org requires SSO for the account's
 * address or the asserted one, or when every org that does is satisfied: the
 * sign-in came through that org's own OIDC connection, or it is that org's
 * owner signing in by magic link (break-glass).
 */
export async function decideBrowserSignIn(
  env: Pick<Env, "DB" | "STATE">,
  logger: Logger,
  subject: SsoSignInSubject,
): Promise<SsoSignInDecision> {
  let accountEmail: string;
  try {
    const user = await getUser(env.DB, subject.userId, logger);
    if (!user.success) return { outcome: "unavailable" };
    accountEmail = user.data.email;
  } catch (error) {
    logger.warn("Could not read the account for the SSO check", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { outcome: "unavailable" };
  }
  const enforcement = await findSsoEnforcement(env, logger, [accountEmail, subject.assertedEmail]);
  if (enforcement.kind === "none") return { outcome: "allow" };
  if (enforcement.kind === "unavailable") return { outcome: "unavailable" };

  let breakGlass: EnforcingOrg | undefined;
  for (const org of enforcement.orgs) {
    if (subject.method === "oidc" && subject.ssoOrgId === org.id) continue;
    if (subject.method === "magic-link" && org.ownerId === subject.userId) {
      breakGlass = org;
      continue;
    }
    return { outcome: "refuse", org };
  }
  return breakGlass !== undefined
    ? { outcome: "break_glass", org: breakGlass }
    : { outcome: "allow" };
}

/**
 * Audit a refused sign-in or an ended session in the org's log, deduplicated
 * like every other failed authentication (one row per account per minute).
 * Never throws.
 */
export async function auditSsoRequiredRefusal(
  c: AppContext,
  logger: Logger,
  args: { userId: string; method: string; org: EnforcingOrg; via: "sign_in" | "session" },
): Promise<void> {
  await auditAuthFailure(c, c.env.DB, logger, {
    method: args.via === "session" ? "session" : signInFailureMethod(args.method),
    reason: "sso_required",
    actorType: "user",
    actorId: args.userId,
    subject: args.userId,
    orgId: args.org.id,
    detail: { signInMethod: args.method, org: args.org.slug },
  });
}

function signInFailureMethod(method: string) {
  switch (method) {
    case "magic-link":
      return "magic_link" as const;
    case "github-oauth":
      return "github_oauth" as const;
    case "google-oauth":
      return "google_oauth" as const;
    case "oidc":
      return "sso" as const;
    default:
      return "browser_sign_in" as const;
  }
}

/**
 * Whether a new account may be created for `email` any way but SSO. Used by
 * the sign-up paths before the account exists: no break-glass applies, since a
 * new account owns no org.
 */
export async function newAccountSsoCheck(
  env: Pick<Env, "DB" | "STATE">,
  logger: Logger,
  emails: ReadonlyArray<string | undefined>,
): Promise<
  { outcome: "allow" } | { outcome: "refuse"; org: EnforcingOrg } | { outcome: "unavailable" }
> {
  const enforcement = await findSsoEnforcement(env, logger, emails);
  if (enforcement.kind === "none") return { outcome: "allow" };
  if (enforcement.kind === "unavailable") return { outcome: "unavailable" };
  const org = enforcement.orgs[0];
  return org === undefined ? { outcome: "allow" } : { outcome: "refuse", org };
}

/**
 * The early check for a GitHub or Google sign-in, or a sign-up, made on the
 * address the provider asserted before any account is looked up, linked or
 * created: an address an org requires SSO for never gets a GitHub or Google
 * identity attached to an account, nor a new account, any way but SSO. No
 * break-glass applies (it is the owner's magic link only). Returns where to
 * send the browser, or undefined to carry on. A refusal is audited against
 * the org (no account is known yet).
 */
export async function ssoRefusalForAssertedEmail(
  c: AppContext,
  logger: Logger,
  args: { emails: ReadonlyArray<string | undefined>; method: string },
): Promise<string | undefined> {
  const check = await newAccountSsoCheck(c.env, logger, args.emails);
  if (check.outcome === "allow") return undefined;
  if (check.outcome === "unavailable") {
    logger.warn("Sign-in refused: the SSO requirement could not be checked", {
      method: args.method,
    });
    return SSO_CHECK_UNAVAILABLE_PATH;
  }
  logger.warn("Sign-in refused: the org requires SSO for this address", {
    orgId: check.org.id,
    method: args.method,
  });
  await auditAuthFailure(c, c.env.DB, logger, {
    method: signInFailureMethod(args.method),
    reason: "sso_required",
    actorType: "system",
    subject: await refusedAddressSubject(check.org.id, args.emails),
    orgId: check.org.id,
    detail: { signInMethod: args.method, org: check.org.slug },
  });
  return ssoRequiredPath(check.org.slug);
}

/**
 * The audit subject (and so the deduplication key) of a refusal made before
 * any account is known: the org id and a SHA-256 of the first normalised
 * address given, so refusals of different people are not collapsed into one
 * row per org per minute. The address itself is never written.
 */
async function refusedAddressSubject(
  orgId: string,
  emails: ReadonlyArray<string | undefined>,
): Promise<string> {
  const email = emails.find((value): value is string => value !== undefined && value !== "");
  if (email === undefined) return orgId;
  return `${orgId}:${await hashToken(normalizedEmailForSso(email))}`;
}

/**
 * Record a break-glass sign-in once its session exists: mark the session,
 * audit it in the org's log, and email the owner and every other admin of the
 * org (every time, outside the SI-387 rate limit). A failed marker write is
 * returned so the caller can undo the session: an unmarked break-glass session
 * would be ended on its first use anyway.
 */
export async function recordBreakGlassSignIn(
  c: AppContext,
  logger: Logger,
  args: { userId: string; org: EnforcingOrg; sessionId: string; expiresAt: string },
): Promise<boolean> {
  try {
    await putBreakGlassSession(
      c.env.STATE,
      await hashToken(args.sessionId),
      { orgId: args.org.id, userId: args.userId },
      args.expiresAt,
    );
  } catch (error) {
    logger.error(
      "Could not mark a break-glass session",
      error instanceof Error ? error : undefined,
      { orgId: args.org.id },
    );
    return false;
  }
  await recordAudit(c.env.DB, logger, {
    action: "org.sso_break_glass_sign_in",
    actorType: "user",
    actorId: args.userId,
    subject: args.org.id,
    orgId: args.org.id,
    detail: { slug: args.org.slug, method: "magic-link" },
  });
  await notifySecurityEvent(c, logger, args.userId, {
    kind: "sso_break_glass",
    orgSlug: args.org.slug,
  });
  await notifyOrgAdminsOfBreakGlass(c, logger, args.org, args.userId);
  return true;
}

/** Where a break-glass sign-in refused for want of a second factor is sent. */
export const BREAK_GLASS_SECOND_FACTOR_PATH = "/auth/login?error=break_glass_second_factor";

/**
 * Record a break-glass sign-in refused because it did not pass a second factor
 * (SI-440): the owner has no passkey, so the magic link alone would have
 * opened the org. No session exists. Audited in the org's log as
 * `org.sso_break_glass_refused` and emailed, every time, to the owner and
 * every other admin of the org, as a break-glass sign-in is: a mailbox taken
 * over is the case this refuses, so its owner's inbox must not be the only
 * place it shows. Never throws.
 */
export async function recordBreakGlassRefused(
  c: AppContext,
  logger: Logger,
  args: { userId: string; org: EnforcingOrg },
): Promise<void> {
  logger.warn("Break-glass sign-in refused: the owner has no second factor", {
    userId: args.userId,
    orgId: args.org.id,
  });
  await recordAudit(c.env.DB, logger, {
    action: "org.sso_break_glass_refused",
    actorType: "user",
    actorId: args.userId,
    subject: args.org.id,
    orgId: args.org.id,
    detail: { slug: args.org.slug, method: "magic-link", reason: "no_second_factor" },
  });
  await notifySecurityEvent(c, logger, args.userId, {
    kind: "sso_break_glass",
    orgSlug: args.org.slug,
    refused: "no_second_factor",
  });
  await notifyOrgAdminsOfBreakGlass(c, logger, args.org, args.userId, ORG_ADMIN_PAGE_SIZE, {
    refused: true,
  });
}

/**
 * Tell every admin of the org other than the owner that the owner signed in
 * by break-glass, naming the owner (by username) and, in the email, the time.
 * Admins are read a page at a time (`pageSize`, {@link ORG_ADMIN_PAGE_SIZE}
 * unless a test sets it), so every one of them is told however many there
 * are. Never throws; a failure is logged and the sign-in stands (admins
 * already told stay told).
 */
export async function notifyOrgAdminsOfBreakGlass(
  c: AppContext,
  logger: Logger,
  org: EnforcingOrg,
  ownerId: string,
  pageSize: number = ORG_ADMIN_PAGE_SIZE,
  options: { refused?: true } = {},
): Promise<void> {
  try {
    const owner = await getUser(c.env.DB, ownerId, logger);
    const ownerUsername = owner.success ? owner.data.username : "the owner";
    let afterUserId: string | undefined;
    while (true) {
      const admins = await listOrgAdminIdsExcept(c.env.DB, logger, org.id, ownerId, {
        limit: pageSize,
        ...(afterUserId !== undefined ? { afterUserId } : {}),
      });
      if (!admins.success) return;
      for (const adminId of admins.data) {
        await notifySecurityEvent(c, logger, adminId, {
          kind: "sso_break_glass_admin",
          orgSlug: org.slug,
          ownerUsername,
          ...(options.refused ? { refused: "no_second_factor" as const } : {}),
        });
      }
      const last = admins.data.at(-1);
      if (last === undefined || admins.data.length < pageSize) return;
      afterUserId = last;
    }
  } catch (error) {
    logger.error("Could not tell an org's admins of a break-glass sign-in", undefined, {
      orgId: org.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** What a session check decided. */
export type SessionSsoCheck =
  { outcome: "allow" } | { outcome: "end"; org: EnforcingOrg } | { outcome: "unavailable" };

/**
 * Judge an existing browser session (`authMiddleware`). `ssoDomainConnection`
 * is the active connection that covers the account's address, with its org and
 * version, read in the session lookup itself (`getSession`), so a session
 * nobody's domain covers costs nothing more. That lookup matches the stored
 * domain as it is; when `accountEmail` (the account's own address, as the
 * middleware already read it) has a domain that normalising changes (a
 * trailing dot, a Unicode form), the normalised domain is looked up here with
 * the sign-in path's own lookup, and a connection found that way is judged
 * exactly as one the session lookup named. A lookup that fails is
 * "unavailable". Allowed when that org does not
 * require SSO (or its stored setting was turned on against another version of
 * the connection), when the session signed in through that org's SSO, or when
 * it is the org owner's marked break-glass session and they still own the org.
 * A marker that can't be read is "unavailable" (503, session kept), never
 * "end".
 */
export async function checkSessionSso(
  env: Pick<Env, "DB" | "STATE">,
  logger: Logger,
  session: {
    rawId: string;
    userId: string;
    ssoOrgId?: string;
    ssoDomainConnection?: SsoDomainConnection;
    accountEmail?: string;
  },
): Promise<SessionSsoCheck> {
  let connection = session.ssoDomainConnection;
  if (connection === undefined) {
    const normalised = await connectionForNormalisedDomain(env, logger, session.accountEmail);
    if (normalised === "unavailable") return { outcome: "unavailable" };
    if (normalised === undefined) return { outcome: "allow" };
    connection = normalised;
  }
  const orgId = connection.orgId;
  if (session.ssoOrgId === orgId) return { outcome: "allow" };
  const setting = await getOrgSsoRequired(env.STATE, orgId, logger, {
    cacheTtl: SSO_REQUIRED_CACHE_TTL_SECONDS,
  });
  if (!setting.success) return { outcome: "unavailable" };
  if (setting.data === null) return { outcome: "allow" };
  if (!sameConnectionVersion(setting.data.connection, connection)) {
    await stopStaleOrgSsoRequired(env, logger, orgId, setting.data);
    return { outcome: "allow" };
  }
  const org = await getOrgSlugAndOwner(env.DB, logger, orgId);
  if (!org.success) return { outcome: "unavailable" };
  if (org.data === null) return { outcome: "allow" };
  if (org.data.ownerId === session.userId) {
    const marker = await getBreakGlassSession(env.STATE, await hashToken(session.rawId), logger);
    if (marker.kind === "unreadable") return { outcome: "unavailable" };
    if (
      marker.kind === "marked" &&
      marker.record.orgId === orgId &&
      marker.record.userId === session.userId
    ) {
      return { outcome: "allow" };
    }
  }
  return { outcome: "end", org: org.data };
}

/**
 * The active connection covering the normalised domain of an address whose
 * domain the session query's SQL could not normalise; undefined when the
 * address needs no normalising (no query at all) or no connection covers it,
 * "unavailable" when the connections can't be read.
 */
async function connectionForNormalisedDomain(
  env: Pick<Env, "DB">,
  logger: Logger,
  email: string | undefined,
): Promise<SsoDomainConnection | undefined | "unavailable"> {
  if (email === undefined || !needsDomainNormalising(email)) return undefined;
  const active = await listActiveSsoDomains(env.DB, logger);
  if (!active.success) return "unavailable";
  const covering = coveringConnection(active.data, emailDomainOf(email));
  return covering === undefined ? undefined : { orgId: covering.orgId, ...covering.version };
}

/** What a person is told when SSO is required. */
export function ssoRequiredMessage(slug: string): string {
  return `The organization '${slug}' requires single sign-on for your email address. Sign in through its identity provider at ${ssoRequiredPath(slug)}.`;
}

/**
 * The answer to a request whose session was just ended, or a sign-in that was
 * refused: a browser navigation is sent to the org's SSO page; anything else
 * (a script, an API client riding the cookie) gets a 401 naming where to sign in.
 */
export function ssoRequiredResponse(c: AppContext, slug: string): Response {
  const wantsHtml =
    (c.req.method === "GET" || c.req.method === "HEAD") &&
    acceptsMediaType(c.req.header("Accept"), "text/html");
  if (wantsHtml) return c.redirect(ssoRequiredPath(slug));
  return c.json(
    {
      error: ssoRequiredMessage(slug),
      code: SSO_REQUIRED,
      org: slug,
      signIn: ssoRequiredPath(slug),
    },
    401,
  );
}

/** The error page path for a sign-in that could not be checked just now. */
export const SSO_CHECK_UNAVAILABLE_PATH = "/auth/login?error=sso_check_unavailable";

// --- The setting ---------------------------------------------------------------

/** The org's SSO connection as the setting depends on it. */
export type SsoConnectionState = "none" | "unverified" | "disabled" | "active";

/** The org's connection as the setting depends on it: its state, and its version when active. */
export type SsoConnectionRead =
  | { state: Exclude<SsoConnectionState, "active"> }
  | { state: "active"; version: SsoConnectionVersion };

/** Read the org's connection; null when it can't be read. */
export async function readSsoConnection(
  env: Pick<Env, "DB">,
  logger: Logger,
  orgId: string,
): Promise<SsoConnectionRead | null> {
  const connection = await getSsoConnectionByOrgId(env.DB, logger, orgId);
  if (!connection.success) {
    return connection.error instanceof NotFoundError ? { state: "none" } : null;
  }
  const { id, domainsVerifiedAt, enabled, updatedAt } = connection.data;
  if (domainsVerifiedAt === null) return { state: "unverified" };
  if (!enabled) return { state: "disabled" };
  return { state: "active", version: { connectionId: id, domainsVerifiedAt, updatedAt } };
}

/** Read the state of the org's connection; null when it can't be read. */
export async function ssoConnectionState(
  env: Pick<Env, "DB">,
  logger: Logger,
  orgId: string,
): Promise<SsoConnectionState | null> {
  return (await readSsoConnection(env, logger, orgId))?.state ?? null;
}

/**
 * Whether the org requires SSO, as an admin sees it: the stored setting AND
 * bound to the org's current, active connection. Errors when either can't be
 * read.
 */
export async function readOrgSsoRequiredInForce(
  env: Pick<Env, "DB" | "STATE">,
  logger: Logger,
  orgId: string,
): Promise<{ success: true; data: boolean } | { success: false }> {
  const [stored, connection] = await Promise.all([
    getOrgSsoRequired(env.STATE, orgId, logger),
    readSsoConnection(env, logger, orgId),
  ]);
  if (!stored.success || connection === null) return { success: false };
  return { success: true, data: settingInForce(stored.data, connection) };
}

function settingInForce(stored: OrgSsoRequired | null, connection: SsoConnectionRead): boolean {
  return (
    stored !== null &&
    connection.state === "active" &&
    sameConnectionVersion(stored.connection, connection.version)
  );
}

/** What a write of the setting did. */
export type OrgSsoRequiredWrite =
  | { outcome: "changed"; previous: boolean }
  | { outcome: "unchanged" }
  /** Turning it on needs an enabled connection with verified domains. */
  | { outcome: "no_active_connection"; state: SsoConnectionState }
  /** Turning it on needs the org's owner to have a second factor (SI-440). */
  | { outcome: "owner_second_factor_missing" }
  | { outcome: "failed"; message: string };

/** Machine-readable code of the refusal to require SSO while the owner has no second factor. */
export const SSO_OWNER_SECOND_FACTOR_REQUIRED = "SSO_OWNER_SECOND_FACTOR_REQUIRED";

/** What an admin trying to turn the setting on is told when the owner has no second factor. */
export const OWNER_SECOND_FACTOR_MESSAGE =
  "The organization's owner needs a passkey (two-factor sign-in) on their account before single sign-on can be required: the owner's break-glass sign-in, for when the identity provider is down, asks for it.";

/**
 * Whether the org's owner (`orgs.owner_id`, whoever is asking) has a second
 * factor: a passkey, the one second factor Stratum's sign-in asks for (the
 * same count that decides whether a sign-in is parked behind `/auth/2fa`,
 * and whether an admin may require a second factor for the org). Null when
 * it can't be read, or the org is gone.
 */
export async function orgOwnerHasSecondFactor(
  env: Pick<Env, "DB">,
  logger: Logger,
  orgId: string,
): Promise<boolean | null> {
  const org = await getOrgSlugAndOwner(env.DB, logger, orgId);
  if (!org.success || org.data === null) return null;
  const passkeys = await countPasskeys(env.DB, logger, org.data.ownerId);
  if (!passkeys.success) return null;
  return passkeys.data > 0;
}

/** What an admin trying to turn the setting on without an active connection is told. */
export function noActiveConnectionMessage(state: SsoConnectionState): string {
  switch (state) {
    case "none":
      return "Set up an OIDC single sign-on connection for the organization before requiring it.";
    case "unverified":
      return "Verify the SSO connection's email domains before requiring single sign-on.";
    case "disabled":
      return "Enable the SSO connection before requiring single sign-on.";
    case "active":
      return "The SSO connection is not ready yet.";
  }
}

/**
 * Turn the setting on or off and audit the change (actor, old and new value,
 * how). Writing the value already in force changes nothing and writes no
 * audit entry. Turning it on is refused unless the org's connection is enabled
 * and its domains are verified, and unless the org's owner has a second
 * factor (SI-440), which break-glass asks for; saving it on again is refused
 * the same way, though a setting already on is never turned off for it. The
 * caller has checked that the actor is an org admin.
 */
export async function writeOrgSsoRequired(
  env: Pick<Env, "STATE" | "DB">,
  logger: Logger,
  args: {
    org: { id: string; slug: string };
    actorId: string;
    required: boolean;
    via: "api" | "page";
    now?: Date;
  },
): Promise<OrgSsoRequiredWrite> {
  const { org, actorId, required, via } = args;
  const [current, connection] = await Promise.all([
    getOrgSsoRequired(env.STATE, org.id, logger),
    readSsoConnection(env, logger, org.id),
  ]);
  if (connection === null) {
    return { outcome: "failed", message: "The SSO connection could not be read" };
  }
  // An unreadable record can still be replaced or removed: that is the fix.
  // A record bound to another version of the connection is off.
  const previous = current.success ? settingInForce(current.data, connection) : false;
  if (required) {
    if (connection.state !== "active") {
      return { outcome: "no_active_connection", state: connection.state };
    }
    const ownerReady = await orgOwnerHasSecondFactor(env, logger, org.id);
    if (ownerReady === null) {
      return { outcome: "failed", message: "The owner's second factor could not be checked" };
    }
    if (!ownerReady) return { outcome: "owner_second_factor_missing" };
  }
  if (current.success && previous === required && (required || current.data === null)) {
    return { outcome: "unchanged" };
  }
  try {
    if (required && connection.state === "active") {
      await putOrgSsoRequired(env.STATE, org.id, {
        setBy: actorId,
        setAt: (args.now ?? new Date()).toISOString(),
        connection: connection.version,
      });
    } else {
      await deleteOrgSsoRequired(env.STATE, org.id);
    }
  } catch (error) {
    logger.error(
      "Failed to store an org's require-SSO setting",
      error instanceof Error ? error : undefined,
      { orgId: org.id },
    );
    return { outcome: "failed", message: "The single sign-on requirement could not be saved" };
  }
  // Clearing a record that was already out of force changed nothing in force.
  if (!required && current.success && !previous) return { outcome: "unchanged" };
  await recordAudit(env.DB, logger, {
    action: "org.sso_required_changed",
    actorType: "user",
    actorId,
    subject: org.id,
    orgId: org.id,
    detail: { slug: org.slug, requireSso: required, previous, via },
  });
  return { outcome: "changed", previous };
}

/**
 * The org's connection was disabled, deleted, or had its domains changed
 * (which clears their verification): turn the requirement off and say why in
 * the audit log, so enabling the connection again does not silently bring it
 * back. Enforcement has already stopped (it needs an active connection at the
 * time of every check); this makes that visible. Never throws.
 */
export async function stopOrgSsoRequiredForConnection(
  env: Pick<Env, "STATE" | "DB">,
  logger: Logger,
  args: {
    org: { id: string; slug: string };
    actorId: string;
    reason: "connection_disabled" | "connection_deleted" | "domains_changed";
  },
): Promise<void> {
  try {
    const current = await getOrgSsoRequired(env.STATE, args.org.id, logger);
    // Removed whatever the read said: a KV read can be stale, and a setting
    // written just before this must not survive the connection's change.
    await deleteOrgSsoRequired(env.STATE, args.org.id);
    // Off already: nothing to say. Unreadable: say it all the same.
    if (current.success && current.data === null) return;
    await recordAudit(env.DB, logger, {
      action: "org.sso_required_changed",
      actorType: "user",
      actorId: args.actorId,
      subject: args.org.id,
      orgId: args.org.id,
      detail: {
        slug: args.org.slug,
        requireSso: false,
        previous: true,
        via: "connection",
        reason: args.reason,
      },
    });
  } catch (error) {
    logger.error(
      "Could not turn off the SSO requirement after a connection change",
      error instanceof Error ? error : undefined,
      { orgId: args.org.id },
    );
  }
}

/**
 * A stored setting bound to another version of the connection was found by
 * the enforcement path: it is off, so remove it and say so in the org's audit
 * log, once (later reads find nothing). Never throws.
 */
async function stopStaleOrgSsoRequired(
  env: Pick<Env, "STATE" | "DB">,
  logger: Logger,
  orgId: string,
  stored: OrgSsoRequired,
): Promise<void> {
  try {
    await deleteOrgSsoRequired(env.STATE, orgId);
    const org = await getOrgSlugAndOwner(env.DB, logger, orgId);
    await recordAudit(env.DB, logger, {
      action: "org.sso_required_changed",
      actorType: "system",
      subject: orgId,
      orgId,
      detail: {
        ...(org.success && org.data !== null ? { slug: org.data.slug } : {}),
        requireSso: false,
        previous: true,
        via: "connection",
        reason: "connection_changed",
        connectionId: stored.connection.connectionId,
      },
    });
    logger.warn("Turned off an SSO requirement bound to an earlier connection version", {
      orgId,
    });
  } catch (error) {
    logger.error(
      "Could not turn off a stale SSO requirement",
      error instanceof Error ? error : undefined,
      { orgId },
    );
  }
}

/**
 * The org's connection was changed in a way that keeps it active with the
 * same domains (its SCIM token rotated, or its settings saved with the same
 * domain list): carry a setting bound to the version from just before the
 * change over to the version the change made. A setting bound to any other
 * version, or a connection no longer active, is left alone (and so off).
 * Never throws.
 */
export async function carryOrgSsoRequiredOver(
  env: Pick<Env, "STATE" | "DB">,
  logger: Logger,
  args: { orgId: string; before: SsoConnectionVersion },
): Promise<void> {
  try {
    const stored = await getOrgSsoRequired(env.STATE, args.orgId, logger);
    if (!stored.success || stored.data === null) return;
    if (!sameConnectionVersion(stored.data.connection, args.before)) return;
    const after = await readSsoConnection(env, logger, args.orgId);
    if (after === null || after.state !== "active") return;
    if (after.version.connectionId !== args.before.connectionId) return;
    if (after.version.domainsVerifiedAt !== args.before.domainsVerifiedAt) return;
    await putOrgSsoRequired(env.STATE, args.orgId, {
      ...stored.data,
      connection: after.version,
    });
  } catch (error) {
    logger.error(
      "Could not carry the SSO requirement over a connection change",
      error instanceof Error ? error : undefined,
      { orgId: args.orgId },
    );
  }
}
