---
version: alpha
name: Stratum
description: >-
  Design rules for Stratum's server-rendered web UI (app.usestratum.dev),
  the marketing site and the docs. Every UI change follows this file.
  Tokens live in docs/design/stratum.tokens.json (W3C DTCG 2025.10) and are
  emitted as CSS custom properties in docs/design/tokens.css.
colors:
  primary: "#7CA9F7"
  on-primary: "#0A0A0A"
  bg-page: "#0A0A0A"
  bg-panel: "#0D0D0D"
  bg-card: "#111111"
  bg-raised: "#1A1A1A"
  bg-overlay: "#1F1F1F"
  border: "#1E1E1E"
  border-control: "#636A73"
  text-primary: "#F0F0F0"
  text-body: "#CCCCCC"
  text-muted: "#9AA4AD"
  text-faint: "#6E7681"
  accent-surface: "#16233D"
  success: "#4ADE80"
  success-surface: "#1A3D2B"
  warning: "#F7C97C"
  warning-surface: "#3E3A1A"
  danger: "#F87171"
  danger-surface: "#3D1A1A"
  merged: "#C084FC"
  merged-surface: "#2D1A5E"
typography:
  body:
    fontFamily: JetBrains Mono
    fontSize: 0.875rem
    fontWeight: 400
    lineHeight: 1.6
  meta:
    fontFamily: JetBrains Mono
    fontSize: 0.8125rem
    fontWeight: 400
    lineHeight: 1.6
  badge:
    fontFamily: JetBrains Mono
    fontSize: 0.75rem
    fontWeight: 500
    lineHeight: 1.25
  title-card:
    fontFamily: JetBrains Mono
    fontSize: 1rem
    fontWeight: 700
    lineHeight: 1.25
  title-section:
    fontFamily: JetBrains Mono
    fontSize: 1.25rem
    fontWeight: 700
    lineHeight: 1.25
  title-page:
    fontFamily: JetBrains Mono
    fontSize: 1.5rem
    fontWeight: 700
    lineHeight: 1.25
  prose:
    fontFamily: system-ui
    fontSize: 0.875rem
    fontWeight: 400
    lineHeight: 1.7
rounded:
  sm: 4px
  md: 6px
  full: 999px
spacing:
  "1": 0.25rem
  "2": 0.5rem
  "3": 0.75rem
  "4": 1rem
  "5": 1.25rem
  "6": 1.5rem
  "8": 2rem
  "12": 3rem
motion:
  fast:
    duration: 120ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  base:
    duration: 180ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: 0 0.75rem
    height: 2.25rem
  button-secondary:
    backgroundColor: "{colors.bg-raised}"
    textColor: "{colors.text-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: 0 0.75rem
    height: 2.25rem
  button-danger:
    backgroundColor: "{colors.danger-surface}"
    textColor: "{colors.danger}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: 0 0.75rem
    height: 2.25rem
  input:
    backgroundColor: "{colors.bg-page}"
    textColor: "{colors.text-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: 0 0.75rem
    height: 2.25rem
  badge:
    backgroundColor: "{colors.bg-raised}"
    textColor: "{colors.text-muted}"
    typography: "{typography.badge}"
    rounded: "{rounded.sm}"
    padding: 0.125rem 0.5rem
  card:
    backgroundColor: "{colors.bg-card}"
    rounded: "{rounded.md}"
    padding: 1.25rem
---

# Stratum design system

This file is the contract for every pixel Stratum ships. It is written to be
followed mechanically by coding agents and checked by a reviewer agent
(`docs/design/REVIEW_CHECKLIST.md`). If a rule here and the existing code
disagree, the code is wrong. If a rule blocks something good, change this file
in the same PR and say why.

Grounded in: WCAG 2.2 (W3C Recommendation, Dec 2024 edition) at level AA;
the W3C Design Tokens Format Module 2025.10 for the token file; the
Google Labs `DESIGN.md` format (alpha) for this file's structure; and the
working practice of GitHub Primer (functional, role-named tokens, sentence-case
status labels), Radix Colors (fixed per-role steps for surface, border and
text), Linear (density, restraint, keyboard-first) and Vercel Geist (one
accent, hairline structure, no decoration that carries no information).

## Overview

Stratum is a code forge for teams whose code is written by agents and
reviewed by people. The UI is a **precise instrument**: dense, calm, honest
about state, fast to scan. Its job is to answer "can this merge, and why?"
without making anyone read twice.

