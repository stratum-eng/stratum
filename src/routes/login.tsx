import { Hono } from "hono";
import type { Env } from "../types";
import { AuthShell } from "../ui/components/auth-shell";
import { inviteFromAuthorizeTarget, pendingOAuthAuthorize } from "../utils/post-login-redirect";

const app = new Hono<{ Bindings: Env }>();

const ERROR_MESSAGES: Record<string, string> = {
  invalid_email: "Please enter a valid email address.",
  email_not_found: "No account found with this email.",
  // Magic-link verification failures land here via the retired /auth/email
  // chooser's redirect — mirror src/routes/email-auth.tsx's messages.
  invalid_link: "Invalid or expired link.",
  link_expired: "This link has expired or already been used.",
  verify_failed: "Failed to sign in. Please try again.",
  auth_config_missing: "Email authentication is not configured. Please contact the administrator.",
  auth_config_incomplete:
    "Email authentication is not fully configured. Please contact the administrator.",
  send_failed: "Failed to send email. Please try again later.",
  rate_limited: "Too many requests. Please try again in an hour.",
  // Every login flow (magic link, GitHub, Google) refuses a disabled account
  // with this code before minting a session.
  account_disabled:
    "This account has been disabled. Contact your organization's administrator to restore access.",
  // Second factor (#256): /auth/2fa.
  second_factor_expired: "Your sign-in timed out before it was verified. Please sign in again.",
  second_factor_failed: "Too many failed verification attempts. Please sign in again.",
  // An org's "Require SSO for verified domains" (SI-411) could not be checked:
  // the sign-in is refused rather than let through unchecked.
  sso_check_unavailable:
    "Your organization's single sign-on settings could not be checked just now. Please try again in a moment.",
  // An org owner's break-glass sign-in (SI-411) needs a second factor
  // (SI-440): the owner has no passkey, so the email link alone was refused.
  break_glass_second_factor:
    "Your organization requires single sign-on, and signing in with an email link instead needs a passkey on your account, which it does not have. Sign in through your identity provider, then add a passkey in your security settings.",
};

const SUCCESS_MESSAGES: Record<string, string> = {
  email_sent: "Check your email. We sent a magic link that expires in 15 minutes.",
  // Enumeration-safe wording from /auth/email/send-login: identical whether or
  // not the address has an account.
  login_link_sent:
    "If an account exists for that email, we've sent a magic link (it expires in 15 minutes).",
};

// GET /auth/login - Show login form
app.get("/", (c) => {
  const errorCode = c.req.query("error");
  const successCode = c.req.query("success");
  const error =
    errorCode !== undefined ? (ERROR_MESSAGES[errorCode] ?? "Authentication failed.") : undefined;
  const success = successCode !== undefined ? SUCCESS_MESSAGES[successCode] : undefined;
  const isEmailNotFound = errorCode === "email_not_found";
  // Reached from an MCP client's authorization request (#410): a first-time
  // visitor needs a way to create an account that still ends on the consent
  // screen. The remembered request rides along in its cookie; only an invite
  // the client supplied needs carrying in the link.
  const pendingAuthorize = pendingOAuthAuthorize(c);
  const invite = pendingAuthorize ? inviteFromAuthorizeTarget(pendingAuthorize) : "";
  const signupHref = invite ? `/auth/signup?${new URLSearchParams({ invite })}` : "/auth/signup";
  // Every /auth/sso route answers 501 until the server-wide SSO secret is set
  // (see routes/sso.tsx), so the button would lead nowhere without it.
  const ssoAvailable = Boolean(c.env.SSO_ENCRYPTION_SECRET);

  return c.html(
    <AuthShell title="Sign in">
      {success ? (
        <>
          <p class="auth-shell-status">Link sent</p>
          <h1 class="auth-shell-title">Check your email</h1>
          <p class="auth-shell-lead">{success}</p>
          <div class="auth-shell-actions">
            <a href="/" class="btn btn-secondary auth-shell-submit">
              Back to home
            </a>
          </div>
        </>
      ) : (
        <>
          <h1 class="auth-shell-title">Sign in to Stratum</h1>
          <p class="auth-shell-lead">
            {pendingAuthorize
              ? "Sign in to connect your editor. You'll come back here to approve its access."
              : "Enter your email and we'll send you a sign-in link. No password needed."}
          </p>

          {pendingAuthorize && (
            <p class="auth-shell-notice" data-testid="oauth-signup-prompt">
              New to Stratum? <a href={signupHref}>Create an account</a> and you'll return here to
              finish connecting your editor.
            </p>
          )}

          {error && (
            <p class="auth-shell-alert" role="alert">
              {error}
              {isEmailNotFound && (
                <>
                  {" "}
                  <a href={signupHref}>Create an account instead</a>
                </>
              )}
            </p>
          )}

          <form action="/auth/email/send-login" method="post" class="auth-shell-form">
            <div class="auth-shell-field">
              <label for="email">Email address</label>
              <input
                type="email"
                id="email"
                name="email"
                placeholder="you@example.com"
                required
                autoComplete="email"
                aria-describedby="email-help"
              />
              <p class="auth-shell-help" id="email-help">
                The link expires in 15 minutes. Check your spam folder if it doesn't arrive.
              </p>
            </div>

            <div class="auth-shell-check">
              <input type="checkbox" id="rememberMe" name="rememberMe" value="true" checked />
              <label for="rememberMe">Keep me signed in for 30 days</label>
            </div>

            <button type="submit" class="btn btn-primary auth-shell-submit">
              Sign in
            </button>
          </form>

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
                <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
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
                <path d="M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z" />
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
            Don't have an account? <a href={signupHref}>Sign up</a>
          </p>
        </>
      )}
    </AuthShell>,
  );
});

export { app as loginRouter };
