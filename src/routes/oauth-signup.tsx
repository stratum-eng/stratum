import type { Context } from "hono";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  newAccountTelemetryOptOut,
  TELEMETRY_CONSENT_FIELD,
  telemetryConsentAtSignup,
  telemetryConsentGiven,
} from "../analytics/consent";
import type { AuthKind } from "../analytics/events";
import { betaGateEnabled } from "../beta/gate";
import {
  checkSignupAdmission,
  claimSignupAdmission,
  inviteOnlySignup,
  MAX_VERIFIED_EMAILS,
  recordSignupAdmission,
  releaseSignupAdmission,
  type SignupAdmission,
  type SignupIdentity,
} from "../beta/signup-access";
import { enforceSameOrigin } from "../middleware/csrf";
import { revokeDroppedConnections } from "../services/github-pr-author";
import { ssoRefusalForAssertedEmail } from "../services/org-sso-required";
import { completeBrowserSignIn } from "../services/second-factor";
import { usernameNamespaceTaken } from "../storage/project-namespace";
import { getSession } from "../storage/sessions";
import { createUser, getUserByEmail, getUserByUsername, linkGitHub } from "../storage/users";
import type { Env } from "../types";
import { AuthShell } from "../ui/components/auth-shell";
import { LegalAgreement } from "../ui/components/legal-agreement";
import { TelemetryConsentField } from "../ui/components/telemetry-consent";
import { legalPagesEnabled, termsVersionAtSignup } from "../ui/legal";
/**
 * The "choose your username" step of a GitHub or Google signup.
 *
 * A username is the account's namespace: it is in every project URL, every
 * clone URL, and the name of every backing repository, and it cannot be changed
 * afterwards. Magic-link signup has always asked for one; the OAuth callbacks
 * used to invent one from the GitHub handle or the email's local part, so an
 * account created with a single click was stuck with a name nobody chose.
 *
 * The callbacks now stop short of creating an account they have never seen
 * before. The verified identity is parked in KV under a random token, the token
 * is handed to the browser as a short-lived cookie, and the user lands here to
 * pick a name (and, under the closed beta, to present an invite code — which is
 * also why OAuth signup no longer has to be refused outright while the gate is
 * on). Nothing is written to D1 until the form comes back. Sign-in for an
 * existing account is untouched: the callbacks still finish those themselves.
 */
import { getWaitUntil } from "../utils/execution-ctx";
import { createLogger, type Logger } from "../utils/logger";
import { consumePostLoginRedirect } from "../utils/post-login-redirect";
import { sanitizeUsername, validateUsername } from "../utils/username-validation";
import {
  CheckedIdentityLine,
  INVITE_ONLY_MESSAGES,
  InviteCodeField,
  SignupClosedNotice,
  UsernameField,
} from "./signup";

export type OAuthProvider = "github" | "google";

/** What the callback learned about a first-time visitor, parked until they pick a name. */
export interface PendingSignup {
  provider: OAuthProvider;
  /** Verified by the provider — an unverified address must never reach here. */
  email: string;
  /**
   * GitHub only (SI-276): the account's other verified emails, in GitHub's
   * order, normalized and capped by the callback. Used only to match a
   * sign-up invite; an invite to one of them makes it the new account's email.
   * Lives only in this server-side record, never in the cookie or the form.
   */
  otherVerifiedEmails?: string[];
  /** Prefilled into the form; null when nothing usable could be derived. */
  suggestedUsername: string | null;
  /** Present for GitHub, so the account is linked as it is created. */
  github?: { id: string; login: string };
  /** Same-origin path to land on afterwards (the OAuth start URL's `next`), already validated. */
  next?: string;
  createdAt: number;
}

export const COMPLETE_SIGNUP_PATH = "/auth/signup/complete";
const PENDING_SIGNUP_COOKIE = "stratum_pending_signup";
// Long enough to read the page and type a name, short enough that a parked
// identity on a shared machine does not outlive the person who parked it.
const PENDING_SIGNUP_TTL_SECONDS = 15 * 60;

const ERROR_MESSAGES: Record<string, string> = {
  invalid_username:
    "Username must be 3-39 characters, lowercase letters, numbers, and hyphens only.",
  username_taken: "This username is already taken. Please choose another.",
  invite_required: "Stratum is in closed beta — an invite code is required to sign up.",
  invalid_invite: "That invite code isn't valid or has already been used.",
  signup_failed: "Failed to create account. Please try again.",
  // The same words the email sign-up uses for an address that has an account.
  email_exists: "An account with this email already exists. Please sign in instead.",
  ...INVITE_ONLY_MESSAGES,
};

