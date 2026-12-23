import type { Context } from "hono";
import { Hono } from "hono";
import {
  newAccountTelemetryOptOut,
  TELEMETRY_CONSENT_FIELD,
  telemetryConsentAtSignup,
  telemetryConsentGiven,
} from "../analytics/consent";
import type { AuthKind } from "../analytics/events";
import {
  checkSignupAdmission,
  claimSignupAdmission,
  recordSignupAdmission,
  releaseSignupAdmission,
} from "../beta/signup-access";
import { getMagicLinkEmail } from "../email/templates";
import { enforceSameOrigin } from "../middleware/csrf";
import { ssoRefusalForAssertedEmail } from "../services/org-sso-required";
import { completeBrowserSignIn } from "../services/second-factor";
import {
  approveAgentSignup,
  checkAgentSignupUserCode,
  getAgentSignup,
} from "../storage/agent-signups";
import { recordAudit } from "../storage/audit";
import {
  consumeMagicLink,
  createMagicLink,
  inspectMagicLink,
  type MagicLinkPayload,
  peekMagicLink,
} from "../storage/magic-links";
import { usernameNamespaceTaken } from "../storage/project-namespace";
import { createUser, getUserByEmail, getUserByUsername } from "../storage/users";
import type { Env } from "../types";
import { AuthShell } from "../ui/components/auth-shell";
import { LegalAgreement } from "../ui/components/legal-agreement";
import { TelemetryConsentField } from "../ui/components/telemetry-consent";
import { legalPagesEnabled, termsVersionAtSignup } from "../ui/legal";
import { auditAuthFailure } from "../utils/auth-audit";
import { hashToken } from "../utils/crypto";
import { durableObjectNamespace } from "../utils/durable-objects";
import { errorKind } from "../utils/error-fields";
import { getWaitUntil } from "../utils/execution-ctx";
import { createLogger, type Logger } from "../utils/logger";
import {
  bindReturnToBrowser,
  consumePostLoginRedirect,
  pendingOAuthAuthorize,
  RECONNECT_EDITOR_PATH,
  resolveBoundReturn,
} from "../utils/post-login-redirect";
import { validateUsername } from "../utils/username-validation";
import { validateEmail } from "../utils/validation";
import { renderSignupPage } from "./signup";

const app = new Hono<{ Bindings: Env }>();

// Rate limiting constants
export const MAGIC_LINK_RATE_LIMIT = 5; // max 5 requests per hour per email
// Per-IP cap so one client can't mail links to unlimited addresses (the
// per-email limit alone leaves a mail-bombing / send-cost amplification vector).
export const MAGIC_LINK_IP_RATE_LIMIT = 20; // max 20 magic-link sends per hour per IP
const MAGIC_LINK_RATE_WINDOW = 60 * 60; // 1 hour in seconds

