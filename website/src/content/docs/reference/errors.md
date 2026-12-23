---
title: "Error Codes"
description: "HTTP status codes and the machine-readable error codes Stratum returns."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/api/errors.md"
---

Errors are returned as JSON: `{ "error": "<human-readable message>" }`, with a
machine-readable `code` field present on some errors. The per-endpoint status
codes are in the [OpenAPI specification](/reference/openapi/).

A browser is the one exception. A page navigation (a `GET` or `HEAD` outside
`/api/` whose `Accept` names `text/html` with a q-value above 0) or a form
posted from a page gets the branded HTML error page, with the same status, in
place of a JSON error body, whether that body is `application/json` or any
`application/*+json` type such as `application/problem+json`. Send
`Accept: application/json`, `text/html;q=0`, or no `Accept` header, to keep
JSON. The org refusals `SECOND_FACTOR_REQUIRED` and `IP_NOT_ALLOWED` choose
between their page and JSON by the same `Accept` rule. `GET /auth/sessions` likewise sends a browser to the
Security page, and answers JSON otherwise: it picks the page only when `Accept`
gives `text/html` a higher q-value than `application/json` (q defaults to 1,
`q=0` means not acceptable, and a tie goes to whichever is named first).

## HTTP Status Codes

| Code | Meaning |
|------|---------|
| 200 | OK |
| 201 | Created |
| 202 | Accepted — the work runs asynchronously (e.g. project/account deletion) |
| 302 / 303 | Redirect — form-encoded requests to form-friendly endpoints redirect instead of returning JSON |
| 400 | Bad Request — includes a JSON body that is empty, not valid JSON, or not the object the endpoint reads (`INVALID_BODY`) |
| 401 | Unauthorized |
| 403 | Forbidden |
| 404 | Not Found |
| 409 | Conflict — merge staleness and merge conflicts (see codes below) |
| 410 | Gone — the resource was deleted |
| 413 | Payload Too Large — a request body exceeded its cap (`PAYLOAD_TOO_LARGE`; the git and `/mcp` paths have their own caps) |
| 422 | Unprocessable — the request was understood but cannot be applied |
| 429 | Rate Limited |
| 500 | Server Error — the body is fixed words (usually `Internal error`, with a `code` when there is one), never the failure's own text, which is logged on the server |
| 501 | Not Implemented — an optional integration is not configured on this instance (e.g. GitHub/Google OAuth) |
| 502 | Bad Gateway — an upstream provider call failed |
| 503 | Service Unavailable — a dependency is unhealthy, or an optional binding is absent (see `DEPLOY_QUEUE_UNAVAILABLE`) |
| 504 | Gateway Timeout — an operation exceeded its bound (see `PUSH_TIMEOUT`) |

## Machine-readable error codes

- Caller authentication failures carry **no machine-readable code**: a `401`
  is `{"error": "Invalid token"}` (or similar) with no `code` field. Branch on
  the status, not a code. (`AUTH_ERROR` exists internally but surfaces only
  when one of the *instance's* outbound repository credentials fails — during a
  sync push, or when the project repository refuses a conflict resolution's
  push — it never describes your own authentication.)
- `404`s likewise usually carry no code — `{"error": "..."}` only — and an
  unauthorized private project is deliberately indistinguishable from a
  missing one. There is no `PROJECT_NOT_FOUND` code. Where a code does appear
  on a 404 it is the generic `NOT_FOUND`, or one of the few listed below that
  name what is missing (such as `USER_NOT_FOUND` or `ORG_NOT_FOUND`).
- The standard rate limiter's `429` carries **no machine-readable code**: it
  has `{"error": "Too many requests"}` plus `Retry-After`, `X-RateLimit-Limit`,
  and `X-RateLimit-Remaining` headers. Limits are per minute and approximate: on
  Stratum's hosted service each Cloudflare location counts separately, and a
  successful response reports only `X-RateLimit-Limit`, not how much of it is
  left. Back off on `429` and honour `Retry-After` rather than pacing against
  a remaining count. Some endpoint-specific limits answer `429` with a code,
  listed below: `RATE_LIMITED` (agent signup emails), `EXPORT_RATE_LIMITED`,
  `ORG_INVITE_LIMIT` and `RESEND_TOO_SOON`
- `INVALID_BODY` — `400`; an endpoint that takes a JSON body got one that is
  empty or is not valid JSON. Most endpoints that read fields from an object
  answer the same for a body that is `null`, an array, a string, a number or a
  boolean; a few (merge freeze, org default policy, the mirror settings, API
  token creation) answer that case with their own `400`, and the workspace
  remote credential reads a non-object body as no options. The message says which
  and never repeats what was sent. Authentication and access checks run first,
  so a caller who may not use the endpoint still gets its `401`, `403` or
  `404`. Endpoints whose body is optional, such as creating a workspace or
  promoting a change to a pull request, read an empty body as `{}`, but still
  answer malformed JSON with this code. A few surfaces keep their own error
  shape for the same mistake: SCIM answers its `invalidSyntax` error and
  `POST /oauth/register` answers `invalid_client_metadata`
- `TOKEN_SCOPE_INSUFFICIENT` — a `read` token was used for a write. Returned
  `403`, checked before routing on the HTTP method, on API routes. The git
  smart-HTTP router enforces the same rule on the resolved operation (so
  `git push` and its `git-receive-pack` advertisement are refused too) but
  answers with its deliberate plain-text `404` — never this code — so an
  unauthorized caller cannot distinguish "no permission" from "no such repo"
- `TOKEN_BINDING_EXCLUDES_ROUTE` — `403`; a token bound to one project or
  organization was used on an endpoint outside the project surfaces (account
  settings, token or agent minting, organization administration, bulk import,
  the admin API, or the web UI). Checked before routing, but after the
  read-only rule: a `read` bound token sending a non-`GET`/`HEAD` request to
  such an endpoint (e.g. `POST /api/agents`) gets `TOKEN_SCOPE_INSUFFICIENT`
  instead. A bound token used on a *project* outside its binding gets that
  route's ordinary not-found answer instead — even on routes that answer a
  non-writer with `403` — so the binding does not reveal what else exists