Principles, in priority order:

1. **State is the product.** Every screen leads with the state that matters
   (passing, blocked, needs you) in words, color and position, in that order.
2. **One way to do each thing.** One button style per role, one date format,
   one status vocabulary, one control per input type. Consistency beats local
   cleverness.
3. **No JavaScript, no excuses.** The UI is server-rendered (AGENTS.md). Use
   native HTML (`<details>`, `<form>`, links) styled well. "It needs JS" is not
   a reason to ship an unstyled native control.
4. **Content over chrome.** Borders, cards and badges exist to group and to
   signal. If one does neither, remove it.
5. **Phone is a first-class viewport.** Everything works at 320px wide without
   horizontal page scroll (code and diffs scroll inside their own box).

## Colors

The UI is dark-only. `:root` sets `color-scheme: dark` so native controls,
scrollbars and form widgets render dark on every platform. A future light
theme adds a second value set for the same role names; no component may
reference a raw hex value.

- **Surfaces** step up with elevation: `bg-page` < `bg-panel` < `bg-card` <
  `bg-raised` < `bg-overlay`. Never put a surface on a surface of the same step.
- **Text** has four steps. `text-faint` is for separators and ornament only and
  fails 4.5:1 by design; never use it for anything a user must read.
- **Borders**: `border`, `divider` and `border-strong` are decorative and may
  be low contrast. Any edge that tells a user "this is a control" (input,
  select, secondary button, checkbox) uses `border-control`, which meets 3:1
  (WCAG 1.4.11).