// Generate a secure random token (32 bytes = 64 hex chars)
export function generateSecureToken(): string {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return Array.from(array, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Durable Object name for an email address's send counter.
 *
 * SHA-256 rather than hashEmail(): that helper is a 32-bit Java-style string
 * hash, and collisions in it are constructible rather than merely possible —
 * a collider for a chosen address turns up within a few thousand candidates
 * ("cg1@acme.com" collides with "ceo@acme.com"). Sharing a bucket with an
 * address the attacker picks is a targeted lockout: five POSTs to
 * /auth/send-login naming the collider exhaust the victim's five sends for the
 * hour. Those five requests cost nothing and send no mail, because the counter
 * is committed even when no such user exists — deliberately, so the endpoint is
 * not an account-enumeration oracle.
 *
 * The digest is unsalted, which makes it a collision-resistant bucket key and
 * not a secret: anyone holding a candidate address can confirm whether it maps
 * here. Salting would need a key that is always configured, and every secret on
 * Env is optional today. hashEmail() stays for log lines, where a short opaque
 * token is all that is wanted and a collision costs nothing.
 *
 * The hour is no longer part of the name — the window now lives inside the
 * object, which is what lets it erase itself on an alarm. Changing the name
 * shape resets in-flight hourly counters once, on deploy.
 */
async function emailLimiterName(email: string): Promise<string> {
  return `email:${await hashToken(email)}`;
}

/**
 * Distinct prefix from the email buckets, so an IP literal can never be made to
 * name an address's counter (or the reverse).
 */
function ipLimiterName(ip: string): string {
  return `ip:${ip}`;
}

/** `unavailable` is a storage/binding failure, which is treated as an admission. */
type ReserveResult = "admitted" | "blocked" | "unavailable";

/**
 * Takes one reservation from a subject's counter.
 *
 * @param namespace - The MagicLinkRateLimiter binding, absent in a deploy that predates it
 * @param name - Subject name, from emailLimiterName/ipLimiterName
 * @param limit - Cap for this subject, per window
 * @param nowMs - One clock reading per request, so both counters land in the same window
 * @param logger - Request logger
 * @returns Whether the reservation was taken, refused, or could not be attempted
 */
async function reserveSend(
  namespace: Env["MAGIC_LINK_LIMITER"],
  name: string,
  limit: number,
  nowMs: number,
  logger: Logger,
): Promise<ReserveResult> {
  if (!namespace) {
    // Only reachable on a deploy whose wrangler.toml predates the binding. Loud,
    // because it means this endpoint is running with no cap at all.
    logger.error("MAGIC_LINK_LIMITER is not bound; magic-link rate limiting is disabled");
    return "unavailable";
  }
  try {
    const stub = namespace.get(namespace.idFromName(name));
    const outcome = await stub.reserve(limit, MAGIC_LINK_RATE_WINDOW, nowMs);
    return outcome.admitted ? "admitted" : "blocked";
  } catch (err) {
    logger.warn("Magic-link rate limit reservation failed, allowing request", { error: err });
    return "unavailable";
  }
}

/**
 * Gives back a reservation taken from a subject that then failed the other cap.
 *
 * Best-effort: a failure here leaks one count against the window, which
 * over-counts the subject and can only refuse sends, never admit extra ones.
 *
 * @param namespace - The MagicLinkRateLimiter binding
 * @param name - Subject name whose reservation is being returned
 * @param nowMs - The same clock reading the reservation used
 * @param logger - Request logger
 */
async function refundSend(
  namespace: Env["MAGIC_LINK_LIMITER"],
  name: string,
  nowMs: number,
  logger: Logger,
): Promise<void> {
  if (!namespace) return;
  try {
    const stub = namespace.get(namespace.idFromName(name));
    await stub.refund(MAGIC_LINK_RATE_WINDOW, nowMs);
  } catch (err) {
    logger.warn("Magic-link rate limit refund failed", { error: err });
  }
}

/**
 * Enforce both magic-link caps: per-email AND per-IP. The per-email limit alone
 * lets a single client mail links to unlimited addresses (one per email), so we
 * also bound sends per source IP.
 *
 * This both decides *and* commits: a reservation is taken as part of the
 * decision, so there is no window between "am I under the cap" and "count me".
 * That is the whole point of issue #283 — the Workers KV counters this replaces
 * read and wrote from the Worker, so N concurrent sends all read the same value
 * and the cap only ever bound sequential traffic. Every call site already
 * committed as its first statement after an unblocked check, so collapsing the
 * two loses no caller flexibility.
 *
 * The two caps live in separate objects (one per email digest, one per IP),
 * because a shared instance would serialize every magic-link send on the
 * planet behind one thread. They are therefore reserved in sequence, and an
 * email reservation is refunded when the IP cap then refuses. A concurrent
 * request can observe the un-refunded count and be turned away; over-refusing
 * for a few milliseconds is the safe direction, and neither cap is ever
 * exceeded.
 *
 * **Storage-error policy: fail open, deliberately.** A reservation that cannot
 * be attempted — the binding is missing, or the object throws — admits the
 * request and logs. Failing closed would turn a transient storage fault into a
 * total login outage, which is a worse failure than the bounded over-sending a
 * fault-window bypass allows; both caps re-apply on the next request once
 * storage recovers. This is the same policy the KV implementation had, restated
 * here rather than changed silently.
 *
 * @param c - Request context, for the binding and the client IP
 * @param email - The address a link would be sent to
 * @param logger - Request logger
 * @returns Whether the send is refused; when it is not, the send is already counted
 */
export async function checkMagicLinkRateLimits(
  c: Context<{ Bindings: Env }>,
  email: string,
  logger: Logger,
): Promise<{ blocked: boolean }> {
  const namespace = durableObjectNamespace(c.env, "MAGIC_LINK_LIMITER");
  // One reading for both counters, so a request that straddles an hour boundary
  // cannot land its two reservations in different windows.
  const nowMs = Date.now();
  const emailName = await emailLimiterName(email);
  const ipName = ipLimiterName(c.req.header("CF-Connecting-IP") ?? "unknown");

  const emailResult = await reserveSend(namespace, emailName, MAGIC_LINK_RATE_LIMIT, nowMs, logger);
  if (emailResult === "blocked") return { blocked: true };

  const ipResult = await reserveSend(namespace, ipName, MAGIC_LINK_IP_RATE_LIMIT, nowMs, logger);
  if (ipResult === "blocked") {
    if (emailResult === "admitted") await refundSend(namespace, emailName, nowMs, logger);
    return { blocked: true };
  }
  return { blocked: false };
}

function emailAuthRedirect(
  c: { redirect(path: string): Response },
  kind: "error" | "success",
  code: string,
  redirectPath = "/auth/email",
): Response {
  const params = new URLSearchParams({ [kind]: code });
  return c.redirect(`${redirectPath}?${params.toString()}`);
}

// Helper function to hash email for logging (privacy)
export function hashEmail(email: string): string {
  // Simple hash - take first 8 chars of a basic hash
  let hash = 0;
  for (let i = 0; i < email.length; i++) {
    const char = email.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(16).slice(0, 8);
}

/**
 * When this sign-in started from an MCP client's authorization request, bind
 * that request to the link being minted (#410). The cookie that remembers it
 * lasts ten minutes and lives in one browser; the link lasts fifteen and may be
 * opened anywhere, so the destination travels in the link's server-side payload
 * instead, tied to this browser by a nonce cookie.
 */
async function bindPendingAuthorize(
  c: Context<{ Bindings: Env }>,
): Promise<Pick<MagicLinkPayload, "returnTo" | "returnBinding">> {
  const returnTo = pendingOAuthAuthorize(c);
  if (returnTo === null) return {};
  return { returnTo, returnBinding: await bindReturnToBrowser(c) };
}

// GET /auth/email — the old Sign Up / Sign In chooser page is retired: it was
// an extra decision screen in front of two pages that already cross-link.
// Query params (error/success codes from the legacy /send flow) carry over.
app.get("/", (c) => {
  const query = new URL(c.req.url).search;
  return c.redirect(`/auth/login${query}`);
});

// POST /auth/email/send-signup - Send magic link for signup
app.post("/send-signup", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  const body = await c.req.parseBody();
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const rememberMe = body.rememberMe === "true";
  const inviteCode =
    typeof body.inviteCode === "string" ? body.inviteCode.trim().toUpperCase() : "";
  // Only recorded where the form asked. With the setting off no box was shown,
  // so a hand-crafted field is not allowed to leave a mark on the link.
  const telemetryConsent =
    telemetryConsentAtSignup(c.env) && telemetryConsentGiven(body[TELEMETRY_CONSENT_FIELD]);
  // The sign-up form names the Terms while the legal pages are on (SI-262).
  // The version it showed rides on the link, from the bundled terms file and
  // never from the form, and is recorded when the account is created.
  const termsVersion = termsVersionAtSignup(c.env);

  // Validate email format
  const emailValidation = validateEmail(email, logger);
  if (!emailValidation.success) {
    logger.warn("Invalid email provided", { emailPrefix: email.slice(0, 5) });
    return emailAuthRedirect(c, "error", "invalid_email", "/auth/signup");
  }

  // Validate username format
  const usernameValidation = validateUsername(username, logger);
  if (!usernameValidation.success) {
    logger.warn("Invalid username provided", { username });
    return emailAuthRedirect(c, "error", "invalid_username", "/auth/signup");
  }

  const emailHash = hashEmail(email);
  logger.info("Processing signup request", { emailHash, username });

  // Invite-only sign-up or the closed-beta gate (SI-172): check before sending
  // the magic link (fast feedback). It is checked again at verify time, where
  // the account is created.
  const admission = await checkSignupAdmission(c.env, { email }, inviteCode, logger);
  if (!admission.allowed) {
    logger.warn("Sign-up refused by the invite check", { emailHash, reason: admission.reason });
    // Say which address was checked (SI-253), in this response rather than a
    // redirect, so the address stays out of the URL. It is the one they typed.
    if (admission.reason === "not_invited") {
      return renderSignupPage(
        c,
        { prefillEmail: email, prefillUsername: username, refused: { email } },
        403,
      );
    }
    return emailAuthRedirect(c, "error", admission.reason, "/auth/signup");
  }

  // Check if email sending is configured
  if (!c.env.EMAIL) {
    logger.error("Email sending not configured");
    return emailAuthRedirect(c, "error", "auth_config_missing", "/auth/signup");
  }

  const fromAddress = c.env.EMAIL_FROM_ADDRESS;
  if (!fromAddress) {
    logger.error("EMAIL_FROM_ADDRESS secret not set");
    return emailAuthRedirect(c, "error", "auth_config_incomplete", "/auth/signup");
  }

  // Check if email already exists
  const existingUserByEmail = await getUserByEmail(c.env.DB, email, logger);
  if (existingUserByEmail.success) {
    logger.warn("Email already exists", { emailHash });
    return emailAuthRedirect(c, "error", "email_exists", "/auth/signup");
  }

  // Check if username is available
  const existingUserByUsername = await getUserByUsername(c.env.DB, username, logger);
  if (existingUserByUsername.success) {
    logger.warn("Username already taken", { username });
    return emailAuthRedirect(c, "error", "username_taken", "/auth/signup");
  }
  // An org slug or a namespace still holding projects is taken too: `@name`
  // is one namespace space shared by users and orgs.
  const namespaceTaken = await usernameNamespaceTaken(c.env, username, logger);
  if (!namespaceTaken.success) {
    logger.error("Failed to check username namespace", namespaceTaken.error, { username });
    return emailAuthRedirect(c, "error", "signup_failed", "/auth/signup");
  }
  if (namespaceTaken.data) {
    logger.warn("Username namespace unavailable", { username });
    return emailAuthRedirect(c, "error", "username_taken", "/auth/signup");
  }

  const rateLimit = await checkMagicLinkRateLimits(c, email, logger);
  if (rateLimit.blocked) {
    logger.warn("Magic link rate limit exceeded", { emailHash });
    return emailAuthRedirect(c, "error", "rate_limited", "/auth/signup");
  }

  try {
    const bound = await bindPendingAuthorize(c);
    // Generate secure magic link token
    const token = generateSecureToken();
    // Store token in D1 (atomic single-use at verify time) with signup intent.
    const stored = await createMagicLink(
      c.env.DB,
      token,
      {
        email,
        username,
        intent: "signup",
        createdAt: Date.now(),
        rememberMe,
        inviteCode,
        ...(telemetryConsent ? { telemetryConsent: true } : {}),
        ...(termsVersion !== undefined ? { termsVersion } : {}),
        ...bound,
      },
      15 * 60,
      logger,
    );
    if (!stored.success) {
      return emailAuthRedirect(c, "error", "send_failed", "/auth/signup");
    }

    // Build magic link URL
    const url = new URL(c.req.url);
    const baseUrl = `${url.protocol}//${url.host}`;
    const magicLink = `${baseUrl}/auth/email/verify?token=${token}`;

    // Send email using template
    const emailContent = getMagicLinkEmail({ magicLink, email });
    await c.env.EMAIL.send({
      to: email,
      from: { email: fromAddress, name: "Stratum" },
      subject: emailContent.subject,
      text: emailContent.text,
      html: emailContent.html,
    });

    logger.info("Signup magic link sent", { emailHash, username });

    return emailAuthRedirect(c, "success", "email_sent", "/auth/signup");
  } catch (err) {
    // Name and code only: the mail binding's message can quote the address.
    logger.error("Failed to send signup magic link", undefined, {
      emailHash,
      username,
      ...errorKind(err),
    });
    return emailAuthRedirect(c, "error", "send_failed", "/auth/signup");
  }
});

// POST /auth/email/send-login - Send magic link for login
app.post("/send-login", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  const body = await c.req.parseBody();
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const rememberMe = body.rememberMe === "true";

  // Validate email format
  const emailValidation = validateEmail(email, logger);
  if (!emailValidation.success) {
    logger.warn("Invalid email provided", { emailPrefix: email.slice(0, 5) });
    return emailAuthRedirect(c, "error", "invalid_email", "/auth/login");
  }

  const emailHash = hashEmail(email);
  logger.info("Processing login request", { emailHash });

  // Check if email sending is configured
  if (!c.env.EMAIL) {
    logger.error("Email sending not configured");
    return emailAuthRedirect(c, "error", "auth_config_missing", "/auth/login");
  }

  const fromAddress = c.env.EMAIL_FROM_ADDRESS;
  if (!fromAddress) {
    logger.error("EMAIL_FROM_ADDRESS secret not set");
    return emailAuthRedirect(c, "error", "auth_config_incomplete", "/auth/login");
  }

  // Do NOT reveal whether the email has an account (enumeration): the endpoint
  // returns the same `login_link_sent` response either way. A magic link is only
  // minted + sent when the account actually exists; a missing account skips the
  // send silently. Rate limiting is applied first, to every request, so the
  // send-only-for-real-accounts branch isn't a cheap oracle.
  const existingUser = await getUserByEmail(c.env.DB, email, logger);

  const rateLimit = await checkMagicLinkRateLimits(c, email, logger);
  if (rateLimit.blocked) {
    logger.warn("Magic link rate limit exceeded", { emailHash });
    return emailAuthRedirect(c, "error", "rate_limited", "/auth/login");
  }

  try {
    // Bound before the account branches below, so the Set-Cookie it emits is
    // identical whether or not the address has an account (enumeration).
    const bound = await bindPendingAuthorize(c);

    // A disabled or deleting account gets the same enumeration-safe
    // `login_link_sent` response as an unknown one, but no mail: a link would
    // only lead to a hard `account_disabled` rejection at verify time, and
    // refusing loudly here would leak which addresses have (disabled or
    // mid-erasure) accounts.
    if (existingUser.success && (existingUser.data.disabledAt || existingUser.data.deletingAt)) {
      logger.info("Login requested for disabled or deleting account; skipping send", {
        emailHash,
      });
      return emailAuthRedirect(c, "success", "login_link_sent", "/auth/login");
    }

    if (existingUser.success) {
      // Generate secure magic link token
      const token = generateSecureToken();
      // Store token in D1 (atomic single-use at verify time) with login intent.
      const stored = await createMagicLink(
        c.env.DB,
        token,
        { email, intent: "login", createdAt: Date.now(), rememberMe, ...bound },
        15 * 60,
        logger,
      );
      if (!stored.success) {
        // A real send failure for a real account is worth surfacing; it is not a
        // reliable enumeration oracle (it only fires on genuine infra errors).
        return emailAuthRedirect(c, "error", "send_failed", "/auth/login");
      }

      // Build magic link URL
      const url = new URL(c.req.url);
      const baseUrl = `${url.protocol}//${url.host}`;
      const magicLink = `${baseUrl}/auth/email/verify?token=${token}`;

      // Send email using template
      const emailContent = getMagicLinkEmail({ magicLink, email });
      await c.env.EMAIL.send({
        to: email,
        from: { email: fromAddress, name: "Stratum" },
        subject: emailContent.subject,
        text: emailContent.text,
        html: emailContent.html,
      });

      logger.info("Login magic link sent", { emailHash });
    } else {
      logger.info("Login requested for unknown email; returning uniform response", { emailHash });
    }

    return emailAuthRedirect(c, "success", "login_link_sent", "/auth/login");
  } catch (err) {
    logger.error("Failed to send login magic link", undefined, {
      emailHash,
      ...errorKind(err),
    });
    return emailAuthRedirect(c, "error", "send_failed", "/auth/login");
  }
});

// Legacy POST /auth/email/send - Redirect to login flow for backward compatibility
app.post("/send", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  const body = await c.req.parseBody();
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const rememberMe = body.rememberMe === "true";

  // Validate email format
  const emailValidation = validateEmail(email, logger);
  if (!emailValidation.success) {
    logger.warn("Invalid email provided", { emailPrefix: email.slice(0, 5) });
    return emailAuthRedirect(c, "error", "invalid_email");
  }

  const emailHash = hashEmail(email);
  logger.info("Processing legacy magic link request", { emailHash });

  // Check if email sending is configured
  if (!c.env.EMAIL) {
    logger.error("Email sending not configured");
    return emailAuthRedirect(c, "error", "auth_config_missing");
  }

  const fromAddress = c.env.EMAIL_FROM_ADDRESS;
  if (!fromAddress) {
    logger.error("EMAIL_FROM_ADDRESS secret not set");
    return emailAuthRedirect(c, "error", "auth_config_incomplete");
  }

  const rateLimit = await checkMagicLinkRateLimits(c, email, logger);
  if (rateLimit.blocked) {
    logger.warn("Magic link rate limit exceeded", { emailHash });
    return emailAuthRedirect(c, "error", "rate_limited");
  }

  try {
    // Check if user exists to determine intent
    const existingUser = await getUserByEmail(c.env.DB, email, logger);

    // Same silent refusal as /send-login: a disabled or deleting account gets
    // the uniform success response but no mail (a link could only fail at
    // verify time).
    if (existingUser.success && (existingUser.data.disabledAt || existingUser.data.deletingAt)) {
      logger.info("Legacy magic link requested for disabled or deleting account; skipping send", {
        emailHash,
      });
      return emailAuthRedirect(c, "success", "email_sent");
    }

    const intent = existingUser.success ? "login" : "signup";
    let username: string | undefined;
    if (!existingUser.success) {
      // Generate and validate username from email
      const candidate = (email.split("@")[0] ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "")
        .replace(/-+/g, "-")
        .replace(/^[-0-9]+/, "")
        .replace(/-+$/, "");
      const validation = validateUsername(candidate, logger);
      if (!validation.success) {
        // Fall through to explicit signup so the user can choose a valid name
        return emailAuthRedirect(c, "error", "invalid_username", "/auth/signup");
      }
      username = validation.data;
    }

    // Generate secure magic link token
    const token = generateSecureToken();
    // Store token in D1 (atomic single-use at verify time).
    const stored = await createMagicLink(
      c.env.DB,
      token,
      {
        email,
        intent: intent === "signup" ? "signup" : "login",
        createdAt: Date.now(),
        rememberMe,
        ...(username ? { username } : {}),
      },
      15 * 60,
      logger,
    );
    if (!stored.success) {
      return emailAuthRedirect(c, "error", "send_failed");
    }

    // Build magic link URL
    const url = new URL(c.req.url);
    const baseUrl = `${url.protocol}//${url.host}`;
    const magicLink = `${baseUrl}/auth/email/verify?token=${token}`;

    // Send email using template
    const emailContent = getMagicLinkEmail({ magicLink, email });
    await c.env.EMAIL.send({
      to: email,
      from: { email: fromAddress, name: "Stratum" },
      subject: emailContent.subject,
      text: emailContent.text,
      html: emailContent.html,
    });

    logger.info("Legacy magic link sent", { emailHash, intent });

    return emailAuthRedirect(c, "success", "email_sent");
  } catch (err) {
    logger.error("Failed to send legacy magic link", undefined, {
      emailHash,
      ...errorKind(err),
    });
    return emailAuthRedirect(c, "error", "send_failed");
  }
});

