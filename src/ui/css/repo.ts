// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** The repo file tree. */
export const FILE_TREE_CSS = `/* File Tree */
.file-tree { font-family: 'JetBrains Mono', monospace; font-size: var(--text-sm); }
.file-tree-dir { border: none; }
.file-tree-dir > summary {
  cursor: pointer;
  list-style: none;
  padding: 0.25rem 0;
  color: var(--text-body);
  user-select: none;
}
.file-tree-dir > summary::before { content: "▶  "; font-size: var(--text-xs); }
.file-tree-dir[open] > summary::before { content: "▼  "; font-size: var(--text-xs); }
.file-tree-dir > summary::-webkit-details-marker { display: none; }
.file-tree-dir > summary::marker { content: ""; }
.file-tree-children { padding-left: 1.25rem; }
.file-tree-file { padding: 0.2rem 0; }
.file-tree-file a { color: var(--text-body); text-decoration: none; display: block; }
.file-tree-file a:hover { color: var(--text-primary); text-decoration: underline; }
.file-tree-notice { font-size: var(--text-sm); color: var(--text-muted); margin-top: var(--space-3); font-style: italic; }
.file-tree-controls { margin-bottom: 0.5rem; }
.file-tree-toggle-btn { background: none; border: none; color: var(--accent-text); font-size: var(--text-sm); cursor: pointer; padding: 0; font-family: inherit; }
.file-tree-toggle-btn:hover { color: var(--accent-text-hover); text-decoration: underline; }

`;

