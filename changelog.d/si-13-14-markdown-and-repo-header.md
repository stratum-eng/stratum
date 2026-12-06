### Fixed
- **Issues, comments and Markdown files read as formatted text.** Issue bodies and comments
  were shown as raw Markdown in a monospaced block; they now render through the same sanitized
  renderer as READMEs and change descriptions, and a `.md` file opens rendered, with its source
  one click away.
- **README links work.** Relative links (`ROADMAP.md`, `docs/…`, `../x.md`, `#section`) resolved
  against the page they were shown on and mostly 404ed; they now open the file on the branch
  being browsed, a directory opens its README, and section links land on the heading.
- **GitHub alerts and task lists render.** `> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`
  and `[!CAUTION]` show as callouts instead of printing the marker, and `- [x]` items keep their
  checked state.

### Changed
- **Branch picker is a menu.** The branch `<select>` and its separate "Switch" button are
  replaced by a menu of branches; past ten it links to the branches page.
- **Project tabs fit a phone.** Below 640px the first four tabs show and the rest sit under
  "More"; the tab you are on is always visible, and every tab is 44px tall. The phone menu
  button is now a 44px icon. Issue dates use the shared format ("4h ago", "Dec 5, 2026").
