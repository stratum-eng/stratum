// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** The change page: diff file header, costs, reviews, comments, line threads. */
export const CHANGE_PAGE_CSS = `/* Diff file header (diff view) */
.file-header {
  display: flex; justify-content: space-between; align-items: center;
  gap: 0.75rem; flex-wrap: wrap; margin-bottom: 0.75rem;
}
.file-path { color: var(--text-primary); font-size: var(--text-sm); word-break: break-all; }
.diff-label { color: var(--text-body); font-weight: 600; }

/* Costs */
.cost-list { list-style: none; padding: 0; margin: 0; font-size: var(--text-base); color: var(--text-body); }
.cost-list li { padding: 0.2rem 0; }
.eval-cost { margin: var(--space-1) 0 0; font-size: var(--text-sm); color: var(--text-muted); font-variant-numeric: tabular-nums; }

/* Change reviews and comments */
.review-empty { color: var(--text-muted); font-size: var(--text-sm); }
.review-list, .comment-list { list-style: none; padding: 0; margin: 0; }
.review-item {
  display: flex; align-items: baseline; gap: 0.75rem;
  padding: var(--space-2) 0; border-bottom: 1px solid var(--divider); font-size: var(--text-sm); flex-wrap: wrap;
}
.review-reviewer { color: var(--text-body); font-size: var(--text-sm); }
.review-comment { color: var(--text-body); flex: 1; }
.review-time { color: var(--text-muted); font-size: var(--text-xs); margin-left: auto; }
.review-actions { display: flex; gap: 0.5rem; margin-top: 0.75rem; }
.review-help { margin: var(--space-3) 0 0; font-size: var(--text-sm); }
/* The result of an action run in place (SI-87), at the top of its card. */
.action-result { margin: 0 0 var(--space-4); }
.btn[aria-disabled="true"] { cursor: progress; }
/* The other actions while one runs (DESIGN.md › States: disabled is 50%). */
[data-inline-action] .btn[aria-disabled="true"]:not(:has(.spinner-small)) { opacity: 0.5; }
.comment-item { padding: 0.6rem 0; border-bottom: 1px solid var(--divider); }
.comment-meta { display: flex; gap: var(--space-2); align-items: baseline; font-size: var(--text-sm); color: var(--text-muted); }
.comment-body {
  white-space: pre-wrap; word-break: break-word; font-family: inherit;
  margin: var(--space-1) 0 0; color: var(--text-body); font-size: var(--text-base);
}
.comment-form { display: flex; flex-direction: column; gap: 0.5rem; margin-top: 0.75rem; max-width: 560px; }
.comment-form textarea {
  background: var(--bg-card); border: 1px solid var(--border-strong); color: var(--text-primary);
  padding: var(--space-2); border-radius: var(--radius-sm); font-family: inherit;
}
.comment-form button { align-self: flex-start; }
/* A visible label over a single field (DESIGN.md › Form controls). */
.field-label { display: block; color: var(--text-body); font-size: var(--text-sm); }

/* Change page on a phone (SI-24): every row wraps rather than widening the page. */
.change-meta { overflow-wrap: anywhere; }
/* Who a promoted pull request went out as (SI-50): a meta line under the sentence that links it. */
.change-pr-opener { margin-top: calc(-1 * var(--space-2)); font-size: var(--text-sm); color: var(--text-muted); overflow-wrap: anywhere; }
.comment-meta, .review-actions { flex-wrap: wrap; }
.review-item { flex-direction: column; align-items: stretch; gap: 0; }
.review-actions .review-comment-form { flex-basis: 100%; min-width: 0; }
.actor-name { overflow-wrap: anywhere; }

/* Line comment threads (beneath the diff) */
.line-threads { display: flex; flex-direction: column; gap: 1rem; }
.line-thread { border: 1px solid var(--divider); border-radius: var(--radius-md); padding: var(--space-2) var(--space-3); }
.line-thread-resolved { opacity: 0.7; border-color: var(--success-surface); }
.line-thread-header {
  display: flex; gap: 0.6rem; align-items: baseline; flex-wrap: wrap;
  font-size: var(--text-sm); padding-bottom: var(--space-1); border-bottom: 1px solid var(--border);
}
.line-thread-anchor { color: var(--accent-text); text-decoration: none; }
.line-thread-anchor:hover { text-decoration: underline; }
.line-thread-side { color: var(--text-muted); font-size: var(--text-xs); }
.line-thread-replies {
  list-style: none; margin: 0; padding-left: var(--space-6); border-left: 2px solid var(--divider);
}
.line-thread-actions { display: flex; gap: 0.75rem; align-items: flex-end; flex-wrap: wrap; }

`;

