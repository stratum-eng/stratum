// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** Syntax highlighting and the diff viewer. */
export const DIFF_CSS = `/* Syntax highlighting (server-side lexer) */
.tok-comment { color: var(--syntax-comment); font-style: italic; }
.tok-string { color: var(--syntax-string); }
.tok-number { color: var(--syntax-number); }
.tok-keyword { color: var(--syntax-keyword); }

/* Diff viewer */
.diff-view { display: flex; flex-direction: column; gap: 0.75rem; }
.diff-empty { color: var(--text-muted); font-size: var(--text-sm); }
.diff-file { border: 1px solid var(--border-strong); border-radius: var(--radius-md); overflow: hidden; }
.diff-file-header {
  display: flex; justify-content: space-between; align-items: baseline; gap: 1rem;
  padding: var(--space-2) var(--space-3); background: var(--bg-raised); cursor: pointer;
  font-family: var(--font-mono); font-size: var(--text-sm);
}
.diff-file-path { color: var(--text-primary); word-break: break-all; }
.diff-file-stats { flex-shrink: 0; }
.diff-stat-add { color: var(--success-text); }
.diff-stat-del { color: var(--danger-text); }
.diff-file-body {
  margin: 0; padding: 0.5rem 0; overflow-x: auto;
  font-size: var(--text-sm); line-height: 1.5; background: var(--bg-panel);
}
.diff-line { display: block; padding: 0 0.75rem; white-space: pre; }
.diff-lineno {
  display: inline-block; width: 3em; text-align: right; padding-right: 0.75em;
  /* Line numbers are content, not decoration — readers use them to find the
     line a comment anchors to — so they need the 4.5:1 body-text ratio.
     --diff-gutter-text on --bg-panel is about 5.6:1. */
  color: var(--diff-gutter-text); user-select: none;
}
.diff-line:target { background: var(--accent-surface); outline: 1px solid var(--accent-text); }
.diff-add { background: var(--diff-add-bg); color: var(--diff-add-text); }
.diff-del { background: var(--diff-del-bg); color: var(--diff-del-text); }
.diff-hunk { color: var(--accent-text); background: var(--bg-raised); }
.diff-meta { color: var(--text-muted); font-style: italic; }

/* Present for assistive tech, removed from the visual layout. */
.visually-hidden {
  position: absolute; width: 1px; height: 1px; margin: -1px;
  padding: 0; border: 0; clip-path: inset(50%); overflow: hidden;
  white-space: nowrap;
}

/* Unified/split toggle: hidden checkbox + sibling selectors, no client JS.
   The instant client-side switch (vs. GitHub's full reload) is deliberate. */
.diff-split-toggle { position: absolute; opacity: 0; pointer-events: none; }
.diff-split-label {
  align-self: flex-end; cursor: pointer; user-select: none;
  font-size: var(--text-sm); color: var(--accent-text); border: 1px solid var(--border-strong);
  border-radius: var(--radius-md); padding: var(--space-1) var(--space-2); background: var(--bg-raised);
}
.diff-split-label:hover { border-color: var(--accent-text); }
.diff-split-toggle:focus-visible ~ .diff-split-label { outline: 2px solid var(--accent-text); outline-offset: 2px; }
.diff-label-split { display: none; }
.diff-split-toggle:checked ~ .diff-split-label .diff-label-unified { display: none; }
.diff-split-toggle:checked ~ .diff-split-label .diff-label-split { display: inline; }

/* Split view: hidden until the toggle is checked, then replaces unified. */
.diff-split { display: none; }
/* Two columns of code don't fit a phone: the toggle is offered only above
   960px, and a split chosen on a wide window falls back to unified below it. */
@media (max-width: 960px) {
  .diff-split-label { display: none; }
}
@media (min-width: 961px) {
  .diff-split-toggle:checked ~ .diff-file .diff-file-body { display: none; }
  .diff-split-toggle:checked ~ .diff-file .diff-split {
    display: table; width: 100%; table-layout: fixed; border-collapse: collapse;
    font-family: var(--font-mono); font-size: var(--text-sm); line-height: 1.5;
    background: var(--bg-panel);
  }
}
.diff-cell {
  width: 50%; padding: 0 0.75rem; white-space: pre-wrap; word-break: break-all;
  vertical-align: top; border-left: 1px solid var(--border);
}
.diff-cell:first-child { border-left: none; }

`;