/** The file viewer, the repo page layout, READMEs, Markdown alerts, callouts and the CLI hint. */
export const REPO_PAGE_CSS = `/* File Viewer */
.file-viewer-breadcrumb {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
  align-items: center;
  font-family: 'JetBrains Mono', monospace;
  font-size: var(--text-sm);
  margin-bottom: 0;
  color: var(--text-muted);
}
.file-viewer-breadcrumb a { color: var(--accent-text); text-decoration: none; }
.file-viewer-breadcrumb a:hover { text-decoration: underline; }
.file-viewer-breadcrumb .sep { color: var(--text-faint); }
.file-viewer-breadcrumb-current { color: var(--text-primary); }
.file-viewer-content { padding: 0; overflow: hidden; }
.file-viewer-content pre {
  margin: 0;
  padding: 1rem;
  overflow-x: auto;
  white-space: pre;
  font-family: 'JetBrains Mono', monospace;
  font-size: var(--text-sm);
  color: var(--text-body);
  line-height: 1.6;
  background: var(--bg-panel);
}
.file-viewer-message { padding: var(--space-6); color: var(--text-muted); font-style: italic; font-size: var(--text-sm); margin: 0; }
.file-viewer-message a { color: var(--accent-text); font-style: normal; }
/* An image file shows as itself, centred on the panel, never wider than it, with its download under it. */
.file-viewer-image { display: flex; flex-direction: column; align-items: center; gap: var(--space-3); padding: var(--space-6); background: var(--bg-panel); }
.file-viewer-image img { max-width: 100%; height: auto; }
.file-viewer-image a { color: var(--accent-text); font-size: var(--text-sm); }

/* Repo page two-column layout */
.repo-layout {
  display: grid;
  grid-template-columns: 260px 1fr;
  gap: 1rem;
  align-items: start;
}

.repo-sidebar { position: sticky; top: 1rem; }
.repo-main { min-width: 0; }

@media (max-width: 700px) {
  .repo-layout { grid-template-columns: 1fr; }
  .repo-sidebar { position: static; }
}

/*
 * Rendered Markdown: READMEs, Markdown files, issue bodies, comments, change
 * descriptions and review text all come through renderMarkdown() and wear this
 * one class (DESIGN.md, "Markdown"). Running text is in the prose face and
 * stops at 72ch; code and tables may use the full width.
 */
.readme-card h2 { margin-bottom: var(--space-4); }
.markdown-body { overflow-wrap: anywhere; min-width: 0;
  font-family: var(--font-prose); font-size: var(--text-base); line-height: var(--leading-prose); color: var(--text-body);
}
.markdown-body > :first-child { margin-top: 0; }
.markdown-body > :last-child { margin-bottom: 0; }
.markdown-body :where(p, li, dd, blockquote, .md-alert, h1, h2, h3, h4, h5, h6) { max-width: var(--prose-max); }
.markdown-body :where(h1, h2, h3, h4, h5, h6) {
  font-family: var(--font-prose); color: var(--text-primary); line-height: var(--leading-tight);
  text-wrap: balance; margin: var(--space-6) 0 var(--space-2); scroll-margin-top: var(--space-4);
}
.markdown-body h1 { font-size: var(--text-xl); padding-bottom: var(--space-2); border-bottom: 1px solid var(--divider); }
.markdown-body h2 { font-size: var(--text-lg); padding-bottom: var(--space-1); border-bottom: 1px solid var(--divider); }
.markdown-body h3 { font-size: var(--text-md); }
.markdown-body :where(h4, h5, h6) { font-size: var(--text-base); }
/* A README renders two levels down (# is an <h3>): the card's "README" is the
   <h2> it sits under and the project is the page's <h1> (SI-25). Its headings
   keep the look their Markdown level had. */
.readme-card .markdown-body h3 { font-size: var(--text-xl); padding-bottom: var(--space-2); border-bottom: 1px solid var(--divider); }
.readme-card .markdown-body h4 { font-size: var(--text-lg); padding-bottom: var(--space-1); border-bottom: 1px solid var(--divider); }
.readme-card .markdown-body h5 { font-size: var(--text-md); }
.markdown-body p { margin: var(--space-3) 0; text-wrap: pretty; }
.markdown-body a { color: var(--accent-text); text-decoration: underline; text-underline-offset: 0.15em; }
.markdown-body a:hover { color: var(--accent-text-hover); }
/* A badge row ([![CI](…)](…)) is a row of pictures, not underlined text. */
.markdown-body a:has(> img) { text-decoration: none; }
.markdown-body code {
  font-family: var(--font-mono); font-size: 0.875em; /* design-exception: relative to the line it sits in */
  background: var(--bg-raised); padding: var(--space-0-5) var(--space-1); border-radius: var(--radius-sm); color: var(--text-primary);
}
.markdown-body pre {
  background: var(--bg-panel); border: 1px solid var(--border); border-radius: var(--radius-md);
  padding: var(--space-3) var(--space-4); overflow-x: auto; margin: var(--space-3) 0;
  font-family: var(--font-mono); font-size: var(--text-sm); line-height: var(--leading-normal);
  white-space: pre; overflow-wrap: normal;
}
.markdown-body pre code { background: none; padding: 0; font-size: inherit; color: var(--text-body); border-radius: 0; }
.markdown-body blockquote {
  border-left: 3px solid var(--border-strong); margin: var(--space-3) 0;
  padding: 0 0 0 var(--space-4); color: var(--text-muted);
}
.markdown-body :where(ul, ol) { padding-left: var(--space-6); margin: var(--space-3) 0; }
.markdown-body li { margin: var(--space-1) 0; }
.markdown-body li > :where(ul, ol) { margin: var(--space-1) 0; }
.markdown-body li:has(> input[type="checkbox"]) { list-style: none; margin-left: calc(-1 * var(--space-6)); padding-left: var(--space-1); }
.markdown-body li > input[type="checkbox"] {
  width: 1rem; height: 1rem; margin: 0 var(--space-2) 0 0; vertical-align: -0.15em; cursor: default;
}
.markdown-body table { display: block; overflow-x: auto; border-collapse: collapse; font-size: var(--text-sm); margin: var(--space-3) 0; }
.markdown-body th { background: var(--bg-raised); color: var(--text-primary); font-weight: var(--weight-medium); text-align: left; padding: var(--space-2) var(--space-3); border: 1px solid var(--border-strong); }
.markdown-body td { padding: var(--space-2) var(--space-3); border: 1px solid var(--border-strong); color: var(--text-body); }
.markdown-body img { max-width: 100%; height: auto; border-radius: var(--radius-sm); vertical-align: middle; }
.markdown-body hr { border: none; border-top: 1px solid var(--divider); margin: var(--space-6) 0; }
.markdown-body details { margin: var(--space-3) 0; }
.markdown-body summary { cursor: pointer; color: var(--text-muted); }

/* GitHub alerts (> [!NOTE]): a callout in the status color its meaning maps to. */
.md-alert {
  --md-alert-color: var(--accent-text);
  margin: var(--space-4) 0; padding: var(--space-2) var(--space-4);
  border-left: 3px solid var(--md-alert-color); color: var(--text-body);
}
.md-alert > :last-child { margin-bottom: 0; }
.md-alert p { margin: var(--space-2) 0; }
.md-alert .md-alert-title {
  margin: 0 0 var(--space-1); color: var(--md-alert-color);
  font-family: var(--font-mono); font-size: var(--text-sm); font-weight: var(--weight-bold);
}
.md-alert-tip { --md-alert-color: var(--success-text); }
.md-alert-warning { --md-alert-color: var(--warning-text); }
.md-alert-caution { --md-alert-color: var(--danger-text); }

/* Callout: a result or caution about what is next to it, in the status color
   its meaning maps to. Same look as a Markdown alert (.md-alert); used outside
   rendered Markdown, e.g. the import size check on the new-project form. */
.callout {
  --callout-color: var(--accent-text);
  margin: 0 0 var(--space-5); padding: var(--space-2) var(--space-4);
  border-left: 3px solid var(--callout-color); color: var(--text-body);
  font-size: var(--text-base); line-height: var(--leading-prose);
}
.callout-warning { --callout-color: var(--warning-text); }
.callout-danger { --callout-color: var(--danger-text); }
.callout-success { --callout-color: var(--success-text); }
.callout p { margin: var(--space-2) 0; }
.callout .callout-title {
  margin: 0 0 var(--space-1); color: var(--callout-color);
  font-family: var(--font-mono); font-size: var(--text-sm); font-weight: var(--weight-bold);
}
.callout .callout-subtitle {
  margin: var(--space-3) 0 var(--space-1); color: var(--text-primary);
  font-family: var(--font-mono); font-size: var(--text-sm); font-weight: var(--weight-bold);
}
.callout-list { margin: var(--space-1) 0; padding-left: var(--space-5); }
.callout-list li { margin: var(--space-1) 0; overflow-wrap: anywhere; }

/* user-select: all lets one click grab the whole command — no copy button, no JS. */
.cli-hint {
  display: inline-block; text-align: left; margin: 0.75rem auto 0.25rem;
  padding: 0.7rem 1rem; background: var(--bg-panel);
  border: 1px solid var(--border); border-radius: var(--radius-md);
  font-size: var(--text-sm); line-height: 1.7; color: var(--text-body);
  user-select: all; overflow-x: auto; max-width: 100%; white-space: pre;
}

.webhook-events { border: none; padding: 0; display: flex; flex-direction: column; gap: 0.4rem; }
.webhook-events legend { font-size: var(--text-sm); color: var(--text-body); padding: 0; margin-bottom: var(--space-1); }
.webhook-events-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 0.25rem 1rem; padding-left: 1.4rem;
}
.webhook-events .checkbox-label { font-size: var(--text-sm); }

.token-reveal-row { display: flex; gap: 0.5rem; align-items: stretch; flex-wrap: wrap; }
.token-reveal-row .settings-token { flex: 1; min-width: 240px; }

`;

