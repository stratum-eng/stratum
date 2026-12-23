// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** Badges, buttons, empty states, the signed-out home and small shared lists. */
export const COMPONENTS_CSS = `/* Sentence case, xs/500 (DESIGN.md "Badges"). */
.badge {
  display: inline-block;
  white-space: nowrap;
  padding: var(--space-0-5) var(--space-2);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  line-height: var(--leading-tight);
  background: var(--bg-raised);
  color: var(--text-muted);
}
.badge-open     { background: var(--info-surface); color: var(--info-text); }
.badge-approved { background: var(--success-surface); color: var(--success-text); }
.badge-merged   { background: var(--merged-surface); color: var(--merged-text); }
.badge-rejected { background: var(--danger-surface); color: var(--error-text); }
.badge-public   { background: var(--success-surface); color: var(--success-text); margin-left: var(--space-2); font-size: var(--text-xs); }
/* Whose namespace a project is in, beside its name (SI-252): neutral, like a label. */
.badge-owner    { margin-left: var(--space-2); font-size: var(--text-xs); }

/* Status badges (sync + import cards) */
.badge-info     { background: var(--info-surface); color: var(--info-text); }
.badge-success  { background: var(--success-surface); color: var(--success-text); }
.badge-warning  { background: var(--warning-surface); color: var(--warning-text); }
/* An AI review that produced no verdict (SI-103): neutral, neither passed nor failed. */
.badge-incomplete { background: var(--bg-raised); color: var(--text-muted); }
.badge-error    { background: var(--danger-surface); color: var(--error-text); }
.badge-resolved { background: var(--success-surface); color: var(--success-text); }
.badge-conflict { background: var(--warning-surface); color: var(--warning-text); }

/* README styling */
.readme-card {
  background: var(--bg-panel);
  border: 1px solid var(--border);
}

.btn {
  /* One shape for every button and button-styled link: a fixed control
     height with the label centred in it. Flex, not inline-block, so a link
     centres its label the way a <button> does, including at the 44px phone
     height (an inline-block link sat its text at the top of the box). */
  display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2);
  min-height: var(--control-h);
  padding: var(--space-1) var(--space-3);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-sm);
  background: var(--bg-raised);
  color: var(--text-primary);
  font-family: inherit;
  font-size: var(--text-base);
  font-weight: var(--weight-medium);
  cursor: pointer;
  text-decoration: none;
  line-height: var(--leading-tight);
  transition: background-color var(--duration-fast) var(--ease-out), border-color var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out);
}
.btn:hover { background: var(--bg-hover); border-color: var(--border-hover); color: var(--text-primary); text-decoration: none; }
/* The one primary action per region: a solid fill, the most prominent control on the page. */
.btn-primary { background: var(--accent-solid); border-color: var(--accent-solid); color: var(--text-on-accent); }
.btn-primary:hover { background: var(--accent-solid-hover); border-color: var(--accent-solid-hover); color: var(--text-on-accent); }
.btn-danger  { background: var(--danger-surface); border-color: var(--danger-border); color: var(--danger-text); }
.btn-danger:hover  { background: var(--danger-surface); border-color: var(--danger-text); color: var(--danger-text-soft); }
/* After the base rule, which sets the desktop height: every button is a 44px target on a phone. */
@media (max-width: 640px) { .btn { min-height: var(--control-h-touch); } }

.empty-state { padding: 2rem 0; color: var(--text-muted); text-align: center; }
.empty-state-hint { margin-top: var(--space-2); font-size: var(--text-sm); color: var(--text-muted); }
/* The one next action an empty state offers sits clear of the sentence above it. */
.empty-state > .btn { margin-top: var(--space-4); }

/* The signed-out home: what Stratum is, in a line, and the ways in. */
.welcome { max-width: var(--prose-max); padding: var(--space-6) 0; }
.welcome-title {
  font-size: var(--text-xl); font-weight: var(--weight-bold); line-height: var(--leading-tight);
  margin-bottom: var(--space-4);
}
.welcome-lead { color: var(--text-body); }
.welcome-lead + .welcome-lead { margin-top: var(--space-3); }
.welcome-actions { display: flex; flex-wrap: wrap; gap: var(--space-3); margin-top: var(--space-6); }

/* The dashboard's org invites and what the last Join or Decline did (SI-246). */
.dashboard-notice, .dashboard-invites { margin-bottom: var(--space-6); }
.dashboard-invites { display: grid; gap: var(--space-3); }
.dashboard-invite > p:first-child { color: var(--text-body); margin-bottom: var(--space-2); overflow-wrap: anywhere; }
/* The empty dashboard's team setup: the shared numbered steps under a heading (SI-270). */
.dashboard-setup { max-width: var(--prose-max); margin: 0 auto; }
.dashboard-setup-title {
  font-size: var(--text-lg); font-weight: var(--weight-bold); line-height: var(--leading-tight);
  margin-bottom: var(--space-2);
}
.dashboard-setup-intro { color: var(--text-muted); margin-bottom: var(--space-4); }
/* The project page's setup card (SI-449): a heading with Dismiss beside it, then the steps. */
.project-setup { margin-top: var(--space-4); }
.project-setup-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); }
.project-setup-title { font-size: var(--text-lg); font-weight: var(--weight-bold); }
.project-setup-intro { color: var(--text-muted); margin: var(--space-2) 0 var(--space-4); max-width: var(--prose-max); }
.project-setup .setup-steps { margin-bottom: 0; }
/* A member's role on an org's members page: a select and its Save, on one line (SI-247). */
.role-form { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
/* An org's teams on its members page (SI-281): one block per team, its
   members one to a line with Remove beside each, then add and delete. */
.team { padding: var(--space-3) 0; border-top: 1px solid var(--border); }
.team:first-of-type { border-top: 0; }
.team h3 { display: flex; align-items: center; gap: var(--space-2); margin: 0 0 var(--space-2); }
.team-members { list-style: none; margin: 0 0 var(--space-2); padding: 0; }
.team-members li { display: flex; align-items: center; gap: var(--space-2); min-height: var(--control-h); }
.team-actions { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-3); align-items: center; }
.inline-form { display: inline; }

.file-list { list-style: none; }
.file-item { padding: var(--space-1) 0; border-bottom: 1px solid var(--border); font-size: var(--text-sm); color: var(--text-body); }
.file-item:last-child { border-bottom: none; }

/* The value column may hold an email at 320px: it must shrink and wrap, never overflow the card. */
.detail-list { display: grid; grid-template-columns: minmax(6rem, 140px) minmax(0, 1fr); gap: 0.4rem 1rem; }
.detail-list dt { color: var(--text-muted); font-size: var(--text-sm); }
.detail-list dd { color: var(--text-body); overflow-wrap: anywhere; }

.action-row { display: flex; gap: 0.75rem; margin-top: 1rem; }
/* A destructive action, after a divider and apart from the next step (SI-15). */
.action-row-apart { padding-top: 1rem; border-top: 1px solid var(--divider); }

.issue-list { margin-top: 0.35rem; padding-left: 1rem; color: var(--error-text-soft); }
/* Issues on a run that passed are notes, not failures (SI-15). */
.issue-list-note { color: var(--text-muted); }
/* Mark useful / Mark wrong under an AI review finding (SI-263): quiet, in the body tone. */
.finding-feedback {
  display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--space-2);
  margin: var(--space-1) 0 var(--space-2); color: var(--text-body);
}
.finding-wrong > summary { list-style: none; }
.finding-wrong > summary::-webkit-details-marker { display: none; }
.finding-wrong-form {
  display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-top: var(--space-2);
}
.finding-wrong-form label, .finding-feedback-state { font-size: var(--text-sm); color: var(--text-muted); }
.finding-feedback-state { align-self: center; }
/* Files a review that didn't finish left unreviewed (SI-114): a fact, not a finding. */
.unreviewed-files { margin-top: 0.35rem; color: var(--text-muted); }
.unreviewed-files p { margin: 0; }
.unreviewed-list { margin-top: 0.2rem; padding-left: 1rem; }
.unreviewed-files summary { cursor: pointer; }

.mono { font-family: 'JetBrains Mono', monospace; }
.text-muted { color: var(--text-muted); }
.commit-list { list-style: none; padding: 0; margin: 0.5rem 0 1rem; display: grid; gap: 0.25rem; }
.commit-list li { overflow-wrap: anywhere; }
.earlier-runs { margin-top: 1rem; }
.earlier-runs summary { cursor: pointer; color: var(--text-muted); }
.earlier-runs > div { margin-top: 0.75rem; }

`;

