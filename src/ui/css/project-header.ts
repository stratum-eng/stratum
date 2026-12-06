// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** The project header: crumb and project tabs. */
export const PROJECT_HEADER_CSS = `/* The crumb is the page's <h1> on section pages (SI-25) and a <p> on pages
   with a title of their own; both read as the crumb, not as a heading. */
.project-crumb-title {
  display: flex; align-items: baseline; gap: var(--space-2); flex-wrap: wrap;
  font-size: var(--text-lg); font-weight: 400; line-height: var(--leading-tight);
}
.project-crumb-namespace { color: var(--text-muted); }
.project-crumb-sep { color: var(--text-faint); }
.project-crumb-name { font-weight: 700; color: var(--text-primary); }
.project-crumb-name:hover { color: var(--accent-text); text-decoration: none; }
/*
 * Project tabs (DESIGN.md, "Tabs"). Every tab is inline above 640px; on a
 * phone the first four stay and the rest move into a "More" <details> menu,
 * with the active tab always among the four. No invisible scroller.
 */
.project-tabs {
  display: flex; align-items: stretch; gap: 0; border-bottom: 1px solid var(--border);
}
.project-tab {
  display: inline-flex; align-items: center; min-height: var(--control-h);
  padding: 0 var(--space-3); color: var(--text-muted); font-size: var(--text-base);
  border-bottom: 2px solid transparent; margin-bottom: -1px; white-space: nowrap;
  transition: color var(--duration-fast), border-color var(--duration-fast);
}
.project-tab:hover { color: var(--text-body); text-decoration: none; }
.project-tab-active { color: var(--text-primary); border-bottom-color: var(--accent-text); }
/* "More" is a tab that opens the shared menu (see "Menus" below); the extra
   class outranks .menu's own display. */
.project-tabs .project-tabs-more { display: none; }
.project-tabs-more-summary { cursor: pointer; list-style: none; user-select: none; gap: var(--space-2); }
.project-tabs-more-summary::-webkit-details-marker { display: none; }
.project-tabs-more[open] > .project-tabs-more-summary { color: var(--text-primary); }
.project-tabs-more[open] > .project-tabs-more-summary .menu-chevron { transform: translateY(2px) rotate(-135deg); }
/* Inset, so the tab row's edge does not cut the ring. */
.project-tabs-more-summary:focus-visible { outline-offset: -2px; }

/* The fourth tab moves into "More" only on the narrowest phones. */
.project-tabs-more .menu-item-narrow { display: none; }

@media (max-width: 640px) {
  .project-tab { min-height: var(--control-h-touch); padding: 0 var(--space-2); min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .project-tab-overflow { display: none; }
  .project-tabs .project-tabs-more { display: flex; flex: none; margin-left: auto; }
}
@media (max-width: 389px) {
  .project-tab-overflow-narrow { display: none; }
  .project-tabs-more .menu-item-narrow { display: list-item; }
}

/*
 * The branch picker (DESIGN.md, "Pickers") is the shared menu: its summary
 * names the branch on screen and keeps a long name to one line.
 */
.ref-picker .menu-summary { max-width: 16rem; }
.ref-picker-current { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ref-picker .menu-panel { left: auto; right: 0; min-width: 16rem; max-height: none; max-width: min(28rem, calc(100vw - 2 * var(--space-4))); }
.ref-picker .menu-item { overflow: hidden; text-overflow: ellipsis; }

@media (max-width: 640px) {
  .ref-picker .menu-panel { left: 0; right: auto; }
}

`;