- **Accent** is one blue. `primary` (#7CA9F7) is the fill of the one primary
  action and the color of links, the active tab and the focus ring. Text on a
  primary fill is `on-primary` (#0A0A0A, 8.4:1). The marketing site and docs
  use the same value.
- **Status** colors map to meaning, not to enum values (table below). A status
  is never conveyed by color alone (WCAG 1.4.1): it always has a text label.

| Meaning | Token pair | Used for |
| --- | --- | --- |
| Info / in progress | `primary` on `accent-surface` | open, evaluating, queued, promoted (awaiting review on GitHub) |
| Success | `success` on `success-surface` | passed, approved, accepted, deployed, up to date |
| Needs attention | `warning` on `warning-surface` | needs changes, behind upstream, stale base, degraded |
| Failure / destructive | `danger` on `danger-surface` | failed, rejected, error, conflict |
| Merged | `merged` on `merged-surface` | merged only |
| Neutral | `text-muted` on `bg-raised` | closed, draft, skipped, system |

- **Code** in the diff uses the `diff-*` tokens for added and removed lines and
  the gutter, and the `syntax-*` tokens for highlighting: `syntax-keyword`,
  `syntax-number`, `syntax-string` and `syntax-comment` (comments also set in
  italic). They are code colours with no status meaning, so a highlighter never
  borrows a status token, and changing a status colour never recolours code.
  Each is at least 5.9:1 on `bg-panel`, on an added or removed line, and on a
  targeted line.

## Typography

Two families. **JetBrains Mono** is the UI voice (labels, controls, data,
headings), served by the Worker itself, never from a font CDN. The **system
sans** (`prose`) is for long-form content people or agents wrote: READMEs,
issue bodies, change descriptions, comments, LLM review text. Do not set
paragraphs of prose in mono.

Seven sizes, no others: `xs` 12px, `sm` 13px, `base` 14px, `md` 16px, `lg`
20px, `xl` 24px, `display` 40px (error codes and the marketing hero only).
Three weights: 400, 500, 700. Map:

| Element | Size | Weight |
| --- | --- | --- |
| Page title (h1 on a detail page) | xl | 700 |
| Project crumb, section title (h2) | lg | 700 |
| Card title (h3) | md | 700 |
| Body, buttons, tabs, inputs, table cells | base | 400 (buttons 500) |
| Meta, table headers, timestamps, footers | sm | 400 |
| Badges | xs | 500 |

- Inputs, selects and textareas are **16px at ≤640px** so iOS Safari does not
  zoom the page on focus.
- Headings use `text-wrap: balance`; paragraphs use `text-wrap: pretty`.
- Sentence case everywhere, including buttons, headings, tabs and badges.
  `text-transform: uppercase` is not used.
- Numbers in tables and meta use `font-variant-numeric: tabular-nums`.

## Layout

- **Grid**: 4px. Spacing uses `--space-*` only: 4, 8, 12, 16, 20, 24, 32, 48,
  64 (plus 2px for badge padding). Off-grid values such as 0.35rem, 0.45rem or
  0.15rem are not allowed.
- **Rhythm**: 8px inside a group, 16px between related groups, 24px between
  sections, 32px page padding on desktop and 16px on phones.
- **Width**: content max 1100px; prose max 72ch.
- **Breakpoints**: phone ≤640px, tablet ≤960px, desktop >960px. Design phone
  first; each page is checked at 320, 390 and 1366 wide.
- **Tables** on phones: a table with more than two columns becomes a stacked
  list (one block per row: primary text on line one, meta on line two). Give
  it the `table-stack` class and mark its cells (see Components › Lists and
  tables). Evaluator evidence stacks too: name, badge and score on one line,
  the reason under it in prose. A table that must stay a table (diffs) scrolls
  inside its own container with a visible edge fade, and the first column
  stays readable.
- **Alignment**: the footer, nav content and page content share one left edge.

## Elevation & Depth

Depth is expressed by **surface step**, not shadow. Exactly one shadow exists,
`shadow-overlay`, and only overlays (menus, popovers, the open account menu)
use it. Cards have a 1px `border` and no shadow. No glows, no inner shadows,
no blur.

## Shapes

Two radii: `sm` 4px for controls, badges and inline code; `md` 6px for cards,
panels and menus. `full` only for avatars and status dots. Never mix radii on
one component. No pills for buttons.

## Motion & Micro-interactions

- Only color, background-color, border-color and opacity transition, at
  `fast` (120ms). Opening a menu or `<details>` may use `base` (180ms).
- No layout animation, no bounce, no entrance animation, no skeleton shimmer.
- `prefers-reduced-motion: reduce` disables all transitions and animations,
  with one exception: a spinner fades in and out (opacity only, nothing moves)
  instead of stopping, because a stopped spinner reads as finished.
- Loading is shown with text ("Evaluating…") plus a small spinner only where
  a server action is in flight.
  The spinner is drawn in `currentColor`, so it shows on any button fill.
- **Actions that run in place** (the change page, SI-87). A form whose press
  should not leave the page is still a plain `<form method="post">` that works
  with JavaScript off; it opts in with `data-inline-action`, and its button
  names its in-flight text in `data-pending` ("Promoting…"). The one nonce'd
  script (`src/ui/components/inline-actions.ts`) posts it in the background,
  swaps in the regions (`data-change-region`) of the page the server renders
  next, and shows the result at the top of the button's card: a success
  `.callout-success` that takes focus, titled by `data-done-title`, or a
  refusal `.callout-danger` with `role="alert"`, focus left on the button.
  Nothing is rendered on the client. Reuse this pattern; don't write another.

## Voice & Content Strategy

Stratum talks like a senior engineer: plain, specific, short.

- **Name things by what people call them.** Show the change title, not
  `chg_b994…`. Show `@handle`, never a bare username. IDs appear only as
  secondary meta, monospaced, shortened to 12 characters, selectable in one
  click (`user-select: all`).
- **Never show a raw enum.** `needs_changes` reads "Needs changes";
  `secret_scan` reads "Secret scan"; `llm` reads "LLM review". One
  label map in code (`src/ui/format.ts`) owns these strings.
- **Dates**: one formatter. Under 7 days: relative ("4h ago"). Older: "Dec 5,
  2026". Always in a `<time datetime>` with the absolute UTC time in `title`.
  Never show seconds. Never mix "4 hours ago", "4h ago" and "12/5/2026" on
  one product.
- **Buttons are verbs** naming the outcome: "Merge change", "Reject change",
  "Switch branch". Not "Submit", "OK", "Click here".
- **Empty states** say what will appear, why it's empty, and offer the one
  next action: "No changes yet. Agents open changes from a workspace. [Read
  the MCP guide]".
- **Errors** say what happened, why, and what to do, in that order, with the
  error code as secondary meta.
- **Page titles**: `<object title> · <project> · Stratum`. Never an ID.
- No exclamation marks, no emoji, no "Oops", no "Simply", no marketing in
  the product UI.
- The lowercase `stratum` is the wordmark only. Everywhere else: "Stratum",
  "Sign in", "Menu".

## Components

All components are plain HTML elements plus classes defined once in the app
stylesheet (see "Where styles live" below). Inline `style=` attributes are not
allowed except for a computed value (a percentage width). A new component gets
a section here before it ships.

### Where styles live

The stylesheet served at `/ui.css` is assembled by `src/ui/styles.ts` from one
module per area under `src/ui/css/`, so two changes to different pages edit
different files. Put a rule in its area's module; add a new module (and a part in
`STYLE_PARTS`) for a new area rather than growing a shared one.

