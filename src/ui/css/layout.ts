import { NAV_CSS } from "../nav-css";
// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** The nav bar, the content column, page headers, cards and tables. */
export const LAYOUT_CSS = `${NAV_CSS}
/* The content column. The footer (.site-footer) uses the same width and
   gutter, so the page, its rule and the footer text share one left edge. */
.main {
  max-width: var(--content-max);
  margin: 0 auto;
  padding: var(--space-8) var(--page-gutter);
}

.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.75rem 1rem;
  margin-bottom: 1.5rem;
}

.page-header h1 { font-size: var(--text-xl); font-weight: var(--weight-bold); line-height: var(--leading-tight); overflow-wrap: anywhere; }

.header-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 1.25rem;
  margin-bottom: 1.25rem;
}

.card h2 { font-size: var(--text-md); font-weight: 600; margin-bottom: var(--space-3); color: var(--text-body); }

.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 1rem;
}

.card-link {
  display: block;
  text-decoration: none;
  cursor: pointer;
  transition: border-color 0.15s;
}
.card-link:hover { border-color: var(--border-hover); text-decoration: none; }
.card-title { font-weight: 600; color: var(--text-primary); margin-bottom: 0.25rem; }
.card-meta { font-size: var(--text-sm); color: var(--text-muted); }

.table-scroll { overflow-x: auto; }

.table { width: 100%; border-collapse: collapse; }
.table th { text-align: left; padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--border); color: var(--text-muted); font-weight: 500; font-size: var(--text-sm); }
.table td { padding: 0.5rem 0.75rem; border-bottom: 1px solid var(--bg-card); vertical-align: middle; }
.table tr:last-child td { border-bottom: none; }
.table a { color: var(--accent-text); }
/* Identifiers in a cell stay whole; the table scrolls sideways instead. */
.table code { white-space: nowrap; }
.table .cell-num { font-variant-numeric: tabular-nums; }
/* Long text (an evaluator's reason, a check's summary) is prose, and a row that
   holds some lines up at the top: a name halfway down a tall row reads as
   belonging to nothing. */
.table .cell-block { font-family: var(--font-prose); line-height: var(--leading-prose); max-width: 72ch; }
.table:has(.cell-block) td { vertical-align: top; }
/* Each run's evidence is its own table; fixed columns line the tables up. */
.evidence-table { table-layout: fixed; }
.evidence-table th:nth-child(1) { width: 10rem; }
.evidence-table th:nth-child(2) { width: 6.5rem; }
.evidence-table th:nth-child(3) { width: 5.5rem; }

/* Phone tables (SI-12, DESIGN.md › Layout › Tables). At <=640px a table with
   more than two columns is a stacked list: one block per row, the .cell-primary
   cell on the first line, the other cells as meta on the second, a .cell-block
   cell (long text) on a line of its own and .cell-actions last. A cell whose
   value means nothing alone names itself with data-label ("Score 92%").
   The header row stays in the markup, visually hidden, for screen readers. */
@media (max-width: 640px) {
  .table-stack, .table-stack tbody { display: block; width: 100%; }
  .table-stack thead {
    position: absolute; width: 1px; height: 1px;
    clip-path: inset(50%); overflow: hidden; white-space: nowrap;
  }
  .table-stack tr {
    display: flex; flex-wrap: wrap; align-items: baseline;
    gap: var(--space-1) var(--space-3);
    padding: var(--space-3) 0; border-bottom: 1px solid var(--border);
  }
  .table-stack tr:last-child { border-bottom: none; }
  .table-stack td {
    display: block; width: auto; max-width: 100%; min-width: 0; padding: 0;
    border-bottom: none; text-align: left;
    color: var(--text-muted); font-size: var(--text-sm); overflow-wrap: anywhere;
  }
  .table-stack td:empty { display: none; }
  .table-stack td.cell-primary { order: -1; flex-basis: 100%; color: var(--text-primary); font-size: var(--text-base); }
  .table-stack td.cell-block { flex-basis: 100%; max-width: none; color: var(--text-body); font-size: var(--text-base); }
  .table-stack td.cell-actions { flex-basis: 100%; }
  /* Evidence reads "LLM review · failed · Score 41%" on one line, the reason under it. */
  .table-stack.evidence-table td.cell-primary { flex-basis: auto; font-weight: var(--weight-medium); }
  .table-stack td[data-label]::before { content: attr(data-label) " "; }
  /* An identifier keeps to one line and is cut with an ellipsis, never
     broken one character per line. */
  .table-stack code {
    display: inline-block; max-width: 100%; overflow: hidden;
    text-overflow: ellipsis; vertical-align: bottom;
  }
  .table-stack.commit-table td.commit-message {
    max-width: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
}

`;