/** Said on a refused GitHub sign-up, after the identity it checked (SI-276). */
export const INVITED_ADDRESS_HINT =
  "You can also sign up with the email link sent to the invited address.";

const PROVIDER_LABEL: Record<OAuthProvider, "GitHub" | "Google"> = {
  github: "GitHub",
  google: "Google",
};

function pendingKey(token: string): string {
  return `pending_signup:${token}`;
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A username to prefill from a provider handle or an email's local part. The
 * same coercion the GitHub callback applied when it still invented names; here
 * it is only a suggestion, so an unusable result is simply no suggestion.
 */
export function suggestUsername(candidate: string): string | null {
  const sanitized = sanitizeUsername(candidate).replace(/^[0-9]+/, "");
  return validateUsername(sanitized).success ? sanitized : null;
}

/**
 * Park a verified identity and send the browser to the username form. The
 * token lives only in KV and in an httpOnly cookie scoped to `/auth`, so the
 * form itself carries no secret and a cross-site POST cannot name a record.
 */
export async function beginPendingSignup(
  c: Context<{ Bindings: Env }>,
  record: Omit<PendingSignup, "createdAt">,
): Promise<Response> {
  const token = randomToken();
  const stored: PendingSignup = { ...record, createdAt: Date.now() };
  await c.env.STATE.put(pendingKey(token), JSON.stringify(stored), {
    expirationTtl: PENDING_SIGNUP_TTL_SECONDS,
  });
  setCookie(c, PENDING_SIGNUP_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    maxAge: PENDING_SIGNUP_TTL_SECONDS,
    path: "/auth",
  });
  return c.redirect(COMPLETE_SIGNUP_PATH);
}

/** Who the invite check looks at for a parked sign-up: all of it from the provider. */
function signupIdentity(record: PendingSignup): SignupIdentity {
  return {
    email: record.email,
    githubLogin: record.github?.login,
    githubId: record.github?.id,
    otherVerifiedEmails: record.otherVerifiedEmails,
  };
}

/**
 * The address the new account gets: the invited one when the invite matched
 * another verified GitHub email (SI-276), otherwise the provider's main one.
 */
function accountEmail(record: PendingSignup, admission: SignupAdmission): string {
  return admission.allowed && admission.email !== undefined ? admission.email : record.email;
}

function isProvider(value: unknown): value is OAuthProvider {
  return value === "github" || value === "google";
}

/** The parked record named by the browser's cookie, or null when there is none. */
async function loadPendingSignup(
  c: Context<{ Bindings: Env }>,
): Promise<{ token: string; record: PendingSignup } | null> {
  const token = getCookie(c, PENDING_SIGNUP_COOKIE);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const raw = await c.env.STATE.get(pendingKey(token));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingSignup>;
    if (!isProvider(parsed.provider) || typeof parsed.email !== "string") return null;
    const { otherVerifiedEmails, ...rest } = parsed as PendingSignup;
    const record: PendingSignup = rest;
    // Written only by the GitHub callback, but read defensively all the same:
    // strings only, and no more than the callback would have kept.
    if (Array.isArray(otherVerifiedEmails) && record.provider === "github") {
      record.otherVerifiedEmails = otherVerifiedEmails
        .filter((email): email is string => typeof email === "string")
        .slice(0, MAX_VERIFIED_EMAILS - 1);
    }
    return { token, record };
  } catch {
    return null;
  }
}

async function clearPendingSignup(c: Context<{ Bindings: Env }>, token: string): Promise<void> {
  await c.env.STATE.delete(pendingKey(token));
  deleteCookie(c, PENDING_SIGNUP_COOKIE, { path: "/auth" });
}

/** Back to the form with a message, keeping what the user typed. */
function formError(c: Context<{ Bindings: Env }>, code: string, username: string): Response {
  const params = new URLSearchParams({ error: code });
  if (username) params.set("username", username);
  return c.redirect(`${COMPLETE_SIGNUP_PATH}?${params.toString()}`);
}

/**
 * Nothing to complete: the cookie or the record is gone. A browser that is
 * already signed in most likely just finished this form (a double-click with
 * JavaScript off, or a back-button re-POST spent the record moments ago), so
 * it goes home rather than being told its signup expired.
 */