| Module | Holds |
|---|---|
| `tokens.ts` | The reset and the `:root` tokens: `docs/design/tokens.css`, verbatim |
| `fonts.ts` | The `@font-face` rules for JetBrains Mono, which the Worker serves from `/fonts/` (`src/ui/fonts/`) |
| `globals.ts` | Focus ring, text wrapping, form controls, forced colors, links |
| `layout.ts` | The nav bar, content column, page header, cards, tables, footer, section tabs |
| `components.ts` | Badges, buttons, empty states, menus, form actions, page notices, commands |
| `project-header.ts` | The project crumb and tabs |
| `repo.ts` | File tree, file viewer, repo page, READMEs, Markdown alerts, callouts, sync line, commits |
| `changes.ts` | The change page and the changes list |
| `diff.ts` | Syntax highlighting and the diff viewer |
| `issues.ts`, `deployments.ts`, `activity.ts`, `webhooks.ts`, `sync.ts`, `usage.ts`, `awaiting.ts` | Their pages (`awaiting.ts` also holds the dashboard's "waiting on you" notice and the account menu's count) |
| `settings.ts`, `new-project.ts`, `import.ts`, `github-app.ts`, `auth.ts`, `error-page.ts` | Their pages |
| `form-errors.ts` | Inline form errors; last, so the invalid border wins |

`STYLE_PARTS` in `src/ui/styles.ts` is the cascade order: a later part wins a
tie between equal selectors, which is why some modules hold more than one part.
Moving a part changes which rule wins, so treat it like editing the rules.

Every module here and `src/ui/nav-css.ts` takes its colors, font sizes and
radii from a token, and sets no letter-spacing. `tests/design-tokens.test.ts`
reads each one and fails on a raw value, so a new module is held to it too. A
line that must differ says why in a `design-exception:` comment.

**Buttons.** Three variants: primary (accent fill, dark text), secondary
(`bg-raised`, `border-control`), danger (danger surface). Plus a link-style
`btn-link` for tertiary actions (`btn-small` shrinks any of them). Height `--control-h` (36px), 44px at
≤640px. At most **one primary button per region**. A destructive action is
never placed next to the primary at equal weight: it goes after a divider,
in an overflow `<details>` menu, or on the settings page. Actions a viewer
can't take are not rendered (a signed-out visitor sees no "Reject change").

**Form controls.** `input`, `select` and `textarea` are styled globally
(tokens.css). Never ship a control that renders with the browser's default
light styling. Every control has a visible `<label>`; placeholder text is
an example, not a label. A select always uses the drawn chevron. Field errors
sit under the field in `danger` text with `aria-describedby`.

**Pickers (branch, ref, filter).** A choice that navigates is a list of links
in a `<details>` menu, not a `<select>` plus a "Switch" button. The summary
shows the current value and a chevron ("main ▾"); the panel is an overlay
listing each option as a link, the current one checked. A filter field needs
script, so past 10 options the panel lists 10 (always including the current
value) and ends with a link to the full list ("View all branches").

**Tabs.** Underlined text tabs, `base` size, 2px `primary` underline on the
active tab, `aria-current="page"`. When tabs don't fit (phones), the first
four stay visible and the rest move into a "More ▾" `<details>` menu; the
active tab is always visible. Never hide overflow with an invisible scroller.
Four is a ceiling, not a promise: where four long labels would not fit beside
"More" (the settings section tabs at 390px), fewer stay in the row, by
breakpoint, so the row itself never overflows. `SectionTabs`
(`src/ui/components/section-tabs.tsx`) does this with no script: each tab is
in the row and in the menu, and the stylesheet shows it in exactly one.

**Auth shell.** A signed-out page with one job (completing a sign-in,
approving an account, a message after a magic link) uses `AuthShell`
(`src/ui/components/auth-shell.tsx`): the wordmark bar, one centered card
(`bg-card`, `md` radius), the page's title in `xl`, one primary action at full
width, and the source footer. Never a bare page with its own `<style>`.

