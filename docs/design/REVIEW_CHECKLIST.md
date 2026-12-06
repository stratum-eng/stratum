# UI review checklist (v1)

Run this on every change that touches `src/ui/`, `src/routes/*.tsx`,
`src/middleware/*.tsx`, `website/` or any other rendered HTML. It is written
for a reviewer agent, including the workshop judge (`docs/workshop/judge.md`):
each item is pass or fail, and the review lists every failure with file, line
and the rule in `docs/design/DESIGN.md` it breaks.

- **Blocking:** any failure in sections A (blocking checks), B or C. The change
  does not merge until it is fixed.
- **Changes requested:** a failure in D to F, unless the change description
  explains the exception.
- **Unchecked is not passed.** If an item can't be checked from what you have
  (no screenshot, no test output), say so in the review. The judge treats a
  missing screenshot or a missing section A output as a failure of E1 or A.

The author runs sections A and the commands in each section on their own diff
before opening the change, fixes every failure, and pastes the outputs into the
change description. The reviewer re-checks them.

## A. Mechanical checks

```sh
npm run ui:check                  # origin/main...HEAD
npm run ui:check -- <base> <head> # any range
```

`scripts/ui-review-check.ts` reads only the lines the change adds to UI files
and prints one line per hit. It exits 1 when a blocking check fires.
**Paste its whole output into the change description; "clean" is the goal.**

| Check | Kind | What it catches | DESIGN.md |
| --- | --- | --- | --- |
| A1 | blocking | Raw color (`#hex` in a color property or SVG paint attribute, `rgb()`, `hsl()`) outside a token definition; trailing comments are ignored | Colors |
| A2 | blocking | `font-size` with a literal value | Typography |
| A3 | blocking | `margin`, `padding` or `gap` with a literal length | Layout |
| A4 | blocking | Inline `style=` | Components |
| A5 | blocking | `text-transform: uppercase`, `letter-spacing` | Typography |
| A6 | blocking | `outline: none` or `0` | States › Focus |
| A7 | candidate | A new `<select>` | Pickers |
| A8 | candidate | A status, type, kind, role or id rendered as text | Voice › Never show a raw enum |
| A9 | blocking | `toLocaleDateString` and friends | Voice › Dates |
| A10 | candidate | A hand-built `<time>`, an "ago" string, a sliced ISO date | Voice › Dates |
| A11 | candidate | An internal id (`chg_`, `iss_`, `usr_`, `wks_`, `prj_`) in a string | Voice › Name things |
| A12 | blocking | A `<style>` element in JSX (Hono escapes its text, so rules silently break) | Components |
| A13 | candidate | A `<table>` without `table-stack` | Layout › Tables |
| A14 | candidate | Title Case text, or an exclamation mark, in markup | Typography, Voice |
| A15 | blocking | `btn-info`, `btn-success` or `btn-ghost` in markup | Components › Buttons |
| A16 | blocking | Filler words from the anti-slop list ("Simply", "Seamlessly", "Oops", ...) | Do's and Don'ts |
| A17 | blocking | A new file in `src/ui/pages/` without a matching entry in `tests/helpers/ui-page-sweep.tsx` | Accessibility |

- **Exceptions.** A1 to A4 accept a line that says why it must break the rule:
  `design-exception: <reason>` in a comment on the same line (a computed width,
  a size relative to its line). No other check accepts one.
