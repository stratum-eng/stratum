import { type Context, Hono } from "hono";
import { telemetryConsentAtSignup } from "../analytics/consent";
import { betaGateEnabled } from "../beta/gate";
import { inviteOnlySignup } from "../beta/signup-access";
import type { Env } from "../types";
import { AuthShell } from "../ui/components/auth-shell";
import { LegalAgreement } from "../ui/components/legal-agreement";
import { TelemetryConsentField } from "../ui/components/telemetry-consent";
import { legalPagesEnabled } from "../ui/legal";
import { inviteFromAuthorizeTarget, pendingOAuthAuthorize } from "../utils/post-login-redirect";

const app = new Hono<{ Bindings: Env }>();

/** Refusals while sign-up is invite-only (SI-172), shared with the OAuth username step. */
export const INVITE_ONLY_MESSAGES: Record<string, string> = {
  not_invited: "This address hasn't been invited. Sign-up is invite-only for now.",
  invite_check_failed: "We couldn't check invites just now. Please try again in a minute.",
};

/**
 * The identity the invite check looked at, for a refused sign-up (SI-253).
 * `provider` is set when the email came from GitHub or Google rather than
 * being typed, and `githubLogin` for a GitHub sign-up.
 */
export interface CheckedIdentity {
  email: string;
  provider?: "GitHub" | "Google";
  githubLogin?: string;
}

/**
 * Says which email and GitHub account the invite check looked at, so a person
 * refused because GitHub or Google reported another address can see why
 * (SI-253). Only ever rendered into the response to the person's own sign-up,
 * never put in a URL: it names the identity they just used and nothing about
 * any other.
 */
export function CheckedIdentityLine({ identity }: { identity: CheckedIdentity }) {
  if (identity.githubLogin !== undefined) {
    return (
      <>
        We checked <strong>{identity.email}</strong> (from {identity.provider ?? "GitHub"}) and the
        GitHub account <strong>@{identity.githubLogin}</strong>. Neither is on the invite list.
      </>
    );
  }
  return (
    <>
      We checked <strong>{identity.email}</strong>
      {identity.provider !== undefined ? ` (from ${identity.provider})` : ""}. It isn't on the
      invite list.
    </>
  );
}

/** Where an invite-only instance sends people without an invite, if it names a page. */
function waitlistUrl(env: Env): string | undefined {
  const url = env.SIGNUP_WAITLIST_URL;
  return url?.startsWith("https://") ? url : undefined;
}

/**
 * The note on a sign-up page while sign-up is invite-only (SI-172). Invited
 * people still use the form below it; everyone else is pointed at the
 * waitlist, or at whoever runs the instance.
 */
export function SignupClosedNotice({ env }: { env: Env }) {
  const waitlist = waitlistUrl(env);
  return (
    <p class="auth-shell-lead">
      Sign-up is invite-only for now. If you've been invited, sign up with the address or GitHub
      account the invite names.{" "}
      {waitlist ? (
        <>
          Otherwise, <a href={waitlist}>join the waitlist</a> and we'll let you know when there's
          room.
        </>
      ) : (
        "Otherwise, ask whoever runs this Stratum for an invite."
      )}
    </p>
  );
}

const ERROR_MESSAGES: Record<string, string> = {
  invalid_email: "Please enter a valid email address.",
  invalid_username:
    "Username must be 3-39 characters, lowercase letters, numbers, and hyphens only.",
  username_taken: "This username is already taken. Please choose another.",
  email_exists: "An account with this email already exists. Please sign in instead.",
  auth_config_missing: "Email authentication is not configured. Please contact the administrator.",
  auth_config_incomplete:
    "Email authentication is not fully configured. Please contact the administrator.",
  send_failed: "Failed to send email. Please try again later.",
  signup_failed: "Failed to create account. Please try again.",
  signup_expired:
    "Your GitHub or Google sign-in expired before a username was chosen. Please start again.",
  rate_limited: "Too many requests. Please try again later.",
  invite_required: "Stratum is in closed beta — an invite code is required to sign up.",
  invalid_invite: "That invite code isn't valid or has already been used.",
  ...INVITE_ONLY_MESSAGES,
};

const SUCCESS_MESSAGES: Record<string, string> = {
  email_sent: "We sent a magic link to finish creating your account. It expires in 15 minutes.",
};

const GITHUB_ICON_PATH =
  "M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z";
const GOOGLE_ICON_PATH =
  "M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z";

/**
 * The username field shared by the email signup form and the "choose your
 * username" step of an OAuth signup (`src/routes/oauth-signup.tsx`). The ids
 * are what each page's script looks up: `usernameHint` (help text that turns
 * red or green), `usernameStatus` (the availability line).
 */