async function nothingPending(c: Context<{ Bindings: Env }>, logger: Logger): Promise<Response> {
  deleteCookie(c, PENDING_SIGNUP_COOKIE, { path: "/auth" });
  if (await hasLiveSession(c, logger)) return c.redirect("/");
  return c.redirect("/auth/signup?error=signup_expired");
}

/** Whether the request carries a session cookie that still resolves and has not expired. */
async function hasLiveSession(c: Context<{ Bindings: Env }>, logger: Logger): Promise<boolean> {
  const sessionId = getCookie(c, "stratum_session");
  if (!sessionId) return false;
  const session = await getSession(c.env.DB, sessionId, logger);
  return session.success && new Date(session.data.expiresAt) > new Date();
}

/**
 * Mint the session and send the user on. Mirrors the cookie the magic-link
 * flow sets, including the shorter lifetime when "keep me signed in" is off.
 */
async function issueSessionAndRedirect(
  c: Context<{ Bindings: Env }>,
  userId: string,
  record: PendingSignup,
  rememberMe: boolean,
  logger: Logger,
  // Both callers land here, but they mean different things to the funnel: one
  // arrives with an account that already existed, the other just created one.
  // Inferring it from the record is not possible — by this point they look
  // identical — so the caller states it.
  kind: AuthKind,
): Promise<Response> {
  const sessionLogger = logger.child({ userId });
  // Consumed unconditionally so a stale destination never survives into the
  // next sign-in; a `next` from the OAuth start URL still wins when given.
  const remembered = consumePostLoginRedirect(c, "/");
  // A brand-new account has no passkey, so this mints the session directly; an
  // existing account linked here with a passkey goes through /auth/2fa (#256).
  const signedIn = await completeBrowserSignIn(c, sessionLogger, {
    userId,
    method: `${record.provider}-oauth`,
    rememberMe,
    redirectTo: record.next ?? remembered,
    assertedEmail: record.email,
    analytics: { kind, provider: record.provider },
  });
  if (!signedIn.success) {
    sessionLogger.error("Failed to create session after OAuth signup", signedIn.error);
    return c.json({ error: "Failed to create session" }, 500);
  }
  sessionLogger.info("OAuth signup complete", { provider: record.provider });
  return signedIn.data;
}

const app = new Hono<{ Bindings: Env }>();

// GET /auth/signup/complete — the username form for a parked OAuth identity
app.get("/", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });
  const pending = await loadPendingSignup(c);
  if (!pending) return nothingPending(c, logger);
  const { record } = pending;

  const errorCode = c.req.query("error");
  const error =
    errorCode !== undefined
      ? (ERROR_MESSAGES[errorCode] ?? "Signup failed. Please try again.")
      : undefined;
  // What they typed last time beats the suggestion, so a rejected name is not
  // silently replaced by one they already decided against.
  const typed = c.req.query("username");
  const username = typed !== undefined ? typed : (record.suggestedUsername ?? "");
  const betaGate = await betaGateEnabled(c.env);
  const inviteOnly = await inviteOnlySignup(c.env);
  const providerLabel = PROVIDER_LABEL[record.provider];

  // Invite-only with no code to offer instead (SI-172): an identity that isn't
  // invited is told so here, not after choosing a name. The POST checks again.
  // Also checked when GitHub reported other verified emails, so the page names
  // the address the account will actually get (SI-276).
  let shownEmail = record.email;
  if (inviteOnly || (record.otherVerifiedEmails?.length ?? 0) > 0) {
    const admission = await checkSignupAdmission(c.env, signupIdentity(record), undefined, logger);
    shownEmail = accountEmail(record, admission);
    if (!admission.allowed && inviteOnly && !betaGate) {
      return c.html(
        <AuthShell title="Invite-only for now">
          <h1 class="auth-shell-title">Invite-only for now</h1>
          {/* A failed check decided nothing, so it names no identity as refused. */}
          {admission.reason === "invite_check_failed" ? (
            <p class="auth-shell-alert" role="alert">
              {INVITE_ONLY_MESSAGES.invite_check_failed}
            </p>
          ) : (
            <>
              <p class="auth-shell-lead">
                <CheckedIdentityLine
                  identity={{
                    email: record.email,
                    provider: providerLabel,
                    ...(record.github ? { githubLogin: record.github.login } : {}),
                  }}
                />
                {/* An invite mailed to an address GitHub doesn't list as verified (SI-276). */}
                {record.github ? ` ${INVITED_ADDRESS_HINT}` : null}
              </p>
              <SignupClosedNotice env={c.env} />
            </>
          )}
          <p class="auth-shell-alt">
            Already have an account? <a href="/auth/login">Sign in</a>
          </p>
        </AuthShell>,
      );
    }
  }

  return c.html(
    <AuthShell
      title="Choose your username"
      script={
        <script
          nonce={c.get("cspNonce") ?? ""}
          dangerouslySetInnerHTML={{ __html: COMPLETE_SIGNUP_SCRIPT }}
        />
      }
    >
      <h1 class="auth-shell-title">Choose your username</h1>
      <p class="auth-shell-lead">
        Signing up with {providerLabel}
        {record.github ? ` as @${record.github.login}` : ""} using <strong>{shownEmail}</strong>.
        One more thing: pick the name your projects will live under.
      </p>

      {error && (
        <p class="auth-shell-alert" role="alert">
          {error}
        </p>
      )}

      <form class="auth-shell-form" action={COMPLETE_SIGNUP_PATH} method="post" id="signupForm">
        <UsernameField value={username} autofocus hint={usernameHint(username)} />

        {betaGate ? <InviteCodeField required={!inviteOnly} /> : null}

        <div class="auth-shell-check">
          <input type="checkbox" id="rememberMe" name="rememberMe" value="true" checked />
          <label for="rememberMe">Keep me signed in for 30 days</label>
        </div>

        {telemetryConsentAtSignup(c.env) ? <TelemetryConsentField /> : null}

        <button type="submit" class="btn btn-primary auth-shell-submit" id="submitBtn">
          Create account
        </button>
      </form>

      {legalPagesEnabled(c.env) && <LegalAgreement />}

      <p class="auth-shell-alt">
        Not you? <a href="/auth/login">Sign in with a different account</a>
      </p>
    </AuthShell>,
  );
});

