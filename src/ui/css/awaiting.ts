// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** "Awaiting you" (SI-299): the page, the dashboard's notice and the menu link's count. */
export const AWAITING_CSS = `
.awaiting-lead { max-width: var(--prose-max); color: var(--text-body); margin-bottom: var(--space-6); }
.awaiting-table td a { overflow-wrap: anywhere; }
/* The count beside "Awaiting you" in the account menu. */
.badge-count { margin-left: var(--space-2); }
.dashboard-awaiting > p { color: var(--text-body); margin-bottom: var(--space-2); }
`;