export function UsernameField({
  value,
  hint,
  autofocus,
}: {
  value?: string;
  hint: string;
  autofocus?: boolean;
}) {
  return (
    <div class="auth-shell-field">
      <label for="username">Username</label>
      <input
        type="text"
        id="username"
        name="username"
        placeholder="johndoe"
        value={value}
        required
        autocomplete="username"
        autofocus={autofocus}
        minLength={3}
        maxLength={39}
        pattern="^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){2,38}$"
        title="3-39 characters, lowercase letters, numbers, and hyphens only. Cannot start or end with a hyphen."
        aria-describedby="usernameHint usernameStatus"
      />
      <p class="auth-shell-help" id="usernameHint">
        {hint}
      </p>
      <p class="auth-shell-username-status" id="usernameStatus" aria-live="polite" />
    </div>
  );
}

/**
 * The invite code field, shown only while the closed-beta gate is on. Optional
 * when sign-up is also invite-only, where an invited address needs no code.
 */
export function InviteCodeField({
  value,
  required = true,
}: {
  value?: string;
  required?: boolean;
}) {
  return (
    <div class="auth-shell-field">
      <label for="inviteCode">Invite code</label>
      <input
        type="text"
        id="inviteCode"
        name="inviteCode"
        placeholder="ABCDE12345"
        value={value}
        required={required}
        autocomplete="off"
        spellcheck={false}
        aria-describedby="inviteCodeHelp"
      />
      <p class="auth-shell-help" id="inviteCodeHelp">
        {required
          ? "Required during the beta. A referral link fills it in for you."
          : "Not needed if your address or GitHub account was invited."}
      </p>
    </div>
  );
}

// GET /auth/signup - Show signup form
app.get("/", (c) =>
  renderSignupPage(c, {
    errorCode: c.req.query("error"),
    successCode: c.req.query("success"),
    prefillEmail: c.req.query("email") ?? "",
  }),
);

/**
 * The sign-up page. The GET renders it from the query's codes; the email form's
 * POST renders it directly when the invite check refuses the address (SI-253),
 * so the address it names never travels in a URL.
 */