**Steps.** A setup that takes several actions in order is a numbered list in
one card, one row per step: the number in a bordered box, a `md` title, one
sentence, and that step's control. A finished step says "Done" in a success
badge. Background that is not needed to act goes in a `<details>` below it,
with a "Learn more" link to the docs. One component draws a step
(`SetupStep` in `src/ui/components/setup-step.tsx`), on the GitHub App setup
page and in the empty dashboard's team setup, where the list sits under its
own heading and the steps link to their pages.

**Commands.** A command to run is a `.cli-command` box: mono, `sm`, `bg-panel`,
selected whole in one click (`user-select: all`). A one-line command wraps at
its spaces on a phone rather than hiding its end behind a scroll.

**Navigation.** The phone menu toggle is an icon button (three-line glyph)
with `aria-label="Menu"`, 44×44px, no text label, no border. Nav links use
sentence case.
The account menu's "Awaiting you" link carries a count of the changes waiting
on the person as a `badge-warning` `badge-count`, with the noun for screen
readers in a visually hidden span, only on pages that already read that count
(the dashboard and the list itself); elsewhere the link has no count. A zero
count shows no badge.

**Callouts.** A result or caution about the thing right next to it (the
import size check on the new-project form) is a `.callout`: a 3px left rule
and a mono `sm` title in the status color of its meaning (`callout-warning`,
`callout-danger`; info by default), then one sentence and, where there is
something to do, a short list under "What you can do". It sits inside the
card it is about, above the fields, so it lines up with them; it is not a card
of its own. In answer to a submission, a refusal is `role="alert"` and a
caution the person can act past is `role="status"`; a callout that is simply
part of the page (a change waiting on a person to promote it) takes no role. It is the same look as a Markdown alert (`.md-alert`), which
is for authored text only.

**Badges.** Sentence case, `xs`/500, `sm` radius, label from the label map,
colors from the status table. Badges are for state only, never decoration.
Don't repeat a badge that the current filter already implies (no "Open" on
every row of the Open filter).

**Meters.** How much of a fixed limit is used (repository storage in project
settings) is the figure first, in words ("420 MB of 1 GB (42%)"), then a
`.storage-meter` bar under it: an 8px `bg-raised` track, `sm` radius, at most
420px wide, filled in `accent-solid`, `warning-text` from 80% (with a "Nearly
full" warning badge) and `danger-text` at the limit (with a "Full" danger
badge). The fill's width is the one computed inline style. The bar is
`role="img"` with an `aria-label` that says the same as the words, so color is
never the only signal. A figure that is not known yet says when it will be,
not "0".

**Cards.** `bg-card`, 1px `border`, `md` radius, 20px padding, title in
`title-card`. Don't nest a card in a card. A card that holds one line of
text is a row, not a card.

**Lists and tables.** Rows are separated by `border`; hover fill `bg-raised`
on clickable rows; the whole row is one link target when the row is one
object. Numbers right-aligned with tabular figures. Long text wraps; IDs and
paths never wrap mid-token (they truncate with an ellipsis and a `title`).
Header cells carry `scope="col"`; an actions column's header is a visually
hidden "Actions". A table that stacks on phones (`table-stack`) marks one
`cell-primary` per row (line one), long text as `cell-block` (its own line,
prose, and the row aligns to the top on every width), and the actions cell as
`cell-actions` (last line). A meta cell whose value means nothing alone
("92%", a date) names itself with `data-label="Score"`; leave the label off
when the value already says it ("Never used").

**Markdown.** All user- or agent-authored long text (README, issue body,
comment, change description, evaluator reason) renders through the one
sanitized Markdown renderer (`src/ui/markdown.ts`, class `markdown-body`)
with GitHub-flavored extensions. Showing raw Markdown syntax is a bug.

- Prose font, `base` size, `leading-prose`; running text stops at 72ch, code
  blocks and tables may use the full width and scroll in their own box.
- Alerts (`> [!NOTE]`) are callouts: a 3px left rule and a mono title in the
  status color of their meaning. Note and Important use info, Tip success,
  Warning warning, Caution danger. Important is not purple: that color means
  merged and nothing else.
- Task lists keep their state as disabled checkboxes; no other input survives.
- Relative links resolve against the repo and the ref being browsed: a file
  opens its blob page, a directory its README (or the file tree), and `#section`
  the heading's `md-`-prefixed id. In a README or Markdown file they resolve
  from that file's directory and `/path` means the repo root; in text written
  on the site (issues, comments, descriptions) `/path` stays a site link.
- An image stored in the repo shows as a link to the file until the app can
  serve a file's raw bytes.