/** Menus, form actions and times. */
export const MENUS_CSS = `/* ============================================================================
   Menus: a <details> whose panel is a list of links (DESIGN.md "Pickers").
   Works with no script; the panel is the one shadowed surface.
   ========================================================================== */
.menu { position: relative; display: inline-block; }
.menu-summary {
  list-style: none; cursor: pointer; user-select: none;
  display: inline-flex; align-items: center; gap: var(--space-2);
  min-height: var(--control-h); padding: 0 var(--space-3);
  background: var(--bg-raised); color: var(--text-primary);
  border: 1px solid var(--border-control); border-radius: var(--radius-sm);
  font-size: var(--text-base); white-space: nowrap;
  transition: background-color var(--duration-fast) var(--ease-out), border-color var(--duration-fast) var(--ease-out);
}
.menu-summary::-webkit-details-marker { display: none; }
.menu-summary:hover { background: var(--bg-hover); border-color: var(--border-hover); }
/* The chevron is drawn, like the select's, so it matches every control. */
.menu-chevron {
  width: var(--space-2); height: var(--space-2);
  border-right: 1.5px solid var(--text-muted); border-bottom: 1.5px solid var(--text-muted);
  transform: translateY(-2px) rotate(45deg);
}
.menu[open] > .menu-summary .menu-chevron { transform: translateY(2px) rotate(-135deg); }
.menu-panel {
  position: absolute; z-index: 10; top: calc(100% + var(--space-1)); left: 0;
  min-width: 12rem; max-height: 20rem; overflow-y: auto;
  list-style: none; padding: var(--space-1) 0;
  background: var(--bg-overlay); border-radius: var(--radius-md); box-shadow: var(--shadow-overlay);
}
.menu-item {
  display: block; padding: var(--space-2) var(--space-3);
  color: var(--text-body); white-space: nowrap;
}
.menu-item:hover { background: var(--bg-hover); color: var(--text-primary); text-decoration: none; }
.menu-item[aria-current="true"] { color: var(--text-primary); font-weight: var(--weight-medium); }
.menu-item[aria-current="true"]::before { content: "✓"; color: var(--accent-text); margin-right: var(--space-2); }
.menu-item:not([aria-current="true"]) { padding-left: calc(var(--space-3) + 1.5ch); }
/* A panel at the right edge of its row opens leftward, so it stays on screen. */
.menu-panel-end { left: auto; right: 0; }
.menu-heading { padding: var(--space-2) var(--space-3) var(--space-1); color: var(--text-muted); font-size: var(--text-sm); }
.menu-list { list-style: none; }
/* A link past the list ("View all branches"), set apart by a rule. */
.menu-footer {
  display: block; margin-top: var(--space-1); padding: var(--space-2) var(--space-3);
  border-top: 1px solid var(--divider); font-size: var(--text-sm);
}
@media (max-width: 640px) {
  .menu-summary { min-height: var(--control-h-touch); }
  .menu-item, .menu-footer { display: flex; align-items: center; min-height: var(--control-h-touch); padding-top: 0; padding-bottom: 0; }
}

/* ============================================================================
   Form actions (SI-28): a form's submit and its Cancel sit together at the
   foot of the form, never apart in the page header (on a phone that is a
   screen away). One primary; Cancel is the secondary beside it.
   ========================================================================== */
.form-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
/* "Nov 24, 2026" or "3h ago" is one token: it never breaks across lines. */
time { white-space: nowrap; }

`;

