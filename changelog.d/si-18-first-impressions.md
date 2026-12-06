### Changed
- **A first visit says what Stratum is.** Signed out, the app's home page is no longer an empty
  "Dashboard" asking you to sign in: it says in a line what Stratum is, offers "Sign in", and,
  on an instance that hosts the public `@stratum/stratum` project, links to it so you can look
  around before making an account. A signed-in account with no projects is told to import a
  repository from GitHub or start a blank one, with one "Create a project" button.
- **The error page's main action fits who is looking.** Signed out, a 404 offers "Sign in" first
  and "Go to home page" second; signed in, it offers your dashboard and no sign-in. The page's
  code, title and spacing now use the design system's sizes.
- **The sign-in page matches the rest of the app.** It uses the same card as the pages a magic
  link lands on: the "Sign in" button is the app's primary blue, GitHub, Google and SSO are
  secondary buttons, and the "or" between them is drawn as a rule across the card again instead
  of sitting at its left edge. Buttons on it are 44px tall on a phone.
- **The footer lines up with the page.** Its rule and text now start on the content's left edge
  and end on its right, at every width.
