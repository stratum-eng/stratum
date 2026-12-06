// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** The sign-in and sign-up pages (the auth shell). */
export const AUTH_CSS = `/* ============================================================================
   Off-system pages on the system (SI-27): the email sign-in pages, GitHub App
   setup, project settings, the settings section tabs and the workspaces empty
   state.
   ========================================================================== */

/* Auth shell (src/ui/components/auth-shell.tsx): the sign-in page's look — the
   wordmark bar, one centered card, the source offer — for the pages a magic
   link lands on. */
.auth-shell { min-height: 100vh; display: flex; flex-direction: column; }
.auth-shell-main {
  flex: 1; display: flex; align-items: center; justify-content: center;
  padding: var(--space-8) var(--space-4);
}
.auth-shell-card {
  width: 100%; max-width: 26rem;
  background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius-md);
  padding: var(--space-8);
}
.auth-shell-status { color: var(--success-text); font-size: var(--text-sm); margin-bottom: var(--space-2); }
.auth-shell-title {
  font-size: var(--text-xl); font-weight: var(--weight-bold); line-height: var(--leading-tight);
  color: var(--text-primary); margin-bottom: var(--space-4);
}
.auth-shell-lead { color: var(--text-body); }
.auth-shell-lead + .auth-shell-lead { margin-top: var(--space-3); }
.auth-shell-alert {
  margin-top: var(--space-4); padding: var(--space-3) var(--space-4);
  background: var(--danger-surface); border: 1px solid var(--danger-border); border-radius: var(--radius-sm);
  color: var(--danger-text-soft);
}
.auth-shell-form { display: flex; flex-direction: column; gap: var(--space-5); margin-top: var(--space-6); }
.auth-shell-field { display: flex; flex-direction: column; gap: var(--space-2); }
.auth-shell-field label { color: var(--text-body); font-size: var(--text-sm); }
.auth-shell-code { font-size: var(--text-lg); text-align: center; font-variant-numeric: tabular-nums; }
.auth-shell-actions { margin-top: var(--space-6); }
.auth-shell-submit {
  display: flex; align-items: center; justify-content: center;
  width: 100%; min-height: var(--control-h);
}
/* The telemetry consent box (TelemetryConsentField) inside an auth card. */
.auth-shell .checkbox-group { display: flex; align-items: flex-start; gap: var(--space-2); }
.auth-shell .checkbox-group input { margin-top: var(--space-1); }
.auth-shell .checkbox-label { display: block; color: var(--text-body); }
.auth-shell .input-hint {
  margin-top: var(--space-1); padding-left: calc(1.15rem + var(--space-2));
  color: var(--text-muted); font-size: var(--text-sm);
}
/* The sign-in page: a notice for an editor that is connecting, field help,
   the remember-me box, the "or" rule between the email form and the
   providers, and the link to sign up. */
.auth-shell-notice {
  margin-top: var(--space-4); padding: var(--space-3) var(--space-4);
  background: var(--accent-surface); border: 1px solid var(--accent-border); border-radius: var(--radius-sm);
  color: var(--text-body);
}
.auth-shell-alert a { color: var(--danger-text-soft); text-decoration: underline; }
.auth-shell-help { color: var(--text-muted); font-size: var(--text-sm); }
.auth-shell-check { display: flex; align-items: center; gap: var(--space-2); }
.auth-shell-check label { color: var(--text-body); font-size: var(--text-sm); cursor: pointer; }
.auth-shell-divider {
  display: flex; align-items: center; gap: var(--space-4);
  margin: var(--space-6) 0; color: var(--text-muted); font-size: var(--text-sm);
}
.auth-shell-divider::before,
.auth-shell-divider::after { content: ""; flex: 1; border-top: 1px solid var(--border-strong); }
.auth-shell-providers { display: flex; flex-direction: column; gap: var(--space-2); }
.auth-shell-icon { width: var(--space-4); height: var(--space-4); flex-shrink: 0; }
.auth-shell-alt {
  margin-top: var(--space-6); padding-top: var(--space-6); border-top: 1px solid var(--border);
  color: var(--text-body); text-align: center;
}
/* The sign-up forms (src/routes/signup.tsx, oauth-signup.tsx): the live
   username check under the field, the field and help text it colours, and
   the advisory line above the submit button. */
.auth-shell-username-status {
  display: flex; align-items: center; gap: var(--space-2);
  font-size: var(--text-sm); color: var(--text-muted);
}
.auth-shell-username-status:empty { display: none; }
.auth-shell-username-status.is-available { color: var(--success-text); }
.auth-shell-username-status.is-taken,
.auth-shell-username-status.is-error { color: var(--danger-text-soft); }
.auth-shell-field input.is-error { border-color: var(--danger-text-soft); }
.auth-shell-field input.is-success { border-color: var(--success-text); }
.auth-shell-help.is-error { color: var(--danger-text-soft); }
.auth-shell-help.is-success { color: var(--success-text); }
.auth-shell-form-end { display: flex; flex-direction: column; gap: var(--space-2); }
.auth-shell-submit-status { color: var(--text-muted); font-size: var(--text-sm); text-align: center; }
.auth-shell-submit-status:empty { display: none; }
@media (max-width: 640px) {
  .auth-shell-main { align-items: flex-start; padding: var(--space-6) var(--space-4); }
  .auth-shell-card { padding: var(--space-5); }
  /* Re-assert the 44px phone target: .auth-shell-submit comes after the .btn rule. */
  .auth-shell-submit { min-height: var(--control-h-touch); }
}

`;
