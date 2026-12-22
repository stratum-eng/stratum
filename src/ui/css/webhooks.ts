// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** Webhooks, and the small button size. */
export const WEBHOOKS_CSS = `/* Webhooks */
.webhook-form { display: flex; flex-direction: column; gap: 0.75rem; max-width: 480px; }
.webhook-form > label { display: flex; flex-direction: column; gap: var(--space-1); font-size: var(--text-sm); color: var(--text-body); }
.webhook-help { font-size: var(--text-sm); color: var(--text-muted); }
.webhook-card { margin-top: 1rem; }
.webhook-card-header { display: flex; justify-content: space-between; align-items: center; gap: 1rem; flex-wrap: wrap; }
.webhook-url { font-size: var(--text-base); color: var(--accent-text); margin-right: var(--space-2); word-break: break-all; }
.webhook-actions { display: flex; gap: 0.5rem; }
.webhook-paused-note { font-size: var(--text-sm); color: var(--warning-text); margin: var(--space-2) 0 0; }
.webhook-meta { font-size: var(--text-sm); color: var(--text-muted); margin: var(--space-2) 0 0; word-break: break-all; }
.webhook-deliveries { margin-top: var(--space-3); font-size: var(--text-sm); }
.webhook-deliveries summary { cursor: pointer; color: var(--text-muted); }
.webhook-deliveries ul { list-style: none; padding: 0.5rem 0 0; margin: 0; }
.webhook-delivery { display: flex; gap: 0.75rem; align-items: baseline; padding: 0.25rem 0; flex-wrap: wrap; }
.webhook-delivery-type { font-family: 'JetBrains Mono', monospace; color: var(--text-body); }
.webhook-delivery-meta { color: var(--text-muted); }
.webhook-delivery-time { color: var(--text-muted); margin-left: auto; }
.btn-small, .btn-sm { font-size: var(--text-sm); padding: var(--space-1) var(--space-2); min-height: var(--control-h-sm); }
/* Dense actions grow to a full control on phones: still compact, never under 36px to tap. */
@media (max-width: 640px) { .btn-small, .btn-sm { min-height: var(--control-h); } }

`;
