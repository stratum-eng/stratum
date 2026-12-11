### Fixed
- **Error pages respect `text/html;q=0`.** A client whose `Accept` header marks HTML as not acceptable (`text/html;q=0`) now keeps the JSON error body instead of getting the HTML error page, and a type that only starts with `text/html` no longer counts as asking for a page.