/** The site footer (the AGPL source offer). */
export const FOOTER_CSS = `/* Site footer — carries the AGPL §13 source offer, so it is a legal notice
   rather than an ornament: --text-muted (7.3:1), never --text-faint. The
   separators are the only decorative part. */
/* The footer box is .main's content box (its width less the gutter on each
   side), not its padded box: the rule then spans the content and the text
   starts on the content's left edge at every width. */
.site-footer {
  width: min(calc(100% - 2 * var(--page-gutter)), calc(var(--content-max) - 2 * var(--page-gutter)));
  margin: 0 auto; padding: var(--space-6) 0 var(--space-8);
  border-top: 1px solid var(--border);
  display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2);
  font-size: var(--text-sm); color: var(--text-muted);
}
.site-footer a { color: var(--text-muted); }
.site-footer a:hover { color: var(--accent-text); }
.site-footer-sep { color: var(--text-faint); }

`;

/** Section tabs. */
export const SECTION_TABS_CSS = `/* Section tabs (src/ui/components/section-tabs.tsx). The whole row on wide
   screens; on narrow ones the first few stay and "More" lists the rest. Each
   tab is in the row and in the menu, and the media queries below show each in
   exactly one place, so nothing scrolls out of sight. */
.section-tabs {
  display: flex; align-items: flex-end; gap: var(--space-1);
  margin-bottom: var(--space-5); border-bottom: 1px solid var(--border);
}
.section-tabs-row { display: flex; gap: var(--space-1); list-style: none; min-width: 0; }
.section-tab {
  display: inline-flex; align-items: center; gap: var(--space-2);
  padding: var(--space-2) var(--space-3); margin-bottom: -1px;
  color: var(--text-muted); font-size: var(--text-base); white-space: nowrap;
  border-bottom: 2px solid transparent; cursor: pointer;
}
.section-tab:hover { color: var(--text-body); text-decoration: none; border-bottom-color: var(--border-strong); }
.section-tabs-more { position: relative; display: none; }
.section-tabs-more > summary { list-style: none; user-select: none; }
.section-tabs-more > summary::-webkit-details-marker { display: none; }
.section-tabs-more[open] > summary { color: var(--text-primary); }
.section-tabs-more[open] > summary .menu-chevron { transform: translateY(2px) rotate(-135deg); }
.section-tabs-panel { left: auto; right: 0; }
.section-tabs-panel .menu-item:not([aria-current="true"]) { padding-left: var(--space-3); }
@media (max-width: 640px) {
  .section-tab { min-height: var(--control-h-touch); padding: 0 var(--space-3); }
  .section-tabs-more { display: block; margin-left: auto; }
  .section-tabs-row > li:nth-child(n + 5) { display: none; }
  .section-tabs-panel > li:nth-child(-n + 4) { display: none; }
}
/* Four tabs do not fit a phone held upright; three do, then two. */
@media (max-width: 480px) {
  .section-tabs-row > li:nth-child(4) { display: none; }
  .section-tabs-panel > li:nth-child(4) { display: list-item; }
}
@media (max-width: 360px) {
  .section-tabs-row > li:nth-child(3) { display: none; }
  .section-tabs-panel > li:nth-child(3) { display: list-item; }
}

`;
