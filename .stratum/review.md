# Review guidance for Stratum

Stratum is a public, multi-tenant code forge on Cloudflare Workers. Every
change gets a security pass as well as a correctness pass. Flag a security
finding only when you can point to the line and say how it is reached; don't
pad the review with generic advice.

## Security pass

- **Authorization on every route and MCP tool.** A new or changed handler that
  reads or writes a project, workspace, change, issue, org or token must check
  access with the existing helpers (`canReadProject`, `canWriteProject`,
  `canWriteWorkspace` in `src/utils/authz.ts`, org membership and role checks)
  for the resource actually touched, not for a different id from the request.
  Refusals go through `refuseProjectAccess`, so a private project looks
  missing to anyone outside a token's binding. Agent tokens must not reach
  actions reserved for users (approvals, review verdicts, promotes of
  protected configuration).
- **Authentication and sessions.** Changes to `src/middleware/auth.ts`, SSO,
  passkeys, magic links or tokens: compare secrets with `constantTimeEqual`
  (`src/utils/crypto.ts`), keep
  tokens hashed at rest, keep cookies `HttpOnly`, `Secure` and `SameSite`, and
  never log a token, cookie, code or key.
- **Injection.** D1 SQL uses bound `?` parameters; flag any SQL built from
  request or repository input by concatenation or template strings. Git
  refs, paths and arguments from users must be validated before reaching
  isomorphic-git or a shell (`..`, leading `-`, absolute paths, NUL bytes).
- **HTML and Markdown.** User or repository content reaches the page only
  through the server-rendered JSX escaping or `src/ui/markdown.ts`
  (sanitize-html). Flag `dangerouslySetInnerHTML`, raw HTML strings, new
  allowed tags or attributes, `javascript:`/`data:` URLs, and anything that
  loosens the CSP in `src/middleware/security-headers.ts`.
- **SSRF.** Outbound `fetch` to a URL a user controls (webhooks, mirrors,
  imports, OIDC discovery, CI executors) must go through the existing checks
  (`privateHostReason` and the validators in `src/utils/validation.ts`,
  `validateOidcUrl`): https only, no private, loopback or link-local
  addresses, no credentials in the URL, redirects not followed blindly.
- **Secrets.** No credential, private key or real token in code, tests,
  fixtures or docs. Secrets come from Wrangler secrets or `.dev.vars`.
- **Workflows (`.github/workflows/`).** No `pull_request_target` or
  `workflow_run` that checks out or runs pull request code; no `${{ }}`
  expression with event text (titles, bodies, branch names, comments) inside
  a `run:` script (pass it through `env:`); `permissions:` as narrow as the
  job needs; third-party actions pinned to a full commit SHA.
- **Token scopes.** A new API token, GitHub App permission, Cloudflare
  binding or OAuth scope should be the narrowest that works, and say why.

Name the severity (critical, high, medium, low) of each security finding and
how an attacker would reach it.
