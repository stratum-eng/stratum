import { Hono } from "hono";
import { telemetryConsentAtSignup } from "../analytics/consent";
import { betaGateEnabled } from "../beta/gate";
import type { Env } from "../types";
import { SourceFooter } from "../ui/components/source-footer";
import { TelemetryConsentField } from "../ui/components/telemetry-consent";
import { StylesheetLinks } from "../ui/stylesheet";
import { inviteFromAuthorizeTarget, pendingOAuthAuthorize } from "../utils/post-login-redirect";

const app = new Hono<{ Bindings: Env }>();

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
};

const SUCCESS_MESSAGES: Record<string, string> = {
  email_sent: "We sent a magic link to finish creating your account. It expires in 15 minutes.",
};

/**
 * Stylesheet for the signup form. Exported because the "choose your username"
 * step of an OAuth signup (`src/routes/oauth-signup.tsx`) is the same form
 * minus the email field, and must look like the page the user just left.
 */
export const SIGNUP_PAGE_CSS = `
					.signup-container {
						max-width: 420px;
						margin: 3rem auto;
						padding: 2rem;
						background: #111;
						border-radius: 8px;
						border: 1px solid #1e1e1e;
					}
					.signup-header {
						text-align: center;
						margin-bottom: 1.5rem;
					}
					.signup-badge {
						display: inline-block;
						padding: 0.25rem 0.75rem;
						background: #1a3a6e;
						color: #7ca9f7;
						font-size: 0.75rem;
						font-weight: 600;
						text-transform: uppercase;
						letter-spacing: 0.05em;
						border-radius: 4px;
						margin-bottom: 1rem;
					}
					.signup-title {
						font-size: 1.5rem;
						font-weight: 700;
						color: #f0f0f0;
						margin-bottom: 0.5rem;
					}
					.signup-subtitle {
						color: #888;
						font-size: 0.9rem;
						line-height: 1.5;
					}
					.signup-form {
						display: flex;
						flex-direction: column;
						gap: 1.25rem;
					}
					.form-group {
						display: flex;
						flex-direction: column;
						gap: 0.5rem;
					}
					.form-label {
						font-size: 0.85rem;
						font-weight: 500;
						color: #ccc;
					}
					.form-label span {
						color: var(--text-muted);
						font-weight: 400;
					}
					.form-input {
						padding: 0.75rem;
						background: #0a0a0a;
						border: 1px solid #333;
						border-radius: 4px;
						color: #f0f0f0;
						font-family: inherit;
						font-size: 0.95rem;
						transition: border-color 0.15s, box-shadow 0.15s;
					}
					.form-input:focus {
						outline: none;
						border-color: #7ca9f7;
						box-shadow: 0 0 0 2px rgba(124, 169, 247, 0.1);
					}
					.form-input.error {
						border-color: #f87171;
					}
					.form-input.success {
						border-color: #4ade80;
					}
					.form-input:disabled {
						opacity: 0.6;
						cursor: not-allowed;
					}
					.input-hint {
						font-size: 0.8rem;
						color: var(--text-muted);
						display: flex;
						align-items: center;
						gap: 0.5rem;
					}
					.input-hint.error {
						color: #f87171;
					}
					.input-hint.success {
						color: #4ade80;
					}
					.username-status {
						display: flex;
						align-items: center;
						gap: 0.5rem;
						font-size: 0.85rem;
						min-height: 1.25rem;
					}
					.username-status.checking {
						color: #f7c97c;
					}
					.username-status.available {
						color: #4ade80;
					}
					.username-status.taken {
						color: #f87171;
					}
					.username-status.error {
						color: #f87171;
					}
					.status-icon {
						width: 16px;
						height: 16px;
						display: inline-flex;
						align-items: center;
						justify-content: center;
					}
					.spinner {
						width: 14px;
						height: 14px;
						border: 2px solid #333;
						border-top-color: #f7c97c;
						border-radius: 50%;
						animation: spin 1s linear infinite;
					}
					@keyframes spin {
						to { transform: rotate(360deg); }
					}
					.checkbox-group {
						display: flex;
						align-items: center;
						gap: 0.5rem;
						padding: 0.5rem 0;
					}
					.checkbox-input {
						width: var(--control-check);
						height: var(--control-check);
						margin: var(--space-0-5);
						flex-shrink: 0;
						accent-color: #7ca9f7;
						cursor: pointer;
					}
					.checkbox-label {
						font-size: 0.9rem;
						color: #ccc;
						cursor: pointer;
					}
					.consent-group .checkbox-group {
						padding-bottom: 0.25rem;
					}
					.submit-btn {
						padding: 0.875rem;
						background: #1a3a6e;
						border: 1px solid #2a5aae;
						border-radius: 4px;
						color: #f0f0f0;
						font-family: inherit;
						font-size: 1rem;
						font-weight: 600;
						cursor: pointer;
						transition: all 0.15s;
						margin-top: 0.5rem;
					}
					.submit-btn:hover:not(:disabled) {
						background: #1f4a8e;
						border-color: #3a6abe;
					}
				.submit-btn:disabled {
					opacity: 0.5;
					cursor: not-allowed;
					background: #1a1a1a;
					border-color: #333;
				}
				.submit-status {
					font-size: 0.85rem;
					color: #888;
					min-height: 1.25rem;
					text-align: center;
				}
				.auth-divider {
						text-align: center;
						margin: 1.5rem 0;
						color: var(--text-muted);
						font-size: 0.85rem;
						position: relative;
					}
					.auth-divider::before,
					.auth-divider::after {
						content: "";
						position: absolute;
						top: 50%;
						width: 40%;
						height: 1px;
						background: #333;
					}
					.auth-divider::before { left: 0; }
					.auth-divider::after { right: 0; }
					.github-btn {
						display: flex;
						align-items: center;
						justify-content: center;
						gap: 0.5rem;
						padding: 0.75rem;
						background: #24292e;
						border: 1px solid #444;
						border-radius: 4px;
						color: #f0f0f0;
						font-family: inherit;
						font-size: 0.95rem;
						text-decoration: none;
						transition: all 0.15s;
					}
					.github-btn:hover {
						background: #2d333b;
						border-color: #555;
						text-decoration: none;
					}
					.github-icon {
						width: 20px;
						height: 20px;
						fill: currentColor;
					}
					.auth-footer {
						text-align: center;
						margin-top: 1.5rem;
						padding-top: 1.5rem;
						border-top: 1px solid #1e1e1e;
						color: #888;
						font-size: 0.9rem;
					}
					.auth-footer a {
						color: #7ca9f7;
						font-weight: 500;
					}
					.alert {
						padding: 1rem;
						border-radius: 4px;
						margin-bottom: 1.5rem;
						font-size: 0.9rem;
						line-height: 1.5;
					}
					.alert-error {
						background: rgba(248, 113, 113, 0.1);
						border: 1px solid rgba(248, 113, 113, 0.3);
						color: #f87171;
					}
					.alert-success {
						background: rgba(74, 222, 128, 0.1);
						border: 1px solid rgba(74, 222, 128, 0.3);
						color: #4ade80;
					}
					.success-state {
						text-align: center;
						padding: 2rem 1rem;
					}
					.success-icon {
						width: 64px;
						height: 64px;
						margin: 0 auto 1.5rem;
						background: rgba(74, 222, 128, 0.1);
						border: 2px solid rgba(74, 222, 128, 0.3);
						border-radius: 50%;
						display: flex;
						align-items: center;
						justify-content: center;
					}
					.success-icon svg {
						width: 32px;
						height: 32px;
						color: #4ade80;
					}
					.success-title {
						font-size: 1.25rem;
						font-weight: 600;
						color: #f0f0f0;
						margin-bottom: 0.75rem;
					}
					.success-message {
						color: #888;
						font-size: 0.95rem;
						line-height: 1.6;
						margin-bottom: 1.5rem;
					}
					.back-link {
						display: inline-block;
						color: #7ca9f7;
						font-size: 0.9rem;
						text-decoration: none;
					}
					.back-link:hover {
						text-decoration: underline;
					}
					@media (max-width: 480px) {
						.signup-container {
							margin: 1rem;
							padding: 1.5rem;
						}
					}
				`;

