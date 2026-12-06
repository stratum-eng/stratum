# UI review checklist

Run this on every change that touches `src/ui/`, `src/routes/*.tsx`,
`website/` or any rendered HTML. It is written for a reviewer agent: each item
is pass/fail, and the review lists every failure with file, line and the rule
in `docs/design/DESIGN.md` it breaks. One failure in sections A–C blocks the
merge; D–F failures are requested changes unless the PR explains the exception.

## A. Mechanical checks (run the commands)

Run from the repo root against the changed files (`git diff --name-only main...HEAD`).
Any output line in an added or changed line is a failure.

```sh
CHANGED=$(git diff --name-only main...HEAD -- 'src/ui/**' 'src/routes/*.tsx' | tr '\n' ' ')
DIFF=$(git diff -U0 main...HEAD -- $CHANGED | grep '^+' | grep -v '^+++')

# A1 raw colors outside the token block
echo "$DIFF" | grep -nE '#[0-9a-fA-F]{3,8}\b|rgba?\(' | grep -v -- '--[a-z-]*:'
# A2 font sizes not from the scale
echo "$DIFF" | grep -nE 'font-size:\s*[0-9.]+(px|rem|em)' | grep -v 'var(--text-'
# A3 spacing not from the scale (margin, padding, gap with a literal)
echo "$DIFF" | grep -nE '(margin|padding|gap)[a-z-]*:\s*[^;]*[0-9.]+(px|rem)' | grep -v 'var(--space-'
# A4 inline styles in JSX
echo "$DIFF" | grep -nE 'style=\{|style="'
# A5 uppercase transforms and letter-spacing on labels
echo "$DIFF" | grep -nE 'text-transform:\s*uppercase|letter-spacing'
# A6 focus outline removed
echo "$DIFF" | grep -nE 'outline:\s*(none|0)'
# A7 a new <select> (pickers that navigate must be <details> menus)
echo "$DIFF" | grep -nE '<select'
# A8 raw enum or id rendered (look for {x.status} / {x.id} without a label/format call)
echo "$DIFF" | grep -nE '\{[a-zA-Z.]*\.(status|type|evaluator|id)\}'
# A9 toLocale* date formatting (use the one formatter in src/ui/format.ts)
echo "$DIFF" | grep -nE 'toLocale(Date|Time)?String'
```

A1–A3 may pass with a comment on the same line naming why a literal is needed
(e.g. a computed width). A7–A8 need a human look: they flag candidates.

## B. Accessibility (WCAG 2.2 AA)

- [ ] Text contrast ≥4.5:1; control borders, focus ring and meaningful icons ≥3:1.
- [ ] Every input, select and textarea has a visible `<label>`.
- [ ] Status is never conveyed by color alone (badge has words).
- [ ] Keyboard only: every action reachable with Tab, Enter and Space; focus ring visible on each stop; focus never hidden behind sticky UI.
- [ ] Targets ≥24×24px everywhere and ≥44px for primary actions at ≤640px.
- [ ] One `<h1>`; headings in order; tables have `<th scope>`; key/value uses `<dl>`.
- [ ] `<title>` is `<object> · <project> · Stratum`, no IDs.
- [ ] No horizontal page scroll at 320px; text at 200% zoom doesn't clip.

## C. Correctness of what's shown

- [ ] No raw enum, snake_case value, internal ID or Markdown syntax visible.
- [ ] People appear as `@handle`; agents carry the agent tag.
- [ ] Dates come from the shared formatter (relative <7 days, else "Dec 5, 2026") inside `<time>`.
- [ ] Every link resolves (relative links in rendered Markdown included).
- [ ] Actions the viewer can't take are not rendered.

## D. Visual system

- [ ] Only tokens: colors, sizes, spacing, radii, shadow, motion.
- [ ] Buttons: one primary per region; destructive actions separated from it.
- [ ] Form controls use the global styles (no browser-default light controls).
- [ ] Badges are sentence case and use the status table's meaning→color map.
- [ ] No card inside a card; no one-line cards; one row height per list type.
- [ ] Footer, nav and content share a left edge.

## E. Responsive and states

- [ ] Screenshots attached at 390px and 1366px for every changed screen (before and after).
- [ ] Tables with more than two columns stack on phones, or scroll in their own box with an edge fade.
- [ ] Tabs: active tab visible on phone; overflow goes into "More".
- [ ] Empty, loading, error and disabled states are designed and worded per DESIGN.md.
- [ ] Inputs are 16px at ≤640px.

## F. Copy and anti-slop

- [ ] Sentence case; buttons are verbs naming the outcome.
- [ ] No filler words, emoji, exclamation marks, gradients, glows or decorative icons.
- [ ] Empty states name the next action; errors say what, why and what to do.

## Output format

```
UI review: PASS | CHANGES REQUESTED | BLOCKED
- [A4] src/ui/pages/repo.tsx:325 inline style={{ color: "#aaa" }} → use .text-muted (DESIGN.md › Components)
- [B]  Branch picker has no visible label at 390px (screenshot 2)
```
