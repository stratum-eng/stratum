/**
 * Security notices (SI-387): an email to the account's own address whenever a
 * credential is added to it or a security setting is turned off, so that an
 * owner whose session or laptop was taken over can notice a long-lived
 * credential added in their name.
 *
 * ## What sends one
 *
 * - an API token is created (`api_token`), or the account API key is replaced
 *   (`account_key`);
 * - an application or agent is authorized over OAuth, such as an MCP client
 *   (`oauth_app`);
 * - a passkey is added (`passkey_added`) or removed (`passkey_removed`);
 * - the last passkey is removed, which turns two-factor sign-in off
 *   (`two_factor_off`, sent instead of `passkey_removed`);
 * - recovery codes are regenerated (`recovery_codes`);
 * - an org admin revokes one of the account's credentials for that org
 *   (`org_credential_revoked`, SI-439), sent every time like break-glass;
 * - an org admin requiring SSO revokes the credentials the account made for
 *   the org outside its identity provider, one email for the batch
 *   (`org_sso_credentials_revoked`, SI-440), sent every time;
 * - an org owner signs in by magic link while their org requires SSO, the
 *   break-glass sign-in (`sso_break_glass`, SI-411), and the same sign-in to
 *   each other admin of that org (`sso_break_glass_admin`); both also when
 *   such a sign-in is refused for want of a second factor (SI-440). These kinds are
 *   sent every time, outside the rate limit below: each use of break-glass is
 *   meant to be seen.
 *
 * Stratum has no way to change an account's sign-in address, so there is no
 * notice for that.
 *
 * ## Who gets it
 *
 * Only the account the action happened on, at the address stored on it,
 * looked up here by account id; for `sso_break_glass_admin`, an admin of the
 * org whose owner signed in, chosen by the caller from the org's members. Nothing in the request can name a recipient.
 * Agent credentials carry no account of their own (`agentOwnerId`, never
 * `userId`), and every action here needs a person's browser session or their
 * own key, so a notice always goes to a person. An account that is disabled,
 * being deleted, or whose stored address is not one gets nothing.
 *
 * Always sent: this is not one of the opt-in emails (SI-344) and has no
 * unsubscribe link.
 *
 * ## How often
 *
 * At most one email per kind per account per {@link SECURITY_NOTICE_WINDOW_MS}.
 * One KV record per kind and account holds when the current window ends and
 * how many notices it held back. The first event after a window ends sends an
 * email that counts those ("3 more API tokens were created as well") and starts
 * a new window. KV is eventually consistent and has no compare-and-set, so two
 * actions in the same instant from two places can both send: the limit is a
 * courtesy against floods, not a guarantee, as the original change-email
 * limiter was (SI-344).
 *
 * ## Failure
 *
 * Nothing here ever throws to the action: every failure is logged and the
 * action has already happened. Where the request has an ExecutionContext the
 * work runs after the response (`waitUntil`); without one (tests) it is
 * awaited. A failed send gives its window back and counts itself as held, so
 * the next notice of that kind still mentions it. Logs carry the account id
 * and the kind, never the address or any value from the email.
 */
import type { Context } from "hono";
import {
  getSecurityNoticeEmail,
  type SecurityNoticeBrowser,
  type SecurityNoticeEvent,
  type SecurityNoticeKind,
} from "../email/templates";
import { getUser } from "../storage/users";
import type { Env } from "../types";
import { errorKind } from "../utils/error-fields";
import { getWaitUntil } from "../utils/execution-ctx";
import type { Logger } from "../utils/logger";
import { hasVerifiedEmail } from "./change-notifications";

export type { SecurityNoticeEvent, SecurityNoticeKind } from "../email/templates";

/** At most one email of each kind per account in this long. */
export const SECURITY_NOTICE_WINDOW_MS = 10 * 60 * 1000;

/**
 * How long a limiter record outlives its window, so a count held back in it
 * still reaches the next email of that kind if one comes within this time.
 */
export const SECURITY_NOTICE_RECORD_TTL_SECONDS = 7 * 24 * 60 * 60;

const LIMIT_PREFIX = "security-notice:v1:";

export function securityNoticeLimitKey(kind: SecurityNoticeKind, userId: string): string {
  return `${LIMIT_PREFIX}${kind}:${userId}`;
}

/** What the request tells us, reduced to what a notice may show. */
export interface SecurityNoticeRequest {
  /** The origin the links in the email point at. */
  origin: string;
  /** Two-letter country of the caller's IP, when Cloudflare reports one. */
  country?: string;
  /** Coarse browser family from the User-Agent, when there is one. */
  browser?: SecurityNoticeBrowser;
}