- Markdown files open rendered, with their source in a disclosure below.

**Code and diffs.** Mono, `sm`, `bg-panel`, own horizontal scroll, line
numbers in `diff-gutter-text`. Split view is offered only above 960px.

**Activity items.** Actor first, as `@handle` with an "agent" tag when the
actor is an agent, then the verb and a link to the object, then relative
time. Consecutive identical system events collapse ("Synced from upstream ×4").

## States

Every interactive component defines all of: default, hover, focus-visible,
active, disabled, and where relevant loading, empty, error and success.

- **Focus**: the global `:focus-visible` ring (2px `primary`, 2px offset). No
  component may remove it without replacing it with something at least as
  visible (WCAG 2.4.7, 2.4.11, 2.4.13 as an aim).
- **Hover** is never the only way to reveal information or an action.
- **Disabled** controls are 50% opacity and say why nearby when the reason
  isn't obvious ("Merging is blocked: 1 approval required").
- **Empty / loading / error** states are designed, not defaults (see Voice).
- **Platform errors** (Worker limits, 5xx) should land on Stratum's own error
  page, not the host's default page, wherever the app can catch them.

## Accessibility

Minimum bar is **WCAG 2.2 AA**; these are the criteria UI changes most often
break:

- 1.4.3 text contrast 4.5:1 (3:1 for ≥18.66px bold or ≥24px); 1.4.11 control
  boundaries, focus indicators and meaningful icons 3:1.
- 1.4.1 color is never the only signal; 1.3.1 semantic HTML (`<nav>`,
  `<main>`, `<table>` with `<th scope>`, `<dl>` for key/value, one `<h1>`).
- 1.4.10 reflow: no horizontal page scroll at 320px; 1.4.4 and 1.4.12 text
  resize and spacing don't clip content.
- 2.4.7 / 2.4.11 focus visible and not obscured; 2.1.1 everything works by
  keyboard (native elements do this for free).
- 2.5.8 target size: at least 24×24px everywhere; Stratum's own rule is 44px
  for primary touch targets at ≤640px. Checkboxes and radios are
  `--control-check` (20px) with a `--space-0-5` margin: a 24px target.
- One `<h1>` per page. On a project section page (Code, Changes, Issues,
  Activity, Tags, Settings) it is the project crumb in `ProjectHeader`; a page
  with a title of its own passes `hasPageTitle` and the crumb becomes a `<p>`.
  Markdown under a page heading renders with `headingOffset`, so a README's
  `# Title` is never a second `<h1>`.
- `tests/a11y-sweep.test.tsx` renders every page and fails on a missing or
  extra `<h1>`, an unlabelled control or a table that does not stack. A new
  page goes into `tests/helpers/ui-page-sweep.tsx`.
- 2.4.2 every page has a descriptive `<title>`; 4.1.2 custom controls
  (`<details>` menus) expose name and state.
- Respect `prefers-reduced-motion` and `forced-colors`.

## Do's and Don'ts

**Do**

- Use a token for every color, size, space, radius, shadow and duration.
- Lead each page with its state and its one primary action.
- Show real data in empty-state examples and docs screenshots.
- Check every UI change at 320, 390 and 1366px, keyboard only, before review.
- Reuse an existing component before inventing one; extend this file when you do.

**Don't (anti-slop list)** — none of these may ship:

- No generic AI-template look: no hero gradients, gradient text, glassmorphism,
  blurred blobs, glowing borders, neon accents, or "aurora" backgrounds.
- No emoji or decorative icons as UI. Icons only when they carry meaning,
  from one icon set, with an accessible name.
- No filler copy: "Seamlessly", "Supercharge", "Unlock", "Effortlessly",
  "Next-gen", "Built for the future", "Simply", "Oops!". Say the specific thing.
- No card grids of three identical feature cards with an icon each, unless
  the content truly is three parallel things.
- No uppercase letter-spaced labels, no pill buttons, no random radii.
- No new colors outside the tokens, no one-off font sizes, no off-grid spacing.
- No unstyled native control, no light-mode widget in the dark UI.
- No raw IDs, enums, snake_case or Markdown syntax shown to people.
- No two primary buttons in one region; no destructive action beside the
  primary at equal weight; no action shown to someone who can't take it.
- No layout that only works at desktop width; no horizontal page scroll.
- No lorem ipsum, placeholder avatars, fake metrics or stock imagery.
- No inconsistent density: one row height per list type, one card padding.
