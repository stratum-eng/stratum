// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** Global rules every page gets: focus ring, text wrapping, form controls, forced colors, links. */
export const GLOBAL_CSS = `/* ---- Global rules every page gets for free ---- */

/* One focus style for everything focusable (WCAG 2.2 SC 2.4.7, 2.4.11). */
:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}

/* Headings never leave a one-word last line; paragraphs avoid orphans. */
h1, h2, h3, h4 { text-wrap: balance; }
p, li, dd { text-wrap: pretty; }

/* Every text field, select and textarea is styled here, not per form.
   Wrapped in :where() so the rule has no specificity: a component that needs
   a different control (a visually hidden toggle, a search box's width) wins
   with a single class, and a page never has to fight these to restyle one. */
:where(input:not([type="checkbox"], [type="radio"], [type="hidden"], [type="submit"], [type="button"], [type="reset"], [type="file"], [type="range"], [type="color"], [type="image"])),
:where(select),
:where(textarea) {
  font: inherit;
  font-size: var(--text-base);
  color: var(--text-primary);
  background-color: var(--bg-page);
  border: 1px solid var(--border-control);
  border-radius: var(--radius-sm);
  min-height: var(--control-h);
  padding: 0 var(--space-3);
}
:where(textarea) { padding: var(--space-2) var(--space-3); min-height: 6rem; }
:where(input, select, textarea):hover { border-color: var(--border-hover); }
:where(input, textarea)::placeholder { color: var(--text-muted); }
:where(input, select, textarea):disabled { opacity: 0.5; cursor: not-allowed; }

/* A select draws its own chevron (two gradients, no image, CSP-safe). */
:where(select) {
  appearance: none;
  -webkit-appearance: none;
  padding-right: var(--space-8);
  cursor: pointer;
  background-image:
    linear-gradient(45deg, transparent 50%, var(--text-muted) 50%),
    linear-gradient(135deg, var(--text-muted) 50%, transparent 50%);
  background-position:
    calc(100% - 15px) 50%,
    calc(100% - 10px) 50%;
  background-size: 5px 5px, 5px 5px;
  background-repeat: no-repeat;
}

/* A 20px box with 2px around it: the 24px target WCAG 2.2 SC 2.5.8 asks for,
   whether or not the control sits in a <label> that widens it further. */
:where(input[type="checkbox"], input[type="radio"]) {
  width: var(--control-check); height: var(--control-check);
  margin: var(--space-0-5);
  flex-shrink: 0;
  accent-color: var(--accent-solid);
  cursor: pointer;
}

@media (max-width: 640px) {
  /* DESIGN.md › Layout: 16px side margins on phones. */
  :root { --page-gutter: var(--space-4); }
  /* 16px stops iOS Safari zooming the page when a field gets focus. */
  :where(input:not([type="checkbox"], [type="radio"], [type="hidden"]), select, textarea) { font-size: var(--text-md); }
  :where(input:not([type="checkbox"], [type="radio"], [type="hidden"]), select), .btn { min-height: var(--control-h-touch); }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
  }
}

/* Windows High Contrast / forced colors: keep boundaries visible. */
@media (forced-colors: active) {
  .btn, .badge, .card, input, select, textarea { border: 1px solid CanvasText; }
}

body {
  background: var(--bg-page);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: var(--text-base);
  line-height: var(--leading-normal);
}

a { color: var(--accent-text); text-decoration: none; }
a:hover { color: var(--accent-text-hover); text-decoration: underline; }
`;