export async function renderSignupPage(
  c: Context<{ Bindings: Env }>,
  page: {
    errorCode?: string | undefined;
    successCode?: string | undefined;
    prefillEmail?: string;
    /** The username a refused submission had, to refill the form. */
    prefillUsername?: string;
    /** The address the invite check refused, said back to the person who typed it. */
    refused?: CheckedIdentity;
  },
  status: 200 | 403 = 200,
): Promise<Response> {
  const { errorCode, successCode, refused } = page;
  const prefillEmail = page.prefillEmail ?? "";
  const betaGate = await betaGateEnabled(c.env);
  const inviteOnly = await inviteOnlySignup(c.env);
  const askTelemetryConsent = telemetryConsentAtSignup(c.env);
  // Signing up to connect an editor (#410): the consent screen is where this
  // ends, and an invite the MCP client put on its authorization URL pre-fills.
  const pendingAuthorize = pendingOAuthAuthorize(c);
  const prefillInvite =
    c.req.query("ref") ??
    c.req.query("invite") ??
    (pendingAuthorize ? inviteFromAuthorizeTarget(pendingAuthorize) : "");
  const error =
    errorCode !== undefined
      ? (ERROR_MESSAGES[errorCode] ?? "Signup failed. Please try again.")
      : undefined;
  const success =
    successCode !== undefined
      ? (SUCCESS_MESSAGES[successCode] ?? "We sent you a magic link.")
      : undefined;
  // Every /auth/sso route answers 501 until the server-wide SSO secret is set
  // (see routes/sso.tsx), so the button would lead nowhere without it.
  const ssoAvailable = Boolean(c.env.SSO_ENCRYPTION_SECRET);

  return c.html(
    <AuthShell
      title="Create account"
      script={
        success ? undefined : (
          <script
            nonce={c.get("cspNonce") ?? ""}
            dangerouslySetInnerHTML={{
              __html: SIGNUP_SCRIPT,
            }}
          />
        )
      }
    >
      {success ? (
        <>
          <p class="auth-shell-status">Link sent</p>
          <h1 class="auth-shell-title">Check your email</h1>
          <p class="auth-shell-lead">{success}</p>
          {pendingAuthorize && (
            <p class="auth-shell-lead">
              Open the link in this browser to go straight back to approving your editor. If you
              open it somewhere else, your account is still created; just connect your editor again
              afterwards.
            </p>
          )}
          <div class="auth-shell-actions">
            <a href="/" class="btn btn-secondary auth-shell-submit">
              Back to home
            </a>
          </div>
        </>
      ) : (
        <>
          <h1 class="auth-shell-title">Create your account</h1>
          <p class="auth-shell-lead">
            {pendingAuthorize
              ? "Create an account to connect your editor. After you confirm your email, you'll come back to approve its access."
              : "The agent-first code forge: agents open changes, evaluations gate them, and you approve what merges."}
          </p>

          {inviteOnly ? <SignupClosedNotice env={c.env} /> : null}

          {refused !== undefined ? (
            <p class="auth-shell-alert" role="alert">
              <CheckedIdentityLine identity={refused} />
            </p>
          ) : (
            error && (
              <p class="auth-shell-alert" role="alert">
                {error}
              </p>
            )
          )}

          <form
            class="auth-shell-form"
            action="/auth/email/send-signup"
            method="post"
            id="signupForm"
          >
            <div class="auth-shell-field">
              <label for="email">Email address</label>
              <input
                type="email"
                id="email"
                name="email"
                placeholder="you@example.com"
                value={prefillEmail}
                required
                autocomplete="email"
              />
            </div>

            <UsernameField
              {...(page.prefillUsername !== undefined ? { value: page.prefillUsername } : {})}
              hint="Your namespace: 3-39 lowercase letters, numbers, and hyphens. It's fixed while you own projects."
            />

            {betaGate ? <InviteCodeField value={prefillInvite} required={!inviteOnly} /> : null}

            <div class="auth-shell-check">
              <input type="checkbox" id="rememberMe" name="rememberMe" value="true" checked />
              <label for="rememberMe">Keep me signed in for 30 days</label>
            </div>

            {askTelemetryConsent ? <TelemetryConsentField /> : null}

            <div class="auth-shell-form-end">
              <p class="auth-shell-submit-status" id="submitStatus" aria-live="polite" />
              <button type="submit" class="btn btn-primary auth-shell-submit" id="submitBtn">
                Create account
              </button>
            </div>
          </form>

          {legalPagesEnabled(c.env) && <LegalAgreement />}

          <p class="auth-shell-divider">or</p>

          <div class="auth-shell-providers">
            <a href="/auth/github" class="btn btn-secondary auth-shell-submit">
              <svg
                class="auth-shell-icon"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
                focusable="false"
              >
                <path d={GITHUB_ICON_PATH} />
              </svg>
              Continue with GitHub
            </a>

            <a href="/auth/google" class="btn btn-secondary auth-shell-submit">
              <svg
                class="auth-shell-icon"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
                focusable="false"
              >
                <path d={GOOGLE_ICON_PATH} />
              </svg>
              Continue with Google
            </a>

            {ssoAvailable && (
              <a href="/auth/sso" class="btn btn-secondary auth-shell-submit">
                Single sign-on (SSO)
              </a>
            )}
          </div>

          <p class="auth-shell-alt">
            Already have an account? <a href="/auth/login">Sign in</a>
          </p>
        </>
      )}
    </AuthShell>,
    status,
  );
}

