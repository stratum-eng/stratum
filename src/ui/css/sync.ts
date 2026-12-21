// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** Sync status banner and the sync page. */
export const SYNC_CSS = `/* Sync status (repo page banner + sync page) */
.sync-status-header {
  display: flex; justify-content: space-between; align-items: flex-start;
  gap: 0.5rem 1rem; flex-wrap: wrap; margin-bottom: 0.75rem;
}
.sync-status-info { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; }
.sync-provider { color: var(--text-body); font-weight: 600; font-size: var(--text-base); }
.sync-source-link { font-size: var(--text-sm); color: var(--accent-text); word-break: break-all; }
.sync-status-badge { flex-shrink: 0; display: flex; gap: 0.5rem; }
.sync-status-details { display: flex; gap: var(--space-1) var(--space-6); flex-wrap: wrap; font-size: var(--text-sm); }
.sync-detail { display: flex; gap: 0.4rem; align-items: baseline; }
.sync-label { color: var(--text-muted); }
.sync-value { color: var(--text-body); }
.sync-commit { color: var(--accent-text); font-size: var(--text-sm); }
.sync-error { border-color: var(--danger-border); }
.sync-error-message {
  margin-top: var(--space-3); padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm);
  background: var(--danger-surface); border: 1px solid var(--danger-border);
  color: var(--error-text-soft); font-size: var(--text-sm);
}

/* Sync page */
.status-header { display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; }
.status-indicator { font-size: var(--text-md); flex-shrink: 0; }
.status-info { flex: 1; min-width: 200px; }
.status-info h2 { margin-bottom: 0.15rem; }
.status-meta { color: var(--text-muted); font-size: var(--text-sm); margin: 0; }
.status-actions { flex-shrink: 0; }
.icon-idle { color: var(--text-muted); }
.info-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.85rem 1.5rem; }
.info-item label {
  display: block; color: var(--text-muted); font-size: var(--text-sm);
  margin-bottom: var(--space-1);
}
.info-item a, .info-item span, .info-item code { font-size: var(--text-base); word-break: break-all; }
.error-hint { color: var(--error-text-soft); font-size: var(--text-sm); text-decoration: underline dotted; cursor: help; }
.form-group { margin-bottom: 1rem; }
.form-group > label { display: block; color: var(--text-body); font-size: var(--text-sm); margin-bottom: var(--space-1); }
.form-group select:disabled { color: var(--text-muted); }
.checkbox-label, .form-group > label.checkbox-label {
  display: flex; align-items: center; gap: 0.5rem; color: var(--text-body); cursor: pointer; margin-bottom: 0;
}
.help-text { color: var(--text-muted); font-size: var(--text-sm); margin-top: var(--space-1); }
.error-message {
  margin-top: var(--space-3); padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm);
  background: var(--danger-surface); border: 1px solid var(--danger-border); color: var(--error-text-soft); font-size: var(--text-sm);
}
.btn-success { background: var(--success-surface); border-color: var(--success-border); color: var(--success-text); }
.btn-info { background: var(--info-surface); border-color: var(--accent-border); color: var(--info-text); }

`;