interface LimitRecord {
  /** Epoch ms the current window ends. */
  windowEndsAt: number;
  /** Notices held back since the last email of this kind. */
  held: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The browser family of a User-Agent, coarse on purpose: the full string can
 * identify a device, and a notice needs only enough to say "that wasn't me".
 * Order matters: Edge and most Chromium browsers also say "Chrome", and Chrome
 * also says "Safari".
 */
export function browserFamily(
  userAgent: string | null | undefined,
): SecurityNoticeBrowser | undefined {
  if (!userAgent) return undefined;
  const ua = userAgent.slice(0, 512);
  if (/\bEdg(e|A|iOS)?\//.test(ua)) return "Edge";
  if (/\b(OPR|Opera|SamsungBrowser|YaBrowser|Vivaldi)\//.test(ua)) return "Other";
  if (/\b(Firefox|FxiOS)\//.test(ua)) return "Firefox";
  if (/\b(Chrome|CriOS|Chromium)\//.test(ua)) return "Chrome";
  if (/\bSafari\//.test(ua) && /\bVersion\//.test(ua)) return "Safari";
  return "Other";
}

/** A two-letter country code, or undefined. `XX` is Cloudflare's "unknown"; `T1` (Tor) fails the pattern. */
export function countryCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) && code !== "XX" ? code : undefined;
}

/** The instance's public origin: `APP_URL` when it is set and valid, else the request's. */
function noticeOrigin(env: Pick<Env, "APP_URL">, requestUrl: string): string {
  const configured = env.APP_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // Fall through to the request's own origin.
    }
  }
  return new URL(requestUrl).origin;
}

/**
 * The parts of a request a notice may name. The IP address is never read:
 * the country comes from Cloudflare's own geolocation (`request.cf.country`,
 * or the `CF-IPCountry` header Cloudflare sets and a client cannot).
 */
export function securityNoticeRequest(
  env: Pick<Env, "APP_URL">,
  request: Request,
): SecurityNoticeRequest {
  const cf = (request as Request & { cf?: { country?: unknown } }).cf;
  const country = countryCode(cf?.country) ?? countryCode(request.headers.get("CF-IPCountry"));
  const browser = browserFamily(request.headers.get("User-Agent"));
  return {
    origin: noticeOrigin(env, request.url),
    ...(country !== undefined ? { country } : {}),
    ...(browser !== undefined ? { browser } : {}),
  };
}

/** Where each kind is reviewed and revoked. Fixed paths, never input. */
function reviewPath(
  kind: Exclude<
    SecurityNoticeKind,
    "sso_break_glass_admin" | "org_credential_revoked" | "org_sso_credentials_revoked"
  >,
): string {
  switch (kind) {
    case "api_token":
      return "/settings#tokens";
    case "account_key":
      return "/settings#legacy-key";
    case "oauth_app":
      return "/settings#connections";
    case "passkey_added":
    case "passkey_removed":
    case "two_factor_off":
      return "/settings/security#passkeys";
    case "recovery_codes":
      return "/settings/security#recovery";
    case "sso_break_glass":
      return "/settings/security";
  }
}

/** Where a notice's one action leads: the org's activity page for an org notice. */
function reviewPathFor(event: SecurityNoticeEvent): string {
  if (event.kind === "sso_break_glass_admin") {
    return `/orgs/${encodeURIComponent(event.orgSlug)}/activity`;
  }
  // A refused break-glass sign-in (SI-440) is fixed by adding a passkey.
  if (event.kind === "sso_break_glass" && event.refused !== undefined) {
    return "/settings/security#passkeys";
  }
  if (event.kind === "org_sso_credentials_revoked") return "/settings#tokens";
  if (event.kind === "org_credential_revoked") {
    if (event.credentialKind === "oauth_grant") return "/settings#connections";
    if (event.credentialKind === "agent") return "/settings#agents";
    if (event.credentialKind === "legacy_key") return "/settings#legacy-key";
    return "/settings#tokens";
  }
  return reviewPath(event.kind);
}

/** Kinds sent every time, never held back by the window (SI-411 break-glass). */
const UNLIMITED_KINDS: ReadonlySet<SecurityNoticeKind> = new Set([
  "sso_break_glass",
  "sso_break_glass_admin",
  // An org admin's revocation (SI-439): one email for each, as each is a
  // deliberate act on the account's credential.
  "org_credential_revoked",
  // Requiring SSO revoked the account's credentials for the org (SI-440).
  "org_sso_credentials_revoked",
]);

function parseRecord(raw: string | null): LimitRecord | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const record = value as Record<string, unknown>;
    const windowEndsAt = typeof record.windowEndsAt === "number" ? record.windowEndsAt : 0;
    const held =
      typeof record.held === "number" && Number.isFinite(record.held) && record.held > 0
        ? Math.floor(record.held)
        : 0;
    return { windowEndsAt, held };
  } catch {
    return null;
  }
}