// Client-side JavaScript for username validation
const SIGNUP_SCRIPT = `
(function() {
	const form = document.getElementById('signupForm');
	const usernameInput = document.getElementById('username');
	const emailInput = document.getElementById('email');
	const submitBtn = document.getElementById('submitBtn');
	const submitStatus = document.getElementById('submitStatus');
	const usernameHint = document.getElementById('usernameHint');
	const usernameStatus = document.getElementById('usernameStatus');

	let debounceTimer = null;
	let lastCheckedUsername = null;
	let isUsernameAvailable = false;
	let usernameTaken = false;
	let touched = false;
	let activeRequestId = 0;

	// Username validation regex: 3-39 chars, lowercase alphanumeric + hyphens, no start/end hyphen, no consecutive hyphens
	const USERNAME_REGEX = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

	function validateUsernameFormat(username) {
		if (!username || username.length < 3) {
			return { valid: false, message: 'At least 3 characters required' };
		}
		if (username.length > 39) {
			return { valid: false, message: 'Maximum 39 characters allowed' };
		}
		if (username.startsWith('-')) {
			return { valid: false, message: 'Cannot start with a hyphen' };
		}
		if (username.endsWith('-')) {
			return { valid: false, message: 'Cannot end with a hyphen' };
		}
		if (username.includes('--')) {
			return { valid: false, message: 'No consecutive hyphens allowed' };
		}
		if (!USERNAME_REGEX.test(username)) {
			return { valid: false, message: 'Only lowercase letters, numbers, and hyphens allowed' };
		}
		return { valid: true, message: '' };
	}

	// Classes live in src/ui/css/auth.ts (.auth-shell-username-status, .is-*).
	function updateUsernameStatus(status, message) {
		usernameStatus.className = 'auth-shell-username-status' + (status ? ' is-' + status : '');
		usernameStatus.textContent = '';
		if (status === 'checking') {
			var spinner = document.createElement('span');
			spinner.className = 'spinner-small';
			spinner.setAttribute('aria-hidden', 'true');
			usernameStatus.appendChild(spinner);
			usernameStatus.appendChild(document.createTextNode(' Checking availability…'));
		} else if (status) {
			var icon = document.createElement('span');
			icon.setAttribute('aria-hidden', 'true');
			icon.textContent = status === 'available' ? '\u2713' : '\u2717';
			usernameStatus.appendChild(icon);
			usernameStatus.appendChild(document.createTextNode(' ' + message));
		}
	}

	function setUsernameInputState(state) {
		usernameInput.classList.toggle('is-error', state === 'error');
		usernameInput.classList.toggle('is-success', state === 'success');
		usernameInput.setAttribute('aria-invalid', state === 'error' ? 'true' : 'false');
		usernameHint.classList.toggle('is-error', state === 'error');
		usernameHint.classList.toggle('is-success', state === 'success');
	}

	function checkUsernameAvailability(username) {
		if (username === lastCheckedUsername) return;
		lastCheckedUsername = username;
		// A new check starts from a clean slate — a stale "taken" verdict for a
		// previous username must not block submitting this one.
		usernameTaken = false;

		updateUsernameStatus('checking');
		setUsernameInputState('');

		// Debounce the API call
		if (debounceTimer) {
			clearTimeout(debounceTimer);
		}

		debounceTimer = setTimeout(async () => {
			const requestId = ++activeRequestId;
			try {
				// Check username availability via API
				const response = await fetch('/api/users/check-username?username=' + encodeURIComponent(username));
				const data = await response.json();

				// Ignore stale responses
				if (requestId !== activeRequestId || usernameInput.value.trim().toLowerCase() !== username) return;

				if (data.available) {
					isUsernameAvailable = true;
					usernameTaken = false;
					updateUsernameStatus('available', 'Username is available');
					setUsernameInputState('success');
				} else {
					isUsernameAvailable = false;
					usernameTaken = true;
					updateUsernameStatus('taken', data.message || 'Username is already taken');
					setUsernameInputState('error');
				}
			} catch (error) {
				// Ignore stale responses
				if (requestId !== activeRequestId) return;
				// If API fails, allow submission anyway (server will validate)
				isUsernameAvailable = true;
				usernameTaken = false;
				updateUsernameStatus('', '');
				setUsernameInputState('');
			}
			updateSubmitButton();
		}, 300);
	}

	// Guidance is advisory and only appears once the user has started typing;
	// the button stays enabled and the submit handler does the real gating.
	function updateSubmitButton() {
		if (!touched) return;
		const email = emailInput.value.trim();
		const username = usernameInput.value.trim().toLowerCase();
		const formatValidation = validateUsernameFormat(username);
		const isEmailValid = email.length > 0 && email.includes('@');

		if (email && !isEmailValid) {
			submitStatus.textContent = 'Please enter a valid email address';
		} else if (username && !formatValidation.valid) {
			submitStatus.textContent = formatValidation.message;
		} else if (username && usernameTaken) {
			submitStatus.textContent = 'Username is not available';
		} else {
			submitStatus.textContent = '';
		}
	}

	// Real-time username validation
	usernameInput.addEventListener('input', function() {
		touched = true;
		const username = this.value.trim().toLowerCase();
		const validation = validateUsernameFormat(username);
		
		if (username.length === 0) {
			updateUsernameStatus('', '');
			setUsernameInputState('');
			isUsernameAvailable = false;
		} else if (!validation.valid) {
			updateUsernameStatus('error', validation.message);
			setUsernameInputState('error');
			isUsernameAvailable = false;
		} else {
			// Format is valid, check availability
			checkUsernameAvailability(username);
		}
		
		updateSubmitButton();
	});

	// Email validation
	emailInput.addEventListener('input', function() {
		touched = true;
		updateSubmitButton();
	});

	// Form submission
	form.addEventListener('submit', function(e) {
		const username = usernameInput.value.trim().toLowerCase();
		const validation = validateUsernameFormat(username);
		
		if (!validation.valid) {
			e.preventDefault();
			updateUsernameStatus('error', validation.message);
			setUsernameInputState('error');
			usernameInput.focus();
			return;
		}
		
		if (usernameTaken) {
			e.preventDefault();
			updateUsernameStatus('taken', 'Username is already taken');
			setUsernameInputState('error');
			usernameInput.focus();
			return;
		}

		// Normalize username before submission
		usernameInput.value = username;
		
		// Disable button to prevent double submission
		submitBtn.disabled = true;
		submitBtn.textContent = 'Creating account…';
	});

})();
`;

export { app as signupRouter };