- **Candidates** (A7, A8, A10, A11, A13, A14) need a look. The reviewer marks
  each as fine, with one phrase why ("navigates: GitHub org picker submits a
  form, not a link"), or as a failure under the matching item below.

## B. Accessibility (WCAG 2.2 AA)

Run first: `npx vitest run tests/a11y-sweep.test.tsx tests/design-tokens.test.ts`.
Both must pass. The sweep renders every page in `tests/helpers/ui-page-sweep.tsx`
and fails on a missing or extra `<h1>`, an unlabelled control or a table with
more than two columns that does not stack.

- [ ] **B1.** Text contrast at least 4.5:1; control borders, focus ring and meaningful icons at least 3:1. Only tokens from the Colors table, and `text-faint` never carries something a person must read.
- [ ] **B2.** Every input, select and textarea has a visible `<label>`; placeholder is an example, not the label. Field errors use `aria-describedby`.
- [ ] **B3.** Status is never color alone: every badge and dot has words.
- [ ] **B4.** Keyboard only: every action reachable with Tab, Enter and Space; the global focus ring shows on each stop; nothing sticky covers it.
- [ ] **B5.** Targets at least 24×24px everywhere (checkboxes and radios use `--control-check` with its margin); primary actions at least 44px at ≤640px (`--control-h-touch`).
- [ ] **B6.** One `<h1>`. On a project section page it is the project crumb in `ProjectHeader`; a page with its own title passes `hasPageTitle`. Markdown under a heading renders with `headingOffset`. Headings in order, tables have `<th scope>`, key and value pairs use `<dl>`.
- [ ] **B7.** The page title passed to `Layout` is `<object> · <project>`, with `·` as the only separator; `Layout` adds ` · Stratum`. No id, no second "Stratum".
- [ ] **B8.** A new page is in `tests/helpers/ui-page-sweep.tsx` (A17).
- [ ] **B9.** No horizontal page scroll at 320px; text at 200% zoom doesn't clip.

## C. Correctness of what's shown

- [ ] **C1.** No raw enum, snake_case, internal id or Markdown syntax reaches the page. Status words come from the one label map: `changeStatusLabel` and friends in `src/ui/change-status.ts`, `evaluatorLabel` and `checkStatusLabel` in `src/ui/format.ts`. A new status gets a label there, not a local string.
- [ ] **C2.** People appear as `@handle` through `ActorName`; agents carry the agent tag.
- [ ] **C3.** Every date renders through `<Timestamp>` (relative under 7 days, "Dec 5, 2026" after, absolute UTC on hover), `<AbsoluteTime>` for a time still ahead, or `<ClockTime>` for log lines. Never seconds, except `ClockTime`.
- [ ] **C4.** Long text people or agents wrote renders through `src/ui/markdown.ts` (`markdown-body`). Relative links resolve against the repo and ref.
- [ ] **C5.** Every link resolves. Check each new `href` against a route that exists.
- [ ] **C6.** Actions the viewer can't take are not rendered (a signed-out visitor sees no "Reject change").
- [ ] **C7.** Errors a person can reach land on Stratum's error page in words (`src/middleware/html-errors.tsx`), never raw JSON or a blank 500.

## D. Visual system

- [ ] **D1.** Only tokens: colors, sizes, spacing, radii, shadow, motion (A1 to A6 clean or excepted).
- [ ] **D2.** Buttons: primary, secondary, danger, or `btn-link` for tertiary; `btn-small` only to shrink one of those. One primary per region. A destructive action is never beside the primary at equal weight: after a divider, in an overflow `<details>` menu, or on the settings page.
- [ ] **D3.** Button labels sit centred in one control height (`tests/design-tokens.test.ts` covers the stylesheet; check any new button class too).
- [ ] **D4.** Form controls use the global styles from `tokens.css`; no browser-default light control, no per-form restyling of inputs.
- [ ] **D5.** Badges are sentence case and take their color from the status table's meaning, not from the raw value (`badge-${status}` is A8).
- [ ] **D6.** No card inside a card; no one-line card; one row height per list type.
- [ ] **D7.** Footer, nav and content share one left edge.
- [ ] **D8.** A signed-out page with one job uses `AuthShell`; a picker that navigates is a `<details>` menu of links; section tabs use `SectionTabs`.

## E. Responsive and states

- [ ] **E1.** Screenshots at 390px and 1366px for every changed screen, before and after, attached to the change or linked from its description.
- [ ] **E2.** A table with more than two columns has `table-stack`, one `cell-primary` per row, long text as `cell-block`, actions as `cell-actions`, and `data-label` on meta cells whose value means nothing alone. A table that must stay a table scrolls in its own box with an edge fade.
- [ ] **E3.** Tabs: the active tab is visible on a phone; overflow goes into "More".
- [ ] **E4.** Empty, loading, error and disabled states exist and are worded per DESIGN.md (an empty state names the next action; a disabled control says why nearby).
- [ ] **E5.** Inputs are 16px at ≤640px.

## F. Copy and anti-slop

- [ ] **F1.** Sentence case everywhere: headings, buttons, tabs, badges, nav (A14 candidates resolved).
- [ ] **F2.** Buttons are verbs naming the outcome ("Merge change", not "Submit").
- [ ] **F3.** No filler words, emoji, exclamation marks, gradients, glows or decorative icons (A16).
- [ ] **F4.** Errors say what happened, why, and what to do, with any code as secondary meta.
- [ ] **F5.** User-visible change has a `changelog.d/` fragment.

## Output format

Start with the verdict, then one line per failure, then one line per candidate
you cleared. Nothing else.

```
UI review: PASS | CHANGES REQUESTED | BLOCKED
- [A4] src/ui/pages/repo.tsx:325 inline style={{ color: "#aaa" }} → use .text-muted (DESIGN.md › Components)
- [B2] Branch picker has no visible label at 390px (screenshot 2)
- [E1] No screenshots attached for the changed settings page
Cleared: [A8] change-detail.tsx:937 key={comment.id} is an attribute, not text
```

BLOCKED means a blocking failure (A blocking check, B or C). CHANGES REQUESTED
means only D to F failures. PASS means none, and every candidate cleared.
