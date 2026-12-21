/**
 * The site header, shared verbatim between the app and the docs site.
 *
 * app.usestratum.dev renders it from `src/ui/layout.tsx` with this stylesheet
 * spliced into the app stylesheet (`src/ui/css/layout.ts`); docs.usestratum.dev renders the same markup
 * from `website/src/components/Header.astro` against a generated copy of this
 * file. `website/scripts/mirror-header.mjs` writes that copy into
 * `website/src/styles/header.css` (along with the design tokens the rules below
 * reference, read out of `src/ui/css/tokens.ts`), and `npm run check:header` in `website/`
 * fails the build if it has drifted.
 *
 * So: edit the header here. Never edit `website/src/styles/header.css` — the
 * next sync overwrites it — and keep the rules self-contained, since the docs
 * site has none of the app's other styles. The one thing the copy does not
 * carry is the token *values*: the mirror emits them for the app's dark chrome,
 * and the docs site remaps them for its light theme in `theme.css`.
 */
export const NAV_CSS = `
.nav {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  flex-wrap: wrap;
  gap: 0.35rem 1.25rem;
  padding: 0.75rem 1.5rem;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
  font-family: var(--font-mono);
  font-size: var(--text-base);
  line-height: 1.6;
}

.nav a { text-decoration: none; }

.nav-brand {
  font-size: var(--text-md);
  font-weight: 700;
  color: var(--text-primary);
  margin-right: auto;
}
.nav-brand:hover { text-decoration: none; color: var(--accent-text); }

.nav-auth {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

/*
 * The account menu: a <details> whose summary is the signed-in name and whose
 * panel drops below it, right-aligned to the bar's edge. No script: the
 * browser owns open/closed, Enter/Space toggling, and aria-expanded.
 */
.nav-user-menu { position: relative; }

.nav-user {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  color: var(--text-muted);
  font-size: var(--text-sm);
  padding: 0.25rem 0.5rem;
  border-radius: var(--radius-sm);
  cursor: pointer;
  list-style: none;
  user-select: none;
  white-space: nowrap;
  transition: background 0.15s, color 0.15s;
}
.nav-user::-webkit-details-marker { display: none; }
.nav-user::after {
  content: "";
  width: 0.4em;
  height: 0.4em;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: translateY(-0.15em) rotate(45deg);
  transition: transform 0.15s;
}
.nav-user-menu[open] > .nav-user::after { transform: translateY(0.1em) rotate(-135deg); }
.nav-user:hover,
.nav-user-menu[open] > .nav-user { color: var(--text-primary); background: var(--bg-raised); }
.nav-user:focus-visible {
  outline: 2px solid var(--accent-text);
  outline-offset: 2px;
}
/* On an account page, the name reads as the current section like a nav link would. */
.nav-user-current { color: var(--text-primary); }
.nav-user-name { max-width: 16rem; overflow: hidden; text-overflow: ellipsis; }

.nav-user-panel {
  position: absolute;
  right: 0;
  top: calc(100% + 0.4rem);
  z-index: 20;
  display: flex;
  flex-direction: column;
  min-width: 12rem;
  padding: 0.35rem;
  background: var(--bg-panel);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-overlay); /* its 1px ring is the panel's edge */
}
.nav-user-handle {
  margin: 0 0 0.25rem;
  padding: 0.35rem 0.5rem 0.5rem;
  border-bottom: 1px solid var(--border);
  color: var(--text-muted);
  font-size: var(--text-sm);
  white-space: nowrap;
}
.nav-user-panel .nav-auth-link {
  display: block;
  width: 100%;
  text-align: left;
  padding: 0.4rem 0.5rem;
}
.nav-user-panel .nav-logout-form { display: block; }
.nav-auth-link:focus-visible {
  outline: 2px solid var(--accent-text);
  outline-offset: 1px;
}

.nav-auth-link {
  color: var(--accent-text);
  font-size: var(--text-base);
  padding: 0.25rem 0.5rem;
  border-radius: var(--radius-sm);
  white-space: nowrap;
  transition: background 0.15s;
}

.nav-auth-link:hover {
  background: var(--accent-surface);
  text-decoration: none;
}

/* The link to the page the reader is on: quiet, not clickable-blue. */
.nav-auth-link[aria-current="page"] {
  color: var(--text-primary);
  background: var(--bg-raised);
}

.nav-logout-form { display: inline; }
button.nav-auth-link {
  background: none; border: none; cursor: pointer;
  font-family: inherit; font-size: var(--text-base); line-height: inherit;
}

/*
 * The phone menu. A nav that carries the toggle (the app, when signed in)
 * collapses its links behind a menu button below 640px; one without it (the
 * docs site, the signed-out app) keeps them inline, since a lone "sign in"
 * fits. The toggle is a checkbox so the menu works with no client script: the
 * label is the button, and the checked state shows the links. Below 640px the
 * input is visually hidden rather than display:none so it keeps its place in
 * the tab order and the label shows its focus ring; at wider widths it is
 * display:none, because a control with no visible label must not be reachable
 * by Tab.
 *
 * The button is a 44px icon (DESIGN.md, "Navigation"): three lines drawn in
 * CSS that turn into a cross while the menu is open. No border, and no hover
 * fill on touch screens, where :hover sticks after a tap.
 */
.nav-menu-toggle { display: none; }
.nav-menu-button { display: none; }
.nav-menu-close { display: none; }

@media (max-width: 640px) {
  .nav { padding: 0.6rem 1rem; }

  .nav-menu-toggle {
    display: block;
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .nav-menu-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--control-h-touch);
    height: var(--control-h-touch);
    margin-right: calc(-1 * var(--space-2));
    color: var(--text-body);
    border-radius: var(--radius-sm);
    cursor: pointer;
    user-select: none;
    transition: background-color var(--duration-fast), color var(--duration-fast);
  }
  @media (hover: hover) {
    .nav-menu-button:hover { background-color: var(--bg-raised); color: var(--text-primary); }
  }
  .nav-menu-toggle:focus-visible ~ .nav-menu-button {
    outline: 2px solid var(--accent-text);
    outline-offset: 2px;
  }
  /*
   * The glyph is drawn on the label itself: its background is the middle
   * line, ::before and ::after the top and bottom, and the three fold into a
   * cross while the menu is open. The words "Menu" and "Close" stay in the
   * markup, visually hidden, as the button's accessible name in each state.
   */
  .nav-menu-button {
    position: relative;
    background-image: linear-gradient(currentColor, currentColor);
    background-size: 1.125rem 2px;
    background-position: center;
    background-repeat: no-repeat;
  }
  .nav-menu-button::before,
  .nav-menu-button::after {
    content: "";
    position: absolute;
    left: calc(50% - 0.5625rem);
    top: calc(50% - 1px);
    width: 1.125rem;
    height: 2px;
    border-radius: var(--radius-sm);
    background: currentColor;
    transition: transform var(--duration-fast);
  }
  .nav-menu-button::before { transform: translateY(-6px); }
  .nav-menu-button::after { transform: translateY(6px); }
  .nav-menu-toggle:checked ~ .nav-menu-button { background-size: 0 0; }
  .nav-menu-toggle:checked ~ .nav-menu-button::before { transform: rotate(45deg); }
  .nav-menu-toggle:checked ~ .nav-menu-button::after { transform: rotate(-45deg); }
  .nav-menu-open,
  .nav-menu-close {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .nav-menu-toggle:checked ~ .nav-menu-button .nav-menu-open { display: none; }
  .nav-menu-toggle:checked ~ .nav-menu-button .nav-menu-close { display: inline; }
  /* Forced colors repaint backgrounds as Canvas, which would erase the lines. */
  @media (forced-colors: active) {
    .nav-menu-button,
    .nav-menu-button::before,
    .nav-menu-button::after { forced-color-adjust: none; }
    .nav-menu-button { color: CanvasText; background-color: Canvas; }
    .nav-menu-button::before,
    .nav-menu-button::after { background: CanvasText; }
  }

  .nav-menu-toggle ~ .nav-auth {
    display: none;
    flex-basis: 100%;
    flex-direction: column;
    align-items: stretch;
    gap: 0;
    margin-top: 0.35rem;
    padding-top: 0.35rem;
    border-top: 1px solid var(--border);
  }
  .nav-menu-toggle:checked ~ .nav-auth { display: flex; }
  .nav-menu-toggle ~ .nav-auth .nav-logout-form { display: block; }
  /*
   * Inside the phone menu the account menu is a row like the rest, and its
   * panel opens in place, indented under the name, rather than floating over
   * the page.
   */
  .nav-menu-toggle ~ .nav-auth .nav-user { min-height: 2.75rem; padding: 0.5rem; }
  .nav-menu-toggle ~ .nav-auth .nav-user-panel {
    position: static;
    min-width: 0;
    padding: 0 0 0 1rem;
    background: none;
    border: none;
    box-shadow: none;
  }
  /* A 39-character username (or a long display name) must wrap, not run off
     a phone-width panel. */
  .nav-menu-toggle ~ .nav-auth .nav-user,
  .nav-menu-toggle ~ .nav-auth .nav-user-handle {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .nav-menu-toggle ~ .nav-auth .nav-user-name { max-width: none; min-width: 0; }
  /* Full-width rows at least 44px tall, so a thumb hits one link and not two. */
  .nav-menu-toggle ~ .nav-auth .nav-auth-link {
    display: flex;
    align-items: center;
    width: 100%;
    min-height: 2.75rem;
    padding: 0.5rem;
    text-align: left;
  }
}
`;