/** The help under the username field, naming where their projects will live. */
function usernameHint(username: string): string {
  return `Your projects will be at @${username || "username"}/…. Use 3-39 lowercase letters, numbers, and hyphens. It's fixed while you own projects.`;
}

// POST /auth/signup/complete — create the account under the chosen username
app.post("/", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  // No session exists yet, so csrfMiddleware (session-cookie auth only) does
  // not cover this POST. The pending cookie is the credential being spent, and
  // a cross-site form must not be able to spend it.
  const csrf = enforceSameOrigin(c, logger);
  if (csrf) return csrf;

  const pending = await loadPendingSignup(c);
  if (!pending) return nothingPending(c, logger);
  const { token, record } = pending;

  const body = await c.req.parseBody();
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const rememberMe = body.rememberMe === "true";
  const inviteCode =
    typeof body.inviteCode === "string" ? body.inviteCode.trim().toUpperCase() : "";

  const validation = validateUsername(username, logger);
  if (!validation.success) {
    logger.warn("Invalid username at OAuth signup", { provider: record.provider });
    return formError(c, "invalid_username", username);
  }

  // An org requiring SSO for the provider's address (SI-411): neither a new
  // account nor a GitHub link onto an existing one, any way but SSO. The
  // callback checked this before parking the sign-up; the org may have turned
  // it on since.
  const ssoRefusal = await ssoRefusalForAssertedEmail(c, logger, {
    emails: [record.email],
    method: `${record.provider}-oauth`,
  });
  if (ssoRefusal !== undefined) {
    await clearPendingSignup(c, token);
    return c.redirect(ssoRefusal);
  }

  // The account may have come into being while the form was open — a magic
  // link finished in another tab, say. The identity is verified either way, so
  // this is a sign-in, not a second account; the parked record is spent.
  const existing = await getUserByEmail(c.env.DB, record.email, logger);
  if (existing.success) {
    // That account may be frozen — SCIM can provision a user already
    // deactivated (#253). Refuse before linking GitHub or minting a session,
    // exactly as the OAuth callbacks do for an account they find directly.
    if (existing.data.disabledAt || existing.data.deletingAt) {
      logger.warn("Blocked OAuth signup completion — account disabled", {
        userId: existing.data.id,
        provider: record.provider,
      });
      await clearPendingSignup(c, token);
      return c.redirect("/auth/login?error=account_disabled");
    }
    logger.info("Email registered while username was being chosen; signing in", {
      userId: existing.data.id,
      provider: record.provider,
    });
    if (record.github) {
      const linked = await linkGitHub(
        c.env.DB,
        existing.data.id,
        record.github.id,
        record.github.login,
        logger,
        revokeDroppedConnections(c.env, logger, getWaitUntil(c)),
      );
      if (!linked.success) logger.error("Failed to link GitHub account", linked.error);
    }
    await clearPendingSignup(c, token);
    return issueSessionAndRedirect(c, existing.data.id, record, rememberMe, logger, "signin");
  }

  // Invite-only sign-up or the closed beta (SI-172): enforced here rather than
  // in the callback, which is what lets an OAuth signup present a code at all.
  // The email is the provider's verified one, and the GitHub login comes from
  // GitHub itself.
  const admission = await checkSignupAdmission(c.env, signupIdentity(record), inviteCode, logger);
  if (!admission.allowed) {
    logger.warn("OAuth sign-up refused by the invite check", {
      provider: record.provider,
      reason: admission.reason,
    });
    return formError(c, admission.reason, username);
  }

  // Admitted by an invite to another of the GitHub account's verified emails
  // (SI-276): the account is created with that address. If an account already
  // has it, this is not a sign-in to that account (the check above, by the
  // main email, is the only path that links one) and not a second account
  // with the same address: refused as the email sign-up refuses a taken
  // address, before the invite is claimed.
  const email = accountEmail(record, admission);
  if (email !== record.email) {
    const owner = await getUserByEmail(c.env.DB, email, logger);
    if (owner.success) {
      logger.warn("Invited address already has an account; OAuth sign-up refused", {
        provider: record.provider,
      });
      return formError(c, "email_exists", username);
    }
    // The invited address is the new account's own, so it is held to SI-411 too.
    const invitedRefusal = await ssoRefusalForAssertedEmail(c, logger, {
      emails: [email],
      method: `${record.provider}-oauth`,
    });
    if (invitedRefusal !== undefined) {
      await clearPendingSignup(c, token);
      return c.redirect(invitedRefusal);
    }
  }

  const taken = await getUserByUsername(c.env.DB, username, logger);
  if (taken.success) return formError(c, "username_taken", username);
  // Shared `@name` space: an org slug or a namespace with projects is taken too.
  const namespaceTaken = await usernameNamespaceTaken(c.env, username, logger);
  if (!namespaceTaken.success) {
    logger.error("Failed to check username namespace", namespaceTaken.error, { username });
    return formError(c, "signup_failed", username);
  }
  if (namespaceTaken.data) return formError(c, "username_taken", username);

  // An invite admits one account: take it now, and give it back if the
  // account can't be created after all (SI-172).
  const claim = await claimSignupAdmission(c.env, admission, logger);
  if (!claim.claimed) return formError(c, claim.reason, username);

  // The "Choose your username" page names the Terms while the legal pages are
  // on, so the account records the version it showed (SI-262).
  const termsVersion = termsVersionAtSignup(c.env);
  const created = await createUser(c.env.DB, email, logger, username, {
    telemetryOptOut: newAccountTelemetryOptOut(
      c.env,
      telemetryConsentGiven(body[TELEMETRY_CONSENT_FIELD]),
    ),
    ...(termsVersion !== undefined ? { termsVersion } : {}),
  });
  if (!created.success) await releaseSignupAdmission(c.env, admission);
  if (!created.success && created.error.statusCode === 409) {
    return formError(c, "username_taken", username);
  }
  if (!created.success) {
    logger.error("Failed to create user from OAuth signup", created.error, {
      provider: record.provider,
    });
    return formError(c, "signup_failed", username);
  }
  const userId = created.data.user.id;
  logger.info("New user created via OAuth signup", {
    userId,
    username,
    provider: record.provider,
  });

  if (record.github) {
    // The account exists now, so a link failure is logged rather than fatal:
    // `signInGitHubUser` will link by verified email on the next sign-in.
    const linked = await linkGitHub(
      c.env.DB,
      userId,
      record.github.id,
      record.github.login,
      logger,
      revokeDroppedConnections(c.env, logger, getWaitUntil(c)),
    );
    if (!linked.success) logger.error("Failed to link GitHub account", linked.error, { userId });
  }

  if (admission.inviteId !== undefined || admission.usedCode) {
    // Best-effort and already error-swallowing, so the redirect need not wait
    // on the referral service and the mail provider; inline only where there
    // is no ExecutionContext to hand it to (tests, non-Workers runtimes).
    const delivery = recordSignupAdmission(
      c.env,
      admission,
      {
        userId,
        email,
        inviteCode,
        source: `${record.provider}_oauth`,
        githubId: record.github?.id,
      },
      logger,
    );
    const waitUntil = getWaitUntil(c);
    if (waitUntil) waitUntil(delivery);
    else await delivery;
  }

  await clearPendingSignup(c, token);
  return issueSessionAndRedirect(c, userId, record, rememberMe, logger, "signup");
});