// GET /auth/email/verify — render a same-origin confirm page rather than logging
// in on the GET itself. A raw GET verify is login-CSRF: an attacker embeds their
// own magic link in an <img>/<a> and the victim's browser silently gets a session
// for the ATTACKER's account. Requiring an explicit same-origin POST (below) means
// the sign-in is a deliberate action, not a drive-by, and cross-site auto-submits
// are blocked by the CSRF middleware's Origin check.
app.get("/verify", async (c) => {
  const token = c.req.query("token");
  if (!token) {
    return emailAuthRedirect(c, "error", "invalid_link");
  }

  // An agent-requested signup asks for the code the agent showed its human.
  // Peeking does not consume, so a link scanner fetching this page spends
  // nothing, and an unknown or dead token simply gets the ordinary page (the
  // POST then reports it expired, as before).
  const logger = createLogger({ requestId: crypto.randomUUID(), path: c.req.path, method: "GET" });
  const peeked = await peekMagicLink(c.env.DB, token, logger);
  if (peeked.success && peeked.data?.intent === "agent-signup") {
    const wrongCode = c.req.query("error") === "wrong_code";
    return c.html(
      <AuthShell title="Approve your new account">
        <h1 class="auth-shell-title">Approve your new Stratum account</h1>
        <p class="auth-shell-lead">
          Enter the code your agent showed you. If no agent of yours showed you a code, close this
          page: someone else asked for this account.
        </p>
        {wrongCode && (
          <p class="auth-shell-alert" role="alert">
            That code doesn't match. Check what your agent showed you and try again.
          </p>
        )}
        <form method="post" action="/auth/email/verify" class="auth-shell-form">
          <input type="hidden" name="token" value={token} />
          <div class="auth-shell-field">
            <label for="userCode">Code from your agent</label>
            <input
              id="userCode"
              name="userCode"
              class="auth-shell-code"
              required
              autocomplete="off"
              autocapitalize="characters"
              spellcheck={false}
              placeholder="XXXX-XXXX"
            />
          </div>
          {telemetryConsentAtSignup(c.env) && <TelemetryConsentField />}
          <button type="submit" class="btn btn-primary auth-shell-submit">
            Approve and create account
          </button>
        </form>
        {legalPagesEnabled(c.env) && <LegalAgreement />}
      </AuthShell>,
    );
  }

  return c.html(
    <AuthShell title="Complete your sign-in">
      <h1 class="auth-shell-title">Complete your sign-in</h1>
      <p class="auth-shell-lead">
        One more step: continue to finish signing in to Stratum in this browser.
      </p>
      <form method="post" action="/auth/email/verify" class="auth-shell-form">
        <input type="hidden" name="token" value={token} />
        <button type="submit" class="btn btn-primary auth-shell-submit">
          Continue to Stratum
        </button>
      </form>
    </AuthShell>,
  );
});