/** The one-line page notice. */
export const PAGE_NOTICE_CSS = `/* A one-line outcome above a page's content: not a card, which holds more. */
.page-notice {
  display: block; margin-bottom: var(--space-6); padding: var(--space-3) var(--space-4);
  background: var(--bg-card); border: 1px solid var(--accent-border); border-radius: var(--radius-md);
  color: var(--text-body);
}
/* The one-time "read the Terms" notice in the shared chrome (SI-262): the
   page notice's box, with its OK button on the same line where it fits. */
.terms-notice {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: var(--space-2) var(--space-4); margin-bottom: var(--space-6);
  padding: var(--space-3) var(--space-4); background: var(--bg-card);
  border: 1px solid var(--accent-border); border-radius: var(--radius-md); color: var(--text-body);
}
.terms-notice p { margin: 0; }
.terms-notice-form { margin: 0; }

`;

/** A command to run, selected whole. */
export const COMMAND_CSS = `/* A command to run, in its own box and selected whole in one click
   (user-select: all), since a copy button would need script. It wraps at its
   spaces rather than running off a phone's edge; the wrap is only visual, so
   what is selected and pasted is still the one line. */
.empty-state-narrow { max-width: 40rem; margin: 0 auto; }
.cli-command {
  display: block; width: 100%; margin: var(--space-3) 0 var(--space-1);
  padding: var(--space-3) var(--space-4); text-align: left;
  background: var(--bg-panel); border: 1px solid var(--border-strong); border-radius: var(--radius-md);
  font-family: var(--font-mono); font-size: var(--text-sm); color: var(--text-body);
  white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; cursor: text;
}
.cli-command-hint { color: var(--text-muted); font-size: var(--text-sm); margin-bottom: var(--space-3); }

`;