/**
 * Progressive enhancement only: live format and availability feedback against
 * `/api/users/check-username`, the same endpoint the signup page uses. The
 * server re-validates everything, so the form submits fine with this disabled.
 */
const COMPLETE_SIGNUP_SCRIPT = `
(function() {
	var form = document.getElementById('signupForm');
	var input = document.getElementById('username');
	var hint = document.getElementById('usernameHint');
	var status = document.getElementById('usernameStatus');
	var submitBtn = document.getElementById('submitBtn');
	var USERNAME_REGEX = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
	var debounceTimer = null;
	var activeRequestId = 0;
	var taken = false;

	function formatError(username) {
		if (!username || username.length < 3) return 'At least 3 characters required';
		if (username.length > 39) return 'Maximum 39 characters allowed';
		if (username.charAt(0) === '-') return 'Cannot start with a hyphen';
		if (username.charAt(username.length - 1) === '-') return 'Cannot end with a hyphen';
		if (username.indexOf('--') !== -1) return 'No consecutive hyphens allowed';
		if (!USERNAME_REGEX.test(username)) return 'Only lowercase letters, numbers, and hyphens allowed';
		return '';
	}

	// Classes live in src/ui/css/auth.ts (.auth-shell-username-status, .is-*).
	function setStatus(kind, message) {
		status.className = 'auth-shell-username-status' + (kind ? ' is-' + kind : '');
		status.textContent = '';
		if (kind === 'checking') {
			var spinner = document.createElement('span');
			spinner.className = 'spinner-small';
			spinner.setAttribute('aria-hidden', 'true');
			status.appendChild(spinner);
			status.appendChild(document.createTextNode(' Checking availability\u2026'));
		} else if (kind) {
			var icon = document.createElement('span');
			icon.setAttribute('aria-hidden', 'true');
			icon.textContent = kind === 'available' ? '\\u2713' : '\\u2717';
			status.appendChild(icon);
			status.appendChild(document.createTextNode(' ' + message));
		}
		var state = kind === 'available' ? 'success' : kind === 'checking' || !kind ? '' : 'error';
		input.classList.toggle('is-error', state === 'error');
		input.classList.toggle('is-success', state === 'success');
		input.setAttribute('aria-invalid', state === 'error' ? 'true' : 'false');
		hint.classList.toggle('is-error', state === 'error');
		hint.classList.toggle('is-success', state === 'success');
	}

	function updateHint(username) {
		hint.textContent = 'Your projects will be at @' + (username || 'username') + '/\\u2026. Use 3-39 lowercase letters, numbers, and hyphens. It\\'s fixed while you own projects.';
	}

	function check(username) {
		taken = false;
		setStatus('checking', '');
		if (debounceTimer) clearTimeout(debounceTimer);
		debounceTimer = setTimeout(function () {
			var requestId = ++activeRequestId;
			fetch('/api/users/check-username?username=' + encodeURIComponent(username))
				.then(function (r) { return r.json(); })
				.then(function (data) {
					if (requestId !== activeRequestId || input.value.trim().toLowerCase() !== username) return;
					if (data.available) {
						setStatus('available', 'Username is available');
					} else {
						taken = true;
						setStatus('taken', data.message || 'Username is already taken');
					}
				})
				.catch(function () {
					// The server validates on submit, so a failed lookup is not a block.
					if (requestId !== activeRequestId) return;
					setStatus('', '');
				});
		}, 300);
	}

	function onInput() {
		var username = input.value.trim().toLowerCase();
		updateHint(username);
		if (!username) { setStatus('', ''); return; }
		var error = formatError(username);
		if (error) { setStatus('error', error); return; }
		check(username);
	}

	input.addEventListener('input', onInput);
	// A prefilled suggestion may already be taken: say so before they submit.
	if (input.value) onInput();

	form.addEventListener('submit', function (e) {
		var username = input.value.trim().toLowerCase();
		var error = formatError(username);
		if (error) {
			e.preventDefault();
			setStatus('error', error);
			input.focus();
			return;
		}
		if (taken) {
			e.preventDefault();
			setStatus('taken', 'Username is already taken');
			input.focus();
			return;
		}
		input.value = username;
		submitBtn.disabled = true;
		submitBtn.textContent = 'Creating account...';
	});
})();
`;

export { app as oauthSignupRouter };