// GET /auth/email/reconnect — where a magic link lands when the consent screen
// it was bound to cannot follow it into this browser (#410). The account work
// is done by now; the editor's authorization request is not, and the only safe
// way to finish it is from the device the editor is running on.
app.get("/reconnect", (c) => {
  const signedUp = c.req.query("signed") === "up";
  return c.html(
    <AuthShell title="Reconnect your editor">
      <p class="auth-shell-status">{signedUp ? "You're signed up." : "You're signed in."}</p>
      <h1 class="auth-shell-title">Reconnect your editor</h1>
      <p class="auth-shell-lead">
        You were connecting an editor or agent to Stratum, but this link was opened in a different
        browser from the one that started, so the connection can't finish here.
      </p>
      <p class="auth-shell-lead">
        Go back to your editor and connect the Stratum MCP server again. It opens the approval
        screen on that device, where you sign in with the same email.
      </p>
      <div class="auth-shell-actions">
        <a class="btn btn-secondary auth-shell-submit" href="/">
          Continue to Stratum
        </a>
      </div>
    </AuthShell>,
  );
});

// POST /auth/email/verify - consume the magic link and handle signup/login
app.post("/verify", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  // This endpoint is unauthenticated (it MINTS the session), so csrfMiddleware —
  // which only guards session-cookie auth — skips it. Enforce same-origin here,
  // BEFORE consuming the token, so a cross-site auto-submitting form can't POST an
  // attacker's magic-link token and log a victim into the attacker's account
  // (login CSRF). Rejecting before consume leaves the token usable for the real
  // same-origin flow.
  const csrf = enforceSameOrigin(c, logger);
  if (csrf) return csrf;

  const form = await c.req.parseBody();
  const token = typeof form.token === "string" ? form.token : undefined;

  if (!token) {
    logger.warn("Missing token in verify request");
    return emailAuthRedirect(c, "error", "invalid_link");
  }

  try {
    // An agent-requested signup must carry the code the agent showed its
    // human, checked BEFORE the link is consumed so a typo costs an attempt,
    // not the link. Attempts are capped per request in storage.
    const codeGate = await checkAgentSignupCodeBeforeConsume(c, token, form.userCode, logger);
    if (codeGate) return codeGate;

    // Atomically consume the token: single-use is enforced by a conditional D1
    // UPDATE, so two concurrent verifies can't both succeed.
    const consumed = await consumeMagicLink(c.env.DB, token, logger);
    if (!consumed.success) {
      return emailAuthRedirect(c, "error", "link_expired");
    }
    const tokenData = consumed.data;
    if (!tokenData) {
      logger.warn("Token not found, expired, or already used", { tokenPrefix: token.slice(0, 8) });
      await auditFailedMagicLink(c, token, logger);
      return emailAuthRedirect(c, "error", "link_expired");
    }

    const { email, intent, rememberMe = true } = tokenData;
    const emailHash = hashEmail(email);

    if (intent === "signup") {
      // Signup flow
      const { inviteCode = "" } = tokenData;
      const { username } = tokenData;
      if (!username) {
        logger.warn("Signup magic link missing username", { emailHash });
        return emailAuthRedirect(c, "error", "invalid_link", "/auth/signup");
      }
      logger.info("Processing signup verification", { emailHash, username });

      // Double-check email doesn't already exist (race condition protection)
      const existingUserByEmail = await getUserByEmail(c.env.DB, email, logger);
      if (existingUserByEmail.success) {
        logger.warn("Email already exists during signup verification", { emailHash });
        // User already exists, treat as login — which a disabled (or deleting)
        // account must not slip through (no session mint, no audit row).
        if (existingUserByEmail.data.disabledAt || existingUserByEmail.data.deletingAt) {
          logger.warn("Rejected signup-as-login for disabled account", { emailHash });
          await auditDisabledSignIn(c, existingUserByEmail.data.id, logger);
          return emailAuthRedirect(c, "error", "account_disabled", "/auth/login");
        }
        const userId = existingUserByEmail.data.id;
        return await createSessionAndRedirect(c, userId, emailHash, rememberMe, logger, "/", {
          bound: tokenData,
          reconnectAs: "in",
        });
      }

      // An org requiring SSO for this address (SI-411): no account is made
      // for it any way but SSO.
      const ssoRefusal = await ssoRefusalForAssertedEmail(c, logger, {
        emails: [email],
        method: "magic-link",
      });
      if (ssoRefusal !== undefined) return c.redirect(ssoRefusal);

      const account = await createAccountFromSignupLink(
        c,
        {
          email,
          username,
          inviteCode,
          source: "magic_link",
          // The legacy one-field `/send` form mints signup links too and never
          // asks, so its links carry no consent and land here as `false`.
          telemetryConsent: tokenData.telemetryConsent === true,
          // Likewise the Terms (SI-262): only a link from the sign-up form,
          // which names them, carries the version it showed. It was set by the
          // server when the form was sent, so it is recorded even if the legal
          // pages have been turned off since: the person did see and accept it.
          termsVersion: tokenData.termsVersion,
        },
        logger,
      );
      if (!account.ok) return emailAuthRedirect(c, "error", account.code, account.path);
      const userId = account.userId;

      // The dashboard is the onboarding page: with no projects it shows how to
      // create or import one.
      return await createSessionAndRedirect(c, userId, emailHash, rememberMe, logger, "/", {
        kind: "signup",
        bound: tokenData,
        reconnectAs: "up",
      });
    }

    if (intent === "agent-signup") {
      // The agent that asked for this account cannot consent on its human's
      // behalf: nothing in POST /api/agent-signup is read as consent. The
      // approval page is the first time a person is present, so the box (and
      // the answer) live on this request's own form.
      const telemetryConsent = telemetryConsentGiven(form[TELEMETRY_CONSENT_FIELD]);
      return await completeAgentSignup(
        c,
        tokenData,
        emailHash,
        rememberMe,
        telemetryConsent,
        logger,
      );
    }

    if (intent === "login") {
      // Login flow
      logger.info("Processing login verification", { emailHash });

      // Verify email exists
      const existingUser = await getUserByEmail(c.env.DB, email, logger);
      if (!existingUser.success) {
        logger.warn("Email not found during login verification", { emailHash });
        return emailAuthRedirect(c, "error", "email_not_found", "/auth/login");
      }

      // A disabled (or deleting) account is hard-rejected here, BEFORE any
      // session mint — send-login is enumeration-safe, so this is where the
      // clear refusal lands (e.g. a link minted before the account was
      // disabled).
      if (existingUser.data.disabledAt || existingUser.data.deletingAt) {
        logger.warn("Rejected login for disabled account", {
          emailHash,
          userId: existingUser.data.id,
        });
        await auditDisabledSignIn(c, existingUser.data.id, logger);
        return emailAuthRedirect(c, "error", "account_disabled", "/auth/login");
      }

      const userId = existingUser.data.id;
      logger.info("User signed in via login", { userId, emailHash });

      // Create session and redirect to dashboard
      return await createSessionAndRedirect(c, userId, emailHash, rememberMe, logger, "/", {
        bound: tokenData,
        reconnectAs: "in",
      });
    }

    // Unknown intent
    logger.error("Unknown intent in token", undefined, { intent });
    return emailAuthRedirect(c, "error", "invalid_link");
  } catch (err) {
    logger.error("Failed to verify magic link", err instanceof Error ? err : undefined);
    return emailAuthRedirect(c, "error", "verify_failed");
  }
});