async function writeRecord(kv: KVNamespace, key: string, record: LimitRecord): Promise<void> {
  await kv.put(key, JSON.stringify(record), {
    expirationTtl: SECURITY_NOTICE_RECORD_TTL_SECONDS,
  });
}

export type SecurityNoticeOutcome = "sent" | "held" | "not_configured" | "no_address" | "failed";

/**
 * Send one notice, or hold it back inside the kind's window. Never throws.
 */
export async function sendSecurityNotice(
  env: Pick<Env, "DB" | "STATE" | "EMAIL" | "EMAIL_FROM_ADDRESS">,
  logger: Logger,
  userId: string,
  event: SecurityNoticeEvent,
  request: SecurityNoticeRequest,
  now: Date = new Date(),
): Promise<SecurityNoticeOutcome> {
  const kind = event.kind;
  try {
    const mail = env.EMAIL;
    const from = env.EMAIL_FROM_ADDRESS;
    // Unconfigured email is the usual self-hosted state: nothing to do.
    if (!mail || !from) return "not_configured";

    const user = await getUser(env.DB, userId, logger);
    if (!user.success || !hasVerifiedEmail(user.data)) {
      logger.info("Security notice not sent: no usable address for the account", {
        userId,
        kind,
      });
      return "no_address";
    }

    const key = securityNoticeLimitKey(kind, userId);
    let carried = 0;
    let limiterUsable = !UNLIMITED_KINDS.has(kind);
    if (limiterUsable) {
      try {
        const record = parseRecord(await env.STATE.get(key));
        if (record !== null && record.windowEndsAt > now.getTime()) {
          await writeRecord(env.STATE, key, { ...record, held: record.held + 1 });
          logger.info("Security notice held back: one of this kind went out recently", {
            userId,
            kind,
          });
          return "held";
        }
        carried = record?.held ?? 0;
        await writeRecord(env.STATE, key, {
          windowEndsAt: now.getTime() + SECURITY_NOTICE_WINDOW_MS,
          held: 0,
        });
      } catch (error) {
        // A notice matters more than its rate limit: send it anyway.
        limiterUsable = false;
        logger.warn("Security notice limiter unavailable; sending without it", {
          userId,
          kind,
          error: errorText(error),
        });
      }
    }

    const content = getSecurityNoticeEmail({
      event,
      occurredAt: now.toISOString(),
      ...(request.country !== undefined ? { country: request.country } : {}),
      ...(request.browser !== undefined ? { browser: request.browser } : {}),
      reviewUrl: `${request.origin}${reviewPathFor(event)}`,
      securityUrl: `${request.origin}/settings/security`,
      moreCount: carried,
    });

    try {
      await mail.send({
        to: user.data.email.trim(),
        from: { email: from, name: "Stratum" },
        subject: content.subject,
        text: content.text,
        html: content.html,
      });
    } catch (error) {
      // Name and code only: the mail binding's message can quote the address.
      logger.error("Security notice send failed", undefined, {
        userId,
        kind,
        ...errorKind(error),
      });
      if (limiterUsable) {
        // Give the window back and count this one as held, so the next notice
        // of this kind goes out and still mentions it.
        await writeRecord(env.STATE, key, { windowEndsAt: 0, held: carried + 1 }).catch(
          (writeError: unknown) => {
            logger.warn("Could not give back a security notice window", {
              userId,
              kind,
              error: errorText(writeError),
            });
          },
        );
      }
      return "failed";
    }
    logger.info("Security notice sent", { userId, kind });
    return "sent";
  } catch (error) {
    logger.error("Security notice failed", undefined, { userId, kind, error: errorText(error) });
    return "failed";
  }
}

/**
 * Notify the account behind `userId` of `event`, from a request handler.
 * Scheduled past the response where the request has an ExecutionContext, and
 * awaited where it has none. Never throws, so a caller may simply await it
 * after the action has been recorded.
 */
export async function notifySecurityEvent(
  c: Context<{ Bindings: Env }>,
  logger: Logger,
  userId: string,
  event: SecurityNoticeEvent,
): Promise<void> {
  let delivery: Promise<unknown>;
  try {
    const request = securityNoticeRequest(c.env, c.req.raw);
    delivery = sendSecurityNotice(c.env, logger, userId, event, request);
  } catch (error) {
    logger.error("Security notice could not be prepared", undefined, {
      userId,
      kind: event.kind,
      error: errorText(error),
    });
    return;
  }
  const waitUntil = getWaitUntil(c);
  if (waitUntil) waitUntil(delivery);
  else await delivery;
}
