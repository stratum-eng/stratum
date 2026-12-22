// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** Settings pages and their forms, and the danger zone. */
export const SETTINGS_FORMS_CSS = `/* Settings.
   The global reset zeroes every margin, so the help copy, lists and forms
   here put back the spacing that keeps one card's paragraphs apart. */
.settings-help { font-size: var(--text-sm); color: var(--text-muted); margin: 0 0 var(--space-3); }
.settings-help:last-child { margin-bottom: 0; }
.settings-help-error { color: var(--error-text); }
ul.settings-help { padding-left: 1.25rem; }
.settings-help li { margin: 0.25rem 0; }
.settings-help code { font-size: var(--text-sm); background: var(--bg-raised); padding: var(--space-0-5) var(--space-1); border-radius: var(--radius-sm); color: var(--text-body); }
.settings-details { margin: 0 0 var(--space-3); font-size: var(--text-sm); }
.settings-details summary { cursor: pointer; color: var(--accent-text); padding: 0.25rem 0; }
.settings-details[open] summary { margin-bottom: 0.5rem; }
.settings-notice { color: var(--text-body); }
.card-error { border-color: var(--danger-border); }
.card-error .settings-notice { color: var(--error-text-soft); }
.card-success { border-color: var(--success-border); }
.settings-token-reveal { border: 1px solid var(--success-border); background: var(--bg-card); }
.settings-token {
  display: block; padding: 0.6rem 0.75rem; background: var(--bg-panel);
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm); word-break: break-all;
  font-size: var(--text-sm); color: var(--accent-text);
}

/* Where to point a coding agent (SI-286): the MCP address and the command, above the connections list. */
.connect-agent { scroll-margin-top: var(--space-4); margin-bottom: var(--space-4); padding-bottom: var(--space-4); border-bottom: 1px solid var(--border); }
.connect-agent-title { font-size: var(--text-sm); font-weight: 600; color: var(--text-body); margin-bottom: var(--space-2); }


/* A card jumped to sits clear of the top edge and lights up briefly. */
.card:target { border-color: var(--accent-border); scroll-margin-top: 1rem; }

/* Forms: stacked fields, inputs and selects styled alike, controls tall enough to tap. */
.settings-form, .settings-agent-form {
  display: flex; flex-direction: column; gap: 0.75rem; max-width: 420px; margin: 1rem 0;
}
.settings-form:last-child, .settings-agent-form:last-child { margin-bottom: 0; }
.settings-form + .settings-form { padding-top: 1rem; border-top: 1px solid var(--divider); }
.settings-form label, .settings-agent-form label {
  display: flex; flex-direction: column; gap: var(--space-1); font-size: var(--text-sm); color: var(--text-body);
}
.settings-form .settings-help { margin: -0.35rem 0 0; }
.settings-form label.checkbox-label { flex-direction: row; align-items: center; gap: 0.5rem; }
.settings-form .btn, .settings-inline-form .btn { align-self: flex-start; }
.settings-inline-form { display: flex; align-items: center; gap: 0.75rem 1.25rem; flex-wrap: wrap; margin-top: 1rem; }
.settings-inline-form .checkbox-label { min-height: var(--control-h); }
.settings-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; }

/* Storage meter: how much of the repository limit is used (DESIGN.md › Meters). */
.storage-meter {
  height: var(--space-2); max-width: 420px; margin: var(--space-2) 0;
  background: var(--bg-raised); border-radius: var(--radius-sm); overflow: hidden;
}
.storage-meter-fill { height: 100%; background: var(--accent-solid); }
.storage-meter-warning .storage-meter-fill { background: var(--warning-text); }
.storage-meter-full .storage-meter-fill { background: var(--danger-text); }
.storage-figure { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }

/* Danger zone (project + account deletion) */
.danger-zone { border-color: var(--danger-border); }
.danger-zone h2, .danger-zone h3 { color: var(--error-text); }
.danger-zone p { color: var(--text-body); }
.danger-zone form { display: flex; gap: 0.5rem; flex-wrap: wrap; margin-top: 0.75rem; }
/* The confirm field's label sits over it, so the delete button lines up with the field. */
.danger-zone form:has(.danger-confirm) { align-items: flex-end; }
.danger-confirm { display: flex; flex-direction: column; gap: var(--space-1); color: var(--text-body); font-size: var(--text-sm); }
.danger-zone input[type="text"] { min-width: 220px; }

`;

/** Settings: invite codes. */
export const INVITE_CODES_CSS = `/* Settings: invite codes. The share link stays on one line — the table
   scrolls sideways on a phone — because a link broken one character per line
   was 300px tall and unreadable. */
.invite-share-link { white-space: nowrap; font-size: var(--text-sm); color: var(--accent-text); }

`;

/** Project settings cards. */
export const PROJECT_SETTINGS_CSS = `/* Project settings: card titles, the mirror's state and its form. */
.settings-card-title {
  font-size: var(--text-md); font-weight: var(--weight-bold); line-height: var(--leading-tight);
  color: var(--text-primary); margin-bottom: var(--space-3);
}
.danger-zone .settings-card-title { color: var(--danger-text); }
.settings-points { padding-left: var(--space-5); }
.settings-points li { margin: 0 0 var(--space-1); }
.settings-after-form { margin-top: var(--space-4); }
/* The starter policy and a policy's parse error in the "Gates on this project" card:
   kept as written (a parse error points at a column) and scrolled in their own box on a phone. */
.gates-code {
  margin: 0 0 var(--space-3); padding: var(--space-3) var(--space-4); overflow-x: auto;
  background: var(--bg-panel); border: 1px solid var(--border); border-radius: var(--radius-md);
  font-family: var(--font-mono); font-size: var(--text-sm); color: var(--text-body);
}
/* An org's default policy (SI-388): YAML is edited as written, in the code face. */
.policy-editor {
  width: 100%; min-height: 14rem; padding: var(--space-3); resize: vertical;
  font-family: var(--font-mono); font-size: var(--text-sm); color: var(--text-body);
  background: var(--bg-panel); border: 1px solid var(--border); border-radius: var(--radius-md);
}
.mirror-status { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-2); }
.mirror-form {
  display: flex; flex-direction: column; gap: var(--space-4);
  max-width: 40rem; margin-top: var(--space-5); padding-top: var(--space-5);
  border-top: 1px solid var(--divider);
}
.settings-stack-form { display: flex; flex-direction: column; gap: var(--space-4); max-width: 40rem; }
.settings-stack-form .settings-help { margin: 0; }
.mirror-field { display: flex; flex-direction: column; gap: var(--space-2); }
.mirror-field > label:not(.checkbox-label) { color: var(--text-body); font-size: var(--text-sm); }
.mirror-field input[type="text"] { width: 100%; max-width: 24rem; }
.mirror-field .checkbox-label { min-height: var(--control-h); }
.mirror-field-help { margin: 0; padding-left: calc(1.15rem + var(--space-2)); }
.secret-list { list-style: none; border-top: 1px solid var(--border); }
.secret-row {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: var(--space-2) var(--space-4); padding: var(--space-3) 0; border-bottom: 1px solid var(--border);
}
.secret-row:last-child { border-bottom: 0; padding-bottom: 0; }
.secret-row-main { display: flex; flex-direction: column; min-width: 0; }
.secret-row-name { color: var(--text-primary); overflow-wrap: anywhere; }
.secret-row-meta { color: var(--text-muted); font-size: var(--text-sm); }

`;