/**
 * A verify that failed on a link which still EXISTS (already used, or
 * expired) names the account it was minted for: audit it against that
 * account (#255). An unknown token names nobody and is not recorded — see the
 * policy in src/utils/auth-audit.ts. Neither does a signup link for an email
 * with no account yet: there is no account to attribute the attempt to.
 */
async function auditFailedMagicLink(
  c: Context<{ Bindings: Env }>,
  token: string,
  logger: Logger,
): Promise<void> {
  // Auditing must never turn a "link expired" answer into a verify failure.
  try {
    const link = await inspectMagicLink(c.env.DB, token, logger);
    if (!link) return;
    const user = await getUserByEmail(c.env.DB, link.payload.email, logger);
    if (!user.success) return;
    await auditAuthFailure(c, c.env.DB, logger, {
      method: "magic_link",
      reason: link.consumed ? "link_already_used" : "link_expired",
      actorType: "user",
      actorId: user.data.id,
      subject: user.data.id,
    });
  } catch (error) {
    logger.warn("Failed to audit magic-link verify failure", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** A valid magic link for a disabled or deleting account (#255). */
async function auditDisabledSignIn(
  c: Context<{ Bindings: Env }>,
  userId: string,
  logger: Logger,
): Promise<void> {
  await auditAuthFailure(c, c.env.DB, logger, {
    method: "magic_link",
    reason: "account_disabled",
    actorType: "user",
    actorId: userId,
    subject: userId,
  });
}

/**
 * For an agent-signup link, require the user code before the link can be
 * spent. Returns the response to send when the code is missing or wrong, or
 * null to carry on (not an agent-signup link, or the code matched).
 *
 * @param c - Request context
 * @param token - The magic-link token from the form
 * @param userCodeField - The `userCode` form field, as submitted
 * @param logger - Request logger
 * @returns A redirect to show instead of verifying, or null
 */
async function checkAgentSignupCodeBeforeConsume(
  c: Context<{ Bindings: Env }>,
  token: string,
  userCodeField: unknown,
  logger: Logger,
): Promise<Response | null> {
  const peeked = await peekMagicLink(c.env.DB, token, logger);
  if (!peeked.success) return emailAuthRedirect(c, "error", "verify_failed");
  const payload = peeked.data;
  if (payload?.intent !== "agent-signup") return null;

  const retry = (): Response =>
    c.redirect(`/auth/email/verify?${new URLSearchParams({ token, error: "wrong_code" })}`);
  const userCode = typeof userCodeField === "string" ? userCodeField : "";
  if (!payload.agentSignupId) return emailAuthRedirect(c, "error", "invalid_link", "/auth/signup");
  if (!userCode.trim()) return retry();

  const check = await checkAgentSignupUserCode(c.env.DB, payload.agentSignupId, userCode, logger);
  if (!check.success) return emailAuthRedirect(c, "error", "verify_failed");
  if (check.data === "locked") {
    logger.warn("Agent signup out of code attempts", { agentSignupId: payload.agentSignupId });
    // Spend the link too, so a dead request leaves nothing usable behind.
    await consumeMagicLink(c.env.DB, token, logger);
    return emailAuthRedirect(c, "error", "link_expired", "/auth/signup");
  }
  if (check.data === "mismatch") {
    logger.warn("Agent signup code mismatch", { agentSignupId: payload.agentSignupId });
    return retry();
  }
  return null;
}

type AccountCreation = { ok: true; userId: string } | { ok: false; code: string; path: string };

/**
 * The account-creating half of a signup link: re-checks the invite and the
 * username at the moment of creation (both may have changed since the link was
 * sent), creates the user, and admits them to the beta. Shared by a plain
 * signup and an agent-requested one, so the two can never drift on what a new
 * account requires.
 *
 * The caller has already handled an email that now belongs to an account.
 *
 * @param c - Request context
 * @param input - The verified email, chosen username, invite code, the
 *   funnel source recorded with the beta admission, and whether the person
 *   ticked the telemetry consent box (only read when the instance asks)
 * @param logger - Request logger
 * @returns The new user's id, or the error code and page to send the browser to
 */
async function createAccountFromSignupLink(
  c: Context<{ Bindings: Env }>,
  input: {
    email: string;
    username: string;
    inviteCode: string;
    source: string;
    telemetryConsent: boolean;
    /** The Terms version the person was shown and agreed to (SI-262), if any. */
    termsVersion: string | undefined;
  },
  logger: Logger,
): Promise<AccountCreation> {
  const { email, username, inviteCode, source, telemetryConsent, termsVersion } = input;
  const emailHash = hashEmail(email);

  // Invite-only sign-up or the closed-beta gate (SI-172), checked again here,
  // where the account is created: the invite may have been withdrawn, or the
  // code used, since the link was sent.
  const admission = await checkSignupAdmission(c.env, { email }, inviteCode, logger);
  if (!admission.allowed) {
    logger.warn("Sign-up refused by the invite check at verification", {
      emailHash,
      reason: admission.reason,
    });
    return { ok: false, code: admission.reason, path: "/auth/signup" };
  }

  // Double-check username is still available (race condition protection)
  const existingUserByUsername = await getUserByUsername(c.env.DB, username, logger);
  if (existingUserByUsername.success) {
    logger.error("Username taken during signup verification", undefined, { username });
    return { ok: false, code: "username_taken", path: "/auth/signup" };
  }
  const namespaceTaken = await usernameNamespaceTaken(c.env, username, logger);
  if (!namespaceTaken.success) {
    logger.error(
      "Failed to check username namespace at signup verification",
      namespaceTaken.error,
      {
        username,
      },
    );
    return { ok: false, code: "signup_failed", path: "/auth/signup" };
  }
  if (namespaceTaken.data) {
    logger.warn("Username namespace unavailable at signup verification", { username });
    return { ok: false, code: "username_taken", path: "/auth/signup" };
  }

  // An invite admits one account: take it now, and give it back if the
  // account can't be created after all (SI-172).
  const claim = await claimSignupAdmission(c.env, admission, logger);
  if (!claim.claimed) return { ok: false, code: claim.reason, path: "/auth/signup" };

  // Create new user with selected username
  const createResult = await createUser(c.env.DB, email, logger, username, {
    telemetryOptOut: newAccountTelemetryOptOut(c.env, telemetryConsent),
    ...(termsVersion !== undefined ? { termsVersion } : {}),
  });
  if (!createResult.success) await releaseSignupAdmission(c.env, admission);
  if (!createResult.success && createResult.error.statusCode === 409) {
    logger.warn("Username taken at insert during signup verification", { username });
    return { ok: false, code: "username_taken", path: "/auth/signup" };
  }
  if (!createResult.success) {
    logger.error("Failed to create user", undefined, { emailHash, username });
    return { ok: false, code: "signup_failed", path: "/auth/signup" };
  }

  const userId = createResult.data.user.id;
  logger.info("New user created via signup", { userId, emailHash, username, source });

  // Mark the invite used, or for a referral code record the redemption, mint
  // this user's 5 codes and email them. Best-effort — never blocks the
  // now-created account, and no longer delays its first redirect either:
  // scheduled past the response where an ExecutionContext exists, awaited
  // inline where none does (tests).
  if (admission.inviteId !== undefined || admission.usedCode) {
    const delivery = recordSignupAdmission(
      c.env,
      admission,
      { userId, email, inviteCode, source },
      logger,
    );
    const waitUntil = getWaitUntil(c);
    if (waitUntil) waitUntil(delivery);
    else await delivery;
  }

  return { ok: true, userId };
}

/**
 * Approves an agent-requested signup: creates the account exactly as a plain
 * signup would, then marks the request approved so the agent's next poll can
 * collect its token. The human lands signed in, on a page that names the agent.
 *
 * Unlike a plain signup link, an address that already has an account is NOT
 * treated as a login. Doing so would attach an agent to an existing account on
 * the strength of a link the agent asked for, which is a grant of access this
 * flow was never meant to make — an existing user connects an agent from
 * Settings or over OAuth instead.
 *
 * @param c - Request context
 * @param tokenData - The consumed magic-link payload
 * @param emailHash - Log-safe digest of the address
 * @param rememberMe - Session persistence carried by the link
 * @param telemetryConsent - Whether the approval form's consent box was ticked
 * @param logger - Request logger
 * @returns The redirect to send the browser on
 */
async function completeAgentSignup(
  c: Context<{ Bindings: Env }>,
  tokenData: MagicLinkPayload,
  emailHash: string,
  rememberMe: boolean,
  telemetryConsent: boolean,
  logger: Logger,
): Promise<Response> {
  const { email, username, inviteCode = "", agentSignupId } = tokenData;
  if (!username || !agentSignupId) {
    logger.warn("Agent signup link missing username or request id", { emailHash });
    return emailAuthRedirect(c, "error", "invalid_link", "/auth/signup");
  }

  const signup = await getAgentSignup(c.env.DB, agentSignupId, logger);
  if (!signup.success) return emailAuthRedirect(c, "error", "signup_failed", "/auth/signup");
  if (signup.data?.status !== "pending" || signup.data.expiresAt <= Math.floor(Date.now() / 1000)) {
    logger.warn("Agent signup request is no longer pending", { emailHash, agentSignupId });
    return emailAuthRedirect(c, "error", "link_expired", "/auth/signup");
  }

  const existingUserByEmail = await getUserByEmail(c.env.DB, email, logger);
  if (existingUserByEmail.success) {
    logger.warn("Agent signup for an address that already has an account", { emailHash });
    return emailAuthRedirect(c, "error", "email_exists", "/auth/login");
  }

  // As for an email sign-up: no account for an address an org requires SSO for (SI-411).
  const ssoRefusal = await ssoRefusalForAssertedEmail(c, logger, {
    emails: [email],
    method: "magic-link",
  });
  if (ssoRefusal !== undefined) return c.redirect(ssoRefusal);

  const account = await createAccountFromSignupLink(
    c,
    {
      email,
      username,
      inviteCode,
      source: "agent_signup",
      telemetryConsent,
      // The approval page is where the person first appears, and it names the
      // Terms while the legal pages are on (SI-262).
      termsVersion: termsVersionAtSignup(c.env),
    },
    logger,
  );
  if (!account.ok) return emailAuthRedirect(c, "error", account.code, account.path);
  const userId = account.userId;

  const approved = await approveAgentSignup(c.env.DB, agentSignupId, userId, logger);
  // The account exists and the human is signed in below either way; only the
  // agent's hand-off can miss. Send them to Settings, where they can make an
  // agent token. A new agent signup is no way back: the address now has an
  // account, so it answers EMAIL_EXISTS. Approval is all we can report on
  // success, since the agent has yet to collect its token.
  let outcome = "agent-approved";
  if (!approved.success) {
    outcome = "agent-connect-failed";
    logger.error("Agent signup approval could not be saved", approved.error);
  } else if (!approved.data) {
    outcome = "agent-not-connected";
    logger.warn("Agent signup expired before it could be approved", { agentSignupId, userId });
  } else {
    await recordAudit(c.env.DB, logger, {
      action: "agent_signup.approved",
      actorType: "user",
      actorId: userId,
      subject: agentSignupId,
      detail: { agentName: signup.data.agentName },
    });
  }

  return await createSessionAndRedirect(
    c,
    userId,
    emailHash,
    rememberMe,
    logger,
    `/settings?notice=${outcome}`,
    { kind: "signup" },
  );
}

// Helper function to create session and redirect
async function createSessionAndRedirect(
  c: Context<{ Bindings: Env }>,
  userId: string,
  _emailHash: string,
  rememberMe: boolean,
  logger: ReturnType<typeof createLogger>,
  defaultRedirect = "/",
  options: {
    // What this link did to the account, for the acquisition funnel. Not
    // inferable here: the signup branch reaches this function twice, once
    // having created the account and once having found it already present.
    kind?: AuthKind;
    // The link's payload, when it may carry a bound OAuth return-to (#410).
    bound?: Pick<MagicLinkPayload, "returnTo" | "returnBinding">;
    // Wording for the "reconnect your editor" page, should the return-to not
    // be honoured in this browser.
    reconnectAs?: "up" | "in";
  } = {},
): Promise<Response> {
  const { kind = "signin", bound, reconnectAs = "in" } = options;
  const sessionLogger = logger.child({ userId });
  const boundReturn = bound ? await resolveBoundReturn(c, bound) : null;
  // Same-origin validation and the one-shot clear both live in the shared
  // helper, so all three sign-in paths agree on where "back where I was" is.
  // A return-to bound to this very browser wins; one that cannot follow the
  // link here still defers to whatever this browser itself remembered, and
  // only then to the reconnect page.
  const remembered = consumePostLoginRedirect(
    c,
    boundReturn === null
      ? defaultRedirect
      : `${RECONNECT_EDITOR_PATH}?${new URLSearchParams({ signed: reconnectAs })}`,
  );
  const redirectTo = boundReturn?.target ?? remembered;
  if (boundReturn !== null && boundReturn.target === null) {
    sessionLogger.info("Bound OAuth return-to not honoured in this browser");
  }
  // Mints the session — or, when the account has a passkey, parks the sign-in
  // behind the second factor (#256) and sends the browser to /auth/2fa.
  const signedIn = await completeBrowserSignIn(c, sessionLogger, {
    userId,
    method: "magic-link",
    rememberMe,
    redirectTo,
    analytics: { kind, provider: "email" },
  });
  if (!signedIn.success) {
    sessionLogger.error("Failed to create session", signedIn.error);
    return emailAuthRedirect(c, "error", "verify_failed");
  }
  sessionLogger.info("Primary sign-in complete, redirecting user");
  return signedIn.data;
}

export { app as emailAuthRouter };