/** A Markdown file in the file viewer. */
export const MARKDOWN_FILE_CSS = `/* A Markdown file opens rendered; its source is one disclosure below. */
.file-viewer-markdown { padding: var(--space-5); }
.file-viewer-source { padding: 0; }
.file-viewer-source > summary {
  display: flex; align-items: center; min-height: var(--control-h); padding: 0 var(--space-5);
  color: var(--text-muted); font-size: var(--text-sm); cursor: pointer;
}
.file-viewer-source > summary:hover { color: var(--text-body); }
.file-viewer-source[open] > summary { border-bottom: 1px solid var(--border); }
.file-viewer-source pre { margin: 0; padding: var(--space-4) var(--space-5); overflow-x: auto; font-size: var(--text-sm); }
@media (max-width: 640px) {
  .file-viewer-markdown { padding: var(--space-4); }
  .file-viewer-source > summary { min-height: var(--control-h-touch); padding: 0 var(--space-4); }
}
`;

/** The repo sync line and the commit table. */
export const REPO_SYNC_LINE_CSS = `/* Repo sync line: where the project syncs from and how it stands, one line
   under the header (SI-16). */
.repo-sync-line {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-3);
  margin: 0 0 var(--space-4); font-size: var(--text-sm); color: var(--text-body);
}
.repo-sync-line a { color: var(--accent-text); overflow-wrap: anywhere; }
.repo-sync-when { color: var(--text-muted); }
.repo-sync-error { flex-basis: 100%; margin: 0; color: var(--error-text-soft); overflow-wrap: anywhere; }

/* Commit table */
.commit-table { table-layout: fixed; width: 100%; }
.commit-sha { width: 72px; font-size: var(--text-sm); color: var(--text-muted); }
.commit-message { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 0; }
.commit-author { width: 160px; font-size: var(--text-sm); color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.commit-date { width: 7rem; font-size: var(--text-sm); color: var(--text-muted); text-align: right; }
/* At <=640px the commit table stacks (.table-stack): message first, then SHA, author and date. */

`;

/** The repo page's too-large notice: the clone command scrolls rather than overflowing a phone. */
export const REPO_TOO_LARGE_CSS = `.repo-too-large-notice pre {
  margin: var(--space-3) 0 0; overflow-x: auto; font-size: var(--text-sm);
}
`;

/** The repo page's refresh notice. */
export const REPO_BEHIND_CSS = `/* Repo page: the cached view is of an earlier commit and a refresh is running.
   Informational, not a warning — nothing is wrong, the page is catching up. */
.repo-behind-notice {
  display: block; margin-bottom: 1rem; padding: 0.6rem 1rem;
  border: 1px solid var(--border-strong); border-radius: var(--radius-md);
  color: var(--text-muted); font-size: var(--text-sm);
}
`;
