### Fixed
- **Every page has one heading a screen reader can name it by.** The Code, Changes,
  Issues, Activity, Tags and Settings pages had no `<h1>`; the project name is now the
  page heading there, and a README's own `# Title` no longer becomes a second one.
- **Every form field has a label.** The issue search, the change comment box, the
  sync frequency menu and the delete-confirmation fields on project and account
  settings were named only by placeholder text, which screen readers do not read as
  a label.
- **Checkboxes and radio buttons are easier to hit.** They are 20px with room around
  them, a 24px target (WCAG 2.2 target size), on every page including sign-in and
  sign-up.
- **Sign-up's helper text is readable.** The username rules, the field notes and the
  "or" divider were drawn in a color that failed text contrast; they now meet 4.5:1.
- **Tables fit a phone.** At 640px and narrower, tables with more than two columns
  (evaluator evidence, checks, tags, commits, sync history, tokens, connected apps,
  agents, passkeys, invite codes, branches, deploy secrets, GitHub installations)
  turn into stacked rows: the name first, the details under it, nothing cut off or
  hidden off-screen. Evaluator reasons read as prose under the evaluator, on every
  width.
- **The Changes and Issues filters no longer push the page sideways at 320px.**
