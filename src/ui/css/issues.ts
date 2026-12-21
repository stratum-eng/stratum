// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** Issues list and detail. */
export const ISSUES_CSS = `/* Issues */
.page-header-actions { display: flex; gap: 0.5rem; }
.page-nav {
  display: flex; gap: 0.75rem; align-items: center; justify-content: center;
  margin-top: 1rem;
}
.btn-disabled { opacity: 0.4; cursor: default; }
.issues-filter { display: flex; gap: var(--space-4); margin-bottom: var(--space-4); font-size: var(--text-base); flex-wrap: wrap; }
.issues-filter a { color: var(--text-muted); text-decoration: none; }
.issues-filter a:hover { color: var(--text-body); }
.issues-filter-active { color: var(--text-primary) !important; font-weight: 600; }
.issues-list { list-style: none; padding: 0; margin: 0; }
.issues-item {
  display: flex;
  align-items: baseline;
  gap: 0.75rem;
  padding: 0.6rem 0;
  border-bottom: 1px solid var(--divider);
  font-size: var(--text-base);
  flex-wrap: wrap;
}
.issues-title { color: var(--text-primary); text-decoration: none; flex: 1; min-width: 200px; }
.issues-title:hover { color: var(--accent-text); }
.issues-linked-change { font-size: var(--text-xs); color: var(--accent-text); overflow-wrap: anywhere; min-width: 0; }
.issue-linked-card { margin-top: var(--space-4); }
.issue-linked-change { margin: 0; overflow-wrap: anywhere; }
.issues-meta { color: var(--text-muted); font-size: var(--text-sm); }
.issue-status-row { display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
.issue-body { margin-top: 1rem; }
.issue-form { display: flex; flex-direction: column; gap: 0.75rem; max-width: 560px; }
.issue-form label { display: flex; flex-direction: column; gap: var(--space-1); font-size: var(--text-sm); color: var(--text-body); }
.issue-label { background: var(--bg-raised); color: var(--text-body); text-decoration: none; text-transform: none; }
.issue-label:hover { color: var(--text-primary); }
.issues-search { display: inline-flex; align-items: center; gap: var(--space-2); margin-left: auto; }
.issues-search-label { color: var(--text-muted); font-size: var(--text-sm); }
@media (max-width: 640px) {
  .issues-search { flex-basis: 100%; margin-left: 0; }
  /* Sizing only: the field's look comes from the global control rule. */
  .issues-search > input { flex: 1 1 0; width: 0; min-width: 0; }
}
.issue-comments { margin-top: 1.5rem; display: flex; flex-direction: column; gap: 0.75rem; }
.issue-comments h2 { font-size: var(--text-md); margin: 0; }
.issue-comment .issues-meta { margin-bottom: 0.5rem; }

`;
