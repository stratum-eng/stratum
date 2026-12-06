### Fixed
- **A link or form in the web app no longer ends on raw JSON or a bare error block.** The
  sign-in page shows the "Single sign-on (SSO)" button only when the server has SSO set up.
  Opening `/auth/sessions` in a browser goes to Settings › Security, which now lists your
  signed-in sessions; API clients still get JSON. Every refusal of the new-project form —
  including the ones the API used to answer in JSON, and a failure on our side — comes back as
  the form with the reason. A failed branches page, an unresolvable `?ref=`, and any other page
  navigation whose route answers with a JSON error (such as `/auth/sso` or `/auth/github` on a
  server where they are not set up) now show the branded error page with the same status.
  `/api/` paths and clients that do not send `Accept: text/html` keep their JSON responses.
