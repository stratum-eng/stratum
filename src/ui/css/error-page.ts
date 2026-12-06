// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** Error pages (not found and the like). */
export const ERROR_PAGE_CSS = `
.error-page { max-width: 30rem; margin: var(--space-16) auto; text-align: center; }
/* The code is ornament (aria-hidden; the h1 says it in words), so --text-faint is allowed. */
.error-page-code {
  font-size: var(--text-display); font-weight: var(--weight-bold); color: var(--text-faint);
  line-height: 1; font-variant-numeric: tabular-nums;
}
.error-page-title {
  font-size: var(--text-xl); font-weight: var(--weight-bold); line-height: var(--leading-tight);
  margin: var(--space-3) 0 var(--space-2);
}
.error-page-hint { color: var(--text-muted); margin-bottom: var(--space-6); overflow-wrap: anywhere; }
.error-page-actions { display: flex; gap: var(--space-3); justify-content: center; flex-wrap: wrap; }

`;