/** The changes list. */
export const CHANGES_LIST_CSS = `/* ============================================================================
   Changes list (forge #21): state tabs, author and text filters, rows grouped
   by who the change waits on. Desktop is a five-column grid; at <=640px each
   row stacks (badge and time, title, meta, blocker) so nothing is off-screen.
   ========================================================================== */
.changes-toolbar {
  display: flex; align-items: center; justify-content: space-between;
  gap: var(--space-3); flex-wrap: wrap; margin-bottom: var(--space-6);
}
.changes-states {
  display: inline-flex; border: 1px solid var(--border-control);
  border-radius: var(--radius-sm); overflow: hidden;
}
.changes-states a {
  display: inline-flex; align-items: center; gap: var(--space-2);
  /* The group's own 1px border makes it a control's height overall. */
  min-height: calc(var(--control-h) - 2px); padding: 0 var(--space-3);
  color: var(--text-body); border-right: 1px solid var(--border-control);
  transition: background-color var(--duration-fast) var(--ease-out);
}
.changes-states a:last-child { border-right: 0; }
.changes-states a:hover { background: var(--bg-hover); color: var(--text-primary); text-decoration: none; }
.changes-states a[aria-current="page"] { background: var(--bg-raised); color: var(--text-primary); font-weight: var(--weight-medium); }
/* Inset ring: the default outline would be clipped by the group's overflow. */
.changes-states a:focus-visible { outline-offset: -2px; }
.changes-state-count { color: var(--text-muted); font-size: var(--text-sm); font-variant-numeric: tabular-nums; font-weight: var(--weight-regular); }
.changes-filters { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.changes-search { display: flex; align-items: center; gap: var(--space-2); }
.changes-search-label { color: var(--text-muted); font-size: var(--text-sm); }
.changes-search input { width: 14rem; }
.changes-filtered { color: var(--text-muted); font-size: var(--text-sm); margin: calc(-1 * var(--space-3)) 0 var(--space-6); }

.change-group { margin-bottom: var(--space-8); }
.change-group-head { display: flex; align-items: baseline; gap: var(--space-2); margin-bottom: var(--space-1); }
.change-group-head h2 { font-size: var(--text-md); font-weight: var(--weight-bold); line-height: var(--leading-tight); }
.change-group-count { color: var(--text-muted); font-variant-numeric: tabular-nums; }
.change-group-hint { color: var(--text-muted); font-size: var(--text-sm); margin-bottom: var(--space-3); max-width: var(--prose-max); }

.change-list { list-style: none; background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius-md); }
.change-row {
  position: relative;
  display: grid; grid-template-columns: 10rem minmax(0, 1fr) 8rem 9rem 5.5rem;
  gap: var(--space-4); align-items: start;
  padding: var(--space-3) var(--space-4);
  border-bottom: 1px solid var(--border);
  transition: background-color var(--duration-fast) var(--ease-out);
}
.change-row:last-child { border-bottom: 0; }
.change-row:first-child { border-radius: var(--radius-md) var(--radius-md) 0 0; }
.change-row:last-child { border-radius: 0 0 var(--radius-md) var(--radius-md); }
.change-row:only-child { border-radius: var(--radius-md); }
.change-row:hover { background: var(--bg-raised); }
.change-row-status .badge { vertical-align: top; }
.change-row-title {
  color: var(--text-primary); font-weight: var(--weight-medium);
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  overflow-wrap: anywhere;
}
.change-row-title:hover { color: var(--text-primary); }
/* The whole row opens the change; the title keeps the global focus ring. */
.change-row-title::after { content: ""; position: absolute; inset: 0; }
.change-row-meta {
  display: flex; flex-wrap: wrap; align-items: baseline;
  margin-top: var(--space-1); font-size: var(--text-sm); color: var(--text-muted);
}
.change-row-mi { white-space: nowrap; }
.change-row-mi + .change-row-mi::before { content: "·"; color: var(--text-faint); margin: 0 var(--space-2); }
/* The workspace is its own token: never joined to the title, never broken mid-name on desktop. */
.change-row-ws { color: var(--text-body); max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.change-agent-tag {
  margin-left: var(--space-1); padding: 0 var(--space-1);
  font-size: var(--text-xs); color: var(--text-muted);
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
}
.change-row-blocker { margin-top: var(--space-1); font-size: var(--text-sm); }
.change-row-blocker-warn { color: var(--warning-text); }
.change-row-blocker-info { color: var(--text-body); }
.change-row-gates, .change-row-pr, .change-row-when { font-size: var(--text-sm); white-space: nowrap; font-variant-numeric: tabular-nums; }
.change-row-gates { color: var(--text-body); }
.change-row-when { color: var(--text-muted); text-align: right; }
.change-gates-ok { color: var(--success-text); }
.change-gates-bad { color: var(--danger-text); }
.change-gates-run { color: var(--accent-text); }
.change-row-none { color: var(--text-muted); }
/* Above the row's link, so it opens GitHub rather than the change. */
.change-pr { position: relative; z-index: 1; }
/* The PR link with its GitHub review state under it (SI-243). */
.change-pr-state { display: inline-flex; flex-direction: column; align-items: flex-start; gap: var(--space-1); }
.change-row-meta .change-pr-state { flex-direction: row; align-items: center; gap: var(--space-2); }
.changes-review-filter-on { background: var(--bg-raised); color: var(--text-primary); font-weight: var(--weight-medium); }
.change-row-phone { display: none; }
.changes-pages { display: flex; justify-content: center; gap: var(--space-2); margin-top: var(--space-6); }

@media (max-width: 960px) {
  .change-row { grid-template-columns: 9rem minmax(0, 1fr) 7.5rem 5.5rem; }
  .change-row-pr { display: none; }
  .change-row-meta .change-row-phone:has(.change-pr) { display: inline; }
}

@media (max-width: 640px) {
  .changes-toolbar { flex-direction: column; align-items: stretch; gap: var(--space-2); }
  /* Four equal cells, the count under the label, so "Merged 128" fits at 320px. */
  .changes-states { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .changes-states a {
    flex-direction: column; justify-content: center; gap: 0;
    min-height: var(--control-h-touch); padding: var(--space-1); line-height: var(--leading-tight);
  }
  .changes-filters { flex-direction: column; align-items: stretch; }
  .changes-author .menu-summary { width: 100%; justify-content: space-between; min-height: var(--control-h-touch); }
  .changes-search { width: 100%; }
  /* A zero basis: a field's intrinsic width (about 20 characters) would
     otherwise set the form's minimum and push the page sideways at 320px. */
  .changes-search input { flex: 1 1 0; width: 0; min-width: 0; }
  .changes-search .btn { min-height: var(--control-h-touch); }
  .changes-filtered { margin-top: 0; }
  .change-row { grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-1) var(--space-3); padding: var(--space-3); }
  .change-row-status { grid-column: 1; grid-row: 1; }
  .change-row-when { grid-column: 2; grid-row: 1; }
  .change-row-main { grid-column: 1 / -1; grid-row: 2; }
  .change-row-gates, .change-row-pr { display: none; }
  .change-row-meta .change-row-phone { display: inline; }
  /* The workspace gets its own line, so the meta after it never runs off the edge. */
  .change-row-ws { flex-basis: 100%; white-space: normal; overflow-wrap: anywhere; }
  .change-row-ws + .change-row-mi::before { content: none; margin: 0; }
  .change-pr { display: inline-block; padding: var(--space-1) 0; }
}

`;