- `TOKEN_LIMIT_REACHED` — `409`; the account already holds 20 active tokens.
  Revoked tokens do not count toward the limit
- `ACCOUNT_DELETE_NEEDS_SESSION` — `403`; account deletion (`DELETE /api/users/me`)
  needs a browser session or a token created with `canDeleteAccount`. The body's
  `confirmUrl` is the settings page where the deletion can be confirmed in the
  browser. Nothing changes.
- `SESSION_REQUIRED` — `403`; the endpoint accepts the browser session cookie
  only. Applies to token management (`/api/users/me/tokens`,
  `legacy-token/disable`), to `rotate-token` when called with a scoped token,
  and to an `approve` review verdict sent with a scoped token or OAuth grant
  (the body carries `approveUrl`, the change page to approve on)
- `SESSION_EXPIRED` — `401`; the browser session is no longer valid
- `ADMIN_REQUIRES_DIRECT_CREDENTIAL` — `403`; an MCP/CLI OAuth grant was used on
  `/api/admin/*`, on a project's break-glass
  [`resync`](/reference/endpoints/#resync-from-github-break-glass) endpoint, or
  to freeze or lift a project's [merge freeze](/reference/endpoints/#merge-freeze).
  The `/api/admin/*` refusal happens before routing; the others happen at the
  start of their handlers. Both apply even when the account behind
  the grant is the instance administrator or the project's admin. A read-only
  grant on resync gets `TOKEN_SCOPE_INSUFFICIENT` first
- `RESYNC_DIVERGED` — `409`; a break-glass resync found that the project's
  default branch and the branch on GitHub have diverged. The body carries
  `projectSha` and `upstreamSha`. Nothing was changed. The other `RESYNC_*`
  codes are under [Break-glass resync](#break-glass-resync) below, and with the
  [endpoint](/reference/endpoints/#resync-from-github-break-glass)
- `CSRF` — `403`; a `POST`/`PUT`/`PATCH`/`DELETE` arrived with an `Origin` or
  `Referer` that is missing, malformed, or names a different host. Enforced for
  session-cookie callers and for the few unauthenticated endpoints that must not
  be forgeable (magic-link verify); bearer-token callers are unaffected
- `IP_NOT_ALLOWED` — `403`; the request came from outside an organization's IP
  allowlist and asked for that org's resources (its projects or
  `/api/orgs/{slug}/` endpoints). The body carries `org` and the `ip` Stratum
  saw (`null` when the request had no client address). Only a member sees this;
  anyone else gets the route's usual `404`. Over git it is a plain-text `403`
  with an `X-Stratum-Error-Code: IP_NOT_ALLOWED` header. See
  [Organization IP allowlists](/guides/org-ip-allowlist/)
- `TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT` — `403`; an API token that breaks an
  organization's maximum token lifetime (no expiry, or an expiry further from
  its creation than the org allows) asked for that org's resources. The body
  carries `org` and `maxTokenLifetimeDays`. Only a member's token sees this;
  anyone else gets the route's usual `404`. Over git it is a plain-text `403`
  with an `X-Stratum-Error-Code: TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT` header. The
  same code comes with `400` when creating a token bound to that org or one of
  its projects without an expiry within the limit, and with `503` (and
  `maxTokenLifetimeDays: null`) when the limit could not be read. See
  [Organization API token lifetime](/guides/org-token-lifetime/)
- `CREDENTIAL_REFUSED_BY_ORG` — `403`; an organization admin stopped this API
  token, agent, OAuth grant or legacy API key from reaching the organization's projects, and
  it asked for that org's resources. The body carries `org`. The credential
  keeps working outside that org. Only a member's credential sees this; anyone
  else gets the route's usual `404`. Over git it is a plain-text `403` with an
  `X-Stratum-Error-Code: CREDENTIAL_REFUSED_BY_ORG` header. The same code comes
  with `503` when the org's refusals could not be read; try again. See
  [Organization credentials](/guides/org-credentials/)
- `OWNER_CREDENTIAL` — `403`; `DELETE /api/orgs/{slug}/credentials/{kind}/{id}`
  asked to revoke one of the organization owner's own credentials, and the
  caller is an admin who is not the owner. Only the owner can revoke or refuse
  the owner's credentials. Nothing was changed. See
  [Organization credentials](/guides/org-credentials/)
- `SSO_REQUIRED` — `401`; a browser session was ended because an organization
  requires single sign-on for the account's email domain and the session did
  not sign in through it. The body carries `org` and `signIn`, the page to sign
  in again at (`/auth/sso/{slug}/required`); a page load is redirected there
  instead. API tokens never see this. See
  [Organization single sign-on](/reference/authentication/#organization-single-sign-on)
- `SSO_CHECK_UNAVAILABLE` — `503`; whether an organization requires single
  sign-on for the session's account could not be checked just now (or, from
  `POST /auth/sessions/refresh`, whether the session is a break-glass one). The
  session is kept; try again
- `SESSION_NOT_EXTENDABLE` — `403`; `POST /auth/sessions/refresh` was asked to
  extend an organization owner's break-glass session, which lasts at most 12
  hours. The session and its cookie are kept until they expire
- `SSO_CONNECTION_NOT_ACTIVE` — `409`; `PUT /api/orgs/{slug}/security` asked to
  require single sign-on while the org's connection is not enabled with
  verified domains, or `POST /api/orgs/{slug}/security/sso-credentials/revoke`
  was called without such a connection (nothing is covered). `connection` says
  which: `none`, `unverified` or `disabled`
- `SSO_OWNER_SECOND_FACTOR_REQUIRED` — `409`; `PUT /api/orgs/{slug}/security`
  asked to require single sign-on (or saved it on again) while the
  organization's owner has no passkey. The owner's break-glass sign-in asks
  for one, so the owner adds a passkey first. Nothing in the request was
  saved, and a requirement already on stays on
- `OWNER_CANNOT_LEAVE` — `409`; an organization's owner asked to remove
  themselves from it. The owner stays a member
- `OWNER_CANNOT_BE_REMOVED` — `409`; an org admin asked to remove the
  organization's owner from it. Nothing changed
- `OWNER_CANNOT_BE_DEMOTED` — `409`; an org admin other than the owner asked
  to make the organization's owner a member. Only the owner can change their
  own role
- `LAST_ORG_ADMIN` — `409`; making a member of an organization, or removing,
  its last admin. Make someone else an admin first
- `NOT_ORG_MEMBER` — `400`; adding someone to an organization's team who is not
  a member of that organization (the same answer for an id no account has).
  Add them to the organization first
- `IP_ALLOWLIST_SELF_LOCKOUT` — `409`; `PUT /api/orgs/{slug}/security` would save
  an IP allowlist that excludes the caller's own address. Resend with
  `"allowSelfLockout": true` to save it anyway
- `SECOND_FACTOR_REQUIRED` — `403`; an organization requires a second factor
  (a passkey) and the session did not sign in with one. Returned on that
  org's resources, and when an API token, an agent or a workspace remote
  credential created from such a session could reach the org. The body carries `org` and `enroll`, the
  page to add a passkey at. A browser page load gets the HTML page instead
- `ADMIN_SECOND_FACTOR_REQUIRED` — `409`; `PUT /api/orgs/{slug}/security` was
  asked to require a second factor by an admin who has no passkey yet.
  Register one for your own account first
- `ORG_ACCESS_LOOKUP_FAILED` — `503`; the check of an organization's IP
  allowlist or token lifetime could not read the caller's access to the org.
  Nothing was done; retry
- `DOMAIN_VERIFICATION_FAILED` — `400`;
  `POST /api/orgs/{slug}/sso/verify-domains` did not find the expected TXT
  record on every domain. `failedDomains` lists the ones that failed
- `USER_NOT_FOUND` — `404`; an organization member endpoint named a username
  no account has
- `NOT_ORG_ADMIN` — `403`; reading or changing an organization's default
  policy, or moving a project into an organization, by someone who is not an
  admin of it
- `AGENT_CANNOT_SET_POLICY` — `403`; an agent (its own token, or a connection
  bound to one) asked to read or change an organization's default policy. An
  org admin does that as a person
- `POLICY_INVALID` — `400` when an organization default policy sent to
  `PUT /api/orgs/{slug}/default-policy` does not load (the message is the
  loader's); `409` when a check is re-run on a project whose policy file is
  invalid
- `AGENT_NOT_ALLOWED` — `403`; an agent credential asked to delete a project,
  or to resend a sign-up invite. Both are a person's to do
- `PROJECT_READ_ONLY` — `403`; the caller can read this organization project
  but not change it. An org admin can add them to a team with write permission
- `TOKEN_REQUIRED` — `403`; a browser session asked for a workspace remote
  credential (`POST .../workspaces/{name}/remote-credential`). Call it with an
  API token, an agent token or an MCP grant
- `REAUTHENTICATION_REQUIRED` — `403`; changing passkeys or recovery codes
  needs a sign-in within the last 15 minutes. Sign in again. (The same
  endpoints answer `SESSION_REQUIRED` to an API token)
- `NO_PASSKEY` — `409`; recovery codes were asked for before the account has a
  passkey. Register one first
- `SESSION_CHECK_UNAVAILABLE` — `503`; `POST /auth/sessions/refresh` could not
  check whether the session is a break-glass one. Nothing changed; retry
- `EXPORT_RATE_LIMITED` — `429`, with `Retry-After`; `GET /api/me/export` was
  called again within the hour. One export an hour
- `ISSUE_CHANGED` — `409`; an issue edit sent `ifUpdatedAt` and someone changed
  the issue since. Nothing was written; the body carries the issue as it is now
- `WORKSPACE_NAME_TAKEN` — `409`; creating a workspace with a name the project
  already uses. Pick another, or leave the name out to get one generated
- `IMPORT_TOO_LARGE` — `422`; creating a project from a repository that is over
  an import limit. Nothing was created. `sizeCheck` says what is over which
  limit
- `GITHUB_PRIVATE_REPO_NOT_LINKED` — `403`; creating a project from a private
  GitHub repository that the instance's GitHub App cannot reach for you. The
  message names the fix
- `PUSH_MIRROR_ENABLED` — `409`; a project with a push mirror enabled was asked
  to sync from GitHub, or a change on it to be promoted to a pull request.
  With a mirror, GitHub is the read-only copy
- `PUSH_MIRROR_UNKNOWN` — `503`; whether the project has a push mirror could not
  be read, so the sync or promotion was not done. Retry
- `AGENT_CANNOT_EVALUATE` — `403`; an agent asked
  `POST /api/changes/{id}/evaluate`, which can spend on an AI review. A person
  starts it
- `PROMOTION_NEEDS_PERSON` — `403`; an agent token, a scoped API token or an
  OAuth connection asked `POST /api/changes/{id}/github-pr` for a pull request
  that is not a draft, or for a promotion that changes `.github/`. Those open a
  draft, or need a person signed in to Stratum
- `READY_NEEDS_PERSON` — `403`; a scoped API token or an OAuth connection asked
  `POST /api/changes/{id}/github-pr/ready` to mark a pull request ready for
  review. Only a person signed in to Stratum can mark a pull request ready for
  review
- `NOT_PROMOTED` — `409` when marking a pull request ready for review on a
  change that has no open pull request; `404` when reading the pull request
  feedback of a change that was never promoted
- `PULL_REQUEST_CLOSED` — `409`; marking a pull request ready for review found
  it closed on GitHub. The change's `githubPrState` is corrected to `closed`
- `SYNC_DIVERGED` — the upstream and the Stratum copy have genuinely diverged in
  content. The fetch window is deepened incrementally first, so this is a real
  conflict rather than a too-shallow clone
- `PINNED_SHA_UNREACHABLE` — the pinned commit is not reachable in the clone
- `PUSH_TIMEOUT` — `504` during restore. The push **may still land** — do not
  assume it failed
- `MERGE_FROZEN` — `409`; a project admin has
  [frozen merges](/reference/endpoints/#merge-freeze) on the project. Every
  merge into it is refused, with or without `force`, until the freeze is
  lifted. The body carries `reason`, `frozenBy` and `frozenAt`
- `MERGE_FREEZE_UNVERIFIABLE` — `503`; whether merges are frozen on the project
  could not be read, or the merge could not register itself for the freeze to
  wait on, so nothing was merged. Retry
- `MERGE_FREEZE_CHANGED` — `409`; a request to lift a
  [merge freeze](/reference/endpoints/#merge-freeze) found that someone froze
  merges again after it read the freeze. The newer freeze stands: read it
  again, and lift it if you still mean to
- `EXTERNAL_NOT_IMPORTED` — `409`; the change is `external`: it stands for a
  pull request on the project's GitHub mirror that nobody has imported. It
  cannot be merged or evaluated, with or without `force`. Import it with
  `POST /api/changes/{id}/import`.
- `PR_HEAD_MOVED` — `409`; the pull request behind a change has commits newer
  than the ones in hand. On import: newer than the `headSha` you sent, or
  pushed while the import ran. On merge: newer than the ones that were
  imported, with or without `force`. Look at the pull request again and import
  the new commits
- `PR_BRANCH_IN_USE` — `409`; promoting found an open pull request on the
  change's `stratum/{changeId}` branch that Stratum did not open, so it can't
  become the change's pull request. `pullRequestNumbers` lists it. Close it on
  GitHub, then promote again
- `EVALUATION_PENDING` — `409`; the change is still `evaluating`, so there is no
  verdict to merge on. Refused even with `force`: force bypasses a failing
  verdict, never a missing one. Poll the change and merge once it has one.
  Also returned by `approve` while the change is evaluating, and by
  `POST /api/changes/{id}/github-pr` when a re-evaluation began while the PR
  was being opened — the PR exists (the response carries `github`) but the
  change is not promoted; promote again once the evaluation finishes
- `CHANGE_FINALIZED` — `409`; from `POST /api/changes/{id}/evaluate` when the
  evaluation runs inline and, while it ran, the change was merged, rejected or
  reverted, or was promoted (when it had not been promoted before the evaluation
  began) or promoted again (when it had). Its results, verdict and approval
  changes were discarded (its cost is still recorded). The change keeps that
  decision, which the response's `status` names. A change already promoted when
  the evaluation began, and not promoted again since, is not refused: its
  verdict is recorded and replaces `promoted`
- `EVALUATION_SUPERSEDED` — `409`; from `POST /api/changes/{id}/evaluate` when
  the evaluation runs inline and, by the time it finished, the change carried an
  evaluation started after it: an inline one that had already recorded its
  verdict, or a queued one or a stuck-evaluation sweep re-dispatch, which name
  their run as soon as they start. An earlier inline evaluation that finishes
  before a later inline one records is not refused. This one's results,
  verdict and approval changes were discarded (its cost is still recorded), and
  it is not posted to the pull request. The response's `status` is the change's
  current status, which can still be `evaluating`
- `DIFF_BUILD_BUSY` — `503`, with `Retry-After`; from `POST /api/changes/{id}/evaluate`
  when the evaluation runs inline, from a workspace update, and from re-running a check: the worker was
  still building another change's diff after 90 seconds, and builds one at a
  time. A build whose clone or fetch times out has its download stopped, and
  keeps its turn for up to 5 more seconds while it stops. Nothing was
  recorded; retry. A queued evaluation retries this itself
- `PROMOTION_CHECK_UNAVAILABLE` — `503`, with `Retry-After`; from
  `POST /api/changes/{id}/github-pr` with a delegated credential (an agent token,
  a scoped API token or an OAuth connection). Before such a promotion Stratum
  compares the change's `.github/` with the project's and with GitHub's, and one
  of those reads could not be made: the repositories still couldn't be read after
  retrying, or GitHub was unreachable, failing or rate-limiting. `Retry-After` is
  30 seconds, or GitHub's own wait when it named a longer one (its `Retry-After`,
  or a rate limit's reset time; a minute for a rate limit that names none), never
  more than an hour. The body repeats the wait as
  `retryAfterSeconds`, and the message says it in words. The check has no answer
  about the change yet, so a later try may still be refused with
  `PROMOTION_NEEDS_PERSON`. Nothing was pushed and nobody is emailed: promote
  again after the wait, and if it keeps happening, tell whoever runs the instance
- `EVALUATION_MISSING` — `409`; the change's evaluation ended without a verdict
  (it failed closed), so there is no evaluated revision to merge. Refused even
  with `force`. Re-evaluate the change first
- `REVIEW_STALE` — `409`; the change moved on (its evaluation finished or was
  re-run, or its status changed) between loading it and recording the
  approval. Nothing was recorded: reload the change and review it again
- `STALE_BASE` — the change's recorded base is behind the project HEAD, or
  the change has no recorded base (`merge.requireFreshBase`); re-evaluate on
  the new base
- `BASE_UNVERIFIABLE` — `503`; under `merge.requireFreshBase` the project HEAD
  could not be read, so the change's base could not be checked. The merge is
  refused rather than allowed unverified; retry. A batch merge answers this
  way only when the unreadable head leaves nothing to merge; otherwise it
  merges the rest and lists these changes under `skipped`
- `STALE_WORKSPACE` — the workspace advanced after evaluation; the merge is
  rejected so unevaluated commits can never land
- `STALE_PROJECT` — `409`; the project's default branch advanced between the
  point a manual conflict resolution was evaluated and the point it would have
  been committed. The same principle as `STALE_WORKSPACE` from the other side:
  the resolution would otherwise have landed on a base no evaluator saw. Nothing
  is committed — re-resolve against the current revision
- `WORKSPACE_UNVERIFIABLE` — the workspace state could not be verified against
  what was evaluated
- `MERGE_CONFLICT` — the merge produced conflicts; the response includes a
  conflict id for `POST /api/projects/conflicts/{id}/resolve`
- `PROTECTION_BLOCKED` — `403` (not a 409, despite sitting beside the staleness
  codes); the merge is blocked by branch protection and the response lists the
  `reasons`. A policy that names an evaluator whose binding is absent — most
  commonly `sandbox`, whose `[[sandboxes]]` binding is commented out by default —
  fails closed rather than being skipped, so it shows up here permanently until
  the binding is enabled or the evaluator is dropped from the policy
  A `merge.requiredChecks` entry blocks the same way: a required
  [check run](/guides/checks/) that is missing, `queued`, `running`,
  `failed` or `errored` for the evaluated revision is listed in `reasons`
- `INVALID_SIGNATURE` — `401`; a check-run callback (`POST /api/checks/{id}`)
  had no valid `X-Stratum-Signature`, **or** named a check run that does not
  exist. The two are deliberately the same response
- `INVALID_REPORT` — `400`; a check-run callback was signed but its body is not
  a valid report
- `STALE_REVISION` — `409`; a check-run report or re-run refers to a revision
  the change has moved on from. For a re-run, re-evaluate the change instead
- `CHECK_SUPERSEDED` — `409`; a newer run of the same check has replaced the
  one addressed
- `CHECK_TERMINAL` — `409`; the check run already finished as `passed`,
  `failed` or `errored`, and a terminal state is final
- `CHECK_DEADLINE_EXCEEDED` — `409`; the report arrived after the check run's
  deadline, and the run is `errored`
- `CHECK_NOT_DECLARED` — `409`; a re-run was asked for a check the project's
  policy no longer declares
- `CI_PAUSED` — `409`; a re-run was asked for a CI step of a project whose
  first-party CI the operator has switched off (`CI_CHECKS_PAUSED_PROJECTS`)
- `CHECK_DISPATCH_FAILED` — `502`; a re-run was created but the runner could
  not be reached. The response carries the new run, already `errored`
- `CHECK_HAS_NO_LOG` — `404`; a log was asked for a check run reported by a
  project's own runner. Only a first-party CI step has a log on Stratum
- `CHECK_LOG_NOT_FOUND` — `404`; the CI executor holds no log for this check
  run: the step has not started, never ran, or its log has expired
- `CI_EXECUTOR_UNAVAILABLE` — `502` when the instance's CI executor could not
  be reached or refused the request, `503` when the instance has no executor
  or it is misconfigured (the message names the setting)
- `TARGET_DELETING` — `409`; the project (or its owner) is being deleted
- `NOT_REDRIVABLE` — `409`; the deletion job is not in an incomplete state
- `IMPORT_IN_PROGRESS` — `409`; the project's import has not finished, so the
  requested operation would race it
- `GONE` — `410`; the resource was deleted
- `INVALID_PATH` — `422`; the requested path is invalid (e.g. a conflict
  resolution naming a path outside the repo)
- `AMBIGUOUS_REF` — `409`; a `?ref=` names something that is both a branch and a
  tag, so the read is refused rather than guessing
- `BRANCH_EXISTS` — `409`; a branch of that name already exists
- `BRANCH_NAME_CONFLICT` — `409`; the name collides with an existing ref *path*
  (`release` when `release/2.x` exists — git stores refs as paths)
- `NO_DEFAULT_BRANCH` — `409`; the configured default branch is not advertised
  by the remote, so there is nothing to default a start point to
- `DEFAULT_BRANCH_PROTECTED` — `409`; the default branch cannot be deleted
- `FORK_POINT_NOT_FOUND` — a change could not be evaluated because its
  workspace and the project share no commit within the last 64 commits of each,
  so there is no fork point to diff from. The message is returned by the
  evaluate endpoints and recorded as the reason on a change whose queued
  evaluation could not complete. Bring the workspace up to date and evaluate
  again (see [Troubleshooting](/guides/troubleshooting/#evaluation)).
- `WORKSPACE_BEHIND` — `409` on a merge with `strategy=squash`; the workspace
  does not contain the project's latest commits, and a squash would undo them.
  Bring the workspace up to date and evaluate again, or merge without squash.
- `WORKSPACE_UPDATE_CONFLICT` — `409` from
  `POST /api/workspaces/{namespace}/{slug}/workspaces/{name}/update`: the
  project's default branch could not be merged into the workspace
  automatically. Nothing was written; `conflicts` (and `reasons`) name the
  clashing paths when git can. Make those files match the default branch,
  update again, then re-apply your edits.
- `WORKSPACE_MOVED` — `409` from the same update: a push landed on the
  workspace while it ran, so nothing was changed. Ask again.
- `WORKSPACE_LOCKED` — `409` from a commit, an update, a remote credential or
  a new change on a workspace whose work was turned down: it has no open
  change and its newest settled change was rejected (by a maintainer, or by
  closing its pull request). `rejectedChangeId` names that change. A `git push`
  to it is refused in-protocol with the same words. Reads still work for its
  writers; start a new workspace to continue the work.
- `ARTIFACTS_ERROR` — `502` from creating a workspace, or from a commit, when
  the workspace's repository could not be created, cloned or pushed to. The
  request was well formed; send it again.
- `ARTIFACTS_TREE_TOO_LARGE` — `413` from listing a project's files
  (`GET /api/projects/{namespace}/{slug}/files`): the repository has more than
  200,000 files and folders, or more than 500 folders where it has to be read
  folder by folder, so it cannot be listed at once. Read files by path
  instead.
- `WORKSPACE_HAS_OPEN_CHANGE` — `409` from a workspace delete while a change
  from the workspace is not merged, rejected or reverted. `changeId` names it.
  Nothing was deleted.
- `WORKSPACE_DELETE_UNAVAILABLE` — `503` from a workspace delete: the
  open-change check or the repository delete failed, and the workspace was
  kept. Retry after `Retry-After` seconds.
- `WORKSPACE_DELETE_INCOMPLETE` — `500` from a workspace delete that stopped
  partway and could not put the workspace's record back. The repository is
  kept; an operator restores the record.
- `WORKSPACE_DELETED` — `409` from creating a change on a workspace that was
  deleted, by a workspace delete or the nightly cleanup of workspaces older than
  30 days, while the change was being opened. The change (`changeId`) was closed.
- `WORKSPACE_CHECK_UNAVAILABLE` — `503` from creating a change when Stratum
  could not check whether its workspace is being deleted. The change
  (`changeId`) was closed so nothing runs against a repository that may be going
  away; open it again after `Retry-After` seconds.
- `SUBMODULES_UNSUPPORTED` — a gitlink entry (any depth) and/or a root-level
  `.gitmodules` file was found on import, or in the workspace a change is being
  created from — a gated push and `POST /api/projects/{name}/changes` alike,
  since both run the same scan; git submodules are not supported
  (see [Importing from GitHub](/guides/importing/#unsupported-content)).
  `POST /api/projects/{name}/changes` reports it as a plain 400 carrying the
  explanatory message, with no code, a gated push reports it over the git
  protocol as a per-ref `ng` reason, and an import records a `failed` queue
  job. Match on the message there. The one place it is a `code` is importing a
  pull request from the mirror, which answers `422` with it (see
  [Pull request import](#pull-request-import)).

### Organization and sign-up invites

- `ALREADY_INVITED` — `409`; that email or GitHub account already has an open
  invite to the organization, or the address already has a sign-up invite
- `ORG_INVITES_NOT_ALLOWED` — `403`; this organization can't send, resend or
  renew invites yet: its owner joined before invites existed
- `ORG_INVITE_LIMIT` — `429`; the organization holds as many open invites as it
  may. Withdraw one, or wait for one to be used or expire
- `GITHUB_UNAVAILABLE` — `503`; inviting by GitHub login, and GitHub did not
  answer the lookup. Try again in a minute
- `INVITE_NOT_OPEN` — `409`; only an open invite can be resent. Renew an
  expired one instead
- `INVITE_HAS_NO_EMAIL` — `409`; resending an invite made for a GitHub login,
  which has no email to send to. Send the person the sign-up link
- `RESEND_TOO_SOON` — `429`; the invite was resent too recently (an
  organization invite within 24 hours, a sign-up invite within 10 minutes,
  with `Retry-After`)
- `INVITE_NOT_EXPIRED` — `409`; renewing an invite that has not expired. Resend
  it instead
- `INVITE_CLOSED` — `409`; renewing an invite that was used or withdrawn. Only
  an expired, unused invite can be renewed
- `INVITE_USED` — `409`; resending a sign-up invite that was already used

### Moving a project into an organization

`POST /api/projects/{namespace}/{slug}/move` (see the
[endpoint](/reference/endpoints/#move-a-project-into-an-organization)) answers
these as well as `NOT_ORG_ADMIN`, `TARGET_DELETING` and `NOT_FOUND`:

- `ORG_NOT_FOUND` — `404`; no organization has that slug
- `ALREADY_IN_ORG` — `409`; the project already belongs to an organization
- `TOKEN_CANNOT_MOVE` — `403`; the token is limited to one project or
  organization
- `PRIVATE_LIMIT` — `403`; a private project would put the organization over
  its private-project limit
- `TARGET_TAKEN` — `409`; the organization already has a project at that name,
  or one that moved away from it
- `CHANGE_EVALUATING` — `409`; a change of the project is still being evaluated
- `IMPORT_RUNNING` — `409`; an import or sync of the project is still running
- `GITHUB_NOT_LINKED` — `409`; the project's GitHub repository is on a Stratum
  GitHub App installation that isn't linked to the organization. Link it in the
  organization's settings first
- `MOVE_IN_PROGRESS` — `409`; another move of this project, into a different
  organization, is still running
- `MOVE_UNAVAILABLE` — `503`; the move couldn't start just now. Try again

### Agent signup

`POST /api/agent-signup` and `POST /api/agent-signup/poll` (see
[Agent-initiated signup](/reference/authentication/#agent-initiated-signup)) answer these:

- `AGENT_SIGNUP_DISABLED` — `404`; the operator turned agent signup off
- `INVALID_EMAIL` — `400`; `email` is not a valid address
- `INVALID_USERNAME` — `400`; `username` is not allowed; the message says why
- `INVALID_AGENT_NAME` — `400`; `agentName` is missing or not 1-64 letters,
  digits, spaces, `_` or `-`
- `INVALID_MODEL` — `400`; `model` is not 1-100 characters with no spaces
- `EMAIL_UNAVAILABLE` — `503`; this instance cannot send email
- `RATE_LIMITED` — `429`; too many signup emails, for the address or from the
  client. Try again later
- `INVITE_REQUIRED` — `403`; the instance needs an `inviteCode` and none was sent
- `INVALID_INVITE` — `403`; the invite code isn't valid or was used
- `NOT_INVITED` — `403`; the instance is invite-only and the address has no
  invite
- `SIGNUP_UNAVAILABLE` — `503`; invites could not be checked. Try again
- `EMAIL_EXISTS` — `409`; the address already has an account. Connect the agent
  from Settings or over OAuth instead
- `USERNAME_TAKEN` — `409`; the username is taken
- `SIGNUP_FAILED` — `500`; the request could not be checked or recorded
- `SEND_FAILED` — `500`; the approval email could not be sent
- `INVALID_POLL_TOKEN` — `400`; the poll's `pollToken` is missing or malformed
- `UNKNOWN_SIGNUP` — `404`; no signup request matches that `pollToken`
- `ALREADY_COLLECTED` — `410`; the signup's agent token was already collected
- `EXPIRED` — `410`; the signup request expired. Start again
- `LOCKED` — `410`; too many wrong codes were entered on the approval page.
  Start again
- `POLL_FAILED` — `500`; the poll could not read the request or create the
  agent. Poll again

### Pull request import

`POST /api/changes/{id}/import` (see the
[endpoint](/reference/endpoints/#import-a-pull-request)) answers these. A `422`
other than `CONTRIBUTOR_AGREEMENT_REQUIRED` is also stored on the change as
`externalPullRequest.refusal` until the pull request gets new commits:

- `NOT_EXTERNAL` — `409`; the change is not waiting to be imported
- `PR_NOT_OPEN` — `409`; the pull request is closed, or no longer targets the
  default branch
- `EXTERNAL_IMPORT_UNAVAILABLE` — `409`; the mirror is disabled or no longer
  accepts pull requests
- `CONTRIBUTOR_AGREEMENT_REQUIRED` — `422`; the mirror requires the contributor
  agreement and `agreementConfirmed` was not `true`
- `GITHUB_ACCESS_DENIED` — `502`; GitHub refused the App's token for the mirror
  repository, whatever status GitHub gave
- `PR_TOO_MANY_COMMITS` / `PR_TOO_MANY_FILES` / `PR_TOO_LARGE` — `422`; the pull
  request is over a
  [limit](/guides/mirror-pull-requests/#limits)
- `LFS_UNSUPPORTED` — `422`; the pull request adds a Git LFS pointer
  (`SUBMODULES_UNSUPPORTED` likewise, for a submodule)
- `PR_CONFLICTS` / `PR_UNRELATED_HISTORY` / `PR_EMPTY` — `422`; the pull request
  cannot be joined to the default branch, or adds nothing to it
- `PR_HEAD_UNAVAILABLE` — `409`; GitHub has no `refs/pull/{number}/head` for
  the pull request, so its commits could not be fetched. Nothing was imported.
  Look at the pull request on GitHub and try again
- `GITHUB_APP_KEY_INVALID` — `500`; the instance's GitHub App private key could
  not be used, so no App token could be made for the mirror repository. An
  operator replaces the key; retrying does not help until then

### GitHub pull requests

`POST /api/changes/{id}/github-pr` (promote a change) and
`POST /api/changes/{id}/github-pr/ready` (mark its pull request ready for
review) answer these when no GitHub credential may act on the project's
repository:

- `GITHUB_NOT_CONFIGURED` — `400`; the GitHub App cannot be used for the
  repository and the instance has no GitHub token either. An operator sets up
  the GitHub App
- `GITHUB_NOT_AUTHORIZED` — `403`; the GitHub App cannot be used for the
  repository, and the instance's GitHub token is not allowed to act for this
  project's owner on it. Install the Stratum GitHub App on the repository and
  link it to the project's owner
- `GITHUB_REPO_NOT_CANONICAL` — `409`; the GitHub repository is already
  connected to another Stratum project, and only that project may write to it

`GET /api/changes/{id}/pr-feedback` (see the
[endpoint](/reference/endpoints/#review-feedback-on-the-pull-request)) answers
these as well as `NOT_PROMOTED`, `GITHUB_APP_PERMISSION_DENIED` (the App lacks
**Pull requests: read**) and `GITHUB_ERROR`:

- `GITHUB_NOT_CONNECTED` — `409`; the project has no linked GitHub repository,
  or the Stratum GitHub App cannot read it for the project's owner. Install the
  App on the repository and link it to the project's owner, then try again
- `PR_NOT_ON_LINKED_REPO` — `409`; the change's pull request is on a repository
  the project is no longer linked to. Promote the change again to open one on
  the linked repository
- `PR_NOT_FOUND` — `404`; GitHub no longer has the change's pull request. It may
  have been deleted; promote the change again
- `GITHUB_RATE_LIMITED` — `503`; GitHub is rate limiting Stratum. Try again in a
  few minutes

### Break-glass resync

`POST /api/projects/{namespace}/{slug}/resync` (see the
[endpoint](/reference/endpoints/#resync-from-github-break-glass)) answers these
as well as `RESYNC_DIVERGED`, `ADMIN_REQUIRES_DIRECT_CREDENTIAL` and
`TARGET_DELETING`. A refusal carries `projectSha` and `upstreamSha` when it
knows them:

- `RESYNC_INVALID_SHA` — `400`; `expectedSha` is not a full 40-character SHA
- `RESYNC_INVALID_BODY` — `400`; the body is present but is not a JSON object
- `RESYNC_INVALID_DRY_RUN` — `400`; `dryRun` is present but is not `true` or
  `false`
- `RESYNC_NO_UPSTREAM` — `409`; the project has no push mirror and no linked
  GitHub repository
- `RESYNC_SHA_MISMATCH` — `409`; GitHub's branch is not at `expectedSha`
- `RESYNC_PROJECT_MOVED` — `409`; a merge landed while the resync ran. Run it
  again
- `RESYNC_UPSTREAM_BRANCH_MISSING` — `409`; the GitHub repository has no branch
  with the default branch's name
- `RESYNC_PROJECT_BRANCH_MISSING` — `409`; the project has no commits, and a
  resync does not populate it
- `GITHUB_APP_NOT_AUTHORIZED` — `403`; the App installation is not linked to
  the project's owner
- `GITHUB_APP_PERMISSION_DENIED` — `403`; the App lacks **Contents: read** on
  the repository
- `GITHUB_APP_NOT_INSTALLED` — `409`; the App is not installed on the repository
- `GITHUB_APP_NOT_CONFIGURED` — `503`; the GitHub App is not configured on this
  instance
- `RESYNC_UPSTREAM_UNAVAILABLE` — `502`; GitHub could not be read
- `RESYNC_PROJECT_UNAVAILABLE` — `502`; the project's repository could not be
  read
- `RESYNC_HISTORY_INCOMPLETE` — `502`; the history between the two commits
  could not be read completely
- `RESYNC_PUSH_REJECTED` — `502`; the project's repository refused the
  fast-forward
- `RESYNC_FAILED` — `502`; the resync failed. **The outcome may be unknown**:
  check the branch before you retry
- `RESYNC_PUSH_TIMEOUT` — `504`; the push did not finish in time. **The outcome
  is unknown**: check the branch before you retry

### Post-merge deployments

- `DEPLOY_QUEUE_UNAVAILABLE` — `503`; the instance has no `DEPLOY_QUEUE`
  binding, so deployments are not enabled here. Checked before the row's status
  is changed, so approving or retrying is still possible once it is configured
- `DEPLOYMENT_NOT_PENDING` — `409`; the deployment is not awaiting approval (it
  already ran, or someone else approved it first)
- `DEPLOYMENT_NOT_RETRYABLE` — `409`; only a finished deployment can be retried.
  A `queued`, `running` or `pending_approval` row still has a future, and
  retrying one would publish the same commit twice
- `DEPLOYMENT_RETRY_EXISTS` — `409`; that attempt number already exists —
  someone retried or rolled back first, and their row is the live one
- `DEPLOYMENT_NOT_ROLLBACKABLE` — `409`; only a `succeeded` deployment can be
  rolled back to. Nothing else was ever live
- `DEPLOYMENT_NOT_RUNNING` — `409`, on the CI executor's report
  (`POST /api/deploy-reports/{id}`); there is no running pipeline deployment
  with that id for that commit, so the report changes nothing
- `REVIEW_NOT_WAITING` — `409`, on the CI executor's report on an agent review
  (`POST /api/agent-reviews/{id}`); no review with that id is waiting for a
  report, so the report changes nothing
- `LOG_NOT_AVAILABLE` / `LOG_NOT_FOUND` — `404`, on
  `GET /api/deployments/{id}/log`; the deployment is not a pipeline deployment,
  or no step log has been stored for it yet
- `DEPLOY_SECRET_KEY_MISSING` — `500`, on
  `PUT /api/projects/{namespace}/{slug}/secrets/{name}` and its JSON
  `POST .../secrets` alias; the instance has no key to encrypt deploy secrets
  with, so none can be stored. The message is the fixed `Internal error`. An
  operator configures the key

### Manual conflict resolution

`POST /api/projects/conflicts/{id}/resolve` runs the same gates a change does,
and reports them with its own codes:

- `SECRET_DETECTED` — `422`; the secret scan rejected the resolution; the
  response carries `issues`
- `EVALUATION_FAILED` — `422`; the evaluator suite rejected the resolution; the
  response carries `issues`
- `EVAL_PREP_FAILED` — `502`; the diff the evaluators would judge could not be
  built
- `INVALID_INPUT` — `400`/`422`; the resolution body is malformed, names an
  unknown strategy, or carries a file over the 10 MB per-file cap
- `FS_ERROR` — `500`; the files of the clone the resolution is made in could not
  be listed or written. Nothing is pushed; retry
- `AUTH_ERROR` — `401`; the project repository refused the resolution's push
  for its credentials (an expired access token, or one without write
  permission). Nothing is committed. The rejected credential is the instance's
  own, not your API token. The message is fixed:
  `The project repository refused the push: its access token is expired or lacks write permission`

### Generic codes

Anything thrown as an `AppError` and not matched above surfaces with its own
code and status. Treat these as families, not as a stable contract for a
specific endpoint — the coded errors above are the ones worth branching on:

- `VALIDATION_ERROR` — `400`; the request was refused as invalid
- `NOT_FOUND` — `404`; the thing named does not exist, or you may not see it
- `FORBIDDEN` — `403`; the caller may not do this
- `CONFLICT` — `409`; the request clashes with the resource's current state
- `PAYLOAD_TOO_LARGE` — `413`; a request body exceeded its cap
- `EXTERNAL_SERVICE_ERROR` / `GITHUB_ERROR` / `GIT_PROTOCOL` — `502`; an
  upstream call failed. `GITHUB_ERROR` is `503` where GitHub could not be asked
  at all, and `GIT_PROTOCOL` is `400` for a malformed git request
- `INTERNAL_ERROR` — `500`; the server failed
- `DATABASE_ERROR` / `STORAGE_ERROR` / `CONFIGURATION_ERROR` / `PARSE_ERROR` —
  `500`; the server failed, and the code names the part that did
  (`PARSE_ERROR`: a stored record could not be read). The message is the fixed
  `Internal error`, as for any `500`

Separately, an **import job** records a failure *category* on the job row —
`NETWORK_ERROR`, `TIMEOUT`, `AUTH_ERROR`, `NOT_FOUND`, `RATE_LIMITED`,
`UNSUPPORTED_CONTENT`, `STORAGE_ERROR`, `GIT_ERROR`, `CANCELLED`,
`UNKNOWN_ERROR` — classified from the failure message. As *categories* these are
not API error responses: they appear on the admin metrics API and in the failure
notification, not as a `code` on a request you made.

Two of those names do also exist as response codes in their own right, so match
on the endpoint rather than on the name alone:

- `GIT_ERROR` — `500`; a git operation the request depended on could not be
  completed. Returned by `POST /api/projects/conflicts/{id}/resolve` when the
  project's current revision cannot be read, so the evaluated base cannot be
  verified. The request was well formed; retrying can succeed
- `AUTH_ERROR` — `401`; the repository credential was rejected or has expired.
  Returned by `POST /api/projects/conflicts/{id}/resolve` when the project
  repository refuses the push (see [Manual conflict resolution](#manual-conflict-resolution))