// GET /auth/signup - Show signup form
app.get("/", (c) => {
  const errorCode = c.req.query("error");
  const successCode = c.req.query("success");
  const prefillEmail = c.req.query("email") ?? "";
  const betaGate = betaGateEnabled(c.env);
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

  return c.html(
    <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>Create account — Stratum</title>
        <link
          rel="icon"
          href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%3E%3Crect%20width='32'%20height='32'%20rx='6'%20fill='%230d0d0d'/%3E%3Ctext%20x='16'%20y='23'%20font-family='monospace'%20font-size='20'%20font-weight='700'%20fill='%237ca9f7'%20text-anchor='middle'%3ES%3C/text%3E%3C/svg%3E"
        />
        <StylesheetLinks />
        <style>{SIGNUP_PAGE_CSS}</style>
      </head>
      <body>
        <nav class="nav">
          <a class="nav-brand" href="/">
            stratum
          </a>
        </nav>
        <main class="main">
          <div class="signup-container">
            {success ? (
              <div class="success-state">
                <div class="success-icon">
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    role="img"
                    aria-label="Success"
                  >
                    <title>Success</title>
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                </div>
                <h2 class="success-title">Check your email</h2>
                <p class="success-message">{success}</p>
                {pendingAuthorize && (
                  <p class="success-message">
                    Open the link in this browser to go straight back to approving your editor. If
                    you open it somewhere else, your account is still created; just connect your
                    editor again afterwards.
                  </p>
                )}
                <a href="/" class="back-link">
                  Back to home
                </a>
              </div>
            ) : (
              <>
                <div class="signup-header">
                  <h1 class="signup-title">Create your account</h1>
                  <p class="signup-subtitle">
                    {pendingAuthorize
                      ? "Create an account to connect your editor. After you confirm your email, you'll come back to approve its access."
                      : "The agent-first code forge: agents open changes, evaluations gate them, and you approve what merges."}
                  </p>
                </div>

                {error && <div class="alert alert-error">{error}</div>}

                <form
                  class="signup-form"
                  action="/auth/email/send-signup"
                  method="post"
                  id="signupForm"
                >
                  <div class="form-group">
                    <label class="form-label" for="email">
                      Email address
                    </label>
                    <input
                      type="email"
                      id="email"
                      name="email"
                      class="form-input"
                      placeholder="you@example.com"
                      value={prefillEmail}
                      required
                      autocomplete="email"
                    />
                  </div>

                  <div class="form-group">
                    <label class="form-label" for="username">
                      Username <span>(your namespace — fixed while you own projects)</span>
                    </label>
                    <input
                      type="text"
                      id="username"
                      name="username"
                      class="form-input"
                      placeholder="johndoe"
                      required
                      autocomplete="username"
                      minLength={3}
                      maxLength={39}
                      pattern="^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){2,38}$"
                      title="3-39 characters, lowercase letters, numbers, and hyphens only. Cannot start or end with a hyphen."
                    />
                    <div class="input-hint" id="usernameHint">
                      3-39 characters, lowercase letters, numbers, and hyphens
                    </div>
                    <div class="username-status" id="usernameStatus" />
                  </div>

                  {betaGate ? (
                    <div class="form-group">
                      <label class="form-label" for="inviteCode">
                        Invite code <span>(required during beta)</span>
                      </label>
                      <input
                        type="text"
                        id="inviteCode"
                        name="inviteCode"
                        class="form-input"
                        placeholder="ABCDE12345"
                        value={prefillInvite}
                        required
                        autocomplete="off"
                        spellcheck={false}
                      />
                      <div class="input-hint">
                        Have a referral link? Your code is filled in automatically.
                      </div>
                    </div>
                  ) : null}

                  <div class="checkbox-group">
                    <input
                      type="checkbox"
                      id="rememberMe"
                      name="rememberMe"
                      value="true"
                      class="checkbox-input"
                      checked
                    />
                    <label class="checkbox-label" for="rememberMe">
                      Keep me signed in for 30 days
                    </label>
                  </div>

                  {askTelemetryConsent ? <TelemetryConsentField /> : null}

                  <div class="submit-status" id="submitStatus" />
                  <button type="submit" class="submit-btn" id="submitBtn">
                    Create account
                  </button>
                </form>

                <div class="auth-divider">or</div>

                <a href="/auth/github" class="github-btn">
                  <svg class="github-icon" viewBox="0 0 24 24" role="img" aria-label="GitHub">
                    <title>GitHub</title>
                    <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
                  </svg>
                  Continue with GitHub
                </a>

                <a href="/auth/google" class="github-btn" style={{ marginTop: "0.5rem" }}>
                  <svg class="github-icon" viewBox="0 0 24 24" role="img" aria-label="Google">
                    <title>Google</title>
                    <path d="M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z" />
                  </svg>
                  Continue with Google
                </a>

                <a href="/auth/sso" class="github-btn" style={{ marginTop: "0.5rem" }}>
                  Single sign-on (SSO)
                </a>

                <div class="auth-footer">
                  Already have an account? <a href="/auth/login">Sign in</a>
                </div>
              </>
            )}
          </div>
        </main>

        <SourceFooter />
        {!success && (
          <script
            nonce={c.get("cspNonce") ?? ""}
            dangerouslySetInnerHTML={{
              __html: SIGNUP_SCRIPT,
            }}
          />
        )}
      </body>
    </html>,
  );
});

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

	function updateUsernameStatus(status, message) {
		usernameStatus.className = 'username-status ' + status;
		
		if (status === 'checking') {
			usernameStatus.innerHTML = '<span class="spinner"></span> Checking availability...';
		} else if (status === 'available') {
			usernameStatus.innerHTML = '<span class="status-icon">&#10003;</span> ';
			usernameStatus.appendChild(document.createTextNode(message));
		} else if (status === 'taken') {
			usernameStatus.innerHTML = '<span class="status-icon">&#10007;</span> ';
			usernameStatus.appendChild(document.createTextNode(message));
		} else if (status === 'error') {
			usernameStatus.innerHTML = '<span class="status-icon">&#10007;</span> ';
			usernameStatus.appendChild(document.createTextNode(message));
		} else {
			usernameStatus.innerHTML = '';
		}
	}

	function setUsernameInputState(state) {
		usernameInput.className = 'form-input ' + state;
		if (state === 'error') {
			usernameHint.className = 'input-hint error';
		} else if (state === 'success') {
			usernameHint.className = 'input-hint success';
		} else {
			usernameHint.className = 'input-hint';
		}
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
					updateUsernameStatus('available', 'Username is available!');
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
				updateUsernameStatus('available', 'Looks good!');
				setUsernameInputState('success');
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
