// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** Deployments list and detail, and project secrets. */
export const DEPLOYMENTS_CSS = `/* Deployments (SI-26). Status tones come from the shared badge-* classes;
   skipped and superseded are neutral on purpose: neither is a failure, and
   colouring them like one would make "nothing was configured to deploy" look
   like a broken build. The list is one block per deployment: a grid on
   desktop, stacked at <=640px, so nothing runs off a phone. */
.badge-neutral { background: var(--bg-raised); color: var(--text-muted); }
.deploy-list { list-style: none; background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius-md); }
.deploy-row {
  position: relative;
  display: grid; grid-template-columns: 9rem minmax(0, 1fr) 4.5rem 6.5rem 6rem;
  gap: var(--space-4); align-items: center;
  padding: var(--space-3) var(--space-4);
  border-bottom: 1px solid var(--border);
  transition: background-color var(--duration-fast) var(--ease-out);
}
/* A reader gets no actions column. */
.deploy-list-readonly .deploy-row { grid-template-columns: 9rem minmax(0, 1fr) 4.5rem 6.5rem; }
.deploy-row:last-child { border-bottom: 0; }
.deploy-row:first-child { border-radius: var(--radius-md) var(--radius-md) 0 0; }
.deploy-row:last-child { border-radius: 0 0 var(--radius-md) var(--radius-md); }
.deploy-row:only-child { border-radius: var(--radius-md); }
.deploy-row:hover { background: var(--bg-raised); }
.deploy-row-name { color: var(--text-primary); font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.deploy-row-name:hover { color: var(--text-primary); }
/* The whole row opens the deployment; the name keeps the focus ring. */
.deploy-row-name::after { content: ""; position: absolute; inset: 0; }
.deploy-row-meta {
  display: flex; flex-wrap: wrap; align-items: baseline;
  margin-top: var(--space-1); font-size: var(--text-sm); color: var(--text-muted);
}
.deploy-row-mi { white-space: nowrap; }
.deploy-row-mi + .deploy-row-mi::before { content: "·"; color: var(--text-faint); margin: 0 var(--space-2); }
/* The change it ships, by title: one line, cut with an ellipsis, the full title on hover. */
.deploy-row-change {
  margin-top: var(--space-1); font-size: var(--text-sm); color: var(--text-body);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.deploy-row-duration, .deploy-row-when { font-size: var(--text-sm); font-variant-numeric: tabular-nums; white-space: nowrap; }
.deploy-row-duration { color: var(--text-body); text-align: right; }
.deploy-row-when { color: var(--text-muted); text-align: right; }
/* Above the row's link, so the button acts rather than opening the deployment. */
.deploy-row-actions { position: relative; z-index: 1; display: flex; justify-content: flex-end; }
.deploy-sha { font-size: var(--text-sm); color: var(--text-body); background: none; padding: 0; }
.deploy-sha-full { user-select: all; overflow-wrap: anywhere; color: var(--text-body); background: none; padding: 0; }
.deploy-target-none { font-style: italic; }
.deploy-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); }
.deploy-title .badge { font-size: var(--text-xs); }
.deploy-reason { margin: 0 0 var(--space-4); color: var(--text-body); overflow-wrap: anywhere; }
.deploy-reason-failed {
  padding: var(--space-3) var(--space-4); border-radius: var(--radius-sm);
  background: var(--danger-surface); color: var(--danger-text);
}
.card > .deploy-reason:last-child { margin-bottom: 0; }
.detail-list + .deploy-reason { margin-top: var(--space-4); }
.deploy-log-title { font-size: var(--text-md); font-weight: var(--weight-bold); line-height: var(--leading-tight); margin-bottom: var(--space-1); }

@media (max-width: 640px) {
  .deploy-row, .deploy-list-readonly .deploy-row { grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-1) var(--space-3); padding: var(--space-3); }
  .deploy-row-status { grid-column: 1; grid-row: 1; }
  .deploy-row-when { grid-column: 2; grid-row: 1; }
  .deploy-row-main { grid-column: 1 / -1; grid-row: 2; }
  .deploy-row-duration { display: none; }
  .deploy-row-actions { grid-column: 1 / -1; grid-row: 3; justify-content: flex-start; margin-top: var(--space-2); }
  .deploy-row-actions:empty { display: none; }
  /* Label over value: a 140px label column left the commit three lines tall. */
  .deploy-details { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .deploy-details dd + dt { margin-top: var(--space-3); }
}
.deploy-log {
  background: var(--bg-panel); border: 1px solid var(--border); border-radius: var(--radius-sm);
  padding: var(--space-3); overflow-x: auto; white-space: pre-wrap; overflow-wrap: anywhere;
  font-family: var(--font-mono); font-size: var(--text-sm); color: var(--text-body); margin: var(--space-3) 0 0;
}
.secret-form { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: flex-end; }
.secret-form label { display: flex; flex-direction: column; gap: var(--space-1); font-size: var(--text-sm); color: var(--text-body); }
.btn-link { background: none; border-color: transparent; color: var(--accent-text); }

`;
