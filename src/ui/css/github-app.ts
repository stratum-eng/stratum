// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** GitHub App setup and installations. */
export const GITHUB_APP_CSS = `/* GitHub App setup: three numbered steps, one sentence each. */
.setup-intro { color: var(--text-body); max-width: var(--prose-max); margin: calc(-1 * var(--space-2)) 0 var(--space-6); }
.setup-steps {
  list-style: none; margin-bottom: var(--space-6);
  background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius-md);
}
.setup-step {
  display: grid; grid-template-columns: var(--space-8) minmax(0, 1fr); gap: var(--space-4);
  padding: var(--space-5); border-bottom: 1px solid var(--border);
}
.setup-step:last-child { border-bottom: 0; }
.setup-step-num {
  display: inline-flex; align-items: center; justify-content: center;
  width: var(--space-8); height: var(--space-8);
  border: 1px solid var(--border-control); border-radius: var(--radius-sm);
  color: var(--text-primary); font-weight: var(--weight-bold); font-variant-numeric: tabular-nums;
}
.setup-step-body { display: flex; flex-direction: column; align-items: flex-start; gap: var(--space-3); min-width: 0; }
.setup-step-title {
  display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2);
  min-height: var(--space-8);
  font-size: var(--text-md); font-weight: var(--weight-bold); line-height: var(--leading-tight);
}
.setup-step-text { color: var(--text-muted); max-width: var(--prose-max); }
.setup-step-blocked { color: var(--text-body); }
.setup-step-text code { font-size: var(--text-sm); color: var(--text-body); overflow-wrap: anywhere; }
.install-unconfirmed { display: flex; flex-direction: column; gap: var(--space-2); }
.install-list { list-style: none; align-self: stretch; border-top: 1px solid var(--border); }
/* Fixed columns, so every row's "Linked to" and actions line up with the next. */
.install-row {
  display: grid; grid-template-columns: minmax(0, 1fr) 12rem 22rem;
  gap: var(--space-2) var(--space-4); align-items: center;
  padding: var(--space-3) 0; border-bottom: 1px solid var(--border);
}
.install-row:last-child { border-bottom: 0; padding-bottom: 0; }
.install-account { display: flex; flex-direction: column; min-width: 0; }
.install-login { color: var(--text-primary); font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.install-meta { color: var(--text-muted); font-size: var(--text-sm); }
.install-linked { overflow-wrap: anywhere; }
.install-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); justify-content: flex-end; }
.install-link-form { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.install-link-form label { color: var(--text-muted); font-size: var(--text-sm); }
.install-link-form select { max-width: 14rem; }
.setup-details { color: var(--text-muted); max-width: var(--prose-max); }
.setup-details summary { cursor: pointer; color: var(--accent-text); }
.setup-details p { margin-top: var(--space-2); }
@media (max-width: 960px) {
  .install-row { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .install-actions { grid-column: 1 / -1; justify-content: flex-start; }
}
@media (max-width: 640px) {
  .setup-step { gap: var(--space-3); padding: var(--space-4); }
  .install-row { grid-template-columns: minmax(0, 1fr); }
  .install-link-form { width: 100%; }
  .install-link-form select { flex: 1; min-width: 0; max-width: none; }
}

`;
