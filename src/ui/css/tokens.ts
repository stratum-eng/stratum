// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** Design tokens (:root) and the reset; docs/design/tokens.css verbatim. */
export const TOKENS_CSS = `

/* ============================================================================
   Design tokens and global control rules: docs/design/tokens.css, verbatim
   (tests/design-tokens.test.ts holds the two in step). Source of truth is
   docs/design/stratum.tokens.json; the rules are docs/design/DESIGN.md.
   The standalone auth pages reference these same custom properties, so renames
   here must be mirrored in src/routes/{login,signup,email-auth}.tsx (the
   deprecated aliases at the end of :root exist for them).
   ========================================================================== */

/* The reset comes before the token block's control rules, not after: those
   are :where() rules with no specificity, so a later reset zeroed every
   input's and select's padding and put the text against the border. */
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

:root {
  /* The UI is dark-only today. This line makes every native control
     (select, date input, scrollbar, checkbox) render in its dark form,
     which is what fixes the white branch <select> on iOS. Remove only when
     a light theme ships and sets \`light dark\`. */
  color-scheme: dark;

  /* ---- Surfaces: elevation is expressed by surface step, not shadow ---- */
  --bg-page: #0a0a0a;     /* level 0: page */
  --bg-panel: #0d0d0d;    /* level 0.5: nav bar, inset code panes */
  --bg-card: #111111;     /* level 1: cards */
  --bg-raised: #1a1a1a;   /* level 2: controls, badges, inline code, hover fill */
  --bg-overlay: #1f1f1f;  /* level 3: menus, popovers, the only shadowed surface */
  --bg-hover: #222222;    /* hover fill on level-2 controls */

  /* ---- Borders ----
     Decorative structure (cards, dividers) may be low contrast.
     Anything that identifies a control's boundary or state must reach 3:1
     (WCAG 2.2 SC 1.4.11), so controls use --border-control. */
  --border: #1e1e1e;          /* card edges, row dividers (decorative) */
  --divider: #222222;         /* section rules (decorative) */
  --border-strong: #333333;   /* emphasized decorative edge */
  --border-control: #636a73;  /* inputs, selects, secondary buttons: 3.6:1 on page, 3.2:1 on raised */
  --border-hover: #7d858f;    /* control border on hover */

  /* ---- Text: four steps; faint is ornament only ---- */
  --text-primary: #f0f0f0;  /* headings, values */
  --text-body: #cccccc;     /* running text */
  --text-muted: #9aa4ad;    /* labels, meta (7.4:1 on card) */
  --text-faint: #6e7681;    /* separators, decoration only; never information */
  --text-on-accent: #0a0a0a;

  /* ---- Accent (blue) ---- */
  --accent-solid: #7ca9f7;        /* primary button fill: dark text on it is 8.4:1 */
  --accent-solid-hover: #a8c8f8;
  --accent-text: #7ca9f7;         /* links, active tab, focus ring */
  --accent-text-hover: #a8c8f8;
  --accent-surface: #16233d;      /* info badge fill; accent-text on it is 6.6:1 */
  --accent-border: #2a5aae;
  --focus-ring: #7ca9f7;          /* 8.4:1 on page; outline 2px, offset 2px */

  /* ---- Status: each state has a fg, a surface and a border ---- */
  --success-text: #4ade80;   --success-surface: #1a3d2b;  --success-border: rgba(74, 222, 128, 0.3);
  --warning-text: #f7c97c;   --warning-surface: #3e3a1a;  --warning-border: rgba(247, 201, 124, 0.3);
  --danger-text: #f87171;    --danger-surface: #3d1a1a;   --danger-border: #6e2a2a;
  --danger-text-soft: #fca5a5;
  --merged-text: #c084fc;    --merged-surface: #2d1a5e;
  --info-text: var(--accent-text); --info-surface: var(--accent-surface);
  /* Diff */
  --diff-add-bg: rgba(74, 222, 128, 0.12); --diff-add-text: #b9f0cd;
  --diff-del-bg: rgba(248, 113, 113, 0.12); --diff-del-text: #f5c2c2;
  --diff-gutter-text: #8a8f98;
  /* Syntax highlighting in the diff: code colours, with no status meaning.
     Each is at least 5.9:1 on bg-panel, on diff-add-bg and diff-del-bg over it,
     and on the accent-surface of a targeted line. */
  --syntax-keyword: #f97583;  /* 7.3:1 panel, 6.0:1 added, 6.3:1 removed */
  --syntax-number: #f8c555;   /* 12.1:1 panel, 9.9:1 added, 10.5:1 removed */
  --syntax-string: #9ecbff;   /* 11.5:1 panel, 9.4:1 added, 10.0:1 removed */
  --syntax-comment: #9aa4ad;  /* 7.7:1 panel, 6.3:1 added, 6.6:1 removed; italic */

  /* ---- Type ----
     Two families. Mono is the UI voice; prose is for long-form user content
     (READMEs, issue and change descriptions, comments). */
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --font-prose: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;

  /* Seven sizes. Nothing else. (Body is 14px; rem = 16px.) */
  --text-xs: 0.75rem;     /* 12px  badges, footnotes */
  --text-sm: 0.8125rem;   /* 13px  meta, table headers, secondary labels */
  --text-base: 0.875rem;  /* 14px  body, buttons, tabs, controls */
  --text-md: 1rem;        /* 16px  card titles, h3; inputs on phones */
  --text-lg: 1.25rem;     /* 20px  page/crumb title, h2 */
  --text-xl: 1.5rem;      /* 24px  h1 on detail pages */
  --text-display: 2.5rem; /* 40px  error code, marketing hero only */

  --weight-regular: 400;
  --weight-medium: 500;
  --weight-bold: 700;

  --leading-tight: 1.25;  /* headings */
  --leading-normal: 1.6;  /* UI text */
  --leading-prose: 1.7;   /* long-form prose */

  /* ---- Space: 4px grid ---- */
  --space-0: 0;
  --space-px: 1px;
  --space-0-5: 0.125rem; /* 2px  badge vertical padding, checkbox margin */
  --space-1: 0.25rem;    /* 4px */
  --space-2: 0.5rem;     /* 8px */
  --space-3: 0.75rem;    /* 12px */
  --space-4: 1rem;       /* 16px */
  --space-5: 1.25rem;    /* 20px  card padding */
  --space-6: 1.5rem;     /* 24px  section gap */
  --space-8: 2rem;       /* 32px  page padding (desktop) */
  --space-12: 3rem;      /* 48px */
  --space-16: 4rem;      /* 64px */

  /* ---- Size ---- */
  --control-h: 2.25rem;       /* 36px: buttons, inputs, selects (desktop) */
  --control-h-sm: 1.75rem;    /* 28px: dense table actions; never below 24px (WCAG 2.5.8) */
  --control-h-touch: 2.75rem; /* 44px: every control at <=640px */
  --control-check: 1.25rem;   /* 20px: checkbox and radio; 24px target with its --space-0-5 margin */
  --content-max: 1100px;
  /* The page's side margin: .main, and the footer that lines up with it. */
  --page-gutter: var(--space-6);  /* 24px; 16px at <=640px (below) */
  --prose-max: 72ch;

  /* ---- Shape ---- */
  --radius-sm: 4px;    /* controls, badges, inline code */
  --radius-md: 6px;    /* cards, panels, menus */
  --radius-full: 999px;/* avatars, dot indicators only */

  /* ---- Elevation: one shadow, overlays only ---- */
  --shadow-overlay: 0 8px 24px rgba(0, 0, 0, 0.5), 0 0 0 1px var(--border-strong);

  /* ---- Motion ---- */
  --duration-fast: 120ms;  /* hover, color */
  --duration-base: 180ms;  /* open/close of menus and details */
  --ease-out: cubic-bezier(0.2, 0, 0, 1);

  /* ---- Breakpoints (reference values; CSS can't use vars in @media) ----
     phone  <= 640px   tablet <= 960px   desktop > 960px */

  /* ---- Deprecated aliases: kept so the auth pages keep working.
     Do not use in new code; delete once src/routes/{login,signup,email-auth}
     reference the names above. ---- */
  --accent: var(--accent-surface);
  --accent-hover: #1f4a8e;
  --error-text: var(--danger-text);
  --error-text-soft: var(--danger-text-soft);
  --error-bg: rgba(248, 113, 113, 0.1);
  --error-border: rgba(248, 113, 113, 0.3);
  --success-bg: rgba(74, 222, 128, 0.1);
  --bg-primary: var(--bg-page);
  --bg-secondary: var(--bg-card);
  --bg-tertiary: var(--bg-raised);
  --text-secondary: var(--text-muted);
  --text-tertiary: var(--text-muted);
}

`;
