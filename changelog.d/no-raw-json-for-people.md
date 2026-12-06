### Fixed
- **A button on a page that fails now shows why, on a page, instead of raw JSON.** Promote,
  Merge, Reject and the other change-page buttons post to API addresses, and any refusal there
  used to land on a bare `{"error": ...}` body. It now shows the error page with the reason and a
  Go back button to where you pressed it. Scripts and API clients still get JSON.
- **Unknown addresses opened from a link show the not-found page.** Link openers that send
  `Accept: */*` got `{"error":"Not found"}`; they now get the page. API, MCP and git addresses
  keep JSON.

### Added
- **Common addresses go where you meant.** `/dashboard`, `/home` and `/projects` go to your
  dashboard, `/login` and `/signin` to sign-in, and `/signup` and `/register` to sign-up.
