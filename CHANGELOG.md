# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.14.1] - 2027-01-01

### Security
- **Updated hono to 4.13.28 and ws to 8.23.4.** The hono advisory (GHSA-fchq-xxfc-3c5m) concerns its AWS Lambda adapters, which Stratum doesn't use. The four ws advisories (GHSA-25qv-j4h4-x525, GHSA-8862-65x6-997w, GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr) affect only the local development and test tooling (Wrangler's Miniflare), not the hosted service; ws is pinned through an npm override until Miniflare moves past 8.23.1.

## [0.14.0] - 2026-12-27

### Changed
- **A repository too big to list now says so.** Past 200,000 files and folders (or 500 folders when the tree has to be read folder by folder) the project page shows a plain notice with the `git clone` command instead of an empty page, and an import that skipped its submodule scan for that reason says so in its result. The user guide names the limit.
- **An org admin's agent no longer writes other members' workspaces.** The project admin override on workspaces (commit, commit parts, update, remote credential, git push and delete) now applies to the admin as a person only. An agent acting for an admin writes the workspaces its owner created, like any other agent, and gets `404` on another member's workspace, the same answer as any non-creator. On a personal project the owner's agents still write every workspace, including ones from before creators were recorded.
- **Org admins can delete their organization's projects.** `DELETE /api/projects/{namespace}/{slug}` (and its form alias) now lets in the owner and admins of the organization that owns the project, with the same typed confirmation as before; the project settings page shows them the delete form. A member with write through a team gets `403`, and anyone else the same `404` as before. Agents are still refused. The `deletion.requested` audit entry records `deletedAs`: `owner` or `org_admin`.
- **Changing a project's sync settings needs a project admin.** `POST /api/projects/{namespace}/{slug}/sync/settings` now takes the same role as the project's other settings (push mirror, merge freeze, workspace cleanup): the project's owner, or the owner or an admin of the organization that owns it. A member with write through a team gets `403`, and anyone else, a missing project included, gets `404` (was `403`). The sync page shows the auto-sync form to admins only; writers still see whether auto-sync is on. Running a sync still takes write access.
- **Removing someone from an organization revokes their API tokens bound to it.** The revocation happens in the same write as the removal, and the `org.member.removed` audit entry lists the revoked token ids in `revokedTokenIds`. Adding the person back doesn't bring a revoked token back. Their unbound tokens, tokens bound to another organization or a project, agents and OAuth grants are not revoked: they reach the organization again only if an admin adds the person back.
- **A GitHub connection now ends when the account's linked GitHub account changes.** The authorization stored under **Settings → GitHub** belongs to the GitHub account your Stratum account signs in with. When that link changes, for example when signing in with GitHub links a different GitHub account by verified email, the stored authorization is removed and promoted pull requests are opened by the instance's own GitHub identity until you connect again. A GitHub account can now be connected to only one Stratum account, the one it is linked to.
- **The trust page's retention table matches the daily cleanup.** Expired sessions go one to three days after they expire, and each period in the table can run up to a day over, because the cleanup runs once a day at 06:00 UTC and counts whole days.
- **Webhook, deploy secret, org member and team routes answer `404` to callers who can't see the project or org, as the other routes do.** A signed-in person outside a private project's org (or removed from it) gets the same `404` as for a missing project on the webhook and deploy secret routes, and someone outside an org gets the missing-org `404` on its member and team routes. Members who can see the project or org but lack the role still get `403`. The webhook routes answer `401` to a caller who isn't signed in, like the other project routes.
- **The org's owner always has every admin power.** Every org admin check, and project admin powers in the org's projects, now follow one rule: the owner, or a member with the `admin` role. An owner whose membership shows `member` keeps managing members, teams, invites, security, SSO, the default policy, usage and the org's projects.
- **Deleting your account over the API needs a browser session, or a token made for it.** `DELETE /api/users/me` (and the settings form's `POST /api/users/me/delete`) used to accept any read & write credential. Now it takes a signed-in browser session, or a named API token created in the browser with the new "Can delete your account" option (`"canDeleteAccount": true` on `POST /api/users/me/tokens`). A plain read & write token, the legacy key, an agent token or an OAuth grant gets `403 ACCOUNT_DELETE_NEEDS_SESSION` and nothing changes. The option is off unless you choose it and only fits an account-wide read & write token. `stratum account delete` prints a link to confirm the deletion in the browser when its token can't delete the account.
- **The cutover preflight checks three more boxes itself.** `npm run cutover:check -- preflight` now passes or fails the second maintainer (someone other than you who can approve step 7's change under the organization's sign-in rules, named by username), the restore drill (a pass in the last 14 days, with its date) and the break-glass rehearsal (a row in the runbook's rehearsal log and no "not yet rehearsed" line), instead of printing them as by hand. In a dry run the restore drill and break-glass lines are informational, as the deploy line is.
- **The cutover preflight lists the scheduled jobs that would run during the cutover.** `npm run cutover:check -- preflight --window <start>/<hours>` (default: now and 4 hours) reads every scheduled workflow, the Worker's cron triggers for that environment and Dependabot's schedule, and lists each one that fires in the window with its time in UTC and in your own time zone, what it can do, and whether its off switch (`RELEASE_AUTOPILOT`, `WORKSHOP`, or the mirror's dependency auto-import) is set. A job that could merge, push or release with its switch on, or one the script doesn't know, is a warning; Monday's weekly release run gets a line of its own. Warnings don't fail the check.
- **The cutover preflight checks the token you run it with, and the release token's lifetime.** `npm run cutover:check -- preflight` passes the operator's token only when it is a person's `read_write` token with admin on the project that lasts more than 24 hours past the planned window, and says which part is missing otherwise. It also reads the organization's maximum token lifetime: under 30 days it warns with the date by which a `STRATUM_API_TOKEN` made on cutover day must be renewed. The token itself is never printed.
- **The org members page and the org activity page make fewer database queries.** The members page reads every team's members in one query rather than one per team, and the activity page reads the change titles of every project on the page in one query. A new test keeps a query budget for nine busy pages and API routes, and fails when one goes over or starts making more queries as data grows.

### Security
- **Organizations keep their owner and at least one admin, and removal takes
  people off the org's teams.** An org admin can no longer remove the
  organization's owner (`409 OWNER_CANNOT_BE_REMOVED`) or make the owner a
  member (`409 OWNER_CANNOT_BE_DEMOTED`); only the owner can change their own
  role. Removing the org's last admin, including an admin leaving, is refused
  with `409 LAST_ORG_ADMIN`, the same as demoting them. Removing someone from an
  organization now also removes them from all of its teams, so adding them back
  later gives them plain member access. Only members of an organization can be
  added to its teams (`400 NOT_ORG_MEMBER`). Team places left behind by earlier
  removals give no access while the person is outside the organization, and
  are dropped when they join it again.
- **Organizations can require single sign-on for their verified email domains.**
  An org admin can turn on "Require single sign-on" on the organization's
  settings page, or set `requireSsoForVerifiedDomains` with
  `PUT /api/orgs/{slug}/security`, once the org's OIDC connection is enabled and
  its domains are verified. Then signing in by email link, GitHub or Google is
  refused for addresses on those domains, new accounts on them can only be made
  through SSO, and their existing browser sessions end the next time they are
  used. Accounts on other domains, API tokens, agent tokens and connected apps
  are not affected, and tokens already issued are not revoked. The
  organization's owner can still sign in by email link if the identity provider
  is down; each such sign-in is recorded in the audit log and emailed to the
  owner and every other admin, asks for the owner's passkey if they have one,
  and lasts at most 12 hours without refresh. Changes to the setting are audited
  and shown on the organization's activity page. Disabling, deleting or
  re-domaining the SSO connection, or any other change to it after the setting
  was turned on, turns the requirement off and records why.
- **An organization's own pages follow its sign-in and network policies.** The members, teams, invites, settings, activity and usage pages under `/orgs/{slug}/`, and the forms on them, now apply the organization's "require a second factor" policy and IP allowlist the same way its `/api/orgs/{slug}/` endpoints do. A member can still read the policy from a session without a second factor (from an allowed network), and can leave the organization from any session and network.
- **Requiring single sign-on now protects the owner's break-glass sign-in and can revoke credentials made before it.** When an org admin turns on "Require single sign-on", the Settings page counts the API tokens, agents and connected apps that members on the verified domains made before (per kind, never by name) and offers "Revoke them", unchecked by default; the same count and button stay on the page afterwards. Revoking each is done as an admin revoking it alone would, audited, with one security email per owner. The owner's break-glass email-link sign-in now also asks for their passkey: an owner without one is refused, with no session, and the attempt is still audited and emailed to the owner and the other admins. So the setting can be turned on only while the owner has a passkey (`409 SSO_OWNER_SECOND_FACTOR_REQUIRED`); a setting already on stays on. API: `revokeExistingCredentials` on `PUT /api/orgs/:slug/security`, `ssoCredentialImpact` and `ssoOwnerHasSecondFactor` on its `GET`, and `POST /api/orgs/:slug/security/sso-credentials/revoke`.
- **Stratum now revokes a stored GitHub authorization at GitHub every time it removes one.** It already did this when you disconnect under **Settings → GitHub** or delete your account. It now also does it when your account's linked GitHub account changes, when another account's leftover authorization for your GitHub account is cleared, and when an authorization lapses or GitHub rejects it. Before, those removals left the token valid at GitHub until it expired. Revocation is best effort: if GitHub can't be reached, the authorization is still removed.
- **Only the org owner can revoke the owner's own credentials.** An org admin who isn't the owner now gets `403 OWNER_CREDENTIAL` on the owner's API tokens, agents, connected apps and legacy key, and the org credentials listing marks those rows with `revocable: false`. "Revoke them" under Require single sign-on skips the owner's credentials for such an admin and counts them in `remaining` and `ownerOnly`. A revoke or refusal still can't be undone; the person makes a new credential.
- **Org admins can see and refuse a member's legacy API key.** The org credentials listing now includes each member's legacy key as kind `legacy_key`, and refusing it blocks that key on the org's projects over the API, MCP, git and workspace remotes, audited and emailed like the other kinds.
- **Workspace git credentials minted before the org token-lifetime rules are refused as expired on next use**, so a fresh one is issued under the current rules.
- **A GitHub connection that Stratum drops now has its whole authorization revoked at GitHub**, refresh token included, when no other Stratum connection uses the same GitHub account; otherwise only its access token is revoked, as before. Opening a pull request no longer waits for that revoke.

### Fixed
- **An empty or malformed JSON body is a 400, not a 500.** API endpoints that take a JSON body now answer `400` with the code `INVALID_BODY` when the body is empty, is not valid JSON, or is not the object the endpoint reads (`null`, an array or a number), instead of failing with `500 Internal error`. Endpoints whose body is optional (creating a workspace, minting a workspace's remote credential, importing a pull request into a change, opening a change's pull request) still accept no body at all. They used to read a body that is not JSON as if none had been sent, so a workspace took a generated name and a credential the default lifetime; they now refuse it, so a value you meant to send is never silently dropped. The message never repeats what was sent.
- **Staging runs its scheduled jobs, so the weekly restore drill runs.** Staging's event triggers gave it a `triggers` table of its own, and wrangler then stops using the top-level crons, so a staging deploy declared no schedules: a fresh staging Worker would run no scheduled jobs, and the Monday restore drill inside the 04:00 backup would never run. Staging now declares the same four crons as production in `[env.staging.triggers]`. On staging three jobs are skipped: the daily evaluation canary and the evaluation sweep, which can call the review models, and the workshop dispatch, which production already runs. The backup runbook no longer says staging inherits the top-level crons.
- **Every scheduled job failure is logged, and one failing job no longer stops the others.** A job that threw before it started its work stopped the jobs after it on the same cron from starting at all, and a job whose work failed was never logged by Stratum. Each failure now logs one `Scheduled job failed` line naming the job and the cron, with the error's name, code and a scrubbed message (no email address, URL credential or secret-shaped value), and the cron's other jobs run as usual.
- **Email failures no longer put an address in the logs.** When sending an email fails (sign-in links, invites, change, security and promotion notices, usage and ops alerts, import failure notices, webhook pause emails), the log line now carries only the error's name and code, not the mail service's message, which can quote the recipient's address.
- **Commit lists now include the commits a merge brought in.** When the project page's recent commits or `GET /api/projects/{namespace}/{slug}/log` were answered by Stratum's fast read path, a branch with merges showed only the merge commits on the branch itself and left out the commits from the merged branch. They now show the full history, newest first, as `git log` and GitHub do, and as the slower path already did.
- **A failed pull request import on our side answers with the fixed 500 message.** `POST /api/changes/{id}/import` sent the inner failure's own text (which could name internal storage addresses) when it answered 500. It now sends "Internal error" with the error's code, like every other 500, and logs the detail.
- **The errors page lists the codes from storage, GitHub and file reads that reach API callers**, such as `ARTIFACTS_TREE_TOO_LARGE`, `PR_NOT_FOUND`, `GITHUB_RATE_LIMITED` and `FS_ERROR`.
- **An org invite whose sender's account is disabled admits no one.** When SCIM deactivated a member, invites they had sent could still be accepted, because the member keeps their org membership while disabled. Now an invite admits only while its sender is in the org and their account is enabled; reactivating the account makes their open invites work again.
- **Creating an organization adds its owner as an admin member in the same write.** If that write fails, no organization is left behind; the request answers with the usual "could not be created" error.
- **An organization's owner can always find and invite to it.** The GitHub App setup page's "Link to" list and the Organizations card in Settings now include every organization you own or administer, and the owner can send invites (from the API and the org's invites page) even if their own member record is missing. Invites the owner sent can be accepted.
- **The org credentials listing no longer leaves out a credential that reaches the org when a member has many unrelated tokens.** Its row cap now counts only live credentials that reach the org: API tokens bound to other orgs or personal projects are filtered out first, and expired API tokens and connected-app grants no longer use up the cap. `truncated` now means more such credentials exist than were listed, or that the listing stopped before checking every row.
- The getting-started guide now names the **New project** and **Merge change** buttons as the app shows them, and the status docs' "Last updated" dates match their latest changes. A test now checks that the labels and in-app paths the main guides name exist in the app.
- **Reconnecting GitHub while Stratum revokes an earlier authorization no longer loses the new connection without a word.** Connecting waits up to 10 seconds for a revoke of the same GitHub account's authorization to finish before it asks GitHub for a token. If a connection still slips in, Stratum finds it once the revoke ends, removes it, and Settings says "Your GitHub connection was reset. Connect GitHub again."

### Added
- **The org members page lists webhooks created by former members.** Under "Webhooks from former members", org admins see each webhook on the organization's projects whose creator is no longer in the organization or has a deactivated account, with its project, URL, creator and status.
- **Org admins can see and revoke the credentials that reach the org's projects.** The org's Settings page lists the API tokens, agents and connected apps (MCP connections, CLI sign-ins) of its members that can reach its projects, with owner, name, access, creation, last use and expiry, never any part of a token. Revoking an API token limited to the org or one of its projects deletes it; anything wider (an account-wide token, an agent, a connected app) is refused on the org's projects only and keeps working elsewhere. Each revocation is in the audit log and on the org's Activity page, and the credential's owner gets a security email. Also `GET /api/orgs/:slug/credentials`, `DELETE /api/orgs/:slug/credentials/:kind/:id` and the MCP tools `stratum_list_org_credentials` and `stratum_revoke_org_credential`. A refused credential gets `403 CREDENTIAL_REFUSED_BY_ORG` on the org's projects, over the API, MCP and git.
- **The cutover dry run is prepared in one command.** `npm run cutover:dry-run-prepare -- --scratch-repo owner/name --project @namespace/slug --staging-app-id <id>` makes the scratch repository (private) with a copy of production's `main`, waits until the staging App is installed on it, puts the rulesets and policy entries in place, imports it into staging and writes both names to the gitignored `ops/cutover-staging.local.json`, which the dry run reads in place of `ops/cutover-staging.json`. `--plan` shows every step and makes no call; production is only read, and its names, URL and App id are refused.
- **Project admins can see who could approve a change today.** `GET /api/projects/{namespace}/{slug}/approvers` lists the people with write access to the project or more, by username, and whether each meets the organization's sign-in rules for the change page: a passkey or the organization's single sign-on where it requires a second factor. It says what anyone falls short on, and reports the organization's single sign-on and IP allowlist rules. Project admins only, since it says who has a passkey: other members get `403`, anyone else `404`, agents `401`. It lists at most 500 people, and `truncated` says when more can approve.
- **A check that the cutover's rollback is complete.** `npm run cutover:check -- rolled-back` confirms the project is back in layer mode and GitHub can merge again: the push mirror is off after pushing Stratum's `main`, the merge freeze is lifted, Protect Main and the repository variables match the files step 1 saved (with `RELEASE_AUTOPILOT` and `WORKSHOP` named), the force-push ruleset is still in place, CI and Release Autopilot are active, the last sync found nothing new and no external change is left open. Each line says what differs, and a missing saved file fails with where step 1 saves it. The dry run's two rollbacks now end with this check instead of the preflight.
- **`GET /api/users/me` describes the credential that called it.** Its answer now carries `credential`: the kind (`api_token`, `legacy_key`, `oauth_grant` or `session`), the scope, when it expires (null for never) and, for an API token, whether it is bound to a project or org. Only the calling credential is described, never its secret or id.
- **A "Set up this project" card on the project page.** Project admins see what a new project still needs before its first change goes through: the GitHub App reaching the repository, a policy, who pays for AI review (included, a daily budget, or the project's own provider key), a first verdict, and a teammate with access or an open invite. Each item says done or not and links to where to do it. The card counts people and never names them. It goes away once every item is done, or when an admin dismisses it with `POST /api/projects/{namespace}/{slug}/setup/dismiss`.
- **Responses now say where their time went.** Every response carries a `Server-Timing` header with the milliseconds spent in the database, in repository storage, in calls to GitHub and in rendering the page, plus the total, so browser devtools show them under the request's timing. Error responses carry only the total. A request that takes over a second also logs one `Slow request` line with its route pattern (never the address itself), status, the same figures and how many database queries it ran.

## [0.13.0] - 2026-12-22

### Fixed
- **Every part of a large AI review now carries line numbers.** Parts were
  packed to the call's window by the diff's own length, and the line numbers
  then pushed most of them over it, so they went out without numbers and the
  reviewer had to count lines to place a finding. Parts are now sized with the
  numbers included; only a single piece of a file that cannot fit numbered on
  its own is still sent without them.
- **The review eval's automatic run on a ready pull request reviews again.** With no model named it used the gate's default, a third-party model, but sent it down the Workers AI `/ai/run/` route, so every case failed with "No route for that URI" and the run measured nothing. It now goes to the Unified Billing endpoint, like a run that names the model.
- Release Autopilot now waits until every check `main` requires has reported on the release pull request before it merges. It used to start watching as soon as the first one appeared, so a release could try to merge before its tests had started and fail. (SI-337)
- **Workshop:** a task skipped because its issue was taken gives back its daily start once, even when two relays write a skipped line for it at the same moment. Each skipped line now names the started line it gives back.
- The mirror alert sweep reads Stratum's head again before closing a project's second mirror alert, so a merge that lands between the two closes keeps the second alert open instead of closing it early.
- **Change emails: settings and "already sent" records now live in the
  database.** Turning off one kind of change email from its link no longer
  risks turning the other kind back on when two changes land at once, and a
  commit whose AI review was already emailed is never emailed again, even
  months later or when the same event arrives twice. Account deletion removes
  these settings, and the account download includes them. Settings saved
  before this release keep working and move over on their next change.
- Reads straight from storage now accept a fully qualified branch (`refs/heads/<name>`), a tag (`refs/tags/<name>`) and `HEAD`. Before, such a ref read as not found instead of the branch's or tag's contents.
- **Change emails: a failed attempt no longer blocks a commit's email for
  good, and two emails can't slip out in the same hour.** If preparing a
  change email failed and the cleanup after it failed too, that commit was
  never emailed; now another attempt picks it up after ten minutes, and a
  commit whose email was already handed to the mail service is still never
  emailed twice. The once-an-hour limit per change is now kept in the
  database, so two deliveries at the same moment can't both send, and one
  delivery can't lift the limit another one set.
- A late or retried import or sync message now records its status on its own import job. Before, it wrote to the newest job for the project, so a failed retry of an older import could mark a newer import failed and leave the older one showing as queued, and an older message could act on (and delete) a newer import's cancel.
- A late or repeated import or sync message whose own import job is gone (cancelled and cleared away, or deleted), or names a job of another project, is now dropped without cloning, syncing or updating the project. Before, only its status writes failed and the work itself still ran.
- A sync message dropped because its import job is gone now clears its own "sync in progress" mark, so later pushes and manual syncs are not held back until the mark expires. A mark left by a newer sync is not touched.
- A cancelled sync now clears the "sync in progress" mark only when the mark is its own, or names no sync. Before, an older sync cancelled while it waited could clear the mark of a newer sync that was still running, so another sync could start beside it.
- **A conflict resolution refused for its credentials now says so.** When the project
  repository refuses the resolution's push with HTTP 401 or 403, the request now fails with
  a 401 auth error instead of a generic 502 upstream failure. A failure whose text merely
  mentions "401" or "forbidden" (for example a file of that name that could not be staged)
  is no longer misreported as an expired token.
- **A commit that fails on Stratum's side now says so.** When the workspace's
  repository fails the clone or the push during a commit, the answer is `502
  ARTIFACTS_ERROR` with the same message, instead of a `400` that read as "your
  request was wrong", so an agent knows to send it again. Bad diffs, patches
  that don't apply and a stale base are still refused as before.
- **A workspace that could not be recorded no longer leaves its repository
  behind.** Creating a workspace whose record could not be written answered
  `500` but kept the repository it had just made; that repository is now
  deleted again once the record is confirmed missing. If the delete fails, or
  the record cannot be checked, the repository is kept and logged for an
  operator.
- **Import metrics count the first day of each window.** The 24-hour, 7-day and
  30-day counts, the 30-day error types and the health check's 24-hour failure
  count compared SQLite timestamps against ISO boundaries as text, so rows from
  the window's first day were left out. They are now counted. The active-imports
  count also includes imports that are syncing.
- **One sync per project, even when requests arrive together.** The claim that
  makes a push and a manual sync stand aside while a sync runs is now taken and
  released in single database statements. Two pushes arriving at once start one
  sync, and a cancelled or dropped sync that ends just as a newer sync starts no
  longer clears the newer sync's claim. A sync that ends without queuing (no new
  commits, a failed check) frees the project at once.
- **A sync that starts while another holds the project no longer takes over its
  status.** It used to mark the project "in progress" under its own name, and
  the sync that held the project then could not clear that mark when it was
  cancelled, so the project read "syncing" until the mark expired.
- **Repo backups now store each object with its git header**, so a restore
  passes the hash check. Objects a clone holds come out of a packfile as bare
  content, and the backup and staged-tree code took them that way, so a
  restore of those backups stopped on the first one. Restore also repairs
  backups taken before this fix: for each stored object it finds the object
  type whose header makes the bytes hash to the object's id, so the existing
  backups restore as they are.
- **The staging restore drill cleans up after itself in one more case.** If building the drill's fixture history fails after its repository was created, the empty repository is deleted, so the next weekly pass starts clean. An error that carries a non-Artifacts code no longer counts as a missing fixture.
- **The hourly missed-push check stops at its time limit even after slow lookups.** It now checks the limit again just before each GitHub read, so a run can't start a read after its deadline.
- **A `change.promoted` webhook event is no longer lost after a brief database error.** If recording the pull request link failed once but the promotion's next write recorded it, the event is now still sent.

### Changed
- **The AI review keeps docs in the part with their code.** A Markdown page,
  changelog entry or OpenAPI file goes in the same part as the code it names or
  shares path words with, when that leaves no file unread and takes no extra
  call, so a doc that disagrees with its code can be caught.
- **AI review defaults to GPT-6 Luna.** A policy whose `llm` entry names no `model` now reviews with `openai/gpt-6-luna` instead of `openai/gpt-5.6-luna`. Its list price is under half of GPT-5.6 Luna's ($0.10 input and $0.50 output per million tokens, against $0.20 and $1.20), so the same review costs less against the review budget. A policy that names a `model`, GPT-5.6 Luna included, keeps it. A change evaluated again at the same commit after the upgrade gets a fresh review rather than reusing its earlier one, because the model is part of what an earlier review is matched against.
- **The `webhook` evaluator and the `checks` evaluator's dispatch URL must use `https://`.** A policy that names an `http://` URL now fails the webhook evaluator with "URL not allowed (Must use https)", and errors the declared checks without contacting the runner, so a change's diff never crosses the network unencrypted. Change the URL in `.stratum/policy.yaml` to `https://`.
- **The launch-bar set has 23 expected findings, not 25.** Two near-duplicates were folded away: a finding that only restated another on the same lines, and a wording nit. Earlier bar scores are out of 25.
- **The review eval's launch-bar set has 30 expected findings, not 23.** The unlisted findings of a three-round GPT-6 Luna run were triaged by hand: seven real ones on the bar cases (and two on #328) are now expected, one of which makes `pr-495-d3d04f7` a case that should fail, and six wrong ones are now known false alarms. Earlier bar scores are out of 23.
- **The review eval can review as production does.** `npm run eval:review -- --model ID+policy`
  (or `--policy FILE`) reviews each case under the repository's `.stratum/policy.yaml`: its `llm`
  settings, the whole policy as policy context, `.stratum/review.md` as review guidance and the
  policy's review checks, with the model from the command line. Without it a run keeps the gate's
  bare defaults, as before. Case descriptions no longer show the reviewer the `## Stratum review`
  block that promotion adds to GitHub pull requests, since production's gate never sees it.
- **Lint runs on Biome 2** in the main project, the CLI and the CI executor
  (Biome 1.9.4 to 2.6.11). The rule set is the same: every rule that failed
  lint under 1.9 still fails it, including the ones Biome 2 now leaves off or
  reports only as a warning, and the src/ rule that refuses Node built-ins
  (now `style/noRestrictedImports`) blocks the same imports with the same
  message. Lint checks the same files as before; Markdown, which Biome 2 can
  now format, stays out. One new Biome 2 rule is off in tests only:
  `noTemplateCurlyInString`, because the tests compare GitHub Actions
  expressions such as `${{ github.token }}` and source text on purpose. A new
  test fails if a Biome config's `$schema` names another major than the
  installed Biome, or a package asks for another major than the root.
- **Branch and tag lists read refs straight from Artifacts.** Listing branches and
  tags, resolving `?ref=`, creating and deleting a branch, the GitHub mirror, the
  break-glass resync, the deploy-lag and workspace-cleanup checks and the restore
  check now read a repository's refs with the Artifacts binding's `listRefs` instead
  of a git ref handshake, so those reads no longer mint a repository token. Branch
  create and delete mint one token, for their push. Where `listRefs` is not available
  (an older runtime, the local simulator, a self-hosted git remote) the handshake is
  used as before.
- **Whole-tree reads list the tree in one pass instead of folder by folder.** The
  repository page and file list, the repository snapshot, the import's submodule
  check and the deploy tree now read a commit's tree with the Artifacts binding's
  recursive listing, about one read per 1,000 entries, where they used one read per
  folder. Where the listing is not available (an older runtime, the local simulator)
  or cannot serve a tree in full, the folder-by-folder read is used as before.
- **A repository too large to list is no longer cloned.** A repository with more than
  200,000 files and folders used to be read by a full clone once it passed 500
  folders. It is now refused: `GET .../files` answers `413 ARTIFACTS_TREE_TOO_LARGE`,
  the repository page shows its file list as unavailable, and the snapshot is left as
  it was. A deploy refuses a file over the per-file limit by its listed size, before
  reading it.
- **Download your data:** the `projects` section reads only as many project records as it writes, plus one to tell whether there are more, instead of every project in the account's namespace. Past 5,000 projects it holds the first 5,000 by name, newest first.
- **The sync settings page says when syncs run instead of offering a frequency.** The "every 5, 15, 30 or 60 minutes" selector is gone, since nothing read it. The page now says: pushes sync as they happen, Stratum also checks hourly for a missed push, and runs a full sync daily at 06:00 UTC.
- **Project webhooks must use `https://`.** A new webhook with an `http://` URL is refused with "Must use https", so a delivery's payload and signature never cross the network unencrypted. A webhook saved with `http://` earlier stops delivering: each attempt is recorded as failed with the reason. Add a new webhook with its `https://` URL and delete the old one. On the hosted service no webhook used `http://`.

### Added
- **GPT-6 Luna has a built-in price.** A policy that names `openai/gpt-6-luna` is counted against the review budget at its list price ($0.10 input, $0.01 cached input and $0.50 output per million tokens) rather than the fallback rate, and the review eval prices it too.
- **Download your data.** **Settings → Privacy → Download your data** gives you one
  JSON file with what Stratum holds about your account: your profile, sign-in
  sessions and passkeys, the names, scopes and dates of your tokens and connected
  applications, your organizations and teams, the projects you own, the changes and
  issues you opened, your marks on AI review findings and the audit entries for what
  you did. It never contains a token, password hash, key or secret. Each section holds
  the newest 5,000 entries and says when it was cut. Once an hour, from a signed-in
  browser only; the same file is at `GET /api/me/export`.
- **Opt-in emails about your changes.** Under **Notifications** in Settings you
  can turn on an email for when the AI review of a change you own finds a
  blocking problem, and one for when the change's pull request merges on
  GitHub. Both are off by default and sent at most once an hour per change, so
  a second blocked commit inside that hour gets no email of its own. They go
  only to the change's owner while they can still read the project. Each has a
  link that turns that kind off without signing in when the instance serves
  over HTTPS and has `DEPLOY_SECRET_KEY` set; otherwise it links to Settings.
- **Stratum counts its own Artifacts operations by kind.** Each call to the
  Artifacts binding (repository create, import and delete, fork, token mint
  and revoke, content reads, `log`, `listRefs`, tree listings) and each clone, fetch or push
  to an Artifacts remote writes one data point to the `ANALYTICS` dataset, with
  only its kind, whether it succeeded, its billed weight and the environment.
  The daily evaluation health check logs the last 24 hours under the heading
  "Artifacts operations (last 24 hours)": calls per kind, billed operations,
  and a 30-day cost projection with the pricing it assumes (10,000 operations
  included a month, then $0.15 per 1,000; reads of files, trees, commits and
  logs count 1/100, token create and revoke 1/5, `listRefs` 0, everything else
  1). It is a report, never an alert. Without `ANALYTICS` bound nothing is
  counted; without `CLOUDFLARE_ACCOUNT_ID`, `REVIEW_RECONCILE_API_TOKEN` or
  `STRATUM_ENVIRONMENT` the section says it was skipped and names what is
  unset.
- **Launch bar status shows review precision.** `npm run launch-bar:status`
  adds a row with production precision: the share of AI review findings marked
  Useful out of those marked Useful or Wrong, over the last four weekly reports
  (28 days), with the number of marks and the models. Below 20 marks it reads
  "not enough marks". It is shown for information; no bar is set for it.
- **Workspace answers carry a request id.** Every answer from the workspace
  endpoints has an `X-Request-Id` header, refusals from sign-in and rate
  limiting included, and a `5xx` body has a `requestId`
  field with the same id, which is logged with the failure. The `500` message
  is unchanged.
- **`npm run eval:review -- --check`.** Before a recorded review eval run, it
  checks that the Cloudflare token is active, can read Workers AI and can see
  the AI Gateway the run uses, and that the model has a price. It uses
  Cloudflare's free read endpoints only, calls no model, prints one line per
  check, and exits 1 on any failure.
- **Bulk import takes private GitHub repositories.** Each repository in a bulk
  import is checked the way a single import checks it: a private GitHub
  repository is imported through the Stratum GitHub App when an installation
  linked to the project's owner covers it. One that no linked installation
  covers, or one asked to be public, fails on its own with the same message as
  a single import, and the rest of the batch goes ahead.
- **A project that follows GitHub catches up within the hour when a push webhook is lost.** Once an hour Stratum reads the head of each following project's default branch on GitHub (one GitHub API read per project) and compares it with the commit it last synced. When they match, nothing else happens. When they differ, a second read asks GitHub's compare API how they relate, and only when GitHub is ahead does the same sync a push would start runs, and the sync history records it as `auto` with the reason `missed webhook`. It covers layer-mode projects (no push mirror) with auto-sync on or linked to the Stratum GitHub App, reads with the App's token for that one repository where there is one and anonymously otherwise (never for a private repository), checks at most 200 projects an hour, the ones checked longest ago first, and stops early on a GitHub rate limit or four minutes into the run. A branch that is behind or has diverged (a force-push or reset), or whose last synced commit GitHub no longer has, starts nothing and is logged. Before this, a lost webhook left a project behind until the daily auto-sync, or until the next push when auto-sync was off.
- **Sync history says how each sync started.** `GET …/sync/history` entries carry a `reason` (`missed webhook`) beside `trigger` when there is one, and the sync page now lists past syncs with a Trigger column, for example "Auto (missed webhook)". Migration 121 adds the nullable `reason` column to `sync_history`; existing rows are unchanged.
- **Staging runs the backup restore drill on its own every week.** On Mondays,
  right after the 04:00 UTC backup, staging restores each pinned repository
  (`BACKUP_PINNED_PROJECTS`) from that run into a scratch repository, checks its
  branches and tags against the backup's manifest, and deletes the scratch
  repository. Admins read the last 12 results at `GET /api/admin/restore/drill`.
  A failed check, or a scratch repository left behind, opens an operational
  alert in `OPS_ALERT_PROJECT`, and the next passing drill closes it. It never
  runs outside staging, and with no pinned project it records that it had
  nothing to drill. A manual drill is still needed after changes to the restore
  code; see `docs/runbooks/backup-restore.md`.
- **The staging restore drill brings its own repository.** The weekly drill no
  longer waits for someone to pin a project on staging. It keeps a small
  repository of its own, `stratum.restore-drill-fixture`, with a fixed history (three
  commits, a second branch, a lightweight and an annotated tag), creates it on
  its first run, backs it up into that day's backup and restores it with the
  pinned repositories each Monday. If the fixture's branches or tags have moved,
  the drill recreates it and says so in its result. The fixture is not a
  project and appears nowhere in the app. Production still never runs the
  drill. See `docs/runbooks/backup-restore.md`.
- **Project webhooks retry a failed delivery, and pause a webhook that keeps
  failing.** A delivery that fails with a network error, the 10-second timeout,
  or a `5xx`, `408` or `429` answer is tried again for that webhook alone after
  about 1 minute, 5 minutes, 30 minutes and 2 hours (5 attempts in all). Other
  `4xx` answers are not retried. Every attempt is signed with the webhook's
  current secret, keeps the same `X-Stratum-Delivery-Event` id so receivers can
  drop repeats, and carries a new `X-Stratum-Delivery-Attempt` header. Each
  attempt is its own row in the delivery log, with its attempt number (the new
  `attempt` field in the deliveries API). After 20 events in a row fail to reach
  a webhook, Stratum turns it off, records a `webhook.paused` audit entry, and
  the Webhooks page shows "Paused after repeated failures" with a **Resume**
  button (`POST /api/projects/{namespace}/{slug}/webhooks/{id}/resume`). The
  webhook's creator gets one email about it when they have change emails turned
  on.
- **Project webhooks post readable messages to Slack and Discord.** Point a
  webhook at a Slack (`https://hooks.slack.com/services/...`) or Discord
  (`https://discord.com/api/webhooks/...`) incoming webhook and Stratum sends a
  short line with a link to the change when a change is opened, passes or is
  blocked by evaluation, or merges, instead of its JSON. Other events are not
  sent to those addresses. Messages hold names and links only, never code or
  findings, and can't mention a channel. The Webhooks page shows each
  webhook's format. Every other webhook gets exactly the JSON it did before.
- **A weekly list of the AI review findings people marked Useful or Wrong.**
  Each Monday the instance adds a comment to the standing issue "Review
  findings marked this week" in `OPS_ALERT_PROJECT`: one line per marked
  finding from the week just ended, grouped by mark, with the project, a link to
  the change, the file and line, the severity, the model and any note, up to
  100 lines. It is the place to start before `npm run eval:candidates`, with no
  token or checkout needed. Findings on private projects are shown only for the
  ops project and the projects named in the new `REVIEW_EVAL_SOURCE_PROJECTS`
  var; other private projects' marks are counted with nothing about them shown.
  Nothing runs without `OPS_ALERT_PROJECT`.
- **Security emails.** Stratum now emails an account's own address whenever an
  API token is created or the account API key is replaced, an application or
  agent is connected over OAuth (such as an MCP client), a passkey is added or
  removed, two-factor sign-in is turned off by removing the last passkey, or
  recovery codes are regenerated. Each email says what happened, when (UTC),
  and the country and browser family it came from when known, and links to the
  page where it can be revoked. It never contains a token, a code, a secret or
  an IP address. These emails are sent for every account and cannot be turned
  off. At most one of each kind goes out per account every 10 minutes, and the
  next one says how many more happened in between. A failed send never stops
  the action. The list is on **Settings → Security** and in the trust guide.
- **Organization default policy.** An org admin can set one default policy for
  the organization, and every project of the org whose repository has no
  `.stratum/policy.yaml` (or `stratum.config.json`) on its default branch is
  evaluated with it. A repository's own policy file always wins entirely; the
  two are never merged. Projects in a personal namespace are unchanged. Set it
  on the org's new **Settings** page (`/orgs/{slug}/settings`), with
  `PUT /api/orgs/{slug}/default-policy` (and `GET` and `DELETE`), or with the
  MCP tool `stratum_set_org_default_policy`. Org admins only, and never an
  agent credential. The YAML is checked with the same rules and limits as a
  repository's policy file before it is saved, and an invalid one, or one that
  declares `deploys`, is refused with nothing stored. Every set, change and
  removal is written to the org's audit log (`org.default_policy_changed`,
  without the policy text) and listed on the org's activity page. A change's
  verdict, the project's **Gates on this project** card and the policy check
  (`POST .../policy/check` and `stratum_check_policy`) now say which policy
  applies: "This repository's policy file", "Your organization's default
  policy" or "No policy". The quick start now sets up the organization first,
  then one default policy.
- **Project webhooks hear about promotions and posted review findings.** Two
  new events: `change.promoted`, with the pull request's number and link, when
  a change is linked to a new pull request on GitHub (pushing a new revision to
  the pull request it already has does not send it again), and
  `review.findings_posted`, with how many findings a review posted to the pull
  request, never their text. `change.evaluated` now names the gate that
  blocked a change in `blockingGate`, and the change events carry the change's
  `title`. Slack and Discord webhooks get a line for both new events, and their
  messages show the title and the blocking gate, escaped like every other name.
  The user guide and the API reference list every event's payload.
- **Break-glass resync dry run.** `POST /api/projects/{namespace}/{slug}/resync`
  accepts `{"dryRun": true}`. It runs every check the real resync runs (the
  same admin-only permission, the GitHub App's access, both branches, the
  pinned commit, the fast-forward test) and answers with both heads, the number
  of commits that would come in and the first 20 of them, or with the refusal
  the real call would give. Nothing changes: no branch moves, no event or
  webhook is sent, and the mirror is left as it is. Each dry run writes one
  `branch.resync_dry_run` audit entry. The break-glass runbook now runs it
  before the real resync.
- **Organizations can cap how long API tokens may live.** An org admin can set a
  maximum API token lifetime of 30, 90 or 365 days on the org's Settings page or
  with `PUT /api/orgs/{slug}/security` (`maxTokenLifetimeDays`). A token limited
  to the org or one of its projects can't then be created without an expiry
  within the limit. Existing tokens are not deleted: a token that breaks the
  limit is refused on the org's projects (API, MCP and git) with
  `TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT` and keeps working everywhere else, and the
  Settings page shows how many such tokens members hold. Changes are audited and
  listed on the org's Activity page. MCP connections and CLI sign-ins are not
  affected.

### Security
- **The workshop installs dependencies only after it drops root.** In the role job, `npm ci` now runs after the Stratum relay and the command sandbox are set up and sudo is removed, with lifecycle scripts off; only `@biomejs/biome`, `esbuild` and `workerd` run their install scripts, through `npm rebuild`.
- **Bulk import takes `https://` repository URLs only**, the same rule as single import. An `http://` or SSH URL in a batch now refuses the request with `400` instead of importing over an unencrypted connection.
- **Credentials in provider clone URLs are percent-encoded**, so a token or app password containing `@`, `:` or `/` can no longer change where a clone goes. A Bitbucket access token is now used for clones (as `x-token-auth`) when one is configured, ahead of an app password.
- **An unrecognised repository URL is logged by host only**, so a token or password in its userinfo stays out of the logs.
- **Session refresh only extends the caller's own session.** `POST /auth/sessions/refresh`
  now checks that the session named by the `stratum_session` cookie belongs to the
  authenticated user. A request signed with one user's API key and carrying another
  user's session cookie no longer extends that session; it gets the same
  "Session not found" answer as a cookie that names no session.
- **OAuth client registration is limited per address, and unused clients are removed.** `POST /oauth/register` now allows at most 10 registrations an hour from one IP address and answers the 11th with `429` and a `Retry-After` header. A registered client that nobody has authorized is deleted once it is 7 days old; a client that was ever authorized is kept (with `AUDIT_LOG_RETENTION_DAYS` set, only clients created within that window are deleted). Client names must be 1 to 64 characters with no control characters or text-direction marks, so a registration can no longer fill the consent screen or the connected-application email with a long or disguised name.

### Deprecated
- **`syncFrequency` in `POST …/sync/settings` is ignored.** It is still accepted, stored and echoed back for compatibility, and still validated as a positive whole number, but it does not change when syncs run.

## [0.12.0] - 2026-12-21

### Fixed
- **A pull request merged on GitHub is now recorded like a merge in Stratum.**
  When a promoted change's pull request merges on GitHub, Stratum emits one
  `change.merged` event with GitHub's merge commit (and `"via": "github"`), so
  the project's activity shows the merge and issues linked to the change close,
  as `docs/user-guide/issues.md` describes. A pull request closed without
  merging emits one `change.rejected`. A replayed webhook, or a later check of
  the pull request, emits nothing more.
- **Reading a promoted change through the API now notices a merge on GitHub.**
  `GET /api/changes/{id}` (and `stratum_get_change`) checks the pull request in
  the background, at most once a minute per change, as the change page already
  did. If GitHub's webhook was lost, an agent polling the change sees `merged`
  on its next read instead of `promoted` until the project's next sync.
- **The workshop no longer builds an issue someone took after its run was planned.** A new issue now waits an hour before the workshop's foreman contracts it or its plan starts it, so whoever filed it can take it first. And a workshop builder, designer or tester job checks again, through its Stratum relay, that nobody outside the workshop has the issue (the `builder-claimed` label, or an open Stratum change naming it or linked to it): once before the agent starts, and again before every change it creates or updates and before it opens its pull request. If the issue is taken, or the check can't be made, nothing is opened, the agent is told to stop, and the day's scoreboard gets one `workshop-skipped: SI-<n> (taken outside the workshop: ...)` line, which gives back that task's start so it doesn't use up the daily cap (SI-338).
- **Push-mirror alerts no longer stay open after the mirror recovers or goes
  away.** A five-minute sweep closes a push-mirror or mirror-lag alert in
  `OPS_ALERT_PROJECT` once its mirror is removed, disabled, or healthy with
  GitHub on Stratum's head. Before, an alert stayed open when its close failed
  while the mirror was disabled, when a push already under way raised it after
  the mirror was disabled, or when the push that raised it could not record
  that it was open. Alerts for a mirror that is still failed, diverged,
  retrying or behind stay open.

### Added
- **Ops alerts when a push mirror stops.** When a project's push mirror gives up
  or finds that GitHub has commits the project does not, Stratum now raises an
  operational alert (`OPS_ALERT_PROJECT`) with the repository, the reason and
  what to do next, and closes it after the next successful push. In forge mode
  every deploy starts from that push, so a stopped mirror is a stopped deploy.
- **"GitHub is behind Stratum" alert.** With `DEPLOY_LAG_PROJECT` set and a push
  mirror on that project, the five-minute deploy-lag check also compares
  Stratum's default branch with the commit the mirror last pushed, and raises an
  alert when GitHub has trailed for longer than `DEPLOY_LAG_MINUTES`.
- **Org activity page.** `/orgs/<org>/activity` shows one feed of changes, reviews,
  merges, issues and syncs across every project in an organization that you can
  read, newest first, with each line naming its project. Filter by project or by
  kind of event, and page back with **Older**. Any member of the organization can
  open it; it is linked from the members page and from each org project's
  Activity page.

### Changed
- **The change list and change page now use the design tokens for every color,
  font size and corner radius.** Diff text, line numbers, comment threads and
  review lists match the rest of the app. A few colors move slightly: the hunk
  header and a linked diff line use the shared surface colors, and comment text
  is a little dimmer.
- **Every page's styles now use the design tokens for color, font size and
  corner radius, and the site header no longer letter-spaces the Stratum name.**
  Small type in labels, help text and meta settles on the two shared sizes, and
  the brand is a little smaller. Error boxes on the import and sync pages take
  the shared danger colors, so they read a little redder; the import progress
  bar is a solid accent fill instead of a gradient; issue labels are neutral
  grey rather than yellow, since they carry no status. A test now fails if any
  stylesheet uses a raw color, font size or radius, or letter-spacing.
- **Code highlighting in diffs has its own colours.** Keywords, numbers,
  strings and comments now use dedicated `syntax-*` design tokens instead of
  borrowing the danger, warning and accent colours, so a status colour change
  no longer recolours code. The colours are the ones the diff used before the
  design-token work (keyword `#f97583`, number `#f8c555`, string `#9ecbff`),
  each at least 5.9:1 on the diff background, added and removed lines included.
- **Tests run on Vitest 5** in the main project and the CI executor, with
  `@vitest/coverage-v8` 5 alongside. The coverage floors and the changed-lines
  check read the same coverage summary as before. The CLI and agent packages
  stay on Vitest 4 for now, because Vitest 5 needs Node 22.12 and those
  packages still support Node 20 and 18. The CI executor's `engines` floor is
  now Node 22.12.0, the oldest Vitest 5 runs on.

## [0.11.0] - 2026-12-19

### Changed
- **Agents can no longer delete projects.** `DELETE /api/projects/{namespace}/{slug}` and its form alias now answer an agent token, or an OAuth grant bound to an agent, with `403` and code `AGENT_NOT_ALLOWED`, even when the agent's owner owns the project. A delete can't be undone, so the project's owner deletes it while signed in, as a move already requires.
- **A refused sign-up says which identity was checked.** While sign-up is invite-only, a refused sign-up now names what Stratum looked for on the invite list: the verified email and GitHub account from **Continue with GitHub**, the email from **Continue with Google**, or the address typed into the email form. It is shown only on the page answering that sign-up, never in a URL or a log.
- **The AI review's default model is now GPT-5.6 Luna.** A policy whose `llm` entry names no `model` reviewed with Llama 4 Scout, which found none of the expected bugs on our review evaluation; it now reviews with `openai/gpt-5.6-luna` through Cloudflare AI Gateway, which sends the diff to OpenAI and is billed to the instance's Cloudflare credits. Such an entry also waits up to 90 seconds per call instead of 30, unless it sets `timeoutMs`. A policy that names a `model` is unchanged; to keep reviews on Cloudflare, name a Workers AI model such as `@cf/meta/llama-4-scout-17b-16e-instruct`.
- **Promote says what to set up when the GitHub App isn't ready.** When promoting a change is refused because the Stratum GitHub App isn't installed on the repository, isn't linked to the project's owner, or lacks a permission, the answer now says so in plain words, naming the repository and the owner, for example "Stratum can't open a pull request on acme/widgets yet. Install the Stratum GitHub App on that repository and link it to @acme." A missing permission is named when it is known. The API error body gains `setupUrl: "/github/app/setup"`; the `code` (`GITHUB_NOT_AUTHORIZED`, `GITHUB_APP_NOT_AUTHORIZED`, `GITHUB_APP_PERMISSION_DENIED`) is unchanged. The change page shows the message with a **Set up the GitHub App** link, and `stratum_promote_change` adds the setup page's address to its error.
- **An expired org invite now shows on the invited person's dashboard.** For 30 days after it expires, the dashboard lists it as expired and says who to ask to send it again. It has no **Join** button, since an expired invite can't be accepted.
- On a project imported from GitHub, the project page's **No policy file** notice now says that in layer mode the policy file goes on the GitHub repository's default branch and syncs into Stratum.
- **A read-only org member's agent is told how to get write access.** Creating a workspace, committing or opening a change on an org project that the caller can read but not change now answers 403 with code `PROJECT_READ_ONLY` and "You can read this project but not change it. An org admin can add you to a team with write permission.", instead of a bare "access denied" or "not found". Anyone outside the org gets the same answer as before (SI-281).
- **`GET /api/projects` and `stratum_list_projects` list your organizations' projects too.** Alongside your own namespace you now get the projects of every organization you belong to and can read; an organization whose IP allowlist or second-factor rule refuses the request is left out. An agent (an agent token or a connection bound to an agent) gets its owner's list, never more than the owner could open, where it used to get an empty list. A token bound to one project or organization still lists only that. A new optional `namespace` filter (like `@acme`) lists one namespace.
- **Settings shows where to point your coding agent.** Connected applications now gives this instance's full MCP address (`https://<instance>/mcp`) and the Claude Code command to add it, each selected whole with one click, plus what the consent page's "Connect as" choice means. The empty dashboard's setup steps gain a fourth, **Connect your coding agent**, which links there and shows Done once you have an MCP connection or an agent token. Quick start step 4 explains choosing **Me** or **A new agent**.
- **An agent asking to re-run evaluation is told why it can't, and what to do instead.** `POST /api/changes/{id}/evaluate` (`stratum_evaluate_change`) now answers an agent token or a connection made as an agent with 403 `AGENT_CANNOT_EVALUATE` and "This connection acts as an agent and can't re-run evaluation. Reconnect as Me, or a person re-runs it from the change page.", where it used to answer 401 as if nobody were signed in. The `first-change` prompt tells an agent connection to open a new change on the same workspace instead, which is evaluated as the workspace is then. The consent page now lists what the connection will be able to do for the "Connect as" choice that is selected: an agent's list leaves out merging, review, re-running evaluation, issue triage, projects and organizations.
- **Bulk import can target an organization.** `POST /api/bulk-import` takes a repository's `namespace` as an org (`@acme`) where you have write access, the same rule as a single import, and the project is owned by the org. An entry for a namespace you can't import into fails on its own, saying which namespaces you can use; the rest of the batch goes ahead.
- **A merge freeze says when more changes merged than it lists.** Freezing names at most 20 changes that merged while the freeze was being set. Its answer now has `landedTruncated`, which is `true` when more than 20 merged, and its message says to read `main` for the rest. The endpoint docs now also say that freezing can answer after about 30 seconds with `"settled": false` when a merge already landing has not finished.
- **Awaiting you lists a change that edits GitHub workflows as soon as it is accepted.** Until now
  such a change showed there only after an agent had tried to promote it and been refused. Whether
  a change's diff edits `.github/` is now read from its evaluation, so it is listed with "Edits
  GitHub workflows" before any promotion is attempted, and drops off once it is promoted or
  evaluated again without the edit.
- **GitHub webhook deliveries over 5 MB are refused.** `POST /api/webhooks/github` now answers `413` (`PAYLOAD_TOO_LARGE`) to a body over 5 MB, before checking its signature, instead of reading any size of body. GitHub's own deliveries for the events Stratum handles are far smaller. A signature header without the `sha256=` prefix GitHub always sends is now refused with `401`.
- **Agents and the change page say where a change merges.** `GET /api/changes/:id` and `GET /api/projects/:namespace/:slug` (so `stratum_get_change` and `stratum_get_project`) now carry `mergeIn`: `github` for a project linked to GitHub in layer mode, `stratum` for one with a push mirror on or no GitHub repository. In forge mode the change page no longer offers Promote and says the change merges in Stratum, the `first-change` prompt waits for the change's checks and review and hands the merge to a person instead of promoting, and a refused promote (`409 PUSH_MIRROR_ENABLED`) says to merge in Stratum instead. A project with no GitHub repository no longer shows a Promote button that could only fail.

### Fixed
- **A batch merge with `force` skips a change that edits the merge-protection config.** It needs a human approval, which force does not give, as it already does for a single merge.
- **Manual conflict resolutions refuse paths inside `.git`.** A resolution or commit file whose path has a `.git` segment, in any case, is now refused with `422`, as the workspace commit route already did. A path ending in a `..` segment, such as `dir/..`, is refused the same way.
- **The daily evaluation canary no longer reports Llama 4 Scout as broken on instances that run reviews as jobs.** The canary's own model now gets the time a real review of it gets, as added models already did: the reviewer-job budget, capped at 4 minutes, when `ASYNC_REVIEW` and `ASYNC_REVIEW_TIMEOUT_MS` are set, and the 30-second inline timeout otherwise. Its two diffs now run side by side with the added models, so the canary still fits in its cron. The *Evaluation health check is failing* issue says how long the canary's model was given.
- **The canary's added models get their real deadline and skip provider-key models.** An added model's call now waits as long as its review budget allows instead of stopping at 30 seconds. With `LLM_PROVIDERS` set, `in-use` takes only Workers AI models, since a project's own provider can record a catalog-looking name. A day on which the models in use can't be read leaves an open health alert as it is.
- **Promoting two changes at once no longer disconnects your GitHub account.** When your GitHub token had just expired and two promotions renewed it at the same moment, the slower one could reuse the already-spent renewal and remove a connection that still worked, so later pull requests opened as the Stratum app until you connected again. Now the slower promotion uses the renewed token.
- **Two moves of one project into different organizations can no longer both finish.** A move now claims the project in its Durable Object before writing, and a second move to another org is refused with `MOVE_IN_PROGRESS` until the first is done. Under the claim the project is read again, so a move started from a stale copy is refused instead of putting the project at a second path.
- **Review finding marks keep their limits for every caller.** The one-line, 200-character limit on a Wrong mark's reason is now applied where marks are stored, not only by the API route, and a mark whose voter id contains a colon is now listed on the change page instead of being stored but never shown. Existing marks read as before; no migration.
- **Two feature-flag changes at the same moment no longer undo each other.** In this instance's KV store each scope of a flag (everyone, one org, one project) now has its own key, so changing a flag for one org and for everyone at once keeps both changes. Flags stored the old way, as one document per flag, are still read as they are, with a change to one scope taking over from the old value for that scope alone, so nothing set before is lost. Under Cloudflare Flagship, `/admin/flags` reads the flag back after setting it and warns the administrator when its targeting rules or default changed in Flagship at the same moment, rather than staying silent; Flagship's API offers no way to make the write conditional.
- The daily cap on the Claude Code review of Stratum's own pull requests now holds when several pull requests are marked ready at once or a review is re-run. Pull request reviews check the cap one at a time in a short queued job (`review_cap`), so two can't both take the last of the 15 a day and the 5 kept for the workshop stay kept, and no waiting check is cancelled. Reviews are counted per run attempt, earlier attempts included, so a re-run no longer leaves its first review out of the count.
- The New project page no longer says a personal project can't be moved to an organization: it can, from the project's settings page. A person with no organization now sees that the project goes in their own namespace, with a link to create an organization first. The private-repository import error and the GitHub URL help link the GitHub App setup page instead of naming its path as text.
- **The change page no longer tells signed-in people it refreshes itself.** While a change waits on an AI review running in the background, the Eval result card said "This page refreshes every 10 seconds" to everyone, but only signed-out visitors get that reload (a signed-in page never reloads itself, so a comment draft isn't lost). Signed-in viewers now read that the AI review can take up to about N minutes, with a **Refresh** link; N is the review job's own time budget (`ASYNC_REVIEW_TIMEOUT_MS`, rounded up to whole minutes), so it matches the deadline the job runs under. Signed-out visitors still see the 10-second sentence and get the automatic reload.
- **GitHub sign-up finds an invite on any verified email of the GitHub account.** While sign-up is invite-only, **Continue with GitHub** used to check only the account's primary verified email, so someone invited at a secondary address on their GitHub account was told they weren't invited. Every email GitHub has verified on the account now counts, and the new account gets the invited address. An unverified address never counts, an invited address that already has a Stratum account is refused, and signing in to an existing account is unchanged. A refused GitHub sign-up now also says you can sign up with the email link sent to the invited address.
- **The workshop no longer starts an issue someone else already has.** Before a new workshop task starts, the plan step now checks for an in-flight Stratum change (open, evaluating, needing changes, accepted, approved or promoted) or an open pull request into `main` that names the issue as `SI-<n>` (or is the issue's linked change) and isn't the workshop's own (a change or pull request counts as the workshop's only when its `Workshop: SI-<n>` line names an issue the workshop has claimed), and for a `builder-claimed` label on the issue. Any of these drops the task with the reason, such as "skipped: open change chg_... from outside the workshop". If the changes, pull requests or open issues can't be listed, no new task starts that run. The foreman's intake marks the same issues so it doesn't contract them. Resuming or reviewing a claimed workshop task is unchanged (SI-279).
- **An org invite can't admit anyone once its sender has left the organization, even mid-accept.** Joining an organization on an invite now checks, in the same database write that adds the account, that the person who sent the invite is still a member. Before, that check ran when the invite was claimed and the membership was written separately, so a sender removed in between still let the account in. Sending an invite likewise needs the sender in the organization at the moment it is stored, and deleting an account withdraws its unused invites after its memberships are gone, so an invite sent in a request that raced the deletion is withdrawn and audited too (SI-280).
- **The consent page's agent name box and agent list get their intended width and spacing.** Their style rule quoted an attribute value, which the page's stylesheet escaping turned into `&quot;`, so browsers dropped the rule.
- **Bulk import status no longer goes missing.** A job's status was kept in one server's memory, so `GET /api/bulk-import/{id}` could answer 404 for a job that was still running, and the list showed only some jobs. It is now stored for seven days and reads the same from every server. The create answer says `processing`, as the job does. Another user's job answers 404 rather than 403.
- **A merge freeze now stops, or waits out, a merge that is already pushing.**
  Before, a merge whose final push was under way when the freeze was written
  could still land a few seconds later. Every merge now holds a short lease
  from its last freeze check until it is recorded as merged, and freezing waits
  (up to about 30 seconds) for any merge holding one. The freeze answer says
  whether every such merge finished (`settled`), names the changes that merged
  while the freeze was being set (`landedWhileFreezing`), and, when it could
  not confirm, tells the admin to check that `main` has stopped moving. The
  freeze stands either way. A freeze stops merges only: the post-merge check of
  a merge that landed before it can still push an automatic revert.
- **Lifting a merge freeze removes only the freeze that was read.** Each freeze
  now has its own id, so a freeze set again in the same millisecond as the one
  being lifted stays on.
- **`POST /api/admin/metrics/bench` no longer fails for large payloads.** A `bytes` value
  above 65,536 made every request answer 500, because the random blob is filled in one
  call that cannot exceed that size. Larger values are now clamped to 65,536.
- **Sync settings reject values of the wrong type.** `POST /api/projects/{namespace}/{slug}/sync/settings` now answers `400` (`INVALID_INPUT`) when `autoSyncEnabled` is not a boolean or `syncFrequency` is not a positive whole number of minutes, and when the body is not a JSON object. Before, a string such as `"false"` was saved as is and turned auto-sync on, and malformed JSON answered `500`.
- **An import update stays on the job it started with.** If a new import of the same project started between an update's two reads, the update could land on the new job instead. It now keeps to the job it first read and retries on any change.
- **A new import or sync no longer rewrites an earlier import of the same project.** Each import and sync of a project keeps its own record, and a progress update for the current one could also land on an older record that had taken the same number of updates, resetting that finished import's status, log and completion time to the current job's. Updates now touch only the current job's record.
- **Deleting a project closes its GitHub checks pull requests.** In forge mode, the draft pull requests and `stratum/checks/<change id>` branches Stratum opened on the mirror were left on GitHub when the project was deleted. The deletion now closes them first, and lists any it could not close among its leftovers.
- **The Changes list flags a change that edits `.github/` as soon as it is accepted.** It used to say so only after an agent's promote was refused, while Awaiting you already showed it.
- **A checks branch GitHub refuses to delete is no longer counted as deleted.** Only "Reference does not exist" counts as already gone; any other refusal is retried and reported.
- **Creating a workspace with a name already in use answers `409 WORKSPACE_NAME_TAKEN`.** Workspace names share one namespace across projects, and a name used by another project's workspace used to fail with an internal error. A storage failure now answers `502 ARTIFACTS_ERROR` instead of a `500`.
- **A GitHub webhook delivery that failed can be redelivered.** A delivery whose processing failed was still recorded as seen, so redelivering it from GitHub was skipped as a duplicate for a day. It now runs again. A delivery whose body is not JSON no longer uses up its delivery id either.

### Added
- **A mirror can import dependency updates from Dependabot and Renovate by itself.** A new mirror setting, **Import dependency updates automatically** (`autoImportDependencyUpdates` on `PUT /api/projects/{namespace}/{slug}/mirror`), off by default and only with **Accept pull requests**, imports a pull request without a maintainer when it is the bot's own, on a `dependabot/` or `renovate/` branch of the mirror, every commit is the bot's and verified by GitHub, and it changes only dependency manifests and lockfiles. Only the import is automated: evaluation, checks, approvals and merging are unchanged. GitHub Actions updates and anything else stay manual. Each automatic import is audited as `external_pull_request.auto_imported`.
- **`review.verify: true` checks each AI review finding before it is posted.** A second call is shown each finding with the code it cites and confirms or drops it; dropped findings are not posted and don't fail the change, and are kept with the verifier's reason in the stored review. A finding the verifier can't check, because a budget refused the call or it ran out of time, stands as reported and the review says so. Off by default; `review.verifyModel` picks the model. The call's tokens count toward the review's own budgets.
- **Pull request review state on the changes list.** Each promoted change shows its pull request, linked to GitHub, with where its review stands there: Draft, Awaiting review, Approved, Changes requested, Merged or Closed. **Changes requested** filters the list to the pull requests whose newest review asks for changes. `GET /api/projects/{namespace}/{slug}/changes` and `stratum_list_changes` return the same as `prNumber` and `prReviewState`. A GitHub approval is shown only: it never counts toward Stratum's own reviews.
- **Invite a teammate to an organization by GitHub username.** On an organization's invites page, the invite field takes an email or a GitHub username, and `POST /api/orgs/{slug}/invites` and `stratum_invite_org_member` take `github` in place of `email`. Stratum looks the username up on GitHub when the invite is sent and keeps the account's GitHub id, so only a Continue with GitHub sign-up by that account is admitted, even after a rename, and an existing account linked to it sees the invite on its dashboard. No email goes out for a GitHub invite: send the person the sign-up link. Email and GitHub invites share the org's cap. This needs migration 112, which rebuilds the org invites table with every row kept.
- **Choose an organization as a new project's owner.** The New project page has an **Owner** select listing you and each organization where you can create projects, so a blank or imported project can go straight into your team's organization. The project page now shows **Organization** or **Personal** beside the project's name, and the quick start has invited teams create their organization before importing.
- **Move a personal project into an organization.** On the project's **Settings** page, **Move to an organization** turns `@ada/api` into `@acme/api`; over the API, `POST /api/projects/{namespace}/{slug}/move` with `{ "org": "acme", "confirm": "@ada/api" }` does the same. The project keeps its repository, branches, workspaces, changes, issues, settings and secrets. You must own the project and be an admin of the organization. A linked GitHub repository needs its Stratum GitHub App installation linked to the organization first. Links, API calls and git remotes that use the old path forward to the new one for anyone who can read the project.
- **The daily evaluation canary can check the models projects really review with.** It reviews with Llama 4 Scout, which is no longer the default review model. Set `CANARY_EXTRA_MODELS` to a list of models, or to `in-use` for the models reviews ran with over the last 7 days, and each also reviews the canary's two diffs with the time a real review of it gets (the reviewer-job budget or the inline timeout). A failure names the model and that time. At most five models in all; unset by default, so nothing changes until an operator sets it.
- **The daily evaluation health check counts native reads that fall back to a clone.** Each read through the Artifacts binding is counted per helper in the existing `ANALYTICS` dataset, and the check logs the last day's reads and fallbacks per helper. It reports a helper that falls back on more than a fifth of its reads. Reading the counts needs `CLOUDFLARE_ACCOUNT_ID` and the `REVIEW_RECONCILE_API_TOKEN` secret; without them the check logs why and reports nothing.
- **An organization usage page.** Org admins can open *Usage* beside *Members* and *Invites* in Settings to see this month's AI review count, total cost and median cost per review across the organization, and the same three figures for each project, the most expensive first. `GET /api/orgs/<org>/usage` returns the same numbers.
- **Terms and Privacy pages, off until published.** `/terms` and `/privacy` render `docs/legal/terms.md` and `docs/legal/privacy.md` with a "Last updated" date, and the app footer, the sign-up forms and the docs site footer link to them. All of it stays off, with both routes answering 404, until `LEGAL_PAGES_ENABLED` is `"true"`. The files ship as placeholders, so the final text can ship as a content change.
- **Record which Terms each account accepted.** While `LEGAL_PAGES_ENABLED` is `"true"`, an account made through a sign-up form that names the Terms (email, GitHub, Google, and an agent-requested sign-up's approval page) records the Terms version, the `last_updated` date of `docs/legal/terms.md`, and the time. A signed-in person whose account accepted no version, or an older one, sees a notice on the app's pages until they choose OK, which records the current version. Accounts made by SSO, SCIM, the legacy one-field email form and dev-login record nothing at creation, so their owners see the notice. The new `users.terms_version` and `users.terms_accepted_at` columns come from migration 113, which only adds them.
- **Mark an AI review finding useful or wrong.** Each finding on the change page has Mark useful and Mark wrong for people who can write to the project, with an optional one-line reason on Wrong. The same is `POST /api/changes/{id}/review-findings/{findingKey}/feedback` and the `stratum_mark_review_finding` tool, which agents may call. The weekly AI review cost report counts the marks per model, with the verifier pass on or off, so review precision can be measured on real changes. Marks are kept in KV for 180 days; no migration.
- **Runtime feature flags, behind OpenFeature.** Eight on/off switches that used to need a deploy are now flags that change at runtime and can apply to one org or one project: `repo-do-enabled`, `git-push-gated-enabled`, `browser-analytics`, `async-review`, `signup-mode`, `beta-gate`, `entitlements-enforce` and `ci-checks-paused-projects`. A flag is read from Cloudflare Flagship when `FLAG_PROVIDER = "flagship"` and a `FLAGS` binding is bound, then from the instance's own KV store, then from its old env var, so an instance that sets nothing behaves exactly as before. `signup-mode` and `beta-gate` fail safe: a provider error falls back to the env var, never to a more open sign-up. The instance administrator changes flags at `/admin/flags` (or `GET`/`PUT /api/admin/flags` from the same browser session; agent credentials and tokens are refused), with the two sign-up flags needing their name typed to confirm; every change is audited as `flag.changed`. Under Flagship, a change goes through the Flagship API when the `FLAGSHIP_API_TOKEN` secret is set and is copied to KV; without it the page is read-only. `DEV_LOGIN_ENABLED` stays a deploy-time var.
- **Create an organization from Settings.** The Organizations card in Settings is now always shown, with a **Create an organization** form (slug and display name), so a team lead can set up their team in the browser instead of only through the MCP tool. It goes through the same creation as `POST /api/orgs`: the same slug rules, the same check against usernames and taken namespaces, the same rate limit and the same `org.created` audit row. You become the org's admin and land on its members page to invite people. A refused slug or a missing name is shown under the field, with what you typed kept. The form needs a signed-in browser session; API tokens, agent tokens and OAuth grants are refused there, and the JSON API is unchanged.
- **Team setup steps on an empty dashboard.** A new account's dashboard lists the three steps that put a team's projects where teammates can see them: create an organization, install the Stratum GitHub App, and import a repository. Each step links to its page and says **Done** once it is, and the list links the quick start. The **Create a project** button stays.
- **Resend a sign-up invite's email.** On `/admin/invites`, an unused email invite now has a **Resend** button that emails the same address the sign-up link and the quick start again, and the page says whether it went. The same is `POST /api/admin/signup-invites/{id}/resend`, whose `emailed` field says what became of the email. Each invite can be resent once every 10 minutes; a used invite, a withdrawn one and a GitHub invite are refused, and so are agent credentials. Each resend is audited as `signup_invite.resent` and `signup_invite.resend_outcome` (what became of the email), without the address. Before, the only way to send the email again was to withdraw the invite and add it back.
- **See a project's gates before its first change.** Project settings has a **Gates on this project** card that lists what every change meets, in order: the secret scan, then each evaluator in the policy, each marked blocking or advisory. It names the AI review's model (or the default model, by name), its named review checks, and the secrets the policy uses by name only, never their values. With no policy file it lists the defaults that run and offers the starter policy. When the policy file can't be parsed, it shows the same error the evaluator reports. The card reads the policy the evaluator already caches. Like the rest of project settings, only people who can write to the project see it.
- **Give teammates write access from the org's members page.** Org admins now see the organization's teams on the members page and can create a team with read, write or admin permission, add and remove members, and delete a team, each recorded in the audit log like the team API. The members and invites pages say that a Member can read every project and needs a team with write permission to make changes (SI-281).
- **Agents can tell when the AI review is still running.** A change's API answer (`GET /api/changes/{id}`, and so `stratum_get_change`) now has `reviewPending: true` while the AI review on its latest evaluation runs in the background, when the change can already read `accepted`. The tool's description and the `first-change` prompt tell agents to wait for it to be false before reading findings or promoting. Promoting is still allowed, and its answer carries `reviewPending` too (SI-282).
- **`stratum_whoami` and `GET /api/users/me` return `orgs`**, the organizations you (or the agent's owner) belong to, each with its `slug` and your `role`, so an agent can find its team's projects.
- **A merge freeze for one project.** A project admin can freeze merges from the
  project's settings, or with `PUT /api/projects/{namespace}/{slug}/merge-freeze`,
  and give a reason. While merges are frozen, every merge into the project is
  refused with `409 MERGE_FROZEN`, for people and agents, forced or not, on the
  single and the batch merge paths alike. The change page says who froze merges
  and when in place of the Merge button, and `stratum_merge_change` returns the
  same message. Freezing and lifting are admin-only, need a signed-in session or
  a personal API token, and are recorded in the audit log as
  `project.merge_frozen` and `project.merge_unfrozen`.
- **Changes merged in Stratum say when they reached production.** With
  `DEPLOY_LAG_PROJECT` set, the instance comments "Deployed to production in
  commit `abc1234`" on each change merged in Stratum once a build carrying its
  merge is running. A failed deploy or a rollback adds no comment, and a change
  is noted once.
  A storage error is retried on the next check rather than skipping a change.
- **Awaiting you: one page of every change waiting on you to promote it.** A change that edits
  GitHub workflows or the merge-protection config can only be promoted by a person, and until now
  only its own project's Changes list said so. **Awaiting you** (`/awaiting`, in the account menu)
  lists every such change across all your projects and orgs, with its project, why it needs a
  person, how long it has waited, and a link to the change page where Promote is. It lists only
  changes you could promote yourself. The dashboard says how many are waiting, and an agent
  connected as you can read the same list from `GET /api/me/awaiting` (agent tokens get `401`).
- **Forge mode can gate merges on GitHub Actions.** A new `github_checks` policy entry names GitHub Actions jobs and the workflow files they may come from. For a project with an enabled push mirror, Stratum pushes each evaluated change to the mirror as `stratum/checks/<change id>`, opens a draft pull request so `pull_request` workflows run, and fills one check run per job from GitHub's results, read through the GitHub App. `merge.requiredChecks` may name these jobs. The pull request is closed and the branch deleted once the change merges or is rejected. In layer mode the entry creates nothing, and a merge in Stratum that requires its jobs is refused with a reason saying the change merges on GitHub, where branch protection gates on the same jobs. See the check runs guide.
- **List the Useful and Wrong marks on a project's AI review findings.** `GET /api/projects/:namespace/:slug/review-findings/feedback` returns the marks, oldest first, with each Wrong mark's note and never who cast it; `since` (a date) and `limit` (at most 200) narrow it, and `after`, set to the `nextCursor` a page returned, reads the next page. It needs write access to the project, as the marks on the change page do; a read-only token is enough. `npm run eval:candidates` uses it to turn marked findings into candidate review eval cases, which a person checks before they count.

### Security
- **The GitHub evaluation comment no longer says why an evaluator couldn't run.** The "Stratum Evaluation Results" comment on a mirrored pull request showed missing project secret names, operator settings and provider errors to anyone who can read the repository. It now shows the same reader view as the change page, with one line pointing writers to the change page. Verdicts (review findings, failed diff rules, test output) are unchanged.
- When someone leaves an organization or is removed from it, the invites they sent for it that haven't been used are withdrawn in the same write, and each withdrawal is in the audit log. Before, an invite from a removed member, including one for the admin role, could still be accepted. Deleting an account withdraws the invites it sent too. An invite whose sender is no longer in the organization also can't be accepted or used to sign up, even before it's withdrawn.
- **Only real GitHub Actions jobs count.** A result fills a check only for the exact commit Stratum pushed, from a GitHub Actions job (not a commit status, another App's check run, or a check run a workflow created through the API) of a `pull_request` run of a workflow file the base branch's policy names. In forge mode a change that edits `.github/` is not sent to GitHub on evaluation (a person signed in to Stratum sends it), needs a human approval to merge, and cannot be force-merged. Other check runs with a job's name cannot hide its result or keep its check waiting: Stratum reads them all, and past fixed bounds the check is errored with a summary saying why.

## [0.10.0] - 2026-12-16

### Changed
- **The welcome email links the quick start.** The email a newly admitted account gets now points to the quick start for invited teams, in both its text and HTML versions, before the invite codes.
- **The sandbox evaluator and the post-merge check fetch their code inside the sandbox.** Both
  now check the pinned commit out with git inside the Cloudflare Sandbox, using a short-lived
  read-only token that is deleted before any project command runs, instead of Stratum reading
  the whole repository and copying it in file by file. Large repositories and binary files no
  longer pass through Stratum. The post-merge check now judges the merge commit itself rather
  than the branch tip, skips rather than reverts when that commit cannot be checked out, and is
  handed no token that can push. Both still need the `SANDBOX` binding, which is off by default.
- Deleting an account now also removes the address and request path from its refused-request entries under an org's IP allowlist (`org.ip_access_denied`), and from its agents' (SI-180).
- **The MCP guide says how to land a large generated file.** A regenerated lockfile
  whose diff is too big to send through a tool call usually fits as a git bundle sent
  in parts with `stratum_commit_part`: the bundle holds the file as a compressed delta
  against the workspace's copy, often a tenth of the diff's size.
- Creating a branch from a full commit sha no longer clones the default branch's history when the commit is within the last 5,000 commits of its first-parent history: the commit is found with a read of the repository and only the ref is pushed. A commit further back, or reachable only through a merge, is still checked against the full history (SI-211).
- **Releases now come weekly, on Monday.** Between them a release is cut only for a
  security fix. The hosted service still updates on every merge.
- **A re-run at the same commit reuses the AI review.** Re-evaluating a change whose workspace hasn't moved since its last finished AI review, against the same base and under the same policy and model, records that review again instead of paying for a new one. Its reason says so. Add `?rereview=true` (or `rereview: true` on `stratum_evaluate_change`) to review again anyway. A review that was cut short is never reused.
- **Background AI reviews are follow-ups too.** On an instance that runs AI reviews in the
  background (`ASYNC_REVIEW`), a review after a follow-up push now reads only the commits since
  the last review and re-checks its findings, as an inline review already did, including after a
  catch-up merge of the default branch. Before, every background review read the whole change.
- **Named review checks no longer force a full review.** A follow-up answers each check for the
  whole change: one whose new optional `paths` globs the new commits don't touch keeps its last
  answer, and any other is asked again from the new commits, told its last answer. A failed check
  no longer stops the next push from being reviewed as a follow-up.
- **The workshop dispatch's workflow and branch are settings.** `WORKSHOP_DISPATCH_WORKFLOW` and `WORKSHOP_DISPATCH_REF` name the workflow file and branch it starts (`workshop.yml` on `main` by default); a value that isn't a plain file or branch name stops it without a request. It still does nothing unless `WORKSHOP_DISPATCH_PROJECT` names a project on your instance, so a self-hosted deploy that copies Stratum's `wrangler.toml` makes no GitHub request (SI-234).
- **Finished workspaces are deleted a week after their change merges.** The nightly sweep deletes a workspace 7 days after its change merged, when no other change from it is open and nothing was pushed to it after the change's last evaluated commit, through the same delete path as before. A project admin can turn this off under **Workspaces** on the project's settings page, or with `POST /api/projects/{namespace}/{slug}/workspace-cleanup`. Every workspace is still deleted after 30 days with no open change; a rejected change's workspace waits for those 30 days.
- **Invite addresses aren't kept once they're no longer needed.** The daily housekeeping now deletes org invites 30 days after they were used, withdrawn, declined or expired, and instance sign-up invites never used within 90 days. A used sign-up invite keeps its row (it records that the account came in by invite) but loses its email address once the account exists, and the admin's invites page shows "Address removed" for it. The trust page lists both.
- A workspace commit sent as a bundle or a git diff no longer checks out the workspace's files first. The bundle only adds objects and moves a ref, and the diff is staged against an index written straight from the head tree, so a large repository no longer holds every file's contents in memory a second time during these commits (SI-45).

### Security
- **The docs site is built with Astro 7, Starlight 0.43 and sharp 0.35.** This clears
  the build-time advisories in Astro 5, its bundled sharp 0.34 and Zod that the
  dependency audit allowed until now. Pages, search, the sitemap and `llms.txt` are
  unchanged.

### Added
- `block` in the policy's `llm` entry: `[blocker]` or `[blocker, major]`. With it set, the AI review passes or fails a change on findings of those severities alone, not on its score, so `[blocker]` lets a change with only major findings through while still listing them. Unset, the review blocks as before (SI-131).
- Audit log retention: an operator can set `AUDIT_LOG_RETENTION_DAYS` (90 to 36,500 days) to have the daily housekeeping delete older audit entries. Unset, every entry is kept as before, and the database refuses to delete anything from the last 90 days (SI-180).
- **An off-by-default switch for Zero Data Retention on AI review calls.** Operators can set `AI_GATEWAY_ZDR=on` to have review calls to third-party models through AI Gateway (such as `openai/gpt-5.6-luna`) send `cf-aig-zdr: true`, so the model's provider keeps neither the request nor the response. Any other value leaves it off, and it is never sent for Workers AI models. Turn it on only for a model Cloudflare serves under Zero Data Retention.
- **Conditional issue edits.** `PATCH .../issues/{number}` and `stratum_update_issue`
  take the issue's `updatedAt` as you read it (`ifUpdatedAt` / `if_updated_at`) and
  write only if nobody changed the issue since; otherwise they answer `409
  ISSUE_CHANGED` with the current issue and write nothing.
- **A promoted change can open ready for review.** With `promotion: { openAs: ready_when_gates_pass }` in the policy on a project's default branch, a change whose gates passed on the revision being pushed opens its pull request ready for review, an agent's promotion included, and promoting it again keeps it ready. `draft: true` still opens a draft, and the default stays a draft. The promote answer now says `readyForReview`, and why a pull request is a draft when the setting is on.
- **This month's AI review cost on project settings.** A project's Settings page shows how many AI reviews of its changes ran this calendar month (UTC), their total cost and the median cost per review. Reviews with no dollars recorded (the project's own key, or a model with no price) are listed as not priced and left out of both figures. Only people who can write to the project see it.
- **An admin page for sign-up invites.** Signed in as the instance's `ADMIN_EMAIL` account, `/admin/invites` lists every invite with its note, who added it and whether it was used, adds one by email address or GitHub login, and withdraws an unused one after a confirm step. Everyone else gets a 404. It uses the same checks and audit entries as `/api/admin/signup-invites`.
- **Invited people get an email.** Adding an email address to the sign-up invite list, on `/admin/invites` or through `POST /api/admin/signup-invites`, emails them the sign-up link and the quick start for invited teams. Clear the box on the page, or send `"notify": false`, to skip it. Adding the same address again sends nothing, a GitHub-login invite sends nothing, and a failed send leaves the invite in place and says so.
- **Import and sync private GitHub repositories.** A private GitHub repository can now be imported when the Stratum GitHub App is installed on it and the installation is linked to the project's owner. Its pushes sync, and its issues import (with the App's Issues: read permission). Every operation uses a token limited to that one repository with read-only access, minted for the operation and never stored or logged. Without a linked installation, the import is refused with a message that names the fix. A private repository's project is always private.
- **Install the GitHub App from Stratum.** The GitHub App setup page now starts with an **Install on GitHub** step, so an invited team can install the Stratum GitHub App without asking for the link. A project imported from GitHub that no linked installation covers tells its writers to connect GitHub, and the sign-up invite email links the setup page. Operators can set the App's slug with `GITHUB_APP_SLUG`; without it, the page reads the slug from GitHub.
- **Stratum says when a project has no policy file.** Without `.stratum/policy.yaml` (or `stratum.config.json`) on the default branch, a change's only evaluators are the secret scan and the default size limits. The project page now tells its writers so and offers the starter policy to copy, and the change page, the GitHub evaluation comment and the change API (`policyAbsent: true`, which MCP answers carry) say which gates ran.
- Check a policy file before committing it: `stratum policy check <project> [file]`, the MCP tool `stratum_check_policy` and `POST /api/projects/{namespace}/{slug}/policy/check`. They run the merge gate's own rules and return each problem with its line and column, so a broken `.stratum/policy.yaml` no longer blocks every merge before anyone sees why (SI-229).
- **A `first-change` prompt on the MCP server.** Agents connected to Stratum can fetch a walk-through of their first change on a project, from a workspace to a pull request with the verdict on it, including what stays with a person. In Claude Code it's `/mcp__stratum__first-change @acme/api`. The server now advertises the `prompts` capability and answers `prompts/list` and `prompts/get`.
- **A history of launch-bar runs for the review eval.** `npm run eval:review` now prints one table row per run (date, commit, reviewer, budget, repeats, bar recall with the range across rounds, median and mean dollars per review, and each bar's verdict), and `--record` appends it to `docs/developer/launch-bar-runs.md`, so progress toward the launch bars across models, prompts and budgets is in one place.
- **Agents can read the pull request's review through Stratum.** The new MCP tool `stratum_get_pr_feedback` (and `GET /api/changes/{id}/pr-feedback`) returns a promoted change's GitHub reviews, line comments and conversation comments, read through the Stratum GitHub App with a read-only token for that one repository. Each item says whether it came after the change was last promoted, so an agent without a GitHub credential of its own can answer the review.
- **Org admins can invite their teammates.** `POST /api/orgs/{slug}/invites` (and the MCP tool `stratum_invite_org_member`) invites a teammate by email with a role. Stratum attempts an email to the address after answering (`emailed: "queued"` says it was attempted, not delivered). Someone without an account gets an invite that lets that address sign up, even while sign-up is invite-only, and joins the org; someone with an account joins when they accept (`stratum_accept_org_invite`). The answer is the same either way, so inviting never shows whether an address has an account. Invites last 14 days, admit only the address they name, and each org holds up to `ORG_INVITE_LIMIT` open invites (10 by default; a withdrawn one counts for a day, an expired one doesn't). While sign-up is invite-only, only an org whose owner signed up from an invite may send them, except an org the instance administrator owns or the instance administrator inviting as an org admin. Every send, use and withdrawal is audited, and the instance administrator sees and can withdraw them on the invites page.
- **Add or remove an org member by username.** `POST /api/orgs/{slug}/members` takes `{ "username": "sam" }` (or `@sam`) as well as `userId`, exactly one; `DELETE /api/orgs/{slug}/members/by-username/{username}` removes by name; and `stratum_add_org_member` and `stratum_remove_org_member` take `username`. An unknown username answers `404 USER_NOT_FOUND` and says nothing about email. The org's members page has an **Add member** form for admins.
- **An invites page for org admins.** `/orgs/{slug}/invites`, linked from Settings under Organizations, lets an org admin invite a teammate by email with a role, see each invite's state, and withdraw open ones, without an agent or an API call. It holds to the same limits as `POST /api/orgs/{slug}/invites`: org admins only, the per-org cap, the invite-only rule, the same answer for every address, and audit.
- **Join or decline an org invite from the dashboard.** When an org admin invites an email that already has an account, the dashboard shows the invite, naming the org and who sent it, with **Join** and **Decline**. Join adds you with the invite's role; Decline closes it and is audited as `org_invite.declined`. The invite email now links to the dashboard. `GET /api/me/org-invites` and the MCP tool `stratum_list_my_org_invites` list your own open invites.
- **Change an org member's role.** Org admins can make a member an admin or an admin a member with `PATCH /api/orgs/{slug}/members/{uid}`, the MCP tool `stratum_set_org_member_role`, or the new members page at `/orgs/{slug}/members` (linked from Settings under Organizations). Team memberships stay as they were, and each change is audited as `org.member.role_changed` with the old and new role.
- **Resend or renew an org invite.** On the org invites page, or with `POST /api/orgs/{slug}/invites/{id}/resend` and `.../renew`, an org admin can send an open invite's email again (once per invite in 24 hours) or give an expired, unused invite a fresh 14 days and send its email. Neither changes the address or role, and no new invite is made, so a retry no longer uses up a slot the way withdrawing and inviting again did. A renewed invite counts toward the org's cap. Both are audited (`org_invite.resent`, `org_invite.renewed`) without the address.

### Fixed
- **First-party CI caps decide jobs one at a time.** With `CI_EXECUTOR_MONTHLY_MINUTES`
  or `CI_EXECUTOR_MONTHLY_USD` set, two CI jobs dispatched at the same moment were
  each judged against counts the other wasn't settled in, so both could be refused
  though there was room for one. A job now waits to be admitted, counts toward
  neither cap until it is, and is admitted in one database write that counts
  again, so jobs decided together are let through as they would be one after the
  other. A job superseded after it started also keeps its remaining time counted
  until its deadline, since its container may run on if the executor's cancel
  doesn't reach it.
- **Editing a change's title or description gets a fresh AI review.** A re-run at the same commit used to reuse the last AI review even after the description was edited, so no model read the new words. The review's identity now includes the title and description it read; a re-run after an edit reviews again, and an unchanged change still reuses its review at no cost.
- **An org always keeps an admin.** Demoting the last admin, including through `POST /api/orgs/{slug}/members`, is now refused with `409 LAST_ORG_ADMIN`.
- **A long build is no longer taken over while it is still running.** Builds of a
  change's diff run one at a time in each worker, and a build whose request was
  cancelled is taken over once its heartbeat stops. A long synchronous step could
  make a live build look stopped, so a second build could start beside it and run
  the worker out of memory. A waiting build now takes over only after six of its
  own checks, five seconds apart, find the heartbeat unmoved.
- **The daily review spend check compares like with like.** Every platform-paid AI Gateway call now carries the deployment it came from, and the daily comparison of recorded review spend with AI Gateway's cost counts only this deployment's review calls, leaving staging's and the canary's out. It no longer filters to Workers AI, so the third-party reviewer model's cost is counted. A day with any calls from before the tag is skipped rather than compared.

## [0.9.0] - 2026-12-15

### Fixed
- **A bundle refused because the workspace moved now answers 409.** Committing a git bundle while another commit lands on the workspace used to come back as a 500 "Internal error"; it now answers 409 with the reason, so the caller knows to rebuild the bundle on the new head and send it again. A refused bundle also no longer removes a pack the server's copy of the workspace already held.
- The change page's Project link opens the project instead of a "not found" page, and the browser tab names the change and its project instead of the change id.
- Reject change sits after a divider, apart from the next step, and the overall result is labelled Verdict.
- Notes on an evaluator that passed, such as a diff cut short for review, are shown in muted text instead of the error color.
- Split view is offered only on screens wide enough for two columns of code. A split view chosen on a wide window shows as unified on a narrow one.
- The agent reviewer tries a review again when its hand-off to the CI executor was uncertain (a timeout or a server error). Before, the queue's retries all came while Stratum still held the review, so they were skipped, and a review the executor never received sat pending until the deadline sweep marked it errored. Stratum now queues one more attempt for just after that hold runs out, up to three times.
- The daily `webhook-secret-seal` job no longer stalls behind webhooks whose secrets are sealed under a key that is no longer configured. It now reads only the rows it can open (plaintext, or sealed under `WEBHOOK_SECRET_KEY_PREVIOUS`) and counts the rest, logs how many rows a rotation has left, and logs `Webhook secret rotation complete` once nothing is left under the previous key. The deployment guide says to wait for that line before removing the previous key or rotating again.
- The daily `webhook-secret-seal` job starts each run at a random point among the webhooks and wraps around. Before, enough rows that name `WEBHOOK_SECRET_KEY_PREVIOUS` but fail to open, sorted first, could use up every run's pages, and the readable rows behind them were never re-sealed.
- **A bundle's prerequisites must be the workspace head or in its history.** A bundle that names a prerequisite commit the clone holds but the workspace head does not build on is now refused, with the commit named and the `git bundle create <file> <head>..HEAD` command to rebuild it on the head.
- A clone or fetch that times out while building a change's diff now stops its download instead of carrying on in the background. Stratum aborts the step's requests and waits up to 5 seconds for it to stop before the next diff build in that worker starts. A build that takes longer than that to stop can still overlap the next one.

### Added
- **CI minutes on the project settings page.** Where first-party CI runs for a project, its Settings page shows this month's CI minutes: the minutes used, the monthly limit with a meter, minutes that queued or running jobs hold, and when the limit resets. It warns from 80% and says when new jobs are refused.
- `CI_EXECUTOR_MONTHLY_MINUTES` caps each project's first-party CI minutes per calendar month (UTC), counted from its steps' run times, each step in the month it started. Past it, a new job is not sent and its checks are `errored` with the minutes used, the limit and the date it resets. `CI_EXECUTOR_MINUTES_EXEMPT_PROJECTS` lists projects it does not apply to. Unset, there is no limit.
- **A monthly spend cap for first-party CI across the instance.** `CI_EXECUTOR_MONTHLY_USD` caps what first-party CI costs per calendar month (UTC), across every project. Each step is priced by its job's container size at Cloudflare's Containers list prices, with CPU counted at the size's full vCPUs. Once spend, including what queued or running jobs may still use, reaches the cap, new CI jobs are refused with their checks `errored` until the month resets, and an operational alert is raised. `CI_EXECUTOR_DEFAULT_INSTANCE` prices jobs that ask for no size. Unset, there is no cap. Deploys are not counted.
- The CI executor limits each project's share: `CI_MAX_CONCURRENT_JOBS_PER_PROJECT` (default 1) caps the CI jobs one project runs at once, `CI_MAX_QUEUED_JOBS_PER_PROJECT` (default half of `CI_MAX_QUEUED_JOBS`) caps the ones it keeps waiting, and a freed slot goes to the project running the fewest jobs. A dispatch past its project's queue limit is refused. `CI_ALLOWED_PROJECTS` lets the executor refuse projects outside its own list (`403 PROJECT_NOT_ALLOWED`), as a second gate behind Stratum's `CI_EXECUTOR_PROJECTS`. Monthly minutes and spend limits per project are not built yet.

### Changed
- The `stratum.change.evaluated` analytics event is now sent under the change author's id instead of the personless `system` id, so "first change evaluated" can be a step in a per-account funnel. `actor_type` stays `system`, and the author's telemetry opt-out applies to it like any other event of theirs.
- Browser analytics in the application now also needs `BROWSER_ANALYTICS = "on"` in `wrangler.toml`. Before, setting `POSTHOG_PUBLIC_KEY` was enough, and the hosted deploy passes that key from a repository variable, so a settings change alone could load PostHog's SDK in every user's browser. The flag ships as `"off"` and no deploy overrides it, so turning it on is a reviewed change. **Self-hosters who already run browser analytics:** set `BROWSER_ANALYTICS = "on"` in each environment's `[vars]`, or it stops at your next deploy. The docs site is unchanged and still needs only `POSTHOG_PUBLIC_KEY`.
- Creating a branch from the default branch or from another branch, and deleting a branch, no longer clone the repository. The request sends only the ref update, so it is faster and lighter on large repositories. Creating a branch from a raw commit sha still clones the default branch's history to check the commit. A branch that appears while a create is in flight is now reported as already existing instead of being moved forward.

## [0.8.0] - 2026-12-14

### Added
- **The MCP tool list has a version, so a stale list is easy to spot.** `stratum_whoami` now returns `toolList` (the `version`, count and names of the tools the server serves now), and the end of its description names the version of the list the client holds; if they differ, reconnect. The version is a fingerprint of the tools themselves, so a deploy that changes no tool doesn't change it. Refusals for an unknown tool or argument also name the server's version and tool count, and the `initialize` handshake's instructions carry it.
- **Large diffs and git bundles can be sent in parts.** `stratum_commit_part` (REST: `POST /api/workspaces/{name}/commit-parts`) takes one numbered part with its sha256; `stratum_commit` then finishes the upload with `upload`, `parts` and the whole `sha256`. A missing or extra part is refused by number, a part that arrived changed as soon as it is sent. Parts hold up to 1 MiB each, 64 parts and 25 MB per upload, belong to the caller and workspace that started them, and expire after an hour.
- **A git bundle lands fast-forward only, keeping its commits.** Made with `git bundle create <file> <workspace head>..HEAD` and sent as base64 parts with `kind: "bundle"`. Its pack is walked with per-object and total size caps and its checksum checked before git reads it, every prerequisite must already be in the workspace, and every new tree is checked: `.git` in any spelling, symlinks and submodules are refused.
- **`stratum_commit` takes a whole `git diff --binary` in one call.** Send it as `diff`, with `base` (the workspace head it was made against, or the tree an earlier commit's `landed` reported) and an optional `sha256` of the diff text. Changed, new, deleted and renamed files, mode changes and binary patches land in one commit, each checked against the blob ids on its `index` line. A stale base is refused with `409 STALE_BASE`, a hash mismatch as "the diff arrived changed in transit", and symlinks and submodules are refused. The REST endpoint `POST /api/workspaces/{name}/commit` takes the same fields.
- **Account deletion can delete the PostHog person.** With `POSTHOG_PERSONAL_API_KEY` (a personal key with the `person:write` scope) and `POSTHOG_PROJECT_ID` set, deleting an account asks PostHog to delete the account's person and its events. Unset, nothing changes. The trust page now lists every copy that outlasts a deletion and for how long: D1 backups and Time Travel, Workers Logs, AI Gateway logs, sent email previews and PostHog.
- **A push to a promoted change's workspace says the change is promoted.** The push output names the pull request, who promoted it and when, and says to evaluate and promote the change again to update the pull request, so an agent still working on a change a person promoted finds out at once (SI-100).
- **An agent reviewer that reads the whole repository (advisory, off by default).** With `review.agent.enabled: true` in a project's policy, and the project listed in the instance's `AGENT_REVIEW_PROJECTS`, each promoted revision of a change is reviewed by OpenAI's Codex CLI in a container on the CI executor. It explores callers, tests and docs to confirm each problem and posts at most five findings to the pull request as an inline review headed *Stratum Agent Review (advisory)*. It never blocks a merge. The model is a per-project setting: GPT-6.1 Terra at medium effort by default, GPT-6.2 Sol for changes to workflows, migrations, authentication or paths the project lists. Each review has a token budget the executor enforces from the model provider's own counts, and its cost counts against the same AI review budgets as Stratum Review. The container holds no credential: its only network is the operator's AI Gateway route, whose token the executor attaches outside it, and calls to any other host, path or model are refused. Operators set `REVIEW_GATEWAY_URL` and the `REVIEW_GATEWAY_TOKEN` secret on the executor and apply migration `101_agent_reviews.sql`.
- **Commits can delete and rename files.** The workspace commit API and the `stratum_commit` MCP tool take `delete` (paths to remove) and `rename` (old path to new path) beside `files`, all applied in one commit. A rename keeps the file's exact bytes and mode, so it works for binary and executable files. A path named twice, a missing source, an existing target, and anything inside `.git` are refused with nothing committed. Deleting protected configuration is gated exactly like editing it. `stratum commit` in the CLI now sends staged deletions and renames too, so agents and people can land a change that removes files without a git push.
- **A commit answers with what landed.** The workspace commit API and `stratum_commit` now return `landed`: the new commit's tree id and every path the commit changed, each marked added, modified or deleted, plus each path it was asked to write that already held those exact bytes, marked unchanged. Every file entry carries its blob id, size in bytes and mode, read back from the commit itself. A caller can compare a blob id with `git hash-object` and the tree id with `git rev-parse HEAD^{tree}` instead of fetching the workspace to check.
- **Commits can set the executable bit.** The workspace commit API and the `stratum_commit` MCP tool take `mode`, a map of a path to `100755` (executable) or `100644`, for a file the commit writes, patches or renames, or one already in the workspace. A new file is still not executable unless asked, and an existing file keeps its mode. `stratum commit` in the CLI now reads staged modes too, so a script staged with `chmod +x`, alone or together with a rename, lands executable instead of losing the bit; against a server without modes it stops and says so rather than dropping it.
- **Commits can patch a file instead of resending it.** The workspace commit API and the `stratum_commit` MCP tool take `patch`, a map of a tracked text file's path to a unified diff, applied to the file as the workspace has it. Only the changed lines travel, so an agent can update a large file such as a lockfile in one call. A patch whose context does not match, that names another file or more than one file, that targets a binary or untracked file, or whose result is over the per-file limit is refused with nothing committed. Patched paths go through the same path checks as written ones, `.git` included.
- **An alert when evaluations wait too long on the queue.** The queue consumer now records how long each evaluation run waited before it started. When the runs of the last hour waited more than 10 minutes at the 95th percentile, an operational alert opens in `OPS_ALERT_PROJECT` (and mails `OPS_ALERT_EMAIL`), and it closes itself once waits are back under 5 minutes. The daily evaluation health check logs the day's median and 95th-percentile wait.
- **Headings in issue bodies and comments can be linked to.** Each heading gets an id, and a `#section` link in the same text lands on it. The issue body and each comment get their own ids, so two comments with the same heading never share one.
- **Images stored in a repository now show in its README and Markdown files.** A PNG, JPEG, GIF, WebP or AVIF image referenced by a relative path renders in place, on the branch being browsed, and an image file's own page shows the image instead of "Binary file". Every file's raw bytes are served at `/@namespace/project/raw/<path>`, with the same access as the file page.
- **Bring a workspace up to date with `main` from the API and MCP.** `stratum_update_workspace` (and `POST /api/workspaces/{namespace}/{slug}/workspaces/{name}/update`) merges the project's current default branch into a workspace on the server, as a merge commit and never a rebase, then evaluates the workspace's open changes again. On a conflict it changes nothing and names the clashing files. An agent whose change was refused at promotion because a `.github/` change merged after it forked can now update it in place instead of rebuilding it in a new workspace, and it needs no local checkout, push or token to do so. The promotion refusal names the new tool. Each update is recorded in the audit log as `workspace.updated`.
- **`evaluateOnPush` policy setting (off by default).** With `evaluateOnPush: true` in the base branch's `.stratum/policy.yaml`, a push to an open change's workspace starts an evaluation of the new revision, charged to the change's author. A revision already evaluated, or a push while an evaluation is running, starts nothing.
- **`stratum_delete_workspace`.** Agents and people can delete a workspace and its git repository over MCP (and `DELETE /api/workspaces/{namespace}/{slug}/workspaces/{name}`) once no change from it is open. Writers of the workspace only; deleting one that is already gone answers `deleted: false` instead of an error; each delete is recorded in the audit log as `workspace.deleted` (SI-154).
- **Invite-only sign-up.** With `SIGNUP_MODE = "invite-only"`, Stratum creates a new account only for an email address or GitHub login an admin has invited, through `/api/admin/signup-invites` (no deploy needed). Every path that creates an account checks it: email and agent sign-up, the GitHub and Google username step, organization SSO and SCIM. Existing accounts, sessions and tokens are unaffected. Someone without an invite is told that sign-up is invite-only, with a link to a waitlist when `SIGNUP_WAITLIST_URL` is set. Stratum Cloud is invite-only for now (SI-172).
- **Quick start for invited teams.** A new page takes a team invited to the hosted instance from sign-in to a verdict on a real GitHub pull request in layer mode: import a public repository, link the GitHub App, add a policy, and open a change through an agent and promote it. It says plainly what doesn't work yet on the hosted instance. Getting started and the FAQ no longer say hosted sign-up is open, and the invite-only runbook says to send invitees the page (SI-175).
- **An advisory AI review.** `advisory: true` on a policy's `llm` entry keeps the review running, its findings posted and its cost counted, but its verdict never fails the change. Each verdict says whether a blocking review would have failed it, so a project can try a stricter reviewer before letting it gate merges.
- **An operator option to run advisory AI reviews after the fast gates.** With the Worker variable `ASYNC_REVIEW` set to `advisory`, a queued evaluation whose policy has an advisory `llm` entry records its verdict from the other evaluators without waiting for the review. The review row shows the review as in progress, and the review then runs as its own job on the evaluation queue. When it lands it fills in the row, the change's score and reason, and the pull request comment and inline comments. Whether the change passed never changes. A review that cannot run, or never reports back, is recorded as one that didn't finish. Unset, the default, reviews run inside the evaluation as before.
- **Blocking AI reviews can run after the fast gates too.** With the Worker variable `ASYNC_REVIEW` set to `all`, a queued evaluation runs its other gates first and leaves a blocking AI review to its own job on the evaluation queue. The change stays in evaluation, and cannot be merged, promoted or approved, until the review lands; its page says the AI review is in progress. The verdict, review rows, checks and pull request report are then the same as an inline review would have given. A review that cannot run, or never reports back, fails the change closed, as an inline review that times out does. `advisory` still defers only advisory reviews, and unset, the default, every review runs inside the evaluation as before.
- **A queue and a time budget of their own for AI review jobs.** With the optional `REVIEW_QUEUE` binding (`stratum-reviews`, commented out in `wrangler.toml` until an operator creates the queue and its dead-letter queue), review jobs run on their own queue instead of sharing the evaluation queue's two slots, so a slow review no longer holds up other changes' gates. Jobs already on the evaluation queue are still run there. The Worker variable `ASYNC_REVIEW_TIMEOUT_MS` gives a review job a longer time budget than an inline review, up to 15 minutes; inline reviews are unchanged. Unset, the default, review jobs use the evaluation queue and the inline budget as before.
- **The hosted AI review can run a third-party model.** An `llm` entry may name a model from Cloudflare's catalog such as `openai/gpt-5.6-luna`; it runs through the instance's Workers AI binding and AI Gateway (the operator's `REVIEW_AI_GATEWAY_ID`, or the account's default gateway) and is billed to the account's Cloudflare credits. The review budgets price GPT-5.6 Luna at its list rates.
- **The AI review's repository context now includes callers and tests.** With `llm.contextChars`
  set, each review call also shows the code elsewhere that uses what the change edits, adds or
  removes: its callers first, then the tests that exercise it, found by searching the repository at
  the change's commit. A bug that only shows where a changed function is called can now be seen.
  Context stays off unless a policy turns it on.
- **Switch first-party CI off for a project.** A new `CI_CHECKS_PAUSED_PROJECTS` setting lists projects whose `.stratum/ci.yaml` should create no check runs: nothing is sent to the CI executor and no `stratum/check/*` status is posted for a CI step (a `checks` evaluator still posts its own). Jobs already sent finish as usual. Re-running a CI step is refused with `CI_PAUSED`. For a project that already runs the same steps elsewhere. Stratum's own project is listed on the hosted instance, since its steps already run in GitHub Actions.
- **Limit first-party CI to chosen projects.** A new `CI_EXECUTOR_PROJECTS` setting lists the projects (by `namespace/slug` or id) that may run jobs on the instance's CI executor. Other projects get their checks `errored` with a summary saying first-party CI is not enabled for them, and nothing is sent to the executor. Unset, every project may, as before.
- **The change page says who a promoted pull request was opened as (SI-50).** Under the link to the pull request, a promoted change shows "Opened as @handle" when it went out under the promoter's GitHub account, or "Opened as the Stratum app" with the reason when it fell back, for example because the promoter's GitHub connection had expired. Promotion now records this on the change (migration 100); a change promoted earlier shows nothing.
- **See when two open changes edit the same files.** Each evaluation through the evaluation queue, and a change's first evaluation on an instance without one, now records the files the change touches. A change page lists the other open changes in the project that touch some of the same files ("Also edited by"), with the shared paths; the Changes list names them on each row; `GET /api/changes/{id}/overlaps` returns them; and `stratum_get_change` includes them as `overlaps`, so an agent can coordinate or wait before it collides with another.
- **Project settings show how big the repository is.** The General card shows the repository's size against its storage limit (1 GB, or 10 GB for a project created before 2026-09-29), with a bar under it, and says when it was measured. From 80% it says the repository is nearly full, and at the limit that storage refuses pushes. The nightly backup measures it from its full copy of the history.
- **An alert when production falls behind main.** With `DEPLOY_LAG_PROJECT` set to the Stratum project linked to the instance's GitHub repository, a 5-minute check compares the commit production was built from with the head of `main` (or `DEPLOY_LAG_BRANCH`). When production has trailed for longer than `DEPLOY_LAG_MINUTES` (default 15), counted from the oldest commit it is missing, and no push-triggered CI run on the branch is queued or running, it opens an operational alert in `OPS_ALERT_PROJECT`, repeats it about hourly, and closes it once production catches up. The hosted instance turns it on for `@stratum/stratum`.
- **A policy can turn off Stratum Review's built-in list of left-out files.** By default the AI review leaves out lockfiles, generated files and anything under `vendor/`, `node_modules/` or `dist/`. Setting `defaultIgnore: false` on the `llm` evaluator turns that list off, so the review leaves out only what its `ignore` globs name: nothing, to review everything, or the project's own list in place of the built-in one. It applies to the diff the review reads, the repository context it gathers and what it may explore. Files under `.stratum/` and `.github/` are always reviewed.
- **The AI review can read the repository itself before its verdict.** Set `explore: true` on the
  `llm` entry and the reviewer may ask to read files or line ranges, search for a word or list a
  directory at the change's commit, at most three rounds and 30,000 characters of results, before
  it answers. Off by default while the review evals measure whether it finds more problems.
- **Issue listings can come as short summaries, and say when there is another page.** `GET /api/projects/{namespace}/{slug}/issues` takes `fields=summary`, which returns each issue's number, title, status, labels, assignee, linked change, dates and a one-line excerpt instead of its whole body. Every listing now also returns `hasMore` and `nextOffset`, so a client can tell it has not seen every issue. The default reply is unchanged apart from those two fields.

### Changed
- **A hunk that does not apply now says where and why.** For `patch` entries and the new `diff`, the refusal names the file, the hunk's number and header, and the line within the diff, with what was expected and what the file has, and the likely cause: a missing context line, a trailing-whitespace or CRLF difference, a missing "No newline at end of file" marker, or context that matches nowhere. A whole empty line inside a hunk is read as an empty context line, as `git apply` reads it.
- **The push-mirror guide says what "Ready to promote" and "Ready to merge" mean**: which next step an accepted change takes in layer mode and in forge mode.
- **AI Gateway no longer stores review prompts and responses in its logs.** Every model call that goes through an AI Gateway (the operator's `REVIEW_AI_GATEWAY_ID` gateway, the account's `default` gateway for a third-party model, and the agent reviewer's calls through `REVIEW_GATEWAY_URL`) now sends `cf-aig-collect-log-payload: false`. The gateway still logs the model, token counts, cost, status and duration, so spend tracking keeps working. Logs a gateway stored before this change stay until they are deleted in the gateway's settings, and the header does not change what AI Gateway Logpush exports.
- **Sign-in link rows are deleted an hour after they expire.** Each row keeps the email, username and invite code the link was sent for, and none was ever deleted. An hourly job now removes links an hour past expiry, used or not.
- **Expired sessions and old diagnostic rows are deleted.** The daily housekeeping cron now removes sessions one to two days after they expire, delivered or failed events after 90 days, webhook delivery logs after 30 days, and import failures, import metrics and sync history after 90 days. Each run deletes at most 5,000 rows per table. Until now none of these tables was ever trimmed.
- **Logs say less about repositories.** Workers Logs and traces no longer record query strings, and Stratum's own log lines record a file view as `/blob/*` or `/raw/*` instead of the file's path, whether the path comes from the request logger or from one line's fields. Reading a file is no longer logged at the default level, though an error from a git operation can still name the file it failed on. Cloudflare's own line for each request still carries the request path.
- **Promote to GitHub is much faster.** It used to clone the change's whole history and, once GitHub's `main` had moved on since the workspace was forked, upload the repository's entire history to GitHub on every press. It now clones shallow and sends GitHub only the change's own commits and the files they add or change, asking GitHub which commits it already has. If that cannot be settled it falls back to the old full push, so promotion never depends on the shortcut.
- **An AI review the AI Gateway spend limit refused now says so, once, and is not retried.** A `402`, or a `403` or `429` whose body names a spend limit, a budget or a balance, records the review as not run with the reason *AI review limit reached*, in fixed words that never quote the refusal. Nothing is retried: not the call, not the queued review job, and the agent reviewer stops its remaining model calls with a status its agent does not retry. An advisory review still passes, so the change is not blocked. The daily evaluation health check names these as one *AI Gateway spend limit reached* finding in the *Evaluation health check is failing* issue rather than counting them as provider errors. An ordinary `429` rate limit keeps its existing handling.
- **The daily reviewer canary now goes through the operator's AI Gateway too.** With `REVIEW_AI_GATEWAY_ID` set, the evaluation health check's canary calls are routed through that gateway, tagged `stratum_source: canary`, as platform-paid review calls already were. Its logs, cost analytics and any spend limit on it now cover every platform-paid model call. Unset, nothing changes.
- **Promoting takes over an existing pull request only when Stratum opened it.** When the change's branch already has an open pull request, promotion uses it only if Stratum's GitHub credential, the person promoting, or the change's own recorded pull request opened it, from the repository's own branch against the default branch. Otherwise it answers `409 PR_BRANCH_IN_USE`, naming the pull request to close.
- **Inline re-evaluations record the files a change touches.** On instances without an evaluation queue, a re-evaluation now updates the list of files used to show which open changes edit the same files (SI-59), as queued evaluations already did.
- **The change page offers its actions only to people who can take them.** A reader of a public project no longer sees Reject change, Promote to GitHub or Run evaluations again, which the server refused for them anyway.
- **`GET /api/projects/{namespace}/{slug}/provenance` caps `limit` at 200**, like the activity feed.
- **A catch-up merge no longer starts a full AI review.** After the default branch is merged into a workspace, a follow-up review reads only the files the change itself touches and re-checks the earlier findings; a merge that brought nothing of the change's own carries the earlier findings forward without a review (SI-145).
- **Follow-up reviews keep only what is new.** A finding that repeats an earlier one, or a minor or nit finding on lines the new commits did not change, is dropped. Blocker and major findings are kept wherever they are.
- **Minor and nit findings open no thread.** They are listed under "Smaller points" in the review's text on the pull request instead of as inline comments; `review.inlineMinorFindings: true` keeps them inline.
- **The daily evaluation health check now notices advisory AI reviews that keep failing.** An advisory review never fails a change, so one that timed out or hit a provider error on every run left every change green with nothing reviewed, and the health check's counts never matched its reasons. It now reports when at least three advisory reviews in a day, and at least a quarter of them, ran out of time or errored, says how many of each, and files or updates the *Evaluation health check is failing* issue in `OPS_ALERT_PROJECT`. Reviews a usage allowance refused are named in the alert but not counted toward it.
- **`stratum commit` checks what landed.** After each commit the CLI compares the server's `landed` answer with what was staged, path by path: each file's blob id, and that each deletion and rename source is gone. A match ends the output with `verified`; a mismatch, such as a binary file that did not survive the trip as text, stops the command and lists the paths that differ.
- **An AI review that didn't finish now lists the files it didn't review.** Each AI review run stores what it came to (passed, failed, advisory would pass or would block, or didn't finish) and, when it didn't finish, the files in the parts that got no verdict. The change page shows those files under the review, folding a long list, and the pull request's evaluation comment names the first few. A review that hit its deadline or threw now reads "didn't finish" too. The page and comment read the stored outcome instead of the reason text; runs recorded before this release still read as before.
- **An evaluation a newer push replaced stops before its reviewers run.** When a change is re-evaluated while an earlier run is still building its diff, the earlier run now stops before any evaluator, the AI review included, spends anything on a verdict that would be discarded. Each run also logs how long it waited in the queue, so evaluation capacity can be judged from data.
- **An operational alert that is already open now shows new findings.** When a check that raised an issue in `OPS_ALERT_PROJECT` fails again with different findings, for example advisory reviews starting to time out while a blocking-review alert is still open, the new findings are added to the open issue as a comment. Before, they reached only the Worker's logs. Unchanged findings add nothing, and the alert email is still sent once when the issue opens and once when it closes.
- **The branch menu lists the most recently committed branches first (SI-128).** It shows the ten newest, with the branch on screen always included, and "View all branches" still lists the rest. Each branch tip's commit date is read once and kept per project, so a page view costs one cache read. A view that would need more than twenty new dates reads them in the background and keeps name order until they are in, and so does a view where a date could not be read, so the menu never claims the newest ten while one is missing.
- **The unit tests now fail on a stale docs-site page or a misnumbered migration.**
  A guide or reference page under `website/src/content/docs/` that no longer matches
  its source in `docs/` fails `npm test` with the page, its source, and the command
  that regenerates it (`cd website && npm run sync:guides`); before, only the docs
  workflow noticed, after merge. A new migration that skips a number or reuses a
  retired one fails too, with the fix: take the number one past the newest file.
- **A workspace with an open change can no longer be deleted.** `stratum workspace delete` and `DELETE /api/workspaces/{name}` are refused with `WORKSPACE_HAS_OPEN_CHANGE` while any change from the workspace is not merged, rejected or reverted, and a repository that cannot be deleted keeps its workspace instead of leaving it behind with no record (SI-154).
- **The hosted instance's AI review budgets fit its running-cost budget.** Production now caps platform-paid AI review at $30 a month and staging at $5, and pays for no review on projects outside `@stratum` (a per-project daily budget of $0) while signup is invite-only. Such a project's review is refused with a reason that says so and points to its own provider key; an advisory review still passes the change (SI-174).
- **The UI serves its own font.** JetBrains Mono now comes from the Worker at `/fonts/` instead of Google Fonts, so loading a page no longer sends the visitor's IP address and user agent to Google. The pages look the same: it is the same font, from the `@fontsource-variable/jetbrains-mono` package (SI-191).
- **Four more reads no longer clone the repository.** Promoting a change compares `.github/` with the project's, the repository overview is snapshotted after an import or sync, an import is checked for git submodules, and the tags page describes a tag it has not listed before. Each of these now reads the few git objects it needs from storage directly, instead of cloning the repository into the Worker, so they are faster and no longer risk running out of memory on a large repository. Each still falls back to a clone if storage cannot answer, and a tag storage cannot describe (an annotated tag, where storage does not hand over the tag object) is still listed by a clone, once, and then remembered.
- **Stratum reacts to a push as soon as it lands.** A push to a workspace now builds its open change's diff straight away, so the change page opens from cache on the first view instead of computing it then. A push to a project's default branch that did not come through a Stratum merge now refreshes the project's stored head and starts the push mirror right away, where it used to wait for the five-minute sweep. The sweeps and on-view computation are still there as a fallback.
- **A deploy reads only the files it publishes.** A post-merge deploy used to clone the whole repository into memory before publishing a `deploys:` entry, so a repository over about 100 MB could not deploy at all, however small the directory it publishes. It now reads the policy file, the CI file and the files under each entry's `dir`, straight from storage at the merged commit, and stops as soon as a directory crosses a deploy limit, failing that deploy with the limit it crossed. Three limits are new: at most 2,000 directories under one `dir`, at most 50 MiB across every `deploys:` entry at one merge, and at most 1 MiB for the policy or CI file a deploy reads. It still falls back to the clone if storage cannot answer.
- **Images from other sites in descriptions and comments show as links.** In a change description, a review, a diff comment, an issue or an issue comment, an image hosted elsewhere now renders as a link to it instead of loading in every reader's browser, which told that site who read the page and when. Images stored in the repository still show, and READMEs and other Markdown files in the repository are unchanged.
- **Marking a pull request ready from Stratum now shows you on GitHub.** When you have connected your GitHub account, **Mark ready for review** calls GitHub with your token first, so the ready-for-review event is normally yours, as opening the pull request already was. Without a connection, or if GitHub refuses your token, it falls back to the Stratum app and still succeeds. The response's `markedAs` names the credential of the call that succeeded. (SI-51)
- **A push over a storage limit says which.** The git remote now refuses a push whose pack carries more than 50,000 objects, and a push over its 50 MiB size limit, in the git protocol itself, so `git push` prints the limit and how to split the push instead of "RPC failed". When the storage refuses a push as too large, the reply names the limits it may have hit (64 MiB or 50,000 objects per push, 32 MiB per file), and any other storage error says to try again, rather than a bare "upstream git error". A commit through the API with a file over 10 MiB now names the file's size and says to push it over git, which takes files up to 32 MiB.
- **`stratum_list_issues` returns summaries by default and pages.** An agent gets at most 50 issues per call (`limit`, up to 100), follows `nextOffset` while `hasMore` is true, and can filter by `assignee` and a text `query` over title and body. `include_body: true` returns full issues. Listing a large backlog no longer overflows an agent's tool output. Agents connected before the deploy see the new arguments after they reconnect.
- **A workspace is locked once its change is rejected.** When a workspace has no open change and its newest settled change was rejected (by a maintainer, or by closing its pull request), pushes, commits, updates from the project, push credentials and new changes on it are refused with `WORKSPACE_LOCKED`, naming the rejected change. Its writers can still read and clone it; to continue the work, start a new workspace (SI-142).

### Fixed
- **Whole-diff and `patch` commits handle four edge cases as `git apply` does.** A hunk whose context first matches somewhere that breaks the "No newline at end of file" rules now applies at a later place where it fits, instead of being refused. A `patch` entry whose `---`/`+++` header carries a path git quoted (non-ASCII or other special characters) is read correctly instead of being refused as naming another file. A binary delta that ends inside a copy instruction is refused as truncated. A root file named `__proto__` is reported in the commit's `renamed` and `modes` like any other path.
- **The commit endpoint docs say which base errors are which.** A malformed base is `400`; a well-formed but stale one is `409 STALE_BASE`. They also say the blob-id check covers files whose content changes.
- **A raw HTML badge keeps its link.** An image from another site written as HTML inside an HTML link (`<a href="..."><img src="https://..."></a>`) now becomes the image's words inside that link, instead of a second link nested in the first, which browsers break apart.
- **Deleting a project deletes its cached code.** The KV caches of a project's change diffs, repository views, file listings, tag messages and branch dates, and its merge conflict records, now go with the project instead of lasting 7 to 30 days.
- **Trust page corrections.** Browser analytics is described as it is set (a repository variable passed at deploy, not a commented-out line), the leftover GitHub token columns are named, and the Email section says Cloudflare keeps about seven days of sent-message previews.
- **The spinner on a pressed button now visibly turns.** On primary buttons such as Promote its moving arc was the same blue as the button, so it looked frozen; it is now drawn in the button's text colour. With Reduce Motion on it fades in and out instead of stopping.
- **An AI review that didn't finish no longer shows a green "passed" with "Score 0%".** On the change page and in the pull request's evaluation comment, a review that produced no verdict (it timed out, hit a provider error or was refused by a usage allowance) now reads "didn't finish", grey when the review is advisory and red when it blocks, with no score and the reason in plain words, such as "Part 2 of 4 of the AI review didn't finish within 2 minutes", followed by the last commit a finished review read. An advisory review that finished says "advisory · would pass" or, in amber, "advisory · would block" instead of "passed". The `stratum/evaluation` status adds "AI review didn't finish" or "AI review would block (advisory)" after the score.
- **Stratum Review no longer calls a large file truncated or invalid because it read only part of it.** A file longer than one review call is split across parts. Each part that holds only some of a file is now told so, and a finding that calls such a file truncated, unterminated or invalid (an unclosed JSON array, a missing closing brace) at the line where the part stopped is dropped, because the reviewer judged the whole file from a window of it. Other findings on the same file, the same claim anywhere else in it, and the same claim on a file the review saw whole are kept.
- **A GitHub changes-requested review is kept even when two re-evaluations of a change overlap.** On instances without an evaluation queue, a review that arrived between the starts of two overlapping inline re-evaluations could be cleared by the second run's start, so the first run's pass could still land `accepted`. Each request for changes now records when it was made (a new nullable `changes_requested_at` column on changes), and each run compares that time with its own start. (SI-112)
- **Error pages respect `text/html;q=0`.** A client whose `Accept` header marks HTML as not acceptable (`text/html;q=0`) now keeps the JSON error body instead of getting the HTML error page, including for an address that matches no page when it also sends `*/*`, and a type that only starts with `text/html` no longer counts as asking for a page.
- **Org passkey and network refusals respect `text/html;q=0`.** The "second factor required" and "network not allowed" refusals now pick their HTML page by the same `Accept` rule as other error pages: a client that marks HTML as not acceptable, or sends a type that only starts with `text/html`, gets the JSON refusal. Both are still a `403` refusal either way.
- **A review part skipped before it was sent no longer uses token allowance.** When a large change is reviewed in parts and the time runs out while a part is still waiting on the AI review budget check, that part is skipped (since SI-83). It was still settled against the plan's monthly AI review token allowance at its estimated size; it is now settled at zero. A part that was sent and never answered is still charged its estimate.
- **An empty commit is refused before any git work.** The REST commit endpoint now answers 400 when `files`, `patch`, `delete`, `rename` and `mode` hold no entry between them, as the MCP tool already did, instead of cloning the workspace for nothing. The OpenAPI schema says the same.
- **`stratum commit` handles a file named `__proto__`.** The CLI kept staged paths in plain objects, so a file with that exact name was dropped from the commit and from the landed check. Path maps now have no prototype.
- **A background AI review's cost is counted once, even when finishing the review is retried.** Each cost row from a review job now names the job and the run of it that spent the money, so finishing the same review again after a failed database write adds nothing to the change's costs or the owner's monthly usage, while a second review of the job is still recorded as the new spend it is.
- **Agent reviewer (off by default): safer budgeting and posting.** Before a review starts it is now priced with its whole input budget at the uncached rate, so a review with a cold prompt cache can no longer cost more than the caps admitted. A report with more cached tokens than input tokens is refused. Findings are posted only while the pull request's head is the reviewed revision, and a review that could not be posted (the pull request does not carry the revision yet) is not run. `review.inlineComments: false` now puts the agent's findings in the review's body. The agent never resolves its own threads, since it reports at most five findings. Paths git quotes in a diff now count for escalation.
- **Agent reviewer (off by default): reviews always finish, and reports match their dispatch.** A review with no report an hour past its deadline is now marked errored instead of showing as waiting forever. Each hand-off to the CI executor carries an attempt id that the executor's report must name, so a late report from an earlier hand-off can no longer finish a review or be priced at another attempt's model. A hand-off whose connection broke after the request may have gone out is no longer sent again at once. A delivery hands a review over only while it still holds the claim, stamped when the claim was taken, and a review is no longer recorded for a change deleted moments before.
- **A change opened while its workspace is being deleted is always caught.** The nightly cleanup and the workspace delete now record the delete in the database before removing the workspace, and a new change checks that record, so it is closed with `WORKSPACE_DELETED` even when the workspace still showed up in another region for a moment. Before, a change opened at that instant could be left pointing at a deleted workspace (SI-147).
- **A large import that timed out now finishes on its own.** Stratum waits two minutes for a repository to be copied before marking the import failed, but the copy carries on. When Artifacts reports the copy is done, Stratum now finishes the import: the project opens and the status shows `completed`, with no retry. Only the project's newest import is finished this way, and only when the copied branch and source match what was asked for; an import refused for submodule content stays refused.
- **A project's file list keeps up with close-together pushes.** After a push, Stratum checks the stored snapshot against the branch's live tip after every write, not just the first, and writes again (three times at most) when an older write landed last or a write failed. The push event now reports a snapshot that couldn't be stored, and a change page can refresh its diff right after a push builds it instead of waiting a minute (SI-152).
- **A follow-up review no longer guesses at a catch-up merge it can't see.** When the history read for a follow-up AI review couldn't show whether the default branch had been merged in, the review treated it as merged and could leave out a file the change put back as the default branch has it. It now reviews the whole change in that case (SI-153).
- **A change left open by a workspace delete is closed overnight.** When a change is opened from a workspace at the moment it is deleted and Stratum can't close that change straight away, the nightly cleanup now finds and closes it, so no open change is left pointing at a workspace that is gone. The docs now say that a delete whose audit record couldn't be written answers `auditRecorded: false` (SI-155).
- **The AI review no longer calls a name undefined just because its declaration is outside the diff.** The reviewer sees only the changed lines, so it raised false blockers such as "references an undefined logger" for a module's own `logger` declared at the top of the file. It is now told that names may be declared out of view, and a finding that still makes the claim is checked against the file at the change's commit and dropped when the file declares or imports that name. The check itself sends nothing more to the model. A finding about a declaration the change really removed is kept.
- **The AI review's undefined-name check now reads more declarations, so it drops more false "undefined name" findings.** It now counts a later name in a multi-name statement (`const first = 1, logger = make();`) and a declaration on the line after a type alias that ends in `>` with no semicolon. It still never counts a name declared inside a function or block, so a real undefined name is still reported.
- **The AI review's undefined-name check reads two more forms.** A `const` whose initializer continues on a line starting with `(` or `[` (`const first = 1` then `[0], logger = make();`) now counts its later declarators, and an apostrophe in JSX text (`<p>Don't {format('x')}</p>`) no longer leaves a `.jsx` or `.tsx` file unread. Either one could keep a false "undefined name" finding the file disproves (SI-163).
- **Deleting an account takes its email out of recorded pull request authors.** Stratum records the commit authors of pull requests imported from a GitHub mirror, to credit them when a squash merges. Account deletion now removes the account's entries from those lists in projects it did not own. Commits already in a repository, and history already pushed to a mirror, keep their author name and email; the trust page now says so (SI-184).
- **Deleting a project or a workspace deletes its staged trees.** On instances that enable the fast merge path (`REPO_DO_ENABLED`), the copies of each workspace's staged tree in the `REPO_OBJECTS` bucket are now deleted with their project or workspace, including by the daily sweep of expired workspaces. Before, only a merge or the bucket's lifecycle rule removed them (SI-186). For a workspace the cleanup is best-effort; for a project a failure is retried by the deletion re-drive. A commit still in flight during the delete can leave a tree behind (SI-197).
- **A pull request imported while an account is being deleted no longer records that account's email.** Mirror imports now leave out commit authors whose account is marked for deletion, checked in the same write, so they can't put back an email the deletion just erased from recorded commit authors (SI-196).
- **A commit saved while its workspace or project is being deleted no longer leaves a staged tree behind.** After writing its staged trees, a commit now checks for a delete that started meanwhile and removes what it wrote, from the `REPO_OBJECTS` bucket and the merge hot index. Deleting a workspace also clears its tree from the hot index (SI-197).
- **An advisory AI review no longer hides what it would have decided, or closes findings it never re-read.** When an advisory review would have failed the change, the change's own reason (shown by `git push` and on the change page) now carries its "Advisory, would have failed:" reason instead of only "All evaluators passed." And an advisory review that failed closed with no findings, such as one that timed out, no longer counts as a complete review, so earlier review threads on the pull request stay open.
- **A newer CI job for a change replaces the earlier one.** Re-evaluating a change, or re-running its checks, used to leave the earlier job holding its place on the CI executor until it next reported a step, so a few busy changes could fill the executor and every new dispatch was refused as at capacity. The executor now drops a change's earlier job if it is still waiting, and stops it if it is running, as soon as the newer one arrives.
- **A project that mirrors to GitHub says "Ready to merge".** The Changes list and change page labelled an accepted change "Ready to promote" for every project linked to GitHub, including ones with a push mirror on, where changes merge in Stratum and a promotion is refused.
- **Promoted changes past the first 50 are checked against GitHub too.** The background check that catches pull requests merged or closed on GitHub asked about the same 50 oldest promoted changes on every pass. It now pages through the rest, so a project with many open pull requests no longer leaves newer ones `promoted` after they close.
- **A reverted change stays reverted.** A late check of its pull request could mark it merged again. Recording a merged pull request now also writes its closed state in the same step, and a forced merge of a reverted change is refused with `400` instead of landing its code while the change still reads `reverted`.
- **A request for changes made while a change is being re-evaluated is no longer lost.** On instances without an evaluation queue, a re-evaluation runs inline and does not hold the change in `evaluating`, so a reviewer's "request changes" (or a GitHub changes-requested review) that arrived while it ran was overwritten by a passing verdict, leaving the change `accepted` and mergeable on approvals alone. The verdict now records its results and leaves the change `needs_changes`, as the queued path already did. A request made before the re-evaluation started still clears once it passes. (SI-6)
- **Evaluator and check-status labels no longer show code for odd keys.** A stored evaluator type or check status that happens to name a built-in JavaScript member, such as `toString` or `constructor`, is now shown in words like any other unknown value, instead of the page printing a function.
- **Error pages catch every JSON error and read `Accept` by its q-values.** A browser navigation whose error comes back as `application/problem+json` or any other `application/*+json` type now gets the branded error page instead of raw JSON. Choosing between a page and JSON (as `/auth/sessions` does) now goes by the `Accept` header's q-values: `text/html;q=0` is not acceptable, the higher q wins, and the first-named type only breaks a tie.
- **GitHub events from another pull request on the same branch no longer change a promoted change.** Closing, merging, marking ready or draft, or requesting changes on a different pull request opened from a change's `stratum/<change id>` branch (an earlier one that was closed, or one opened by hand) used to act on the change. Stratum now checks the event's pull request number against the one the change opened and ignores the rest.
- **A file too large for storage to read shows as too large, not as an error.** A file over 32 MiB that Stratum's storage refuses to read now shows on the file page as too large to display, and its raw link answers 413, instead of an error or "try again". Stratum no longer clones the repository to retry such a read.
- **A review that runs out of time no longer sends the parts still waiting to start.** When a large change is reviewed in parts and the AI gate's time limit passes while a part is still waiting on the AI review budget check, that part is now skipped instead of sent. Nobody would read its answer, and it was still billed and still counted against the instance's and the project's AI review budgets.
- **Review keeps line numbers on a single line too long for one review part.** When one diff line is longer than the review window (usually minified or generated code that is not skipped), every slice of it now opens with a continuation header giving that line's real start lines and repeats its `+`/`-` marker, so findings in any slice can still point at the right line.
- **A review in parts is no longer refused near an AI review budget it fits under.** When one part finished and recorded its cost while another part was checking the budget, the second part could count the first twice, once at its estimate and once at what it cost, and be refused with a failing verdict even though both fit under the cap. Each part is now counted exactly once. The troubleshooting entry for the AI review budget now explains how the check estimates a call.
- **The "Deployed to production" pull request comment is no longer posted twice on a busy pull request.** The production deploy now reads up to 50 pages (5,000) of a pull request's comments when checking for its earlier notice, instead of only the first 100, so re-running a deploy does not post a second comment. A pull request with 5,000 or more comments and no notice in them is skipped rather than risk a duplicate.
- **The nightly cleanup no longer deletes a workspace that still has an open change.** It removes workspaces older than 30 days, and its check for open changes looked up the wrong workspace name and counted only changes in the `open` state, so it never found one. A workspace whose change was open, evaluating, accepted or promoted could be deleted along with its repository. It now keeps any workspace with a change that is not merged, rejected or reverted.

### Security
- **A 500 no longer sends the failure's own text.** Many routes put a storage, Artifacts or provider error message into the response body, which on a public project reached anonymous callers: SQL fragments, internal storage addresses, account ids. The body is now fixed words (`Internal error`, with the error `code` when there is one) and the detail is logged on the server.
- **Readers of a public project no longer see why an evaluator could not run.** When an evaluator could not be built, its provider errored or a project secret it needs is missing or cannot be decrypted, its reason named the secret, operator settings such as `DEPLOY_SECRET_KEY`, and the provider's error. People who cannot write to the project now see that it could not run, without the detail; writers still get it. Verdicts (what a review found, which rule failed, test output) read the same for everyone.
- **Readers of a public project no longer see what a change cost.** For someone who cannot write to the project, `GET /api/changes/{id}` (and the MCP tool `stratum_get_change`) returns no `costs`, and its evaluation runs leave out tokens, dollars and the paid model that reviewed it; the change page leaves out the Resource usage card. Who was emailed about a change waiting on a person to promote it, and the raw error from closing a mirror pull request, are also for writers only.
- **The project API no longer gives readers the storage remote.** `GET /api/projects/{namespace}/{slug}` includes `remote`, an internal address naming the Cloudflare account, only for callers who can write to the project. Everyone else clones from `/<namespace>/<slug>.git`.
- **An org's IP allowlist is shown to its admins only.** `GET /api/orgs/:slug` returned the allowlist to every member; it now leaves it out unless the caller is an admin or the owner.
- **A project's Activity feed no longer shows another project's events.** The feed looked events up by the project's bare name, which is unique only within a namespace, so a public `@alice/api` also listed events from any private project named `api` in another namespace: issue titles, commit summaries, deploy and mirror failure reasons. It now reads by project id. Events recorded before project ids were stored on them no longer appear in any feed.
- **Workspaces are no longer readable by everyone on a public project.** A workspace's git remote could be cloned by anyone, signed out included, along with the list of workspace names, which exposed unproposed, scratch and rejected work. Listing workspaces and fetching from a workspace remote now need write access to the project, as pushing already did.
- **Readers of a public project no longer see raw failure text or management settings.** For someone who cannot write to the project: the Activity feed leaves out push-mirror events and failure reasons; sync and import status show the state without `lastSyncError`, `autoSyncEnabled` or the import job's logs and errors (and reading import status no longer triggers stalled-import recovery); deployments leave out `reason`; the repository page no longer shows the last sync error; and the sync management page answers 404, as its API already did.
- **Every change is now checked for known-vulnerable dependencies, leaked secrets and
  code flaws.** A dependency audit and a gitleaks secret scan run on each pull request
  and weekly, CodeQL scans the TypeScript and the GitHub Actions workflows, and Stratum's
  own AI review now runs a security pass from `.stratum/review.md`.
- **Dependencies updated to versions that fix published advisories.** `sanitize-html`
  2.18.2 (the Markdown sanitizer; several XSS bypasses fixed upstream), `hono` 4.13.24,
  `isomorphic-git` 1.45.7 and `wrangler` 4.173.1, plus their transitive dependencies.
  Self-hosters should redeploy.
- **Commit paths inside `.git` are refused.** A commit runs in a clone, and a path such as `.git/config` named the clone's own metadata rather than a file in the tree. The commit API now refuses any path with a `.git` segment, in any case, for writes as well as deletes and renames.
- **Raw files can't run on Stratum's site.** Only raster images whose bytes match their extension are served inline; everything else, HTML, SVG and JavaScript included, is sent as a download, and every raw response carries `X-Content-Type-Options: nosniff` and a sandboxing Content Security Policy. A private project's raw files are never stored by the browser and can't be embedded by another site; a public project's are checked again on every view, so making a project private stops them at once.
- **Outgoing webhook signing secrets can be encrypted at rest.** With the new `WEBHOOK_SECRET_KEY` Worker secret set, new and regenerated signing secrets are stored as AES-256-GCM ciphertext bound to the webhook id, and decrypted only to sign a delivery or to re-seal. Existing rows stay in plaintext, and so do backups taken meanwhile, until the daily `webhook-secret-seal` job seals them (up to 200 a day); they keep working throughout. Rotate by moving the old key to `WEBHOOK_SECRET_KEY_PREVIOUS`. Without the key, secrets are stored in plaintext as before (SI-189).
- **A pull request opened by hand can no longer take over a change's link.** Anyone who can read a repository can open a pull request from a branch in it, including a promoted change's `stratum/<change id>` branch. Its `opened` or `synchronize` event used to replace the change's stored pull request number, after which Stratum followed that pull request's close, draft and review events. Once a change has a pull request, events from any other pull request on its branch are now ignored.

## [0.7.0] - 2026-12-06

### Fixed
- **The change page opens quickly again.** It recomputed the change's diff, two
  repository clones and a history search, on every view, which took 5 to 8 seconds.
  The diff is now saved when the change is evaluated, keyed by the workspace's
  commit, so a view that finds it saved only reads the two repositories' branch
  tips. A saved diff expires after a week and is then computed on the next view
  and saved again; one over 5 MiB is never saved, so it is computed on every view. When the project has moved on since,
  the saved diff is shown at once, marked as possibly out of date, and brought up
  to date in the background; the page says so too when it cannot read the
  project's branch to check.
- **Opening a change while it is being evaluated no longer fails with Cloudflare error 1102, and
  its evaluation is no longer killed by it.** The page built the change's diff from two in-memory
  clones while the evaluation was building the same diff; two builds at once exceeded the Worker's
  memory, which also left the evaluation `evaluating` until it was sent again into the same
  collision. A change being evaluated now shows its last saved diff, or says the diff is coming;
  diff builds in one Worker run one at a time; and the evaluation queue runs one evaluation at a
  time. A build that would wait more than 90 seconds for another fails instead of starting
  alongside it: the page then shows no diff for that view, a queued evaluation is retried, and
  `POST /api/changes/{id}/evaluate` (inline) or a check re-run answers `503 DIFF_BUILD_BUSY`
  with `Retry-After`. A build whose request was cancelled midway, and so never finishes, stops
  holding up the others within 30 seconds.
- **Button labels sit in the middle of the button.** A link styled as a button
  (the dashboard's New project button, All deployments, Manage webhooks) put
  its label at the top of the box with empty space under it, most visibly at
  the 44px phone height. Every button and button link now has one height per
  size with its label centred, and the per-form heights that had drifted from
  it are gone.
- **Text fields have their inner padding back.** Input and select text sat
  against the left border, under the select's chevron, because the CSS reset
  ran after the shared control rules and zeroed their padding.
- **The docs menu button on phones matches the app.** On docs.usestratum.dev the sidebar's menu
  button was a white disc with a shadow, which stood out against the dark header. It is now a
  plain 44px icon button, like the app's own phone menu button, in both themes.
- **A promoted change now becomes `merged` when its pull request merges on GitHub.** The webhook
  looked a change up by the project's id in a field that holds the project's name for every change
  opened through the API or MCP, so their merges, closes, draft changes and requested changes from
  GitHub were all dropped, and those changes stayed `promoted` with an open pull request. The
  lookup now uses the project's id, and Stratum also asks GitHub about promoted changes after each
  sync and when one is viewed, so changes already stuck are brought up to date by the next sync.
  A merged change takes GitHub's merge time.
- **Production can no longer be left on an older commit when two merges land close together.**
  The main-branch pipeline now runs one run at a time in push order and never cancels a deploy
  in progress, and each deploy first checks that its commit is still `main`'s head. A run that
  has been overtaken skips its deploy, says so in its summary, and leaves it to the newer run
  queued behind it. Re-running an old run no longer redeploys its older commit over a newer one.
- **The `llm` gate no longer fails a policy for naming a secret.** It was asked to look for
  leaked credentials and read a `secretRef` (the name of a project secret, as the docs say to
  write it) as a leak, which failed any policy wiring up a `webhook` or `checks` entry and, under
  `requireAll: true`, blocked the change. The reviewer is now told that a secret's name is a
  reference, not a value, and is asked about credentials written into the diff as values (a
  password, token or key, including one in a connection string). The secret scan still runs on
  every change and always blocks key material. (Stratum issue #7)
- **Evaluations no longer run out of memory cloning the repository.** A change's
  diff is now built from Artifacts' native reads (only the commits, directories
  and files that differ) instead of two clones, which pushed larger repositories
  past the Worker's 128 MB limit and left evaluations stuck. The clone path stays
  as a fallback when a native read fails, and the diff is the same either way.
- **Evaluations read the project's policy files without cloning.** The policy and
  CI files are read through Artifacts' native reads, all at one commit, instead
  of two clones per evaluation; a check rerun builds its diff natively too. The
  clone path stays as a fallback.
- **A button on a page that fails now shows why, on a page, instead of raw JSON.** Promote,
  Merge, Reject and the other change-page buttons post to API addresses, and any refusal there
  used to land on a bare `{"error": ...}` body. It now shows the error page with the reason and a
  Go back button to where you pressed it. Scripts and API clients still get JSON.
- **Unknown addresses opened from a link show the not-found page.** Link openers that send
  `Accept: */*` got `{"error":"Not found"}`; they now get the page. API, MCP and git addresses
  keep JSON.
- Artifacts repository handles and token results are released after minting a
  token, ending the "RPC result/stub was not disposed" warnings in evaluation logs.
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
- **One change diff is built at a time per Worker.** When the server falls back to cloning both
  repositories to build a change's diff, two such builds at once (a change page beside that
  change's evaluation) could exhaust the Worker's memory and fail with Error 1102. Diff builds in
  one Worker now wait for each other instead.
- **A link or form in the web app no longer ends on raw JSON or a bare error block.** The
  sign-in page shows the "Single sign-on (SSO)" button only when the server has SSO set up.
  Opening `/auth/sessions` in a browser goes to Settings › Security, which now lists your
  signed-in sessions; API clients still get JSON. Every refusal of the new-project form —
  including the ones the API used to answer in JSON, and a failure on our side — comes back as
  the form with the reason. A failed branches page, an unresolvable `?ref=`, and any other page
  navigation whose route answers with a JSON error (such as `/auth/sso` or `/auth/github` on a
  server where they are not set up) now show the branded error page with the same status.
  `/api/` paths and clients that do not send `Accept: text/html` keep their JSON responses.
- **The change page names people and agents, renders Markdown, and fits a phone.**
  Reviewers and comment authors appear as `@handle`, and agents by their name with
  an "agent" tag, instead of internal ids. The change description, review comments
  and comments render as Markdown through the same sanitized renderer as the README,
  rather than as raw text. Evaluators read "Secret scan", "Diff", "Tests" and "LLM
  review" rather than their ids. The page no longer scrolls sideways on a 390px
  phone, and a change that came from a pull request on GitHub now says it was
  imported from that pull request, not promoted to it.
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
  agents, passkeys, invite codes, branches)
  turn into stacked rows: the name first, the details under it, nothing cut off or
  hidden off-screen. Evaluator reasons read as prose under the evaluator, on every
  width.
- **The Changes and Issues filters no longer push the page sideways at 320px.**
- **The pages that looked like a different product now match the rest of Stratum.**
  The pages a magic link lands on (completing a sign-in, approving an account an
  agent asked for, and "reconnect your editor") use the sign-in page's dark,
  centered card instead of a bare white page. GitHub App setup is three numbered
  steps with a link to the docs, and lists installations so they fit a phone.
  Project settings names the mirror's state ("Retrying", "Up to date") and the
  webhook event in words, dates everything the same way, and lays the mirror and
  resync forms out field by field. The settings section links fold into a "More"
  menu on a phone instead of running off the edge, and the workspaces empty state
  shows its whole command.
- **One voice and one date format across the app.** Buttons, headings, labels, badges and the
  navigation are in sentence case ("New project", "Sign in", "Check for updates"), field labels on
  the sync page are no longer shouted in capitals, and stored values such as a sync run's status
  or an issue's state are shown in words. Dates on the dashboard, the sync page and issues now
  read "4h ago" under a week and "Dec 5, 2026" after, with the exact UTC time on hover, instead
  of the server's locale format with seconds.
- **Cancel sits beside the button it backs out of.** On the new issue and new project pages,
  Cancel moved from the page header (on a phone, above the tabs and a screen away from the form)
  into the form's own action row, next to "Open issue" or "Create project".
- The sync page says "Not synced yet" rather than "N/A" for a project with no synced commit.
- The evaluation comment's footer linked `stratum.dev`; it now links `usestratum.dev`.
- **Pushing to a workspace from a shallow clone works.** A push from a `git clone --depth N`
  checkout was refused with HTTP 400 ("malformed receive-pack command") because the shallow
  line git sends before its ref updates was read as a malformed command. It is now accepted
  and forwarded unchanged.
- **AI review no longer passes a change it only partly read.** The `llm` gate kept the first
  `maxDiffChars` of the diff, sorted by path, and judged the change on that: a 484,150-character
  change passed after the model had read 48,000 characters of it. A diff larger than the window is
  now reviewed in several calls, never truncated. Lockfiles, generated files and vendored code are
  left out and listed; the rest is read most important first (`.stratum/`, `.github/`, migrations
  and security-sensitive code, then `src/`, other code, tests, config, docs); a file larger than
  the window is split at hunk boundaries. Every part must pass, and the verdict says which files
  were reviewed and which were left out. A part that returns no verdict, or a review whose
  deadline passes before a part can start, fails the gate and names the files no part read; no
  provider call starts after the review's deadline. (Stratum issue #34)
- **File names with a line break are quoted in the change diff.** Stratum's change diff wrote
  file names as they are, so a name containing a line break split its header across lines, and the
  rest of the name could read as a header for a different file. The review would then file that
  file's content under the wrong name. Names with a control character, a double quote or a
  backslash are now quoted the way git quotes them, every diff reader in Stratum reads that form,
  and `git apply` still rebuilds the change from it.

- **The hosted AI review now gets its output budget and JSON schema.** The review budget wrapper
  on the hosted instance dropped the call's options, so Workers AI answered on its 256-token
  default without the verdict schema, the `maxOutputTokens` or the `reasoningEffort` a policy set.
  It now passes them through, and parts of one review that run at once each count the others'
  admitted estimates against the spend caps, so they cannot together go past a cap that only one
  fits under.
- **Usage now shows spend recorded against your organizations.** Work in an
  organization's namespace is recorded against the organization, so `/settings/usage`,
  `GET /api/users/me/usage` and `stratum_get_usage` showed zero to someone who works
  only in org projects. They now list each organization's totals for the period
  under `organizations`.
- **Hosted AI review gets its full instructions again.** Since the dollar caps on
  platform-paid review landed, the budget wrapper dropped the evaluator's call
  options, so Workers AI reviews ran without the verdict JSON schema, the named
  checks schema, the evaluator's output budget and the reasoning effort. They now
  reach the model. Calls made in parallel for one review also count each other
  against the caps, so they cannot together pass a cap only one of them fits
  under. (SI-38)
- **Merges and conflict resolutions no longer clone the repository to read its policy.** Both
  now read `.stratum/policy.yaml`, the CI config and `stratum.config.json` through Artifacts'
  native reads, all at one commit, as evaluations and check reruns already did, and clone only
  when the native read fails.
- **Creating a workspace, forking one for a gated push, and restoring a repository from a backup
  now release the Artifacts handles they use**, so these paths no longer leave "RPC stub was not
  disposed" warnings in the Worker's logs. A test now fails if new code fetches an Artifacts repo
  without releasing it.
- The verdict posted when a change is promoted is the one from the evaluation that stands, not
  whichever overlapping evaluation's results sort last.
- An AI review whose diff was cut at its window no longer resolves inline review threads for
  findings in the part it did not read.
- **A promotion that briefly can't be checked now says "try again", not "a person
  has to promote it".** Before an agent or API connection promotes a change,
  Stratum compares its `.github/` with the project's and with GitHub's. When one
  of those reads failed for a moment, the agent was told a person must promote
  the change, though promoting again a minute later worked. Stratum now retries
  those reads within the request, and if they still fail answers `503
  PROMOTION_CHECK_UNAVAILABLE` with a `Retry-After`. A GitHub rate limit is
  answered at once with GitHub's own wait. Real refusals are unchanged.
- **Approving a change no longer takes Promote away.** An approved change whose gates passed can
  be promoted to GitHub like an accepted one; before, approving it moved it to a state the
  promote step refused.
- **Approving a change no longer moves its row in the Changes list.** Rows on the Open tab are
  ordered within each group by when the change was opened, not by its latest activity.
- **Listing a project's changes works again, over MCP, the CLI and the API.** `stratum_list_changes`
  and `stratum change list` failed for every namespaced project with
  `Project '@ns/slug/changes' not found`: they sent the project as one encoded path segment, and the
  project route answered the request, reading the slug as `changes`. Changes are now listed and
  opened at `/api/projects/{namespace}/{slug}/changes`, like every other project route, and the
  MCP tools and the CLI use it. The older one-segment `/api/projects/{name}/changes` keeps working.
- **A change no longer counts as editing merge-protection config because its content shows a
  policy file's diff.** The check matched `diff --git a/.stratum/policy.yaml b/.stratum/policy.yaml`
  anywhere in the diff, so a test fixture or a doc containing that line flagged the change: it then
  needed a human approval, could not be force-merged, and could not be promoted by an agent. The
  check now reads only the diff's real file headers, by the position rule the secret scanner has
  used since #296, and also sees a protected file that is deleted. The `diff` evaluator reads files
  and changed lines the same way, so file content shaped like a `+++ b/…` header is no longer taken
  for a file the change adds (and matched against `forbiddenPatterns`), and lines of content that
  begin `++` or `--` are now counted toward `maxLines`.
- **An import log line with an unreadable time no longer breaks the import card.** The line shows
  without a time instead.

### Changed
- **The Changes list now leads with what each change is waiting on.** It opens on the changes
  still in flight, grouped as Waiting on you (or a maintainer), Waiting on the author, Checking
  and In review on GitHub, each with a line saying what happens next. Merged, Closed and All
  tabs show their counts, and an author menu and a text filter narrow any of them. Every row
  shows a plain status ("Ready to promote", "Needs changes", "Draft PR"), the title with the
  workspace beside it, the author (with an agent tag), how many gates passed, the pull request
  and the last activity, plus one line when something needs attention ("1 of 3 gates failed:
  LLM review", "Changes requested by `@x`", "Evaluation didn't finish"). On a phone every row
  shows all of that without scrolling sideways. A promoted change whose pull request was merged
  or closed on GitHub now sits on the Merged or Closed tab.
- **Every form control now matches the dark UI, and the primary button looks like one.** The
  app adopts a design system (`docs/design/DESIGN.md`, with its tokens in
  `docs/design/tokens.css`): native controls render dark (the branch picker was a white box on
  iOS), every input, select and secondary button has an edge you can see (3:1 or better), the
  primary button is a solid blue with dark text instead of navy that read as disabled, and every
  focusable element shows one focus ring. Badges are in sentence case.
- **Sentence case and one date format on the rest of the app.** Activity, webhooks, tags, branches,
  the repository page, import progress, diffs, single sign-on and the website header now use
  sentence case and show stored values in words. Their dates read "4h ago" under a week and
  "Dec 5, 2026" after, with the exact UTC time on hover, like the rest of the app.
- **Import logs keep their clock times.** Log lines show the UTC time of day ("13:42:05") so lines
  seconds apart stay distinct, and the error count reads "1 error" rather than "1 errors".
- **The repository page's recent commits fit a phone.** The author column folds away under 640px
  so the written date has room.
- **Branch picker is a menu.** The branch `<select>` and its separate "Switch" button are
  replaced by a menu of branches; past ten it links to the branches page.
- **Project tabs fit a phone.** Below 640px the first four tabs show and the rest sit under
  "More"; the tab you are on is always visible, and every tab is 44px tall. The phone menu
  button is now a 44px icon. Issue dates use the shared format ("4h ago", "Dec 5, 2026").
- **The change page uses the same status words and dates as the Changes list.**
  Its status badge reads "Needs changes", "Ready to promote", "Draft PR" and so on
  instead of the stored value, and follows the pull request once a promoted change
  is merged or closed on GitHub. Check runs read "Errored" rather than `errored`.
  Every date on the page is relative under a week ("3h ago") and written out after
  that ("Dec 5, 2026"), with the UTC time on hover. Evaluators read "Diff check" and "CI checks" there too, and their names come from
  one label map in `src/ui/format.ts`.
- **Activity says who did what (SI-16).** Each row names the person (`@handle`), the agent (with an
  "agent" tag) or System, then what happened with the change linked by its title and issues
  linked by number. A run of identical system events, like ten syncs in a row, folds into one row
  with a count, and every description starts on the same edge.
- **Issues use the shared status colours.** The state badge only appears in the All view, where
  it tells rows apart; a linked change shows its title instead of its id, on the list and on the
  issue page.
- **The repository page's sync card is one line.** "Forked from acme/api · Up to date · synced 4h
  ago at abcdef1 · auto-sync on" sits under the header, with any sync error beneath it. The badge says "Up to date" only after
  an upstream check found nothing new, and a failed sync keeps "Updates available" beside it.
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
- **Deployments read like the rest of Stratum (SI-26).** Dates use the shared
  format ("5h ago", then "Dec 5, 2026") with the exact UTC time on hover, in
  place of raw ISO timestamps. Statuses and targets are words ("Pending
  approval", "Cloudflare Workers") in the shared status colours. The list is
  one row per deployment that stacks on a phone instead of a seven-column
  table that ran off it, and names the change each deployment shipped. The
  detail page is titled "Deploy of worker to Cloudflare Workers", headed
  "worker deploy" with its status, leads with a failure's reason, links the
  change by its title, and names who started and approved it instead of
  "system" or an id.
- **The AI review reports findings with a file, line and severity, and fails a change on them.**
  Each finding names where the problem is, how serious it is (`blocker`, `major`, `minor`
  or `nit`) and how sure the reviewer is. A change fails the review when a `blocker` or
  `major` finding has confidence 0.7 or more, or its score is below the policy's
  `threshold`; the model's own pass/fail is no longer trusted on its own. Findings appear
  on the change page and in the pull request comment, most severe first. The reviewer now
  also reads the change's title and description, marked as the author's text, and is asked
  for up to 3,000 output tokens: Workers AI had been stopping it at 256, which cut off
  thorough answers and failed them.
- **`reasoningEffort` reaches Anthropic too.** An `llm` evaluator on your own Anthropic key now
  sends it as Anthropic's effort setting; `none` is sent as `low`, since current Claude models
  cannot turn their thinking off.
- **The AI review reads the diff with line numbers.** Each added or unchanged line is sent to
  the `llm` evaluator with its line number in the new file, so a finding names the line the
  model read instead of one it counted from the hunk header. A part of a large diff that the
  numbers would push past its window is sent without them.
- **Repository context for the AI review is now off unless a policy turns it on.** Set
  `llm.contextChars` (24,000 is a good value) to have each review call read the changed files, the
  definitions they use and your `AGENTS.md` rules. On Stratum's own review evals the context did not
  yet find more problems, and it adds about half again the tokens each review reads.
- **Re-evaluating a change reviews only its new commits.** Each finished AI review now records
  the commit it read the change up to. A follow-up push is reviewed as the diff since then, and
  the findings the last review left open are re-checked against it: a fixed finding is dropped
  (and its inline comment resolved), an unfixed one is listed again, and one that failed the last
  review keeps the change failing. The reviewer's reason says how far the change has been
  reviewed, on the change page, in the API and in the pull request summary. When a review does
  not finish after an earlier one did, it says which commits have not been reviewed. A rebase, a merge from the default
  branch or a re-run on the same commit is still reviewed in full. Follow-up reviews are
  smaller, so they cost less against the AI review budgets.
- **AI review reuses its prompt cache.** Review calls carry one Workers AI
  session-affinity id per project, so the system prompt and policy that start every
  review of a project can come from the prompt cache instead of being processed again.
  Review budgets price that cached input at the model's cached rate where Cloudflare
  publishes one (`cachedInput` in `REVIEW_MODEL_PRICES`). (SI-38)
- **The docs open in the dark theme.** A first visit to docs.usestratum.dev now starts dark, like
  the app, instead of following the system setting, so moving between the two no longer flashes
  from dark to light. The theme picker still works, and a choice of Light or Auto is kept on
  later visits.
- **The sign-up page matches the sign-in page.** Creating an account, and choosing a username after
  signing up with GitHub or Google, now use the same card, fields and buttons as signing in. The
  "or" rule between the email form and the providers draws again, and the single sign-on button
  only appears on an instance that has single sign-on set up, as on the sign-in page.
- **Phones get 16px side margins.** Pages and the footer use a 16px margin at 640px wide and below,
  as the design system specifies, instead of 24px.
- **MCP errors point at a stale tool list.** An MCP client keeps the tool list it
  got when it connected, so a session that connected before a deploy misses new
  tools and arguments. "Invalid arguments" and "Unknown tool" errors now say that
  the list may be out of date and to reconnect the Stratum MCP server before
  deciding something can't be done.
- **Change page actions run in place.** Promote, Push to the pull request, Mark ready for review,
  Run evaluations again, Merge, Reject, the review verdicts and Re-run on a check no longer leave
  the change page: the button shows progress, then the status, actions and reviews update where
  they are, with the result (and the pull request link after a promote) at the top of the card.
  A refusal shows its reason beside the buttons instead of on a separate page. With JavaScript
  off, the buttons post exactly as before.
- **Promote is the next step on a GitHub-linked project.** On the change page of a project whose
  main lives on GitHub, Promote is the one primary action of an accepted change; Approve and Merge
  are secondary, and a line says that Approve records a review here and does not open or approve
  the pull request. The change's author is told their approval doesn't count toward required
  approvals. The Changes list's "Waiting on you" hint now says agents can promote too, except a
  change to GitHub workflows or merge protection config.
- **A promoted change can be re-evaluated, so follow-up commits pass the gates before they reach
  its pull request.** Push the fix to the change's workspace, evaluate it again, and promote it
  again once it is accepted: the new revision goes to the same pull request. Before, a promoted
  change refused re-evaluation, and a fix could reach GitHub only by being pushed to the pull
  request's branch directly, past the gates. A verdict on commits the pull request does not carry
  yet updates its evaluation comment but sets no commit status on the pull request's head. An
  inline evaluation still does not overwrite a promotion that lands while it runs, including a
  re-promotion of the same revision, which changes now count in a new `promotionCount` field.
  Of two overlapping evaluations of one change, the one that started later now decides: an inline
  one is refused with `409 EVALUATION_SUPERSEDED`, and not posted to the pull request, once a
  later inline one has recorded its verdict or a queued run or sweep re-dispatch has started.
  The pull request's evaluation comment and commit status end on the verdict that stands, even
  when the two report at once, for queued evaluations as for inline ones. Approvals given for a
  revision or base that an overlapping evaluation pinned are dismissed when a verdict re-pins it. A superseded evaluation no longer dispatches checks that would end
  the checks of the evaluation that replaced it. The change page offers "Push to the pull request" only for a change
  with an evaluated revision on record.
- **One separator in page titles.** Browser tab titles read "Issues · demo-app · Stratum" on
  every page, where most used an em dash and a few used a middle dot.

### Added
- **Common addresses go where you meant.** `/dashboard`, `/home` and `/projects` go to your
  dashboard, `/login` and `/signin` to sign-in, and `/signup` and `/register` to sign-up.
- **`llm` evaluators take `maxOutputTokens` and `reasoningEffort`.** A model that reasons
  before it answers spends its thinking from the output budget, so the default of 3,000
  tokens could leave it nothing for the verdict. `maxOutputTokens` raises it (500 to 32,000),
  and `reasoningEffort` (`none`, `low`, `medium`, `high`) sets how hard the model thinks on
  Workers AI and OpenAI-compatible providers. Both are reserved against the AI review
  allowance like the rest of the call.
- **`maxReviewChars` and `ignore` on the `llm` evaluator.** `maxReviewChars` is the cost ceiling:
  the total diff characters one review may read across its calls (default eight windows, at most
  twelve windows or 1,000,000). A change the ceiling stops short of is never passed: the verdict
  fails, says it is a partial review, and names the files nobody reviewed. `ignore` adds globs for
  files the review leaves out, on top of the built-in lockfile, generated and vendored list; it
  never applies to `.stratum/` or `.github/`. A change made only of such files gets no model call
  and the reason says so; it passes unless something else blocks it, such as a named check in
  `error` mode (which has nothing to be answered from) or an earlier blocking finding a follow-up
  could not see fixed.
- **The AI review reads the code around a change, not just the diff.** Each review call now also
  carries, from the change's own commit, the rule sections of the repository's `AGENTS.md` (or
  `CLAUDE.md`), each changed code or config file whole or the declarations around each change, and
  the definitions of what the change imports from elsewhere in the repository, every line numbered.
  Bugs that only show with the surrounding code (a race with a function the diff does not touch, a
  caller's assumption, a written project rule) can now be found. A call carries about as much
  context as diff, up to the new `llm.contextChars` policy setting (default 24,000 characters;
  `0` turns it off). If the files cannot be read, the review goes on with the diff alone.
- **The AI review's findings appear inline on the pull request.** When a change has a pull
  request on GitHub, Stratum posts the review's findings as one pull request review, with each
  finding as a comment on the line it is about, so it can be replied to and resolved. The review
  comments and never requests changes; `stratum/evaluation` stays the gate. A finding is posted
  once across re-evaluations, threads whose finding a complete review no longer reports are
  resolved, and a finding on a line outside the pull request's diff is listed in the review's
  text. Finding text is posted as plain text, never as a committable suggestion.
- **Teach Stratum Review your project's rules.** The `llm` evaluator now follows
  guidance from `.stratum/review.md` and from a new `review:` block in
  `.stratum/policy.yaml`, with `instructions` for every review and
  `pathInstructions` that apply only when a change touches matching files. The
  guidance is read from the base branch, capped at 8,000 characters per review,
  and fenced as repository configuration: it can steer what the reviewer looks
  for but cannot change the verdict format, the threshold or the secret scan.
  Anything cut or unusable is named in the review's findings.
- **A per-review AI budget for a project.** `review.budgetUsd` in
  `.stratum/policy.yaml` caps what one AI review of a change may spend, in
  dollars. Before each call to the model, the review's spend so far plus the
  most that call could cost must fit; a call that would not fit is not made,
  and the review fails closed asking for a person, with a reason that names the
  budget. It applies on top of the instance's daily and monthly budgets, to AI
  review the instance pays for. (SI-38)
- **Dollar budgets for AI review the instance pays for.** Platform-paid `llm` gate
  calls are priced at Workers AI's list price for the model and capped at $300 a
  month across the instance and $2 a day per project (`REVIEW_BUDGET_MONTHLY_USD`,
  `REVIEW_BUDGET_PROJECT_DAILY_USD`; `off` switches one off). A review that would
  cross a budget is not run and fails its gate with a reason asking for a person,
  so it never passes silently. Review on a project's own provider key is never
  counted. Crossing 50% (`REVIEW_BUDGET_ALERT_PERCENT`) and 100% of the monthly
  budget raises an operational alert; `REVIEW_BUDGET_EXEMPT_NAMESPACES` exempts the
  operator's own namespaces from the daily cap.
- **What each AI review cost.** The change page shows the tokens and dollars each
  AI review spent, under its verdict, and the change's total for AI review under
  Resource usage. The figure is what the review budgets were charged, cached input
  at its cheaper rate, and the API returns it per evaluation run as `llmTokens` and
  `usdMicros`. A review on a project's own provider key shows tokens only.
  `npm run eval:review` now prices every model the budgets price and reports the
  median dollars per review alongside the mean. (SI-38)
- **A weekly report of what AI review costs per review.** Every Monday the
  instance posts last week's figures for platform-paid AI review as a comment on
  a standing "Weekly AI review cost" issue in `OPS_ALERT_PROJECT`, and mails
  them to `OPS_ALERT_EMAIL`: the median per review against the $0.06 target, the
  mean, the 90th percentile and the total, overall and per model. Reviews that
  needed no model call are counted separately. Each evaluation run now records
  the model its AI review called, returned by the API as `llmModel`. (SI-38)
- **Imports are checked against the repository size limits before they start.**
  Stratum asks the provider's API how big the repository is and, on GitHub, how
  big each file on the branch is, and compares that with what Cloudflare
  Artifacts holds: 1 GB per repository and 32 MiB per file. A repository over a
  limit is refused before anything is created, with what is too big and what to
  do (the API answers `422` with `code: "IMPORT_TOO_LARGE"`); one that might not
  fit shows why, and the new-project form offers **Import anyway**. Successful
  import responses carry the result as `sizeCheck`. When the provider can't be
  asked, the import goes ahead as before.
- **You're told when a change is waiting on you to promote it.** A change that
  edits GitHub workflows or the merge-protection config can only be promoted by
  a person signed in, so an agent's attempt is refused. Stratum now emails the
  person the agent or API connection acts for, with a link to the change, the
  first time that happens for a revision, and once more if it is still waiting
  a day later. The change page says who was emailed and when, and the Changes
  list marks the change as needing a person. The gate itself is unchanged.
- **Review prices are configuration.** `REVIEW_MODEL_PRICES` sets what the AI review
  budgets charge per model, as JSON in dollars per million tokens, over a built-in
  table of Workers AI list prices; `*` prices any model not listed. A price change or
  a new model no longer needs a release.
- **AI review through your AI Gateway.** With `REVIEW_AI_GATEWAY_ID`, platform-paid
  review calls go through that gateway, tagged with the project, so Cloudflare logs
  and prices them and a gateway spend policy can cap them.
- **Daily reconciliation of review spend.** With the gateway, `CLOUDFLARE_ACCOUNT_ID`
  and a `REVIEW_RECONCILE_API_TOKEN` (Account Analytics Read), a 06:00 UTC job compares
  yesterday's recorded review spend with the gateway's cost and raises an operational
  alert past `REVIEW_RECONCILE_DRIFT_PERCENT` (default 10%).
- **Named review checks.** A `review.checks` list in `.stratum/policy.yaml` asks
  Stratum Review up to five pass/fail questions on every change, each with a
  reason, answered in the same model call as the review. A failing check in
  `error` mode fails the AI review; one in `warning` mode is reported only. On a
  pull request each check gets a row in Stratum's evaluation comment and a
  `stratum/review/<name>` commit status. A check the reviewer did not answer is
  reported as failed.
- **Turn the AI review's inline pull request comments off per project.** Set
  `inlineComments: false` in the `review:` block of `.stratum/policy.yaml` (or
  `stratum.config.json`) and Stratum stops posting the review's findings as inline comments on
  the GitHub pull request; the verdict comment and the `stratum/evaluation` status are posted as
  before. The setting is read from the base branch and stored with each evaluation, so a pull
  request opened on promotion follows the policy its verdict was reached under. Adds migration
  `093_eval_run_inline_review.sql`.
- **Issue labels and comments over MCP.** `stratum_update_issue` takes
  `labels` (the whole set; `[]` clears it) or `add_labels` and `remove_labels`
  (change only the labels named), and `stratum_list_issues` filters by one
  `label`. Three new tools: `stratum_get_issue` reads one issue with its labels,
  `stratum_comment_issue` adds a comment (agent tokens may comment), and
  `stratum_list_issue_comments` lists the thread. The REST API already had all
  of this; MCP clients could not reach it. Changing labels still needs write
  access and a user credential, as editing an issue always has.
- **Add and remove issue labels without replacing the set.** `PATCH
  /api/projects/{namespace}/{slug}/issues/{number}` takes `addLabels` and
  `removeLabels`, applied in one atomic write, so two clients editing different
  labels on one issue no longer overwrite each other. The `stratum_update_issue`
  MCP tool's `add_labels` and `remove_labels` now use them instead of reading the
  labels and writing them back, and a padded name such as `" ui "` now removes
  the stored `ui` label, as it would when setting labels.
- **Set labels when opening an issue.** `POST /api/projects/{namespace}/{slug}/issues`
  and the `stratum_create_issue` MCP tool take `labels`, so a labelled issue no
  longer needs a second call. Labelling still needs a user credential with write
  access: a reader or an agent token that passes labels is refused and nothing is
  created, while opening an issue without labels stays open to readers and
  agents. The created issue's reply now always includes `labels`.
- **The health check says which commit is live.** `GET /api/health` and
  `GET /api/health/simple` now return `deployed`: the release, the commit the
  Worker was built from, and the Worker Version and when it was uploaded.
  `stratum_whoami` returns the same block as `server`. `wrangler deploy` stamps
  the commit from `STRATUM_BUILD_COMMIT`, or `GITHUB_SHA` in GitHub Actions; a
  deployment built without either reports `commit: null`.
- **`npm run is-live -- <commit> [staging|production]`** answers whether a commit
  is on each deployment, by asking the deployment rather than the merge's own
  CI run, whose deploy may have been skipped for a newer one.
- **MCP clients can tell their tool list is out of date.** The `initialize`
  handshake reports `serverInfo.version` with the build commit as metadata
  (`0.6.0+41ee650a2417`), `stratum_whoami`'s description names the commit its
  tool list came from, while its result reports the server's current commit.
  A difference means the client's tool list predates the last deploy.

### Security
- **`.stratum/review.md` is protected configuration.** A change that edits it
  needs a person's approval and cannot be force-merged, like a change to
  `.stratum/policy.yaml`.

### Removed
- **An unused conflict-resolution panel.** No page rendered it; the conflict API it was meant to
  sit on is unchanged.

## [0.6.0] - 2026-11-12

### Changed
- **Agents can promote an accepted change to a GitHub pull request.**
  `POST /api/changes/{id}/github-pr` and the `stratum_promote_change` MCP tool
  used to refuse agent tokens and agent-bound connections. They are now accepted
  when the agent has write access to the project (it has its owner's). A change
  can only be promoted once its gates have accepted it, and merging the pull
  request is still decided on GitHub. `promotedBy` records the agent's id when
  an agent promoted. An agent can only open a draft. When the agent's owner has
  connected their GitHub account, the pull request is opened as the owner, so
  GitHub will not let them approve their own agent's work; otherwise it is
  opened with the instance's own credential. Review verdicts, merging, rejecting and re-evaluating
  remain user-only. A person signed in to the browser must still promote a
  change whose `.github/` differs from the project's, or from the base branch
  on GitHub (its workflows would run with the repository's secrets as soon as
  the pull request opened), or that edits the merge-protection config. This
  guards the workflow files, not the code they run: a workflow that builds or
  tests pull requests runs an agent-promoted change's code with whatever
  secrets it is given, so keep secrets out of workflows that run on
  `stratum/**` pull requests if agents promote on your project.
- **A scoped API token or an OAuth grant (an MCP client, the CLI) can only open
  a draft pull request, and cannot mark one ready** (`403 READY_NEEDS_PERSON`).
  Promoting again with one onto a pull request that is already ready, after a
  review asked for changes, first returns it to draft. Those credentials act
  for a person but are what an agent is handed, and marking a pull request
  ready is what asks for review and, on repositories whose workflows deploy
  pull requests, lets its code run with secrets. Mark ready on the change page.
- **Promoting such a change with a scoped API token or an OAuth grant is now
  refused** with `403 PROMOTION_NEEDS_PERSON`, as it is for an agent. Those
  credentials act for a user but are what an agent is handed; before, they
  could promote anything. Promote from the change page instead.
- A person's refusals from GitHub no longer count against a repository's
  circuit breaker. Only calls made with the deployment's own credential do.

### Fixed
- A project's changes list showed each change's workspace name where its title
  should be. The title was passed to the list on the legacy `/p/` route only.
- The `stratum_promote_change` MCP tool described the old defaults for the pull
  request's title and description; they default to the change's own.
- The **Connect GitHub** button under Settings → GitHub now works. The browser had been blocking its redirect to GitHub, so clicking it did nothing.
- **Re-evaluating a change without an evaluation queue can no longer undo a promotion, merge or rejection.** An inline re-evaluation now records its results, its verdict and any approval dismissal in one write, and records none of them if the change reached a final status while it ran: it answers `409 CHANGE_FINALIZED` instead of moving a promoted change back to `accepted`. A reverted change is now refused before it is evaluated, as merged, rejected and promoted ones already were. The results and the verdict can no longer disagree after a failed write either, so the merge gate, the change page and the verdict posted to GitHub always describe the same evaluation. When the verdict is reported to a linked pull request, it goes to the pull request the change has once the verdict is recorded, so one linked while the evaluation ran gets it too.
- **An imported project stopped syncing from its source after its first queued
  sync.** The sync job recorded its result on the project and left the sync
  status saying "in progress". That status is what a pushed commit and a manual
  sync both check before standing aside, so every later push was skipped and
  every manual sync was refused with "A sync is already in progress", until the
  status was edited by hand. The job now records how it ended there too, and an
  "in progress" claim older than 30 minutes is ignored, so a project stuck this
  way recovers at its next push or sync, and a job that never reports back can
  no longer block the ones after it.
- **A promoted pull request now shows Stratum's verdict.** Promoting a change posts its latest evaluation to the pull request as a comment and a `stratum/evaluation` commit status. Before, the verdict was posted only by evaluations that ran after the pull request existed, so a pull request opened from an already-evaluated change showed nothing, and `stratum/evaluation` could not be made a required check.

### Added
- A `checks` dispatch now carries the change's `title` and `description` (or `null` when the change has none), so a check that reviews the change, such as an AI code reviewer, can judge it against what its author says it does.
- A promoted change's check runs now appear on its GitHub pull request as `stratum/check/<name>` commit statuses, kept up to date as runners report, so a reviewer on GitHub sees a failing or still-running check, not just the `stratum/evaluation` verdict.
- **Promoted pull requests can be opened as the person promoting, not with the
  instance's own credential.** GitHub records whoever's credential created a
  pull request as its author, so every promoted pull request was authored by
  the Stratum app's bot (or the `GITHUB_TOKEN` account under an operator
  binding):
  review tools skipped it or wanted a seat for the bot, and the person whose
  agent wrote the code could approve it themselves. A person can now connect
  their GitHub account under Settings, and the pull requests they promote are
  opened as them. Stratum creates the pull request with the instance's own
  credential, as it did before, when their authorization has lapsed, is being renewed by
  another of their promotions at that moment, cannot be read, or is refused by
  GitHub for that repository. Nobody else's
  promotion is ever opened as them. The promote response reports
  `pullRequestAuthor`, `openedAs` and, when the app opened it, why. Off unless
  the operator sets the new `GITHUB_USER_TOKEN_SECRET`, which encrypts the
  stored authorizations; see `docs/developer/deployment.md`.

## [0.5.0] - 2026-11-11

### Added
- **A change can have a title and a description.** Give them when opening a
  change (`title` and `description` on `POST /api/projects/{name}/changes`, on
  the `stratum_create_change` MCP tool, and as `--title` / `--description` on
  `stratum change create`), or set them later with `PATCH /api/changes/{id}` or
  the new `stratum_update_change` MCP tool. The title heads the change page and
  the changes list, and both become the pull request's title and body when the
  change is promoted to GitHub. A change without a title is still headed by the
  subject of its first commit.
- **Mark a promoted change's pull request ready for review from Stratum.** A
  promoted change opens a draft pull request, and taking it out of draft meant
  going to GitHub. While the pull request is a draft, the change page's button
  is now "Mark ready for review" (`POST /api/changes/{id}/github-pr/ready`); it
  becomes "Open GitHub PR" once the pull request is ready. A change
  records whether its pull request is a draft (`githubPrDraft`), and follows
  along when that is changed on GitHub.

## [0.4.0] - 2026-11-10

### Added
- **Telemetry can be made opt-in for new accounts.** Setting
  `TELEMETRY_CONSENT_AT_SIGNUP = "true"` adds an unticked *Send anonymous usage
  analytics* box to every signup form (magic link, the username step after
  GitHub or Google, and the approval page of an agent-requested signup). An
  account is created opted out of both server-side and browser telemetry unless
  the box was ticked, and accounts created with nobody to ask — SCIM
  provisioning and SSO just-in-time — start opted out. The setting is off by
  default, so a self-hosted instance behaves exactly as before unless it turns
  this on, and existing accounts keep the setting they have. Anyone can still
  change their choice later under **Settings → Privacy**.
- **Check runs: asynchronous, per-job CI results reported back to a change (#414).**
  A new `checks` evaluator in `.stratum/policy.yaml` sends each evaluated
  revision to your CI runner and returns immediately; the runner reports each
  named check as `running`, then `passed`, `failed` or `errored`, through a
  signed callback (`POST /api/checks/:id`) — minutes later if it needs to.
  Check names are declared in the policy on the default branch, the callback is
  authenticated with a project secret named by `secretRef`, and a check that has
  not finished by its deadline (30 minutes by default, `deadlineMs` to change
  it) becomes `errored`. See the new *Check runs* guide for the runner contract.
- **`merge.requiredChecks`** lists the checks that must have passed before a
  change can merge. It reads the newest run of each check for the evaluated
  revision and fails closed: a check that is missing, queued, running, failed or
  errored blocks the merge, on both the single and the batch merge path. New
  commits start the checks again.
- Check runs appear on the change page with a **Re-run** button, in the API
  (`GET /api/changes/:id/checks`, `POST /api/changes/:id/checks/:checkId/rerun`),
  and over MCP as `stratum_list_checks` and `stratum_rerun_check`.
- **First-party CI: Stratum runs your project's own checks (#415).** Commit a
  `.stratum/ci.yaml` listing named steps — `npm run lint`, `npm test`, whatever
  the project gates on — and Stratum's CI executor runs them for every
  evaluated revision, each step reported as its own check run. A job runs in a
  fresh container that is destroyed afterwards, with no internet beyond an
  allowlist of package registries and **no credential of any kind**. It rebuilds
  the change from its base commit and diff and refuses to run a single step
  unless the result is exactly the tree that was evaluated. See the new
  *First-party CI* guide.
- **Every step in `.stratum/ci.yaml` is a required check**, without being listed
  under `merge.requiredChecks`; mark a step `optional: true` to make it advisory.
  The file is read from the default branch, never from the change, and joins the
  protected configuration files: a change cannot edit the steps it is gated by,
  and a change that touches the file needs an independent approval. If the file
  on the default branch changes after a change's checks ran, the merge is
  blocked until the change is re-evaluated.
- Each step has a **log**, linked from the check and available at
  `GET /api/changes/:id/checks/:checkId/log` to anyone who can read the project.
- The check dispatch sent to a project's own runner gains **`headTreeSha`**, the
  git tree id of the evaluated revision, so a runner that rebuilds a change from
  `baseSha` and `diff` can verify it built the right thing before running
  anything. Existing runners can ignore it.
- Self-hosters: first-party CI needs the new **executor Worker** in
  `ci-executor/`, deployed separately from Stratum, plus a shared
  `CI_EXECUTOR_SECRET` and a `CI_EXECUTOR` service binding (or
  `CI_EXECUTOR_URL`). The *First-party CI* guide lists every step. An instance
  without the executor behaves exactly as before unless a project adds a
  `.stratum/ci.yaml`, in which case its checks are `errored` with a summary
  saying what is missing. The release adds migration
  `077_checks_ci_config_digest.sql` (one nullable column and one index).
- **Deploy pipelines: build, migrate, and deploy to staged environments (#416).**
  A project can now declare a `deploy:` section in `.stratum/ci.yaml`: an
  ordered list of environments, each with its own steps — install, apply
  database migrations, deploy, smoke test. When a change merges, Stratum's CI
  executor checks out the merged commit and runs the first environment's steps;
  each later environment is deployed only after the one before it succeeded,
  and an environment marked `requiresApproval: true` waits for a person first.
  A step that fails stops the pipeline: nothing after it runs and nothing is
  promoted. Deployments of one environment never run at the same time, and a
  later merge is never overtaken by an earlier one. See the *Deployments* guide.
- **Deploy credentials for a pipeline are never stored in Stratum.** They live
  in the CI executor's own secret store, are scoped to one project, one
  environment and one hostname, and are attached to a deploy job's requests
  outside the job's container — the job, and Stratum's database, never hold
  them. A CI job, which runs unreviewed code, cannot obtain them.
- **Rollback.** Every successful deployment records the **version** it put
  live (for a Cloudflare Worker, its version id), and its page has a *Roll back
  to this deploy* action, also at `POST /api/deployments/:id/rollback`. It is
  restricted to the people who may approve a deployment, asks for confirmation
  on a page that works without JavaScript, is recorded in the audit log, and
  waits its turn like any other deployment. **A rollback redeploys an earlier
  version; it does not undo a database migration** — migrations are
  forward-only. Rollback works for the existing static `deploys:` targets too,
  where it publishes the earlier commit again.
- Retrying a pipeline deployment does not bypass its approval gate: an agent's
  retry for an environment that requires approval waits for a user.
- A pipeline deployment's full step log is available to project writers from
  its page and at `GET /api/deployments/:id/log`.
- Deployments gain two fields in the API: `version` and `rollbackOf`, and a new
  `target` value, `pipeline`.
- Self-hosters: pipelines need the **CI executor** (`ci-executor/`) redeployed
  from this release, with a `DEPLOY_TARGETS` variable naming each project and
  environment it may deploy and a Wrangler secret per credential
  (`DEPLOY_CRED_…`). The *Deployments* guide lists every step. Stratum itself
  needs migration `081_deployment_pipelines.sql` (two nullable columns and one
  index), `APP_URL`, and the deploy queue it already uses. An instance that
  does none of this behaves as before; the existing static `deploys:` targets
  are unchanged.
- **Push mirror to GitHub.** A project can keep a read-only copy of its default
  branch and tags on a GitHub repository. Stratum pushes after every merge, and
  only ever fast-forwards: it never force-pushes and never deletes a ref. If the
  GitHub repository has history the project does not, the mirror is marked
  `diverged`, a `mirror.diverged` event and audit entry are written, and nothing
  is pushed until a project admin resumes it. Failed pushes retry with backoff
  and then leave a visible `failed` state; a merge is never blocked or failed by
  its mirror. Configure it under **Settings → GitHub mirror** or with
  `PUT /api/projects/{namespace}/{slug}/mirror` (project admins only). Status is
  on the settings page, at `GET …/mirror`, and in the `mirror` field of
  `GET …/sync/status`. Needs the GitHub App installed on the mirror repository
  with **Contents: read and write** (and **Workflows: read and write** if the
  project has workflow files). See the "Mirroring a project to GitHub" guide.
- `mirror.diverged` and `mirror.failed` events, subscribable by project webhooks.
- **Break-glass resync from GitHub.** A project admin can fast-forward a
  project's default branch to the same branch on its push mirror (or, for a
  project with no mirror, its linked GitHub repository), for the day a fix had to
  land on GitHub because Stratum could not merge. It only ever fast-forwards: a
  diverged branch is refused with `409 RESYNC_DIVERGED`, which names both
  commits, and nothing is forced, rewritten or merged. **The commits it brings in
  are not evaluated**. The `branch.resynced` audit entry and the new
  `branch.resynced` event say so and list them; a `branch.resync_requested`
  entry, written before anything runs, records who asked and from where, and
  a `branch.resync_uncertain` entry records a resync that stopped without
  knowing whether its push landed. Audit entries are best-effort: a failed
  write is logged and does not stop the resync. It is
  available as `POST /api/projects/{namespace}/{slug}/resync` and as a card in
  project settings with a typed confirmation. OAuth grants and agents cannot run
  it, there is no MCP tool for it, and the organization's second-factor policy
  and IP allowlist apply. A mirror left `diverged` or `failed` by the incident is
  resumed and returns to `ok` without a force push. See
  `docs/user-guide/push-mirror.md`.
- `branch.resynced` event, subscribable by project webhooks.
- A break-glass runbook for an instance that hosts its own code,
  `docs/runbooks/break-glass-self-hosting.md`. It has not been rehearsed yet.
- **Pull requests on a GitHub mirror can be brought into Stratum as changes.**
  When an admin turns it on for a project's push mirror, a pull request opened
  against the mirror's default branch is recorded as a change in the new status
  `external`. Nothing runs on it: no evaluation, no CI job, and it cannot be
  merged, even by force. A maintainer imports it with one action (a button on
  the change page that works without JavaScript, or
  `POST /api/changes/{id}/import`), which brings the contributor's own commits
  into a workspace and starts the usual evaluation. New commits on the pull
  request send the change back to `external` and dismiss its approvals. After
  the change merges and the mirror has pushed, Stratum comments on the pull
  request with a link to the change, and closes it if GitHub has not marked it
  merged by itself (a squash). See the new guide, "Pull requests on the
  mirror".
- **A contributor-agreement setting for mirrors.** With
  `requireContributorAgreement`, a maintainer must confirm at import that the
  pull request's author has agreed to the project's contributor agreement. The
  confirmation is written to the audit log.
- `GET /api/changes/{id}` returns `externalPullRequest` for such a change, and
  `GET /api/projects/{name}/changes` accepts `?status=external`.
- A squash merge of a change that came from a pull request names the pull
  request's commit authors in `Co-authored-by` trailers.
- **Admins can see what the second-factor policy will refuse before turning it on.** `GET /api/orgs/{slug}/security` now returns `secondFactorImpact` to admins and the owner: how many members, API tokens, agents, OAuth grants and legacy keys do not meet the policy.
- **`DO_JURISDICTION`: restrict every Durable Object to a Cloudflare jurisdiction.**
  Set it to `eu`, `us` or `fedramp` and all four Durable Object classes run and
  store data only inside that jurisdiction. It is off unless set, and it is for a
  **new** deployment: a restricted namespace addresses different objects, so
  turning it on later leaves existing Durable Object state unreachable. A value
  that is not a supported jurisdiction answers `503` to every request instead of
  running unrestricted.
- **A documented procedure for an EU-only self-hosted deployment**, in the Trust
  page: creating D1, R2, KV, Artifacts and Queues with a jurisdiction, turning
  off `workers.dev` and preview URLs, and configuring Regional Services, with a
  commented sample for each setting in `wrangler.toml`.
- **`forkPointSha` on a change**: the commit its workspace forked from, which
  is where the evaluated diff starts. `baseSha` remains the project's tip at
  evaluation.
- **A daily check that evaluation still works.** Once a day an instance with a
  Workers AI binding runs its default `llm` model on two built-in diffs, one
  that should pass and one that should not, and counts the evaluations of the
  last 24 hours that ended with no verdict. This would have caught the retired
  default model on the day it was retired.
- **`OPS_ALERT_PROJECT`.** Set it to a project on the instance
  (`"@namespace/slug"`) and a failed health check opens an issue there, and
  closes it when the check passes again. Unset, the default, the result is only
  logged, so a self-hosted instance behaves as before unless it turns this on.
- **`OPS_ALERT_EMAIL`.** Set this secret to an address to be emailed when a
  health check first fails and when it passes again. It needs the instance's
  email sending to be configured.
- **The tags endpoint is documented** in the API reference and the OpenAPI
  spec.

### Changed
- **The hosted instance now asks before collecting telemetry for a new
  account.** It runs with `TELEMETRY_CONSENT_AT_SIGNUP = "true"`, so new signups
  there are opted out unless they tick the box. Accounts created earlier are
  unaffected.
- Self-hosters who use check runs on an instance with the evaluation queue bound
  must set `APP_URL` to the instance's public URL: it is the address a runner
  reports to. Nothing changes for an instance that does not declare a `checks`
  evaluator. The release adds migration `074_check_runs.sql` (one new table).
- **`merge.requireFreshBase` now refuses a merge it cannot verify.** A change
  with no recorded base is refused with `STALE_BASE`, and when the project's
  current head cannot be read the merge is refused with `503 BASE_UNVERIFIABLE`
  instead of proceeding unchecked. The batch merge skips such a change, and
  answers `503 BASE_UNVERIFIABLE` itself when that leaves nothing to merge.
  Retry, or re-evaluate the change.
- `merge.requiredChecks` may name a step declared in `.stratum/ci.yaml`.
- **A batch merge now deploys.** `POST /api/projects/:name/changes/merge-batch`
  used to deploy nothing. It now triggers one deploy for the whole batch, of
  the commit the batch left the default branch at, recorded against the last
  change that landed. This applies to static `deploys:` targets as well as
  pipelines; a project that batch-merges and has deploys configured will see
  deployments it did not get before.
- A `.stratum/ci.yaml` may contain a `deploy:` section. A file with a `deploy:`
  section and no `steps` is accepted and declares no CI steps.
- A project with a push mirror enabled no longer syncs from its source or
  promotes changes to GitHub pull requests; both answer `409`
  `PUSH_MIRROR_ENABLED`. Projects without a mirror are unaffected.
- **Self-hosters:** `wrangler.toml` now binds a `stratum-mirrors` queue. Create
  it before deploying (`wrangler queues create stratum-mirrors`), or remove the
  `MIRROR_QUEUE` binding — mirrors are then pushed by the five-minute sweep.
- **Using this needs two changes to the GitHub App**: the **Pull requests**
  repository permission (read and write), accepted on the installation, and
  the `pull_request` webhook event. A mirror that does not accept pull requests
  needs neither and behaves as before.
- The mirror API's responses carry two new fields, `acceptPullRequests` and
  `requireContributorAgreement`, both `false` unless set.
- A batch merge skips a change that came from a pull request, so that its
  commits are kept, and a batch with nothing eligible now returns the skipped
  changes and the reason for each.
- A first-party CI dispatch carries `job.origin` (`project` or `external`). An
  executor from before this release ignores it; a current executor refuses an
  external job under any profile but `ci`.
- **An organization's "require a second factor" policy now applies to tokens, agents and connections when they are used.** Until now the policy was checked for browser sessions, and when a credential was created. A credential created before the policy was turned on, or before its owner joined the organization, kept reaching the organization's projects. Each API token, legacy API key, agent token, OAuth grant (MCP and CLI) and workspace remote credential now records how the session that created it had signed in, and an organization with the policy refuses one that was not created with a second factor (or through that organization's own SSO) with `403 SECOND_FACTOR_REQUIRED`, over the API, MCP and `git`. **Every credential created before this release records nothing, so it stops reaching organizations that have the policy on.** Nothing else changes: personal projects and organizations without the policy are unaffected. To restore access, sign in with a passkey and create the credential again. Self-hosters: apply migration `072_credential_mint_factors.sql`.
- **Operators must give Stratum the GitHub App's OAuth credentials before anyone can link an
  installation.** Set `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET` (the GitHub App's
  own client ID and secret, not the sign-in OAuth app's), add `https://<host>/github/app/callback`
  as the app's Callback URL, and tick "Request user authorization (OAuth) during installation".
  Until both variables are set, linking is refused with `501 NOT_CONFIGURED` and the setup page
  says why; there is no fallback to the old rule. See `docs/developer/deployment.md`.
- **`POST /api/github/installations/{id}/link` starts a GitHub round trip instead of linking.**
  A browser session gets `{ "ok": true, "authorizeUrl": "…" }` (a form post is redirected to
  GitHub) and the outcome arrives as `?notice=` on `/github/app/setup`. An API token is refused
  with `403 BROWSER_REQUIRED`, since a token cannot be walked through GitHub's authorization page.
- **`GET /api/github/installations` no longer lists an installation for the person who installed
  it.** It lists installations linked to you or an org you administer, plus, for a browser
  session, the ones GitHub confirmed from the setup page's new "Find installations I can link"
  button. The response gains `linkingConfigured`.
- **The Trust page's data-residency section now says, per execution path, what
  is covered and by which setting, and what Cloudflare gives no guarantee for.**
  Queue consumers and cron handlers remain in the second group: nothing
  constrains where they run, so an EU-only deployment keeps stored data, Durable
  Objects and (with Regional Services) HTTP handling in the EU, but cannot
  promise that all processing happens there.
- **The change page now says what the change is.** Its heading is the subject
  of the change's first commit instead of the change id, with who opened it and
  which agent wrote it beneath. "Files changed" gives the totals, lists the
  commits, and says when the workspace is behind the project and which commit
  the diff starts from. A promoted change keeps its diff and says that review
  and merging happen on the GitHub pull request.
- **The change page shows the latest evaluation on its own.** A change
  evaluated more than once listed every run in one table, so a failure that a
  later run replaced sat beside the passing result. Earlier evaluations are now
  folded away under the latest one, which is labelled with when it ran and the
  revision it judged.
- **A workspace more than 64 commits behind its project can no longer be
  evaluated as it stands.** Evaluation fails with `FORK_POINT_NOT_FOUND` and
  says to bring the workspace up to date. A merge already needed the fork point
  within the project's last 50 commits.
- **A squash merge of a workspace that is behind its project is refused** with
  `409 WORKSPACE_BEHIND`. A squash replaces the project's files with the
  workspace's, which would undo the project's newer commits. It used to go
  through. Merge without squash, or bring the workspace up to date first. A
  batch merge skips such a change for the same reason.
- **The default model for the `llm` evaluator is now
  `@cf/meta/llama-4-scout-17b-16e-instruct`.** A policy that names its own
  `model` is unaffected. If you name a model that reasons before it answers,
  it may need a `timeoutMs` above the 30-second default on a large diff.

### Fixed
- **The change diff now applies cleanly with `git apply`.** A new or deleted
  file no longer carries a spurious extra line, a file with no final newline is
  marked as such, an empty file is represented, and executable bits, symlinks
  and mode-only changes are included. Anything that rebuilt a change from
  `baseSha` and `diff` — a webhook or check runner — previously got a different
  tree for these cases. Line counts shown for a new or deleted file drop by the
  one phantom line.
- The change page's diff lists a deleted file under its own name instead of
  `/dev/null`, gives a file with no line changes (an empty new file, a change of
  mode alone) its own section, and no longer shows a file's `new file mode` line
  at the bottom of the file above it.
- The change page had a second merge button at its foot, "Merge into Stratum
  repo". It was shown to everyone, including signed-out visitors who could not
  use it, and on a change with a GitHub pull request, where merging happens on
  GitHub. It is gone: "Merge change" under Actions is the one merge button.
- **A change in a workspace that was behind its project was evaluated on the
  wrong diff.** The gates compared the workspace with the project's latest
  commit, so everything the project had gained since the workspace forked
  showed up as the change undoing it. A one-file change in a workspace three
  commits behind was judged on a 174,000-character diff of 35 files, of which
  the `llm` gate read the first 48,000 characters. The diff is now taken from
  the commit the workspace forked from, so it holds only what the workspace
  changed. The `baseSha` sent to webhook evaluators and check runners names
  that commit. The diff on the change page is the same one.
- **A change on a larger repository could stay in `evaluating` for twenty
  minutes and then fail.** Evaluation cloned the project and the workspace in
  memory with every file checked out, which ran the evaluation worker out of
  memory on a repository of a few hundred files. The worker was stopped before
  it could record a verdict, so the change waited for the stuck-run sweep.
  Evaluation now fetches only each side's latest commit, without checking the
  files out, and reads only the files that differ. On an 830-file repository
  that halves both the peak memory and the time.
- **The `llm` evaluator failed every change on a policy that did not name a
  model.** Its default, `@cf/meta/llama-3.1-8b-instruct`, was retired by
  Workers AI on 2026-05-30, so the review failed closed with
  `LLM error: 5028`. Workers AI models that are current also answer in a
  different format from the retired ones, which Stratum read as an empty
  verdict; both formats are now read.
- **The tags page and `GET /api/projects/:namespace/:slug/tags` took several
  seconds on every request.** Listing tags cloned the repository each time, even
  one with no tags. Tag names are now read from the repository's ref
  advertisement. A tag is read by cloning once, the first time it is listed, and
  remembered after that, so only the first request after a new tag is pushed is
  slow.

### Security
- A `pull_request` webhook for a pull request whose head is in another
  repository (a fork) is no longer matched to a layer-mode change by branch
  name. Before this, a fork's pull request whose branch was named like a
  promoted change's branch could re-point that change's pull request link, or
  close the change by being closed.
- Closed the gap that left credentials minted before an organization's second-factor policy outside that policy. The #428 release notes asked admins to review and revoke those credentials by hand; that is no longer needed.
- **Linking a GitHub App installation now checks who controls it on GitHub today, not who
  installed it.** Linking sends you through the GitHub App's authorization page and then asks
  GitHub what you manage at that moment: a current owner of the GitHub organization the app is
  installed on (or the personal account itself) can link it, whether or not they installed it,
  and someone who installed it and has since left the organization or lost the owner role no
  longer can. The GitHub user token is used for that one request, never stored or logged, and
  revoked afterwards. Existing links are untouched. (#442)

## [0.3.0] - 2026-11-09

### Breaking
- **Stratum is no longer MIT-licensed.** The server, the web UI, `docs/`, and the
  `website/` sources are now **AGPL-3.0-or-later**; the `@stratum-eng/cli` and `@stratum-eng/agent` packages are
  **Apache-2.0**, chosen over MIT for its express patent grant. Everything
  released through v0.2.0 stays MIT and always will — anyone holding that code
  keeps their MIT rights in it, forks included. The new terms apply from this
  commit forward. [`LICENSING.md`](LICENSING.md) is the authoritative account.

  The split follows the line that matters to a user: what you run *as a service*
  is copyleft, what you run *inside your own pipeline* is not. A CLI invoked from
  your CI, or the reference agent forked into your automation, should never raise
  a question about the license of the code it operates on.

  **What this changes for you if you self-host:** running an unmodified Stratum,
  nothing at all. If you modify it and other people reach your instance over a
  network, AGPL §13 asks you to offer them that version's source — point the new
  `STRATUM_SOURCE_URL` constant in `src/version.ts` at the repository holding
  your changes and the page footer carries the offer. Nothing in the license
  reaches the repositories Stratum hosts, the changes it evaluates, your policy
  file, or anything that speaks to the REST API, the CLI, or `/mcp`. Commercial
  use, including running Stratum as a paid service, remains permitted.

  One carve-out: the agent skill files published under
  `website/public/.well-known/agent-skills/` stay **MIT**. They exist to be
  fetched and pasted into other people's agents, they contain no
  implementation, and copyleft on a discovery artifact would discourage exactly
  the copying they are published for.

  Contributions now carry a [CLA](CLA.md), confirmed by a checkbox in the pull
  request template. Contributors keep their copyright; the agreement adds the
  right to license contributions under other terms, without which no commercial
  license for Stratum could exist. Contributions merged before this change were
  made under MIT and stay that way.
- **The sandbox evaluator no longer runs npm lifecycle scripts.** Dependency installs now pass
  `--ignore-scripts`, because the evaluated tree is untrusted and a `preinstall`/`postinstall`
  would otherwise execute before any human review. Projects whose build genuinely needs them
  (native modules, a `prepare` step) opt back in with `allowInstallScripts: true` on the
  `sandbox` evaluator in `.stratum/policy.yaml`. Note the usual symptom is *not* a failing
  install: a native module installs unbuilt and then fails when the test command loads it.
- **The default sandbox install timeout drops from 120s to 90s**, so the per-phase defaults sum
  to exactly the new total budget and an unconfigured project is never truncated.
- Re-evaluating an existing change (`POST /changes/:id/evaluate`) runs under the new default, so
  a change that passed before this release may fail on re-evaluation.
- **Evaluation runs off the request path.** On an instance with the new evaluation
  queue (the hosted one has it), `POST /api/projects/{name}/changes` answers `202`
  with the change in a new `evaluating` status and no verdict, and
  `POST /api/changes/{id}/evaluate` re-enqueues and answers `202` the same way.
  Poll `GET /api/changes/{id}` until the status becomes `accepted` or
  `needs_changes`. API clients that read `eval` from the creation response must
  handle its absence. Without the queue, or if enqueueing fails, evaluation runs
  inline and the responses are unchanged (`201` / `200` with the verdict). The UI
  shows `evaluating` with a Refresh link (it reloads itself only for signed-out
  viewers, so a draft comment is never lost); the MCP tools and the CLI and
  reference agent understand it too (`stratum change create --wait`).
- **A change still `evaluating` cannot be merged**, even with `force` — the merge
  answers `409 EVALUATION_PENDING`. Nor can one whose evaluation ended without a
  verdict (`409 EVALUATION_MISSING`); re-evaluate it first. Once the verdict is
  recorded, merge protection behaves exactly as before.
- **Approvals wait for the verdict.** `approve` on an `evaluating` change answers
  `409 EVALUATION_PENDING`, and an approval is recorded only if the change is
  still as the reviewer loaded it — otherwise `409 REVIEW_STALE`. A
  `request_changes` made while evaluation is pending is kept: the change lands on
  `needs_changes` even if the evaluation passes.
- **Promoting during a re-evaluation** answers `409 EVALUATION_PENDING`; the
  GitHub PR is still opened and linked, and promoting again re-pushes to it.

### Added
- **Browser analytics, opt-in and redacted.** `app.usestratum.dev` and the docs
  site sent no browser events at all, so pageviews, autocaptured interactions
  and rageclicks were invisible and the docs-to-signup funnel could not be
  measured. Setting the new `POSTHOG_PUBLIC_KEY` var enables PostHog's SDK in
  the browser; the docs site reads the same variable at build time. Core Web
  Vitals and dead-click tracking are **not** included: posthog-js implements
  both in chunks it downloads at runtime, and those downloads are blocked so
  that the only script a user receives is the pinned one served from your own
  origin. It is a **separate switch from `POSTHOG_API_KEY`** on
  purpose: enabling server-side telemetry has never meant running third-party
  JavaScript in your users' browsers or sending their IP addresses anywhere,
  and it still does not. Unset, no analytics script is served to anyone.
  The same promise the server makes is kept in the browser: URLs are rewritten
  to route patterns, page titles and referrers are dropped, clicked-element
  text and attributes are masked, unrecognised properties are dropped rather
  than forwarded, Do Not Track and Global Privacy Control are respected, and
  session replay is not shipped. No feature-flag request is made either: that
  call is not a captured event, so the redaction cannot reach it, and PostHog
  builds its body from stored properties that include the first URL of the
  session. The SDK is version-pinned and served from your
  own origin through `/_ph/*`, which keeps it under your Content-Security-Policy
  and stops content blockers biasing the numbers. `docs/user-guide/faq.md`
  documents every browser event and every guarantee, and a test fails the build
  if that list and the code disagree.

- **`ui_click` names the control that was clicked.** Masking element text and
  attributes is what keeps repository and file names out of autocaptured
  events, and it also leaves `$autocapture` able to say a button was clicked
  but never which one. Navigation and the main actions now carry a `data-ph`
  attribute — `nav-settings`, `project-tab-deployments` — whose value is a
  literal in Stratum's own source; `ui_click` reports that value in `element`
  and nothing else, and any value that is not a plain `[a-z][a-z0-9-]*` token
  is dropped in the browser, so a name built from a repository or file name
  cannot be reported even by mistake. It is the one browser event Stratum sends
  itself rather than configuring PostHog to send.
- **Every response offers its own source.** A footer carrying the running
  version, the license, and a link to the source now renders in the shared
  layout and on every standalone document — sign-in, sign-up, OAuth consent, the
  magic-link verify page, and the webhook-created page — because an offer only a
  signed-in user could see is not the one AGPL §13 asks of an operator running a
  modified instance. For callers who never receive HTML at all, every response
  also carries `Link: …; rel="license"` and `X-Source-Code` headers, so an agent
  driving Stratum over `/mcp` or the REST API is offered the source too — set
  both before and after the handler runs, because a handler returning a raw
  `Response` (as `/mcp` does on its main paths) replaces the context response
  and does not inherit buffered headers. Git smart-HTTP responses are left
  untouched. Self-hosters running modifications
  repoint `STRATUM_SOURCE_URL` in `src/version.ts`; there is nothing else to
  configure.
- **Stratum can deploy a merged change.** A new `deploys:` block in
  `.stratum/policy.yaml` names one or more deploys, each with a `target`
  (`cloudflare-pages`, `cloudflare-workers`, or `vercel`), an optional `dir` to
  publish, the `secrets` it needs, and an optional `requiresApproval` gate.
  After a change merges *and* the post-merge check declines to revert it, the
  merged tree is read at the pinned merge commit — configuration and code are
  therefore provably the same commit — and published to the provider. Every
  attempt is a row you can see: status, reason, provider URL, duration, and (for
  project writers) a redacted log tail, on a new deployments page and at
  `GET /api/projects/{namespace}/{slug}/deployments`. `deployment.requested`,
  `deployment.succeeded` and `deployment.failed` are subscribable from a project
  webhook.

  Credentials live in a new **per-project secret store**, encrypted with AES-GCM
  under a `DEPLOY_SECRET_KEY` the instance holds as a Wrangler secret, with the
  project id and secret name bound as additional authenticated data. There is no
  read path: no API, UI, or CLI surface returns a stored value, and only the
  deploy runner decrypts one. Managing secrets requires a project admin who is
  **not** an agent — an agent token is refused on every secret route even when
  its owner owns the project, because a deploy credential is the one thing an
  agent identity is never trusted with. Approving a gated deployment likewise
  refuses agent identities; as with a human review verdict, that means "not an
  agent", not "a human at a keyboard" — a user's scoped API token and MCP OAuth
  grants are accepted. A finished deployment can be retried as a new attempt,
  which carries the originating change id so a change reverted in the meantime
  is still refused.

  The honest boundaries, documented rather than buried: **there is no build
  step** — v1 publishes the tree exactly as committed, so commit your built
  output or use the `vercel` target, which builds the uploaded source remotely.
  There are no preview deploys of unmerged changes, no rollback (retrying an
  earlier successful deployment is the recovery path), and no Netlify support. A
  `vercel` deployment recorded as `succeeded` means **accepted for build**:
  Vercel builds asynchronously and Stratum deliberately does not poll it. The
  `cloudflare-pages` target is implemented against Workers Static Assets rather
  than Pages Direct Upload, whose asset endpoints are absent from Cloudflare's
  public API reference. Without the optional `CLOUDFLARE_WORKERS_SUBDOMAIN`
  secret a Cloudflare deploy succeeds with no URL. And a project that only wants
  deploys must still write an `evaluators:` block, because a policy file without
  one is malformed and blocks every merge. Limits (16 `deploys:` entries per
  policy file, 2,000 files, 25 MiB total, 10 MiB per file) are enforced before
  the first provider request, so a deploy never publishes half a tree. Full reference:
  [Deployments](docs/user-guide/deployments.md).
- **`stratum login` signs you in through the browser.** The CLI had one way to
  authenticate — `--key`, with a token you first created by hand in the settings
  UI and pasted into a terminal. It now runs the OAuth 2.1 authorization-code
  flow that native apps use (RFC 8252): it registers itself as a public client,
  proves possession of the code with PKCE, and receives the redirect on a
  loopback listener bound to an ephemeral port on `127.0.0.1`. There is no token
  to create and none to paste, and the grant appears under **Settings →
  Connected applications** alongside your editors, revocable like any other.
  This uses the authorization server Stratum already ran for MCP clients; no
  server-side change was needed. `--read-only` requests a read-only session, and
  the **granted** scope (not the requested one) is printed at login and by
  `stratum status`, so a narrowed grant is visible immediately rather than at the
  first write. Sessions renew themselves silently.
- **`stratum logout`.** Revokes the session with the host, then clears the local
  credential — and still clears it locally when the host cannot be reached.
  Revocation is reported as delivered, never as confirmed: RFC 7009 §2.2 has the
  server answer `200` whether or not anything matched.

- **Display name and username editing on Settings.** The Account section now
  has a display name (free-form, shown in the header instead of the username,
  changeable any time) and, while the account owns no projects, a username
  form. The username is the namespace every project URL, clone URL and backing
  repository is keyed under, so while any project exists it is fixed and the
  page says so instead of offering a form; the signup forms now say the same.
  Migration `045_user_display_name.sql` adds the column, and
  `046_namespace_claims.sql` adds the D1 table that records each project's
  namespace before its entry is written, so a rename and a project creation
  that cross cannot both go through; a record is trusted for 15 minutes, so
  the username form can take that long to reappear after the last project is
  deleted.
- **Browsers now report Content Security Policy violations to the server.**
  Every page's policy names `/csp-report` (via `report-to` and, for browsers
  without the Reporting API, `report-uri`), and the Worker logs each report at
  warn with the blocked URL, the directive and the user agent. Query strings
  are stripped before logging. A CSP block happens entirely in the browser, so
  until now the server could not see one: the MCP consent redirect that Chrome
  refused for every user showed up in the logs as a healthy flow. It would now
  show up as a warning within seconds of the first click.
- **MCP connections leave a readable trail in the logs.** The consent screen
  being shown, the authorization code being issued, and the tokens being
  issued share a short code id, so a code that was minted and never redeemed
  is one log query away. A five-minute sweep deletes expired authorization
  codes (nothing removed them before) and logs a warning naming the clients
  when any expired unredeemed, which is the signature of consent succeeding
  and delivery failing. The MCP endpoint logs the `initialize` handshake at
  info with the client's self-reported name and version, and any tool call
  that ran and failed at warn with the tool name and the error the model was
  shown; both were previously debug lines the default level dropped.
- **Signing up with GitHub or Google now asks you to choose a username.** The
  callbacks used to mint the account on the spot, naming it after the GitHub
  handle or the email's local part — and a username is the namespace every
  project URL, clone URL, and backing repository is keyed on, so it cannot be
  changed afterwards. A first-time identity is now parked (verified email and,
  for GitHub, the account to link; fifteen minutes, in KV, bound to an httpOnly
  cookie) and lands on `/auth/signup/complete` to pick a name, with the handle
  prefilled as a suggestion and live availability feedback. Nothing is written
  until the form comes back; signing in to an existing account is unchanged.
  The same page collects an invite code while the closed beta is on, so OAuth
  signup is no longer refused under the gate — it presents a code like the
  magic-link form does, and is admitted (codes minted, emailed) the same way.
- **Invite codes you can actually find.** Settings, under Account, shows your
  account identity — username, email, member since, and any linked GitHub
  account — plus the invite codes issued to your account, each with a share
  link and whether it has been redeemed. (This first shipped as a separate
  `/profile` page, since folded into Settings; the URL redirects.) Codes
  previously existed only in the one email sent at signup, which
  is best-effort and skipped entirely when the instance has no email binding
  configured, so a lost or never-sent email meant unreachable codes; they can now
  be read back from the referral service on demand. The listing keys off
  `REFERRAL_SERVICE_URL` alone rather than `BETA_GATE`, so codes minted while the
  gate was on stay visible to their owners after signups reopen, and an
  unreachable service reports itself as such instead of rendering as "you have no
  codes". Requires the referral service to serve
  `GET /api/referral/codes?userId=…` (contract in `wrangler.toml`). On an
  instance with no referral service — every ungated self-hosted deployment — the
  page still renders its account details, just without the invite section. Like
  `/settings`, it is session-only: an API token cannot enumerate your codes.
- **The MCP server is now remote, served by the Worker at `/mcp`.** Streamable
  HTTP, stateless — no session id, no Durable Object, so any isolate answers any
  request. Connecting a client is a URL (`claude mcp add --transport http
  stratum https://…/mcp`) instead of a clone, a build, and a hand-copied token.
  All eighteen tools are unchanged in name and behaviour; they now run against
  the real API route handlers in-process (`src/mcp/dispatch.ts`) rather than
  over the network, so every authorization check, evaluation gate and refusal is
  the REST API's own rather than a reimplementation of it. Accepts the two
  older protocol revisions alongside `2025-06-18`, and handles JSON-RPC batches
  for the revisions that allow them.
- **Stratum is now an OAuth 2.1 authorization server**, for `/mcp`. Dynamic
  client registration (RFC 7591) at `/oauth/register`, mandatory PKCE with
  `S256` only, 60-second single-use authorization codes, one-hour access tokens,
  rotating 30-day refresh tokens capped at an absolute 180-day grant lifetime,
  RFC 7009 revocation, and RFC 8414/9728 discovery documents built from the
  request origin so a self-hosted instance advertises itself with nothing to
  configure. An editor is connected with a browser consent screen; no Stratum
  credential is ever pasted into a client config.

  Reuse of a spent credential is treated as a compromise signal on both halves
  of the flow, per OAuth 2.1 §4.3.1 and RFC 9700 §4.14: a replayed
  authorization code and a replayed (already-rotated) refresh token each revoke
  every token the grant produced. A redemption that merely *fails validation* —
  wrong client, wrong verifier, wrong redirect URI — leaves the code untouched,
  so observing one is not enough to disrupt the rightful client.
- **Connected applications in settings.** Every authorized MCP client is listed
  with its self-declared name, client id, granted access and last use, and can
  be disconnected in one click — which revokes the access token and the ability
  to refresh at once.
- **`stratum_mcp_` access tokens are a first-class credential kind** in
  `authMiddleware`, resolved on every request like user and agent tokens, with
  `mcp:write` mapping to `read_write` and anything else to `read`. Two refusals
  are specific to a delegated credential and enforced before routing: an OAuth
  grant cannot reach `/api/admin/*` (even for the instance administrator, whom
  `resolveAdminAuth` would otherwise authorize on an `ADMIN_EMAIL` match), and
  cannot rotate the never-expiring legacy API key.
- **CLI and MCP server guides.** Dedicated documentation for `@stratum-eng/cli`
  (`docs/user-guide/cli.md`) and the MCP server (`docs/user-guide/mcp.md`),
  published at `/guides/cli/` and `/guides/mcp/` — configuration, the full
  command/tool surface (including `project delete` and `account delete`, which
  the package README omitted), the commit path's 2,000-file/25 MB caps and its
  inability to express deletions, and exactly which MCP tools an agent token
  can use. Also corrects the `stratum_review_change` tool description, which
  claimed agents can submit `request_changes` verdicts: the server refuses
  every review verdict from an agent token (`src/routes/reviews.ts` requires a
  user), so an agent's feedback channel is change comments.
- **Enterprise single sign-on (OIDC) per organization.** An org admin or owner
  configures one OIDC connection with `PUT /api/orgs/{slug}/sso`, proves ownership
  of its email domains with a DNS TXT record, and enables it. Members then sign in
  at `/auth/sso` with the org slug or their work email (authorization code + PKCE);
  first-time users on a verified domain are provisioned into the org. Requires the
  `SSO_ENCRYPTION_SECRET` secret; the SSO endpoints answer `501` without it. SSO
  does not yet lock out the other sign-in methods.
- **SCIM 2.0 user provisioning at `/scim/v2`.** Each SSO connection gets its own
  `stratum_scim_*` bearer token. Identity providers can create, adopt, update, and
  deactivate users. Deactivation is reversible: it disables every credential the
  account holds and deletes its browser sessions. Reactivation restores the
  account's tokens, agents, and OAuth grants; the user signs in again for a new
  session. SCIM Groups are not implemented.
- **Organization audit log.** Org admins and owners can read their org's audit
  trail at `GET /api/orgs/{slug}/audit` (filter by action, actor, and time
  range; cursor-paginated) and download it as NDJSON at
  `GET /api/orgs/{slug}/audit/export` for windows of up to 90 days. Events about
  the org, its SSO/SCIM configuration, and projects it owns are scoped to it;
  plain members get `403` and non-members `404`. Events recorded before this
  release are not attributed to an org and stay in the instance-wide view.
- **More events are audited:** org creation, members added and removed, member
  role changes, teams created and deleted, and team membership changes.
- **Failed authentication is audited** when the attempt identifies a real
  account or org: a revoked or expired API token or MCP OAuth token, a token or
  agent whose account is disabled or being deleted, a reused or expired magic
  link, and SSO callbacks refused after reaching an org's connection. Unknown
  credentials are not recorded, and repeats for the same credential or account
  are collapsed to one entry per minute.
- **Passkeys as a second factor.** Add a passkey (WebAuthn: Touch ID, Windows
  Hello, a password manager, or a security key) at **Settings → Security**. After
  that, signing in with a magic link, GitHub, Google, or SSO also asks for the
  passkey before the session starts. Your first passkey comes with ten one-time
  recovery codes, shown once, so a lost device does not lock you out. Passkeys can
  be renamed and removed. Managing them requires a recent sign-in. The JSON API is
  at `/api/users/me/passkeys`.
- **Organizations can require a second factor.** An org admin sets
  `PUT /api/orgs/{slug}/security` `{"requireSecondFactor": true}`. A member's
  session that has not passed a second factor then gets
  `403 SECOND_FACTOR_REQUIRED` on **that org's** projects and org endpoints, with
  a link to set up a passkey. Members' personal projects, other organizations,
  and account settings are never affected. A session that signed in through the
  org's own SSO satisfies that org's requirement (the IdP's MFA is trusted).
- **Members can leave an organization.** `DELETE /api/orgs/{slug}/members/{own
  id}` works for any member, including when the org's policy blocks them. The
  owner cannot leave.
- New audit events: `passkey.registered`, `passkey.renamed`, `passkey.removed`,
  `second_factor.succeeded`, `recovery_code.used`, `recovery_codes.regenerated`,
  and `org.second_factor_policy_changed` (in the org's audit log). A failed
  second factor is recorded as `auth.failed` (method `passkey` or
  `recovery_code`), with the same once-a-minute deduplication as other failed
  sign-ins.
- Optional `APP_URL` setting binds passkeys to one origin on instances reachable
  under more than one hostname.
- **Trust and data-residency page.** It documents Stratum's architecture, the
  subprocessors it uses, where data is stored (no jurisdiction is set today), what
  is encrypted, and how backups are retained. It states plainly that there is no
  SOC 2, ISO, DPA or SLA yet. See `docs.usestratum.dev/guides/trust/`.
- **Guide: running a webhook-evaluator executor safely.** It covers process and
  filesystem isolation for each evaluation, time and size limits that fit inside
  the evaluator timeout, keeping credentials out of reach of the code under
  evaluation, git-specific hazards, and reference setups. See
  `docs.usestratum.dev/guides/webhook-executor/`.
- **A webhook's signing secret can now be regenerated in place.** The webhooks page has a
  "Regenerate secret" button on each webhook (with a confirm), backed by
  `POST /api/projects/{namespace}/{slug}/webhooks/{id}/regenerate-secret`. The new secret
  is shown once, exactly as on creation, and the webhook keeps its id, configuration and
  delivery history — previously a lost secret meant deleting and recreating the webhook.
  The old secret stops working immediately, so update your receivers with the new one.
  Each regeneration is recorded in the audit log as `webhook.secret_rotated`.
- **API tokens can be limited to one project or one organization.** When
  creating a token (Settings → API tokens, or `POST /api/users/me/tokens` with
  `project: "@owner/repo"` or `org: "slug"`), you can bind it to a single
  project, or to the projects an organization owns. A bound token answers every
  other project — public ones included — exactly as if it did not exist, over
  the API, MCP, and git alike, and it cannot reach account-level endpoints
  (usage, token and agent creation, organization administration, bulk import,
  the admin API, the web UI), which refuse it with `403
  TOKEN_BINDING_EXCLUDES_ROUTE`. A project-bound token cannot create projects;
  an organization-bound one can only create them in its organization. Binding is
  independent of the read/write scope, and existing tokens are unchanged:
  without a binding a token stays account-wide. The settings token list now
  shows what each token can reach. Requires migration 057.
- **`changelog.d/` fragment files replace direct `## [Unreleased]` edits.** Every PR
  that needs a changelog entry now adds one new file under `changelog.d/` instead of
  editing the shared `Unreleased` section — the single most frequent source of PR
  merge conflicts in this repo. `npm run release:prepare` folds every fragment into
  `Unreleased` (inferring the version bump from their groups, same as before) before
  cutting the release, then deletes the fragments it consumed. `npm run release:check`
  validates fragment structure too, and now also rejects an `Unreleased` entry written
  above the first `### Group` heading, which would otherwise be dropped from the cut
  release without a word. Existing `Unreleased` content and already-open PRs that still
  edit it directly keep working unchanged, so long as each entry sits under a group —
  fragments are an additional source folded in at release time, not a forced migration.
  See `changelog.d/README.md`.
- **Bring your own model for the merge gate.** The `llm` evaluator has only ever
  been able to call the instance's Workers AI binding, so the reviewer model was
  the operator's choice and the tokens were the operator's bill. A project can
  now run that gate on its own account: the operator lists named providers in a
  new `LLM_PROVIDERS` variable (`anthropic`, or anything OpenAI-compatible), the
  project stores its key in the same encrypted per-project secret store deploys
  already use, and `.stratum/policy.yaml` names the provider it wants:

  ```yaml
  evaluators:
    - type: llm
      provider: anthropic
      model: claude-sonnet-4-5
      threshold: 0.7
  ```

  Self-hosting, this is yours to configure and costs you nothing to ignore:
  with `LLM_PROVIDERS` unset — the default — the binding is the only option and
  every path below is inert.

  Three things are worth knowing before you switch. **A policy may never name a
  URL**, only select a provider the operator configured, because a base URL
  chosen by repository content turns the Worker into a request-forgery
  primitive pointed at a host of the author's choosing — the `llm` entry is a
  whitelist of `provider`, `model`, `threshold` and `maxDiffChars`, and
  `model` is required whenever `provider` is set. **Everything fails closed**:
  an unconfigured provider name, a missing or undecryptable key, an instance
  with no `DEPLOY_SECRET_KEY`, or a provider that answers with a redirect fails
  the gate with a reason saying which, and never quietly falls back to the
  operator's binding. And **any project writer can spend the owner's credit** by
  opening changes; the hourly evaluation ceiling still applies, and your own key
  does not lift it. Rotating `DEPLOY_SECRET_KEY` — already documented as making
  every stored deploy secret undecryptable — now also blocks the gate on BYOK
  projects until each re-enters its key. The threat model is
  `docs/adr/008-llm-provider-byok-threat-model.md`.

- **See what you are spending.** A new `/settings/usage` page shows this
  account's consumption against its allowances for the current period, what is
  left, and when it resets; `GET /api/users/me/usage` and a nineteenth MCP tool,
  `stratum_get_usage`, return the same figures, so an agent that can see 12% of
  its allowance left can batch its changes or ask its human instead of
  discovering the wall by hitting it. Crossing 80% of a meter raises a banner and
  sends one email per crossing. Spend on a project's own provider key is reported
  separately and never counted against an allowance. The billing surface is
  **read-only everywhere** — no endpoint and no tool can raise a limit, buy
  capacity, or store a provider key, for the same reason agent tokens cannot
  submit review verdicts. Self-hosted, the page reads "unlimited" and no banner
  or email is ever sent.

- **Metered allowances — inert unless you connect a billing service.** Stratum
  can now check usage against a plan: an entitlements seam behind
  `BILLING_SERVICE_URL` + `BILLING_SERVICE_SECRET`, a `UsageMeter` Durable Object
  holding the monthly counters and a bucketed sliding `evaluations_per_hour`
  window, and checks at the LLM evaluator, the deploy consumer, the request
  limiter and private-project creation. **With those two variables unset — every
  self-hosted deployment — none of it does anything**: every allowance reads as
  unlimited, the meter binding is never touched, and nothing can be refused. Even
  configured, every decision is observe-only (recorded, then admitted) unless
  `ENTITLEMENTS_ENFORCE=1`. Plan definitions and payment live outside this
  repository. One design note that outlives the billing service: a limit is
  checked against the **person who ran the evaluation**, not the project's owner,
  so an allowance follows you across your own and your organizations' projects,
  and creating another organization does not hand you a fresh one. The one
  exception is an organization whose plan is positively known to pool usage:
  its projects draw on the organization's allowance instead. A private project
  you create in an organization that does not pool counts against your own
  limit; organizations you are merely a member of never do. No backfill is
  needed or possible: nothing before this release recorded who was charged for
  an organization's private project, so those count only toward an organization
  that pools, and personal private projects count as before.
- **Organizations can restrict access to their own networks.** An org admin sets
  `PUT /api/orgs/{slug}/security` `{"ipAllowlist": ["203.0.113.0/24", "2001:db8::/32"]}`
  (IPv4 and IPv6, up to 100 ranges). Requests from outside those ranges then get
  `403 IP_NOT_ALLOWED` on **that org's** projects (including git clone and push,
  and MCP tool calls), on its `/api/orgs/{slug}/` endpoints, and on linking,
  unlinking or moving a GitHub App installation for the org. This applies to
  every credential: sessions, API tokens, agent tokens, and OAuth grants.
  Members' personal projects, other organizations, anonymous reads of public
  projects, the SSO sign-in flow, and SCIM are not affected. An empty list,
  which is the default, means no restriction. Saving a list that excludes your
  own address is refused (`409 IP_ALLOWLIST_SELF_LOCKOUT`) unless you send
  `"allowSelfLockout": true`. See the new "Organization IP allowlists" guide.
- New audit events in the org's audit log: `org.ip_allowlist_changed`, and
  `org.ip_access_denied`, which is sampled to at most one entry per member per
  org every 10 minutes.
- **Import a repository straight into an organization.** `POST /api/projects/@org/repo/import`
  now accepts an organization namespace when you have write access to that organization
  (an org admin, or a member of a team with write permission), and the project is owned by
  the organization, as if it had been created with `"org"`. A read-only member, a
  non-member, or an organization that doesn't exist gets `403`. Retrying, cancelling and
  deleting the import, and manually syncing the project, follow the same rule. A private
  import counts toward the private-project limit just as creating one there does.
- **MCP tools to create and import projects.** `stratum_create_project` and
  `stratum_import_project` (both with an optional `org`) and `stratum_get_import_status`.
- **MCP tools for the rest of the change loop.** `stratum_evaluate_change` re-runs a
  change's gates, `stratum_comment_change` and `stratum_list_change_comments` give agents
  their feedback channel, `stratum_promote_change` opens the GitHub PR,
  `stratum_get_sync_status` and `stratum_sync_project` keep an imported project current,
  and `stratum_list_branches` lists branches.
- **MCP tools for organizations.** `stratum_create_org`, `stratum_list_orgs`,
  `stratum_get_org`, `stratum_add_org_member`, `stratum_remove_org_member`,
  `stratum_create_team`, `stratum_list_teams` and `stratum_add_team_member`. They call the
  same routes as the REST API, so the same people can do the same things. A read-only
  (`mcp:read`) grant can use every list and get tool but none of the tools that change
  anything.
- `GET /api/users/me` now includes the caller's `username`.
- **`stratum_workspace_remote`: push to a workspace from a local checkout over MCP.**
  The new MCP tool (and `POST /api/workspaces/{namespace}/{slug}/workspaces/{name}/remote-credential`
  behind it) returns the workspace's git remote and a short-lived `stratum_git_`
  credential, so an agent can `git push` instead of sending whole files through
  `stratum_commit`, with no long-lived token set up out of band. The credential works
  only for `git fetch` and `git push` on that one workspace, and is refused on the
  project URL, other workspaces, the REST API and `/mcp`. It lasts an hour at most,
  never outlives the credential that minted it, and stops working the moment that
  credential is revoked. Minting needs write access (an `mcp:read` grant is refused)
  and is audited as `workspace_remote.credential_minted`. Requires D1 migration 065.
- **MCP connections can act as an agent, so MCP work has agent provenance.** The
  consent screen now asks who the application connects as: a new agent (the
  default, named after the application, e.g. "Claude Code on my-laptop"), one of
  your existing agents, or you. A connection bound to an agent works as that
  agent, acting for you. Changes it opens show the agent in their provenance and
  in the activity feed, and every agent-token rule applies: no merge, reject,
  review verdict or issue triage. An agent created on the consent screen has no
  token of its own, so disconnecting the application, or the connection reaching
  its 180-day limit, ends the agent's access too. `stratum_whoami`
  (`GET /api/users/me`) reports `actingAs: "agent"` with the agent and its owner,
  or `actingAs: "user"`.
- **Sign up straight from "connect your editor".** When adding Stratum's MCP server
  sends a first-time visitor to sign in, the page now offers **Create an account**,
  and verifying the signup email returns them to the consent screen instead of
  the dashboard. An `invite` parameter on the client's authorization URL pre-fills the
  invite code on instances running the invite gate. A sign-in link requested from
  the same page also returns to the consent screen.
- **`stratum signup` in the CLI.** An agent can sign its human up in one command:
  `stratum signup --email you@example.com --username you [--invite CODE] [--agent-name NAME]`.
  It prints the code the human types on the approval page, waits for them to approve from the
  email, and stores the new agent token the same way `stratum login --key` does. It exits
  non-zero with a clear message when the address already has an account (use `stratum login`),
  the username is taken, the invite code is invalid, or the request expires.
- **`timeoutMs` for the `llm` evaluator** (default 30s, clamped to 1s–120s). A model
  that has not answered by then fails the gate closed with score 0.
- **Every evaluator runs under its own deadline**, so one that hangs fails closed on
  its own and the others still report. A run whose consumer never reports back is
  re-dispatched by the five-minute sweep, and failed closed (`needs_changes`,
  "Evaluation did not complete") after two re-dispatches.
- **Pinned projects in every backup run.** Set `BACKUP_PINNED_PROJECTS` to a
  comma-separated list of `@namespace/slug` projects, and each backup run
  snapshots them in addition to the rotating slice. They do not use up any
  `MAX_REPOS_PER_RUN` slots, and they are never snapshotted twice in one run.
  The run manifest lists them under `repos.pinned`. Malformed entries are
  skipped with a warning, and unknown entries are listed under
  `repos.pinnedMissing`. The backup runbook now also has a quarterly restore
  drill and a drill log.
- **Import a project's GitHub issues into its issue tracker.** Project admins can
  run it from the **Import GitHub issues** card in project settings, or with
  `POST /api/projects/{namespace}/{slug}/issues/import/github`. It copies each
  issue's title, body, state, labels, timestamps and comments, links every
  imported issue and comment back to GitHub, and skips pull requests. Authors
  with a linked Stratum account are attributed to it; others are shown by their
  GitHub login. `#123` references are rewritten to the imported numbers. The
  import runs in the background, waits out GitHub rate limits, and is safe to
  re-run: it updates what it already imported instead of duplicating it, so it
  can catch a project up right before switching over. Public repositories only
  for now. It needs a GitHub credential that may act for the project's owner,
  the same as every other GitHub call: a linked GitHub App installation or an
  operator binding. Requires D1 migration `071_github_issue_import.sql`.
- **Agents can sign their humans up.** `POST /api/agent-signup` takes an email, a username,
  and the agent's name, emails that address an approval link that names the agent, and gives
  the agent a short code to show its human. Following the link and typing the code creates the
  account (same invite gate and username rules as the signup form) and
  signs the person in; the agent, polling `POST /api/agent-signup/poll`, then receives its
  own agent token under the new account. The code is never emailed, so nobody can get an
  account approved for an address that isn't theirs. Nothing is created until approval, an
  address that already has an account is refused rather than attached to, and the send caps
  of the web form apply. Operators can turn it off with `AGENT_SIGNUP_DISABLED=1`.
- **Outbound GitHub calls can authenticate as a GitHub App.** Set `GITHUB_APP_ID` and
  `GITHUB_APP_PRIVATE_KEY` (PKCS#8) and Stratum uses a short-lived installation token for
  project sync, pushing and opening promoted PRs, and evaluation verdict comments and commit
  statuses, instead of one instance-wide personal access token.
- **GitHub App installations are linked to the Stratum account they serve.** A project uses an
  installation only when that installation is linked to the project's owner. Link one from the
  app's setup page (`/github/app/setup`) or `POST /api/github/installations/{id}/link`; only the
  GitHub user who installed the app can link it. An org admin whose session does not meet the
  org's second-factor policy cannot link to, unlink from, or move a link away from that org until
  they sign in with a passkey (`SECOND_FACTOR_REQUIRED`).
- **Each GitHub repository has one canonical Stratum project.** Webhook events reach, and
  promotions and evaluation reports come from, only the first authorized project to act on the
  repository. A project that merely names the repository in its source URL gets neither. A
  promotion from another project answers `409`.
- **Admins can restore a repository from a backup.**
  `POST /api/admin/restore/{runTs}/repos/{projectId}` recreates a project's repository
  from a backup run, and needs `force` to overwrite one that exists. With
  `{ "drill": true }` it restores to a scratch repository, compares every ref with the
  backup, and deletes it, without touching the project's repository. Every attempt is
  audited as `backup.repo_restore`. Database and KV restore have no route yet.

### Fixed
- **`api_request` reported the wrong route for most pages.** `routePath(c, -1)`
  returns the last *registered* route matching a path, not the one that
  answered it, and `uiRouter`'s `/:namespace/:slug` catch-all is mounted last —
  so `/auth/signup`, `/settings`, `/new` and others were all recorded as
  `/:namespace/:slug`. Route breakdowns and the `surface` derived from them
  were correspondingly wrong. Both patterns are source-code literals, so
  nothing private was ever exposed; the data was simply mislabelled. Historical
  events are not corrected.
- **A post-merge deploy cannot be lost or run twice.** Four fixes to the new
  deployment path, all invisible until they bite: the deploy queue ran two
  messages per isolate, and two concurrent Vercel deploys exceeded the isolate's
  memory before a terminal status could be written, stranding rows at `running`
  (`max_concurrency` is now 1); the runner had no deadline, so its storage lease
  could expire mid-upload and let a second consumer publish the same commit (it
  now gives up strictly before the lease can); a queue send that failed silently
  dropped the deploy — after a merge there was no row to recover at all, and
  after approve or retry the row sat `queued` forever while the response advised
  a retry that could not work (the request is now recorded durably and picked up
  by the existing five-minute sweep); and several rejected `deploys:` entries
  collapsed into one row, so only one of their reasons survived — a rejection
  sharing a name with a valid entry could even take that entry's row and stop it
  deploying. Every rejected entry now gets its own `failed` row.

- **The CLI credential file is now `0600` in a `0700` directory on existing
  installs, not only new ones.** It holds a bearer token in plaintext, and
  earlier releases left it world-readable at `0644`. Passing `mode` to
  `writeFile`/`mkdir` does not fix an existing file — POSIX honours `mode` only
  when the call creates the node — so the write now goes through a temp file and
  `rename`, which replaces the inode and carries the right permissions with it.
- **A `stratum` session can no longer be destroyed by running two commands at
  once.** Refresh tokens rotate on every use, and presenting a retired one is
  treated as theft: the server revokes the whole grant, logging you out
  everywhere. Two processes refreshing concurrently both held the same token, so
  parallel commands after an idle hour would systematically do exactly that.
  Rotation now takes a cross-process lock and re-reads the stored credential
  inside it, so a process that waited adopts the winner's token instead of
  replaying its own.
- **A crash or `^C` while the CLI wrote its credential no longer loses the
  session.** The file was truncated in place, and after a rotation the new
  refresh token exists only on disk, so a torn write was unrecoverable. Writes
  are now atomic.
- **The CLI refuses to send credentials over plaintext or off-origin.** `--host`
  must be `https` (loopback excepted), and every endpoint named in a host's
  OAuth discovery document must share that host's origin, so a tampered document
  cannot redirect the authorization code or refresh token elsewhere.
- **OAuth requests no longer hang indefinitely.** Every call in the login and
  refresh path carries a timeout; without one, an unreachable host hung not just
  `login` but every command, because a refresh re-enters discovery.
- **A stray request to the CLI's loopback port no longer cancels a login.** Any
  page open in the browser can reach `127.0.0.1`; a request with a mismatched
  `state` is now ignored and the listener keeps waiting, per RFC 8252.
- **A failed token refresh reports its actual cause.** A network failure was
  reported as `session expired`, sending users to re-authenticate over a problem
  that re-authenticating could not fix.
- **The header fits a phone.** Signed in, the nav's five links were laid out in
  one unwrappable row, so below about 460px the row ran past the viewport, the
  page scrolled sideways, and the wordmark and "logout" were clipped off either
  edge. Below 640px the links now collapse behind a "menu" button next to the
  wordmark and open as a full-width list beneath it. The toggle is a checkbox
  driven purely by CSS, so it works with scripts disabled and keeps its place in
  the tab order. Wider screens, the signed-out header and the docs site's header
  (which shares this stylesheet) are unchanged.
- **Settings tables and the invite table fit a phone.** The API token,
  connected-app and agent tables were not in the sideways-scrolling wrapper the
  invite table used, so a settings page with two tokens was 741px wide at a
  390px viewport. All four now scroll inside the card. The invite share link,
  which was allowed to break at any character and wrapped to 300px-tall rows,
  stays on one line inside that scroll; an email in the Account list wraps
  instead of running past the card edge.
- **Claude Code can connect to the MCP server.** `claude mcp add` registers
  `http://localhost:<port>/callback` as its OAuth redirect, and the
  authorization server refused the name outright — only the loopback IP
  literals were accepted — so every registration from the CLI failed with
  `invalid_redirect_uri` before a browser ever opened. `localhost` is now
  accepted as loopback (every current browser resolves it internally, without
  DNS), and a loopback redirect may use a different port at authorization time
  than the one it registered with, as RFC 8252 §7.3 requires of a server that
  serves native apps. Nothing else about redirect matching is relaxed: host,
  path, query and scheme are still compared exactly, and `localhost` and
  `127.0.0.1` do not stand in for each other.
- **Approving an MCP connection in Chrome, Edge or Safari now completes it.**
  The consent screen shipped the site-wide `form-action 'self'` policy, and
  those browsers enforce that directive against the redirect that answers the
  consent form, not just against the form's own action. Clicking Allow minted
  an authorization code the browser then refused to deliver to the client, so
  the page sat there and the connector never connected. Firefox does not check
  redirects, which is why the flow appeared to work in one browser and not
  another. Naming the client's registered redirect origin turned out not to be
  enough either: the browsers apply the directive to every hop of the redirect
  chain, and Claude's callback redirects onward again, so the connection still
  stalled on a consent page that appeared to reload. The consent page now
  carries no `form-action` at all; it has no user-controlled markup and its
  only form targets `/oauth/authorize`, so the directive protected nothing
  there. Every other response keeps `'self'`.
- **The consent screen's Allow button no longer looks disabled.** It used
  near-black text on the deep-navy accent; it now uses the same colour pair as
  every other primary button.
- **The MCP `401` challenge names the scopes the endpoint needs**
  (`scope="mcp:read mcp:write"`, RFC 6750 §3). A client that takes its scope
  from the challenge asks for read and write up front rather than authorizing
  read-only and failing on its first commit. A client that asks for nothing
  still gets `mcp:read`.
- Approvals are dismissed when the evaluated **base** moves, not only when the
  tip does. A change re-evaluated against a newer base kept approvals that were
  granted against different code.
- **Import jobs can no longer wedge forever.** A scheduled sweep now moves stalled imports to a
  terminal state on its own — previously recovery only ran if somebody happened to open the
  project's progress page, so an abandoned job could show "Import in Progress" with a `CANCELLING`
  badge indefinitely. A cancel that never finished lands in `cancelled`; anything else that stopped
  progressing becomes `failed` with an explanatory error. Jobs that were never picked up off the
  queue are reaped too, under a longer grace period.
- **Stall detection never actually fired.** Both the sweep and the existing on-demand recovery
  compared `updated_at` against SQLite's `datetime('now', …)`, which formats timestamps with a
  space, while every job row stores an ISO-8601 string. Compared as text, `'T'` sorts after `' '`,
  so no row matched until the UTC date itself rolled over — silently delaying recovery by up to a
  day. Both now compare ISO instants, and migration 043 normalises any legacy timestamps.
- **The import status `syncing` was never actually saved.** It was missing from the `import_jobs`
  status constraint, so the write the queue consumer makes when a sync begins failed silently on
  every run and the job kept reading as `queued` long after it had started. The constraint now
  admits every status the code can produce (migration 043), and the write reports failures instead
  of discarding them.
- A cancellation that the sweep finished is now recognised as cancelled by the queue consumer, which
  previously treated it as a failure — emailing the user about a failure they never had and, on the
  sync path, restarting the work they had cancelled.
- An import in its sync phase now shows as in progress, with a spinner, a Cancel button and live
  updates. Because `syncing` could never previously be stored, the progress card had no case for it
  and would have rendered a running import as though nothing were happening.
- On-demand stall recovery now updates the job it actually selected. It picked the stalest row but
  wrote back by project, which resolves to the newest row — so on a project with more than one
  import it could fail a healthy running job and leave the wedged one in place.
- **"Sync Now" no longer appears on an empty repository**, where it sat next to "Not synced" and an
  in-progress import badge — three claims that could not all be true at once. It still appears when
  the file listing merely failed, which is when it is most needed.
- `STRATUM_TELEMETRY_DISABLED` had no effect on `deploy:production` or `deploy:staging`. It was
  declared only under top-level `[vars]`, which named wrangler environments replace rather than
  inherit, so self-hosters who set it were still sending telemetry. It is now declared per
  environment.
- The active-token cap counted expired tokens, so a user whose tokens had all
  lapsed could not create a replacement without first revoking each dead row by
  hand. Expired and revoked tokens now both free their slot.
- **The backup format and restore now handle repositories whose only refs are
  tags.** A snapshot of a repository with an unborn `HEAD` but with tags now keeps
  its tags and every object only they reach, instead of being reported `empty`, and
  its repo manifest simply omits `tipSha`. Restoring it recreates the tags without
  inventing a default branch, and the restore plan accepts a manifest that has no
  `tipSha` but does carry tags. The scheduled backup still clones the default
  branch first, so a remote with no default branch still fails at the clone and is
  recorded as an error for that repository. Existing backups, which always record a
  `tipSha`, restore exactly as before. Repositories with neither commits nor tags are
  still skipped as `empty`.
- **An organization's second-factor policy now also applies when a credential is created.** A
  session that had not met an org's "require a second factor" policy could still create an
  API token, an agent token, a new legacy key or an MCP/CLI connection. These are never asked
  for a second factor when used, so they then reached that org's projects. Creating any
  credential that could reach the org is now refused with `403 SECOND_FACTOR_REQUIRED` until
  the session meets the policy: an unbound token, a token bound to the org or one of its
  projects (public ones included), an agent, a rotated legacy key, or OAuth consent. A token bound to your own
  projects, or to an org without the policy, can still be created. Credentials created before
  the policy was turned on are unaffected; review and revoke them from Settings if needed.
- **Staged-tree copies can now be expired in R2.** The copy of each workspace
  commit that the fast merge path keeps now lives under its own `staged-sha/`
  prefix, so a bucket lifecycle rule can expire it. That covers copies for
  rejected changes, intermediate commits and abandoned workspaces. Merges still
  delete their own copy right away. **Operators must add the rule to each bucket
  bound as `REPO_OBJECTS`.** Until they do, copies still accumulate. See
  `docs/runbooks/staged-tree-retention.md`.
- **A policy with more than one `webhook` evaluator now contacts every receiver.** Each
  `webhook` entry built its own evaluator but re-derived its configuration at evaluation
  time by searching the policy for the first entry of that type, so a policy declaring
  two receivers sent both requests to the first URL, signed both with the first secret,
  and applied the first entry's `timeoutMs` to both — while the second receiver was
  never contacted and nothing logged a word about it. Each evaluator is now handed the
  entry it was built for.
- **A failing evaluator can no longer be masked by a passing duplicate of the same
  type.** `requiredEvaluators` read the single latest `eval_runs` row per evaluator type,
  so when one type ran more than once in the same evaluation — two webhook receivers, two
  `diff` evaluators — only one verdict reached the merge gate, and a change one receiver
  had rejected could merge. Every run of a type in the newest evaluation round is now
  folded with AND, matching the rule the manual-conflict-resolution path already applied.
  A later passing re-evaluation still clears an earlier failure.
- **An evaluation round is now identified rather than inferred from its timestamp.**
  `eval_runs` rows carry a `round_id` (migration 048) shared by every run of one
  evaluation pass. Round identity was previously "these rows share a `ran_at`", which
  two passes can do — a change's initial evaluation and a re-evaluation, or two
  concurrent `POST /changes/:id/evaluate` calls, since that route takes no lock — and
  reading them as one round could AND a superseded failure into a later passing round,
  leaving the change blocked until someone re-evaluated again. Rows written before the
  migration keep the old timestamp grouping.
- **A manual conflict resolution can no longer be committed onto a base it was not
  evaluated against.** The resolution route evaluated the proposed content against one
  clone of the project, then `resolveConflict` took a second clone and committed onto
  whatever tip that one saw. If a push landed on the default branch in between, the
  resolution was committed cleanly on top of content the evaluator suite had never seen —
  no error, and the audit record named the evaluated revision as the commit's parent when
  it was not. The evaluated base is now pinned through to the commit, and a project that
  moved is refused with `409 STALE_PROJECT` ("re-resolve against the current revision")
  instead of being silently committed. That covers the narrow race as well as the common
  case: if the project moves between the check and the push, the remote refuses the
  commit, and that rejection now reports `STALE_PROJECT` too rather than a `502` that
  reads as an upstream outage. `accept-project` and `accept-workspace` re-stage content
  already committed on one side of the conflict and are unaffected.
- **`npm run release:prepare` now bumps `package-lock.json` along with `package.json`.**
  The lockfile's root `version` and `packages[""].version` were never updated, so they
  fell one release further behind on every cut. Only those two fields are edited;
  dependencies are not re-resolved. `npm run release:check` (which the Release
  workflow runs) now fails when either lockfile version disagrees with
  `package.json`.
- **The test suite passes on every Node version `engines` claims to support.** Opening an
  issue was the one place in `src/` that used numbered SQL parameters (`?1`, `?9`), which
  `node:sqlite` — the engine behind the D1 test harness — cannot bind on older 22.x
  releases: on 22.14.0 the statement throws `column index out of range`, taking 43 tests
  red on a clean checkout while CI's floating `node-version: "22"` resolved to a newer
  release and stayed green. The statement now uses anonymous `?` placeholders and binds
  the three reused values twice, which every 22.x binds and D1 has always accepted. A new
  `Unit Tests (engines floor)` PR check runs the whole suite at exactly the declared
  floor (22.13.0) so the supported range cannot drift silently again, and a `.nvmrc`
  points `nvm use` at a supported major.
- **Google sign-in works outside production.** Only `[env.production.vars]` declared
  `GOOGLE_REDIRECT_URI`, and the Google routes require it, so `/auth/google` answered
  `501` on staging and under `wrangler dev` however the secrets were set — named
  environments replace top-level `[vars]` rather than inheriting them. Staging and
  local now declare their own callback.
- **A Google sign-in returns to the page it started from.** `/auth/google` now accepts
  `?next=` the way `/auth/github` already did, carried through the round trip on the
  OAuth state record and honoured by the callback and by the username step a new
  account goes through. It previously always landed on `/` unless the MCP consent
  screen had remembered a destination.
- **A policy file is bounded, and an unusable `llm` entry says why.**
  `evaluators:` now takes at most 16 entries, the cap `deploys:` has always had
  and for the same reason — one merge must not amplify into an unbounded number
  of external calls. An entry that names a provider must also name a `model`,
  since the default is a Workers AI model id that fails every call against any
  other provider. The merge-blocking reason now names the provider (or the field)
  that made the entry unusable instead of only counting entries. A verdict
  truncated at the provider's token cap records the tokens the provider reported
  for it, rather than recording a charged call as free.
- **A deploy refusal can no longer overwrite a deployment that is running.** The
  paths that write a terminal status without claiming the row first — a failed
  guard, a superseded commit, and now an exhausted allowance — run before
  `claimDeployment`, and `running` is not a terminal status, so a redelivery of
  the same message could land `failed` on a row another delivery was mid-deploy
  on and clear its lease. Those writes are now refused against a claimed row,
  and the `deployment.failed` event they emit is withheld when the write does
  not land: an event announcing a failure for a deploy that is about to succeed
  is the one a webhook consumer acts on.
- **The commented `LLM_PROVIDERS` example carries the API version path.** The
  provider appends `/messages` (or `/chat/completions`) to `baseUrl`, so the
  `https://api.anthropic.com` shown in `wrangler.toml` would have 404'd on every
  call; it is `https://api.anthropic.com/v1` now. A `baseUrl` is also stored
  normalized, so a trailing `#` or `?` — both of which pass the "no fragment, no
  query" check — cannot swallow the path the provider appends.
- **A project's overview page no longer takes 30–45 seconds to load.** When its cached
  snapshot had expired — which, after seven days, was every project — the page cloned the
  repository three times per view, once each for the file list, the commit log, and the
  README, spending ~24s of CPU on a modest repository and approaching the Workers CPU limit.
  It now reads all three from a single clone and caches the result against the exact commit
  it describes. A later view reuses that cache only when its commit matches the branch tip
  advertised for that request, so views of an unchanged branch skip the clone entirely and a
  push or merge is picked up on the next view.
- **`deployment.succeeded` and `deployment.failed` are emitted only once the terminal
  status is actually recorded.** The deploy runner emitted the terminal event even
  when writing the deployment's terminal status to the database failed, or when the
  row had already been finished by another owner. Webhook consumers could then act on
  an outcome the deployment record did not show (the row stayed `running`). No event
  is emitted now unless the write landed; the failure is logged instead.
- **The private-project limit now applies to imports.** Importing a repository
  (`POST /api/projects/{namespace}/{slug}/import`) and bulk import
  (`POST /api/bulk-import`) both check the account's private-project limit, as
  creating a project already did. A bulk import checks the whole batch at once:
  if its private repositories would go past the limit, it answers `403` and
  imports none of them. Public repositories and projects that already exist do
  not count.
- **Bulk import rejects ambiguous batches.** An entry whose `visibility` is
  neither `private` nor `public`, or two entries that would import into the same
  project, now get `400` instead of being accepted.
- **Concurrent creations can no longer go past the private-project limit.**
  Creating, importing or bulk-importing private projects at the same time could
  admit more than the plan allows, because each request counted existing
  projects before the others had written theirs. Bulk import made this much
  larger: several batches sent back to back were each checked against the same
  starting total. Each admitted creation now holds its place until its project
  is written or fails, so a second request sees it. A held place that is never
  released lapses after 3 minutes for a single creation or import, and after 15
  minutes for a bulk import. If the usage meter cannot be reached, the limit is checked against
  existing projects only, as before.
- **Backup retention no longer prunes the last healthy run.** Retention used to keep
  the newest `BACKUP_RETENTION` complete runs whether or not they were restorable, so
  a stretch of failed runs (a misconfigured secret, an R2 permissions change) could
  leave only unrestorable backups. It now reads `healthy` from each run's manifest:
  unhealthy runs no longer take `BACKUP_RETENTION` slots (they still age out after
  that many complete runs), and the newest healthy run is always kept. Worst-case
  backup storage can therefore reach about twice the retention window. Manifests without a `healthy`
  field count toward the window as before. If a manifest cannot be read from R2,
  that run prunes nothing.
- Change creation latency no longer depends on how long the evaluators take, and
  the `llm` evaluator can no longer hold a request open without bound.
- **The docs and agent skills no longer say evaluation runs synchronously at change
  creation.** On an instance with an evaluation queue, a new change comes back
  `evaluating` and its verdict lands afterwards, and an agent following the old
  `stratum-merge-gate` skill would act before it arrived. A gated `git push` still
  evaluates on the request.
- **Two published files still said MIT after the AGPL relicense**: the source-repository
  link description in the docs site's `llms.txt`, and the `license` field of the MCP
  server card at `/.well-known/mcp/server-card.json`. Both now say `AGPL-3.0-or-later`.
- `docs/api/openapi.yml` reported `info.version: 1.0.0`; it now tracks the release
  version (`0.2.0`). `@stratum-eng/agent` was still at `0.1.0` and moves to `0.2.0`
  alongside `@stratum-eng/cli`.
- `agent/README.md` told readers to `npx @stratum-eng/agent`, which is not published;
  both client READMEs now say to build from source until it is.
- `AGENTS.md` claimed `pr-checks.yml` ends in a staging deploy and smoke test. It
  deliberately deploys nothing; the description now matches the workflow.
- The machine-readable documentation index at `docs.usestratum.dev/index.md` was
  missing the Deployments, Authentication, and Error codes pages.
- **A project's overview page no longer stalls for several seconds after every push.** The
  per-commit view cache added in #379 was only ever served for the branch's current tip, so
  the first view after any push or merge waited for a full clone (8s on a modest repository).
  The page now shows the last cached view straight away, with a note naming the commit it
  shows, and refreshes the cache in the background, so the next view is current. Only a
  branch that has never been viewed waits for a clone. A burst of viewers starts one refresh
  between them, not one each. The page's other independent lookups (import progress, sync
  status, write access, snapshot) now run in parallel, not one after another.
- **Signing up no longer ends on a "page not found".** Confirming a new account
  from the email link now opens the dashboard, which shows how to create or import
  a first project. An agent-initiated signup opens Settings, with a notice saying
  whether the agent's request was approved. A plain signup, and an approved
  agent signup, used to redirect to `/welcome`, which does not exist; an agent
  signup that missed the hand-off already went to Settings, and now says whether
  the request expired or approving it failed, and how to connect the agent
  instead.

### Security
- **The closed-beta gate can no longer be routed around by an SSO signup.** The
  gate is enforced on the `/auth/signup/complete` form every OAuth signup passes
  through, and that check held — but `upsertGitHubUser` still carried a branch
  that *created* an account outright, and the only thing keeping the GitHub
  callback out of it was a second copy of the same lookup, in a different file,
  under a comment asserting the branch was unreachable. Two copies of one
  decision is a gate that opens the moment they disagree, and a callback is
  exactly where a matching rule gets tweaked (an email normalized, a soft-deleted
  account skipped). The lookup now lives in one place: `signInGitHubUser` matches
  by GitHub id or verified email, links the identity, and creates nothing — an
  identity with no account comes back as `null` and the callback parks it for the
  gated form. Account creation for every signup method — magic link, GitHub,
  Google — now has exactly one door. No behaviour changes for a live deployment:
  the create branch was already dead, and sign-in is untouched.
- **GitHub sign-in no longer trusts an unverified email.** The callback picked
  the primary address, verified or not, and fell back to *any* address on the
  account. That address then matched (and linked to) an existing Stratum
  account, so anyone could add a victim's email to their own GitHub profile,
  leave it unverified, and sign in as the victim; it also created new accounts
  under addresses nobody had proven. Only a verified address is used now, for
  matching and for creation alike, and an account with none is refused (`422`).
  The closed-beta path already worked this way; the open-signup path did not.
- **Minting an agent token from the settings form requires a browser session.**
  `POST /settings/agents` and `POST /settings/agents/:id/delete` loaded the user
  but never checked *how* they authenticated, so a scoped `read_write` API token
  could post to the form and receive a fresh agent token — a credential that
  outlives the token that minted it, which is exactly the circularity #254 closed
  for `/settings/tokens`. Both are now behind the same session-only guard.
  This closes the browser form only: `POST /api/agents` and
  `DELETE /api/agents/:id` still accept any authenticated caller, so the
  capability is not gone. Closing that too is a breaking change for automation
  that provisions agents with an API token, and is left as a deliberate decision
  rather than folded into this change.
- **Webhooks are scoped on project id alone (#235).** `webhookBelongsToProject`
  and `listWebhooks` still matched `project_id = ? OR (project_id IS NULL AND
  project = ?)`, so a pre-migration-025 row could be read, modified and
  delivered to by a same-named project in another namespace. `listWebhooks` now
  takes the project id rather than its name, so a name-scoped lookup is not
  expressible at the call site, and `createWebhook` requires `projectId` so no
  new unstamped row can undo the backfill.
- Policy files are now validated per evaluator, not just spread onto the defaults. `sandbox` and
  `webhook` timeouts are clamped into range, `sandbox.command` is rejected if it is blank,
  over-length, or contains a newline (which a shell would read as a second command), a `webhook`
  entry without a `url` is dropped, and malformed `evaluators` entries are dropped instead of
  crashing evaluator construction. An out-of-range value is clamped with a warning; it does not
  block merges.
- **`minScore` is clamped to `[0, 1]` and replaced when rejected.** Previously the raw value from
  the policy file survived validation, so `minScore: -.inf` (or the string `"-5"`) made
  `score >= minScore` true for every score — accepting changes whose evaluators had all scored 0.
- A policy containing an unusable evaluator entry now fails the merge gate closed with a
  `configError` rather than dropping that entry and proceeding on the survivors. Silently removing
  one gate while its siblings remain would let a change through on the rest — a `webhook` whose
  `url` was typo'd previously reached the evaluator and blocked. An unrecognised evaluator *type*
  is unaffected; it is still passed through and rejected downstream.
- A YAML alias cycle in a policy file no longer causes the whole file to be treated as absent.
  Serializing a rejected entry for a log line could throw, and the fallback silently discarded the
  file's `merge` protection — dropping `requiredApprovals` and re-enabling force-merge.
- Sandbox evaluation of a pinned commit no longer clones a workspace's entire reachable
  history into memory: `readRepoFiles` now clones shallow and grows the fetch window only
  as far as needed to reach the pinned commit, capped at 500 commits, instead of an
  unbounded full-history clone (#246).
- Every network call in `src/storage/git-ops.ts` — `git clone`, `git fetch`, `git push`,
  and `git getRemoteInfo` (clone, tag enumeration/fetches, workspace merge fetches and
  pushes, pinned-commit deepening, GitHub sync, backup restore) — now has a wall-clock
  timeout, so a stalling remote can no longer hold a request open indefinitely (#332).
- `readTreeAtCommit` now caps the total bytes it will materialize across a commit's tree
  at 50 MB, on top of the existing 10 MB per-file cap — bounds tree *size*, independent of
  the history-depth bound #246 already added (#333).
- Backup restore's rollback no longer deletes a freshly restored repo when a push merely
  timed out rather than being confirmed rejected — a timeout doesn't cancel the underlying
  push, so it could still land after the timeout fired, and deleting on that ambiguous a
  signal risked destroying already-landed `main`/tags. `pushMain`/`pushTags` now surface a
  distinctly-coded `PUSH_TIMEOUT` error so the caller can tell the two cases apart (#332).
- **A scoped token can no longer mint a credential that outlives its own
  revocation.** `POST /settings/rotate-token` and `POST /api/users/me/rotate-token`
  refuse a scoped token, because the legacy key they mint never expires and cannot
  be revoked individually. Browser sessions and the legacy credential itself still
  rotate, so existing automation is unaffected.
- **Token management requires a browser session, not an API token.** A
  `read_write` token that could mint siblings and revoke them would make
  revocation circular. `GET /settings` requires a session too — it previously
  rendered token metadata to a caller the JSON routes refused.
- **Docs said agent tokens were "short-lived".** They are not: the `agents` table
  has no expiry column and `getAgentByToken` performs no expiry check, so an
  agent token is valid until the agent is deleted. The claim appeared in the
  README, the getting-started guide, the FAQ, `CURRENT_CAPABILITIES.md`, and the
  published authentication reference, and would have led an operator to assume a
  leaked agent token lapsed on its own.
- **A disabled account cannot authenticate by any route.** Legacy and scoped API
  tokens, MCP OAuth access tokens, agent tokens, session cookies, git over HTTPS,
  and every sign-in flow (magic link, GitHub, Google, SSO, and completing a parked
  OAuth signup) refuse it.
- **GitHub sign-in links to an existing account only through a verified email,**
  and never links onto a disabled or deleting account.
- **The audit log is append-only at the database.** Updates and deletes on
  `audit_log` are rejected by triggers, except the account-erasure rewrite of an
  erased person's actor id to `deleted-user`.
- API tokens, the legacy API key, agent tokens, MCP OAuth grants, SCIM tokens,
  and git over HTTPS are **not** subject to the second factor. They are not all
  scoped: the legacy key and agent tokens carry full account access. Revoke,
  rotate, or disable any you no longer trust.
- **Recovery codes** are 12 characters (about 59 bits). They are stored as
  per-user hashes, keyed with HMAC when the optional `RECOVERY_CODE_PEPPER`
  secret is set. Each code works once.
- **`POST /api/changes/{id}/github-pr` checks write access before reporting the
  change's state.** A caller without write access used to learn whether a
  change was accepted from the `400` it got; it now gets the same refusal as
  for any other change.
- **Closed an open redirect in post-login destinations.** The same-origin check on
  `next` examined the path as written, but the redirect used the path after URL
  normalization, which resolves dot segments: `/auth/github?next=/.//evil.example`
  passed the check and then sent a freshly signed-in user to `//evil.example`. The
  normalized path is now checked as well, for every sign-in route.
- **A project secret can no longer escape through an error message.** A stored
  value containing CR, LF or NUL made the outbound provider request's header
  construction throw a `TypeError` that quotes the offending value; that message
  became an evaluation reason, which is persisted on the change and rendered —
  world-readably, for a public project. Both ends are closed: the store rejects
  control characters in a value, and the provider builds its headers where a
  failure maps to a constant that interpolates nothing.
- **The LLM provider request no longer follows redirects.** The allowlist
  validates the host a request is *sent* to; a 3xx from an allowlisted host used
  to move the prompt (the diff and the policy) to an unvalidated one, re-sending
  the body on 307/308 with the project's `x-api-key` attached, which the Fetch
  spec does not strip cross-origin. A redirect is now a failed evaluation.
- **Credential stripping covers the whole policy, recursively.** Fields whose
  name says "credential" were removed only from the top level of each evaluator
  entry, so one written at the top of `.stratum/policy.yaml`, or nested inside an
  entry of an unmodelled type, reached the review model and the body POSTed to a
  policy-supplied webhook URL. The word list also missed common names —
  `auth`, plurals such as `tokens` and `apiKeys`, `pwd`, `pat`, `hmac`, `sig` —
  while keeping innocuous ones like `keystone`.
- **One host filter, not two — which also closed a pre-existing SSRF hole in the
  webhook evaluator.** The LLM provider allowlist had its own copy of the
  private-address check, and it had drifted: CGNAT (`100.64/10`), the
  `.internal`/`.local` suffixes (GCP's metadata endpoint is
  `metadata.google.internal`), everything in `fe80::/10` not spelled `fe80`, and
  IPv4-compatible IPv6 (`[::127.0.0.1]`, which the URL parser rewrites to
  `[::7f00:1]`) all got through. Both callers now share one filter, which
  expands an IPv6 literal rather than matching its spelling. The webhook
  evaluator's URL check — which has shipped for far longer, and accepts a URL
  straight from `.stratum/policy.yaml` — had the last two gaps too, so a
  `webhook` entry pointed at `[::127.0.0.1]` or at `feb0::…` used to reach the
  loopback and link-local addresses it was written to refuse. Both are refused
  now. The filter also refuses the non-global ranges that are neither RFC 1918
  nor obviously local — IPv4 multicast, `240.0.0.0/4` (nominally reserved, and
  used for real internal addressing inside more than one cloud provider), the
  RFC 2544 benchmark block, `192.0.0.0/24` and the TEST-NETs; IPv6 multicast
  (`ff02::1` is all-nodes on the local link), site-local, and `2001:db8::/32`.
  The bare-label rule moved into that shared filter as well: `metadata` is
  the metadata endpoint's short name on both AWS and GCP, DNS is what makes it
  an address, and the webhook check had the rule while the provider allowlist
  did not.
- **A policy declaring two `llm` entries is refused.** The BYOK provider was
  resolved from the first entry while an evaluator was built for every entry, so
  `[{llm}, {llm, provider: …}]` silently ran twice on the operator's Workers AI
  bill — the fail-open this work exists to prevent. Both the parser and the
  provider resolution now refuse rather than choosing one.
- The shared outbound-host filter now rejects the non-global IPv6 ranges it was
  still accepting: discard-only (`100::/64`), IETF protocol assignments
  (`2001::/23`, which covers benchmarking and Teredo), 6to4 (`2002::/16`) and
  the NAT64 prefixes (`64:ff9b::/96`, `64:ff9b:1::/48`). The IPv4 half already
  refused its equivalents, so webhook delivery and BYOK provider URLs were
  applying two different rules through one filter.
- **Webhook evaluators can sign with a project secret instead of a literal in
  the policy file.** A `webhook` entry in `.stratum/policy.yaml` now accepts
  `secretRef: <NAME>`, resolved at evaluation time from the project's encrypted
  secret store (the one deploys use). A literal `secret` is readable by anyone
  with repository read access — and by the code under evaluation — so anyone
  could forge a signature your receiver accepts. If you used one, store the value
  as a project secret, switch to `secretRef`, and rotate it. A reference that
  does not resolve (missing, empty, undecryptable, or no `DEPLOY_SECRET_KEY`)
  fails the evaluation closed without contacting the receiver; it never sends
  unsigned or signs with an empty key. The name must start with `WEBHOOK_`, so a
  policy cannot sign with a deploy credential or a BYOK provider key; any other
  name fails the policy file closed.
- The client address for the allowlist comes only from `CF-Connecting-IP`.
  `X-Forwarded-For` is never read. A request with no client address is refused
  by a restricted org.
- The consent-screen destination is bound to the magic link server-side and only
  honoured in the browser that requested the link. Opening the link on another
  device signs you in but shows "you're signed up; reconnect your editor" rather
  than presenting a consent screen to whoever opened it. The destination must be
  same-origin and exactly `/oauth/authorize`.
- **Account deletion now erases the user from the whole audit log.** Previously only the
  actor was anonymized, so an entry could still name the erased account by id or email as
  its subject or as a complete value in its detail. Every such reference is now rewritten
  to `deleted-user`; an identifier inside longer free text, and usernames, are not.
  Migration 069 replaces the append-only trigger so the database also allows those subject
  and detail rewrites, only for an account that is being deleted, and still rejects every
  other edit and every delete. The existing rewrite of an actor to `deleted-user` is
  unchanged and does not check for a deleting account.
- **A scoped API token or OAuth grant can no longer create agents.** `POST /api/agents`
  mints an agent token, which never expires and is not tied to the credential that
  created it, so a scoped token or an MCP client's OAuth grant that could call it would
  survive its own revocation. It now returns `403 SESSION_REQUIRED` for those callers,
  the same rule the legacy-key rotate routes already follow. Browser sessions and the
  legacy API key are unaffected; the settings page already required a session.
- **A username can no longer be taken over an organization's or another account's
  namespace.** Users and organizations share the `@name` namespace, but renaming an
  account (and signing up) only checked other usernames. Renaming to an org's slug, or
  to a name whose namespace still held another account's projects, gave the account a
  namespace it did not own, and the import routes, which authorize by that namespace,
  then accepted it. Renames, signups, org creation and `GET /api/users/check-username` now
  treat an org slug, a live project claim, or existing projects under `@name` as taken.
  The user/org check also sits inside the rename's `UPDATE` and the org's `INSERT`, so a
  concurrent rename and org creation cannot both claim the same name.
- **The OAuth authorize endpoint is no longer an open redirect.** Client registration is
  open, so anyone could register a client whose redirect URI was their own site and then
  link users to `/oauth/authorize` with a malformed request, which bounced them straight
  to that site from Stratum's domain. Invalid authorization requests (bad
  `response_type`, PKCE, scope or resource) and a declined consent now show a Stratum
  page naming the OAuth error, with a "Return to <host>" link that carries the error and
  `state` back to the client only when the user chooses to follow it.

### Changed
- **Product analytics now answers questions instead of just counting requests.**
  Telemetry sent two events with almost no properties: a request event carrying
  a route pattern, and a repository-activity event carrying only its type, the
  actor type, and a project id. It could count merges; it could not say what
  fraction of changes pass evaluation, what reviewers decide, which deploy
  targets fail, which MCP tools agents actually call, or how anyone signed up.
  Four new events (`mcp_request`, `auth_completed`, `error_occurred`,
  `background_job_completed`) and per-type properties on the `stratum.*` events
  close that. `api_request` gains `surface` and `actor_type`, and every event
  now carries an `environment` label so staging traffic stops polluting
  production's numbers — set `STRATUM_ENVIRONMENT` in each `[env.<name>.vars]`
  block (named environments do not inherit top-level `[vars]`). The privacy
  rule is unchanged and now enforced in one place: every property is either a
  source-code literal or a bounded value, never a name, path, URL, title, ref,
  or free-text message. `docs/user-guide/faq.md` lists every event and every
  property exhaustively, and a test fails the build if that list and the code
  disagree.
- **An agent no longer counts as a person in analytics.** Every agent token had
  its own `distinctId`, so PostHog minted a person profile per credential —
  splitting one human's history across several profiles, inflating the billed
  person count, and making every user count, funnel, and retention curve wrong
  by however many agents happened to be running. An agent acts under its
  owner's account (the owner's opt-out already governs it), so its events are
  now attributed to that owner, with the agent's own id carried as `agent_id`
  so the breakdown is not lost.
- **Domain events are dated from when the activity happened.** They were dated
  from when the queue consumer exported them, which a retry or the five-minute
  stale sweep can delay well past the fact — skewing every time series toward
  whenever the queue drained. The outbox row's own timestamp is now sent.
- **Every event carries `$lib_version`**, so a change in a metric can be tied to
  the release that caused it instead of guessed against deploy times.
- **A person profile now has something on it.** `signup_provider` is recorded
  once per account, as `$set_once`, so a cohort like "accounts that signed up
  with GitHub in August" is expressible — previously a person was an opaque id
  with no properties at all. Email, username, and display name are still never
  sent.
- **Analytics property names are now consistently snake_case.** The `stratum.*`
  events sent `projectId` and `actorType`; they now send `project_id` and
  `actor_type`, matching `latency_ms` and every new property. Dashboards built
  on the old names need updating — an insight can bridge the gap with
  `coalesce(properties.project_id, properties.projectId)`.
- **The per-account telemetry opt-out is now structurally impossible to skip.**
  It lived at each `capture()` call site rather than in the client, which is how
  the queue exporter originally shipped without honouring it at all. A new
  `AnalyticsTracker` cannot be constructed without a resolved preference, so a
  call site cannot forget one it never has to know about. Behaviour for existing
  call sites is unchanged, including failing closed when the preference cannot
  be read.
- **`stratum login --host <url>` without `--key` now opens a browser** instead of
  prompting for a key. Scripts that piped a key into the prompt must pass
  `--key` (or set `STRATUM_HOST` and `STRATUM_API_KEY`). Without a TTY the
  command now refuses with a message naming both, rather than spawning a browser
  nobody can see or hanging on a prompt nobody can answer.
- **A lone `STRATUM_HOST` no longer retargets a browser session.** It still
  overrides the host for an API-token credential, but an OAuth grant belongs to
  the server that issued it, so pointing one at a different host is now refused
  with an explanatory error instead of sending that host a token it did not
  issue. Set `STRATUM_API_KEY` alongside it, or run `stratum login --host …`.
- **`cli/` requires Node 20+** (was 18). The loopback listener relies on
  `server.close()` dropping idle keep-alive connections, which is Node 19+
  behaviour; 18 was declared but never tested.
- **Profile is folded into Settings.** The two pages opened with the same
  Account card and each pointed at the other for the rest. Settings now holds
  everything — identity, invite codes, privacy, tokens, connected apps, agents,
  danger zone — with jump links under the heading, and `/profile` redirects to
  it. The header drops the *profile* link, marks the link for the page you are
  on, and shows the display name when one is set.
- **Settings copy is shorter and the page reads on a phone.** The four
  paragraphs of help copy are each a sentence or two; the analytics list sits
  behind an "exactly what is sent" disclosure. The help copy, list, checkbox
  and forms get the spacing the global reset had removed, the native select
  and checkbox are styled to match the inputs, form controls and the phone
  menu's rows are at least 40px tall, card headings are `h2` under the page's
  `h1`, and dates read "Sep 2, 2026" instead of a locale-dependent "9/2/2026".
  Rotate and Disable on the legacy key are plain buttons: red is reserved for
  the danger zone.
- **OAuth and MCP route logs carry the request id.** The routes built their
  own loggers and dropped the id the auth middleware minted, so a middleware
  rejection and the route's own line for the same request could not be joined.
- **The MCP consent screen is shorter.** It leads with the question (allow
  *this application* to access Stratum as *you*), the permissions it is asking
  for, and the two buttons, with the host it returns you to on one line. The
  full redirect address, the note that application names are self-declared, and
  where to disconnect later are under a collapsible **Where this request came
  from** instead of above the buttons.
- **The MCP request body is capped at 8 MB**, below the REST API's 25 MB commit
  limit. A tool call is buffered, parsed, re-serialized into an internal request
  and parsed again, so a body near the REST limit would cost more than a Workers
  isolate's entire 128 MB budget — which is shared with every concurrent request
  that isolate serves. A commit that does not fit belongs on the git remote.
- **All three sign-in paths now honour one post-login destination.** The
  magic-link flow read a `redirect_after_login` cookie nothing set, GitHub
  threaded a `next` parameter, and Google always went to `/`. A flow that sends
  an unauthenticated user to sign in — the MCP consent screen, for one — has to
  get them back to the request they interrupted whichever button they used, so
  the cookie is now written and consumed by a shared helper with one
  open-redirect check (`src/utils/post-login-redirect.ts`). GitHub's `next`
  still wins when present.
- `isScopedTokenCaller` is now `cannotMintLegacyCredential`, and covers OAuth
  grants as well as scoped tokens.
- **The docs site and the app share one header.** `docs.usestratum.dev` was rendering
  Starlight's default header — a different wordmark, typeface, height and link treatment from
  the one at `app.usestratum.dev`, so the two halves of the product did not look related.
  The docs site now renders the app's header: the same `stratum` wordmark, chrome and accent
  links, with search, theme and GitHub controls sized to sit on it, plus a `sign in` link back
  to the app. It is shared rather than copied — `src/ui/nav-css.ts` owns the rules and
  `website/scripts/mirror-header.mjs` generates the site's `header.css` from them, with the
  docs build and the test suite failing on a stale copy.
- **The docs home is a documentation page, not a second landing page.** It dropped the
  six marketing feature cards, then the splash hero itself: `docs.usestratum.dev/` now
  renders with the sidebar like every other page, opens with what the site is, and points
  at the three guides and three reference pages a reader starts from — the pitch lives at
  `usestratum.dev`, which the page links to. The header wordmark goes there too, the way
  the app's wordmark goes to the app, and a new "Overview" sidebar entry keeps the docs
  home reachable. `public/index.md`, the hand-maintained Markdown twin agents read, matches.
- Repository-activity analytics events no longer carry `project`, the concrete project name; they
  carry the opaque `projectId` instead. Dashboards grouping on `project` must switch to
  `projectId` — old `project` references receive no new data. Events for projects created before
  `projectId` dual-write carry no project property at all, so they group under nothing rather
  than under a name.
- `GET /api/admin/audit` now returns `nextCursor` for pagination and accepts
  `org`, `since`, `until`, and `cursor` filters. Existing `action`, `actor`, and
  `limit` parameters and the `entries` field are unchanged.
- **The signed-in name in the top bar is now an account menu.** Profile, settings and logout
  sit under your name instead of as separate links in the bar; "new project" stays in the bar.
  The menu needs no JavaScript, works from the keyboard, and on phones opens in place inside
  the existing menu.
- **Form errors now show inline, under the field they are about.** The new-project and import
  form, the settings forms (display name, username, API tokens, agents), the webhook form and
  the deploy-secret form no longer pop the browser's validation bubbles. A refused submission
  comes back with the reason under the field and the field marked invalid for screen readers.
  The new-project, import, settings and webhook forms also come back with what you submitted
  still filled in, including an API token's scope and project or organization limit and every
  checked webhook event. The deploy-secret form shows the reason but does not refill. Values are
  only ever refilled from the submission itself, never from a link, so nobody can send you a
  form that is already filled in. Submitting the new-project form with a malformed or
  already-used name, or an import with an unsupported URL, now gets the form back instead of a
  raw JSON error; API callers still get JSON.
- **Every cost record now names who pays for it, and LLM token counts are the
  real ones.** `cost_records` gains `owner_id`, `owner_type` and `source`
  (`platform` or `byok`), and a new `usage_periods` table keeps the owner-scoped
  monthly totals those roll up into — migrations 053 and 054, applied like any
  other. Attribution is **always on**, self-hosted included, because it is a
  ledger rather than a paywall: expect a small number of additional D1 writes per
  evaluated change, and a `USAGE_METER` Durable Object binding in `wrangler.toml`
  that is created on deploy and never contacted unless a billing service is
  configured. Token accounting stopped guessing at the same time: Workers AI
  reports `prompt_tokens`/`completion_tokens` and those are now recorded as-is,
  where every LLM cost record used to be a `~4 chars/token` estimate. The
  estimate survives only as a per-response fallback for a provider that omits the
  counts, and a record built that way still says `estimated`.
- **SCIM user lookups are faster for large organizations.** `GET /scim/v2/Users` now
  filters (`userName eq` / `externalId eq`) and pages (`startIndex` / `count`) in the
  database, instead of loading every user in the connection's scope and filtering in
  memory. The `userName eq` and `externalId eq` lookups identity providers run during
  every sync now use an index rather than reading the whole scope. Results, ordering, `totalResults`, and filter matching rules are unchanged.
- `GET`/`PUT /api/orgs/{slug}/security` responses, and org objects from
  `/api/orgs/{slug}`, now include `ipAllowlist`. `GET /api/orgs` omits it, since
  that path is not restricted to an org's networks. `PUT` accepts `requireSecondFactor` and `ipAllowlist`
  independently, so either can be sent alone.
- The OAuth consent screen now lists what a read-write MCP grant covers, including project
  creation and import and organization management.
- **New MCP connections act as an agent by default.** Such a connection can open
  changes, push and comment, but cannot merge, reject, approve or list your
  projects, because those actions are reserved for you. To keep the previous
  behaviour, choose "Me" on the consent screen.
- **Settings → Connected applications shows who each connection acts as.**
  Connections made before this release keep acting as you and are labelled
  "You (no agent provenance)". Reconnect to choose an agent.
- **Audit entries about a member name them in `detail.userId`, not `subject`.** Org and
  team membership events now carry the org or team id as `subject`, and SCIM provisioning
  events carry the SSO connection id. Entries written before this release keep the user id
  in `subject`; filter on `detail.userId` to find newer ones.
- **Approvals are made by a signed-in human.** An `approve` review verdict now needs a browser
  session (or the legacy user key). Scoped API tokens and OAuth grants, which is what MCP
  clients and `stratum login` use and what agents are handed, get `403 SESSION_REQUIRED` with
  the change's URL to approve on instead. They can still request changes and comment, which can
  only block a merge. `stratum change review --verdict approve` and the MCP
  `stratum_review_change` tool now point you to the browser.
- **Repository pages, file views and commit history no longer clone the repository.** They
  now read through the Artifacts read API (`log`, `readTree`, `readFile`) instead of
  downloading and unpacking the repository inside the Worker. Directory listings are
  stored under their Git tree hash, so after a push only the directories on the changed
  paths are read again; on a repository the size of Stratum's that is a few calls instead
  of 44. If the read API fails, or a tree has more than 500 uncached directories, the page
  falls back to cloning as before. Each native read also checks that the repository it
  opened is the one the project's remote names.
- The self-hosting docs now say Stratum needs the Workers Paid plan.
- **Upgrade note: `GITHUB_TOKEN` now needs operator bindings.** The instance personal access
  token is used only for projects whose owner is bound to the repository's GitHub owner in
  `GITHUB_ALLOWED_OWNERS`, as comma-separated `githubOwner=org:<orgId>` or
  `githubOwner=user:<userId>` entries. Bindings name stable ids, never `@namespace` names,
  which can be renamed or deleted and reclaimed. Find an org's id with `GET /api/orgs/{slug}`
  or `SELECT id FROM orgs WHERE slug = '...'`. An instance that relies on `GITHUB_TOKEN` must
  add these bindings when upgrading, or GitHub sync, PR promotion and evaluation reports stop
  for its projects. The former `GITHUB_APP_ALLOWED_OWNERS` is still read, but a bare owner (or
  any other form) is now ignored instead of admitting every project. A caller the GitHub App refuses never falls
  back to the personal access token.
- **The npm packages moved to the `@stratum-eng` scope.** `@stratum/cli` and
  `@stratum/agent` are now `@stratum-eng/cli` and `@stratum-eng/agent` — the
  `@stratum` scope on npm belongs to an unrelated owner. Install and `npx`
  invocations change accordingly (`npx @stratum-eng/agent ...`); nothing else
  about the packages, their binaries (`stratum`, `stratum-agent`), or their APIs
  changes. Neither package was ever published under the old names, so there is
  nothing to migrate off.
- **Stratum describes itself as the open-source, agent-first code forge everywhere.**
  The README, docs site, OpenAPI `info`, package manifests, CLI `--help`, agent-skill
  discovery files, and the signup page all carried different one-liners ("governance
  layer", "code collaboration platform for the AI engineering era", "code hosting for
  the AI engineering era", "agent operations platform"). They now share one: Stratum is
  the open-source, agent-first code forge, with the GitHub layer as the adoption path.
  The second run mode is called **forge mode** in every document (it was "alternative
  mode" in the guides and "standalone forge" in the README), and the deep-link anchor
  in the getting-started guide changed accordingly.
- The trust page no longer calls the restore path tested end to end. Its restore functions
  have tests, but the live push has to be proven by a drill on staging.
- **Every page responds roughly a quarter of a second faster.** The request rate
  limiter counted each request in KV, with a read and an awaited write before any route
  ran — about 250ms even for the stylesheet. Standard limits now use Cloudflare's
  native rate limiting, which keeps counts in memory at each location; limits with no
  matching binding (a plan's own rate, or a self-host without the bindings) still use
  the KV counter. The stylesheet and favicon are no longer rate limited. Limits are now
  approximate per Cloudflare location, and a successful response no longer reports
  `X-RateLimit-Remaining` or `X-RateLimit-Reset`; a `429` still carries `Retry-After`.
- **The stylesheet is cached.** Pages link it at a content-versioned URL served with a
  one-year immutable cache, so later page views no longer download it again.
- **Fonts load in parallel with the stylesheet** instead of after it: the font is linked
  from the page head with pre-connected origins rather than `@import`ed from the CSS.
- **The dashboard reads only your own projects.** It used to read every project in the
  instance and then filter to yours; it now lists your namespace and your organizations'
  namespaces, and reads nothing at all for a signed-out visitor.

### Removed
- **The standalone `mcp/` package (`@stratum/mcp`).** It was a stdio process
  that wrapped the REST API over the network — 609 lines holding no state,
  touching no local git, and offering nothing the Worker could not do itself,
  in exchange for a clone-and-build install. The remote endpoint replaces it
  outright; the CI job that built and smoke-tested it is gone with it.
- **Agent discovery metadata on the docs site.** `docs.usestratum.dev` now publishes an ARD
  capability manifest (`/.well-known/ai-catalog.json`), an Agent Skills Discovery v0.2.0 index
  with three `SKILL.md` artifacts and `sha256` digests, `/auth.md` describing the agent
  registration contract, and WebMCP tools registered on page load. DNS-AID SVCB records live
  in `website/dns/agents.zone` for the operator to publish.
  The docs site itself publishes no OAuth authorization-server, OIDC, or RFC 9728
  protected-resource document: RFC 9728 metadata is resolved from the API origin, which these
  docs do not serve, so advertising it here would send agents to a URL that cannot answer
  them. The app origin does now serve both discovery documents — see the MCP entry above.
- **Multi-branch support (#181).** Create, list and delete branches on a project
  (`GET/POST/DELETE /api/projects/:ns/:slug/branches`), browse any of them with
  `?ref=` on the files, content and log endpoints and in the web UI, and switch
  between them from a no-JavaScript branch switcher. Branch creation is the
  enabling piece: no path previously put a second `refs/heads/*` on a project
  repo, so there was nothing to list. A new branch can only start from a commit
  the repository already holds, so creating one can never introduce content.
  Backups now record branch refs and restore rebuilds them.
- **The diff's base commit reaches CI (#274).** Evaluation webhooks now carry
  `baseSha`, the commit the diff was actually taken against, so a receiver can
  apply the hunks to the right revision instead of guessing at whatever the
  default branch happened to be when the request landed.
- **Delete import.** A failed or cancelled import can be dismissed from the project page, clearing
  its import chrome. Only that job is removed, so the project's import history — and the clone
  depth the next sync reads from it — is preserved.
- Finished import jobs are now pruned after 30 days by the daily housekeeping cron. Nothing had
  been pruning them. The most recent job per project is always kept, because that is the row the
  next sync reads its clone depth from.
- **Per-user telemetry opt-out.** Settings → Privacy now has a switch to stop sending product
  analytics for your account, alongside a plain-language disclosure of exactly what is sent.
  An agent inherits its owner's choice. Telemetry remains on by default; the existing
  instance-wide `STRATUM_TELEMETRY_DISABLED` still overrides every account's preference.
- **Named, scoped, expiring API tokens.** Mint any number of named tokens from
  Settings, each `read` or `read_write`, each with an optional 1-365 day expiry,
  each revocable on its own and each showing when it was last used. A read-only
  token still clones over git but is refused on every write — enforced before
  routing on the HTTP method, and on the resolved scope at all four git write
  entry points, so a route added later inherits the rule.
- **`POST /api/users/me/legacy-token/disable`** (and a button in Settings) turns
  off the single unnamed key accounts were given before scoped tokens existed.
  Named tokens are unaffected. Move anything still using the legacy credential
  onto a named token first — disabling cannot be undone.
- **A total time budget for sandbox evaluation** (`totalBudgetMs`, default 150s). The per-phase
  timeouts were independent, so nothing bounded their sum and an evaluation could hold a
  synchronous request open past any client or proxy deadline. Each phase is now granted
  `min(configured, budget remaining)`, and exhausting the budget returns a failing verdict whose
  reason names the phase (`sandbox budget exceeded (install)`) instead of hanging. See
  [ADR 007](docs/adr/007-sandbox-evaluator-threat-model.md), which also documents what the
  Cloudflare Sandbox binding is and is not relied upon to isolate.
- `allowInstallScripts` on the `sandbox` evaluator config.
- **Docs for the last few weeks of shipping.** New guides for
  [code review](docs/user-guide/code-review.md) (line-anchored threads, replies,
  resolve/unresolve, and the three review verdicts) and
  [issues](docs/user-guide/issues.md) (triage, labels, assignee, search, and
  auto-close on merge), neither of which was documented anywhere; API references
  for both; a rewritten troubleshooting guide covering the failure modes that
  actually ship today (scoped-token refusals, wedged imports, sandbox budget
  exhaustion, `--ignore-scripts`, dismissed approvals); and the token, branch,
  and sync error codes added to the error reference.
- **The contributor rule from #344 now names the generated-docs workflow.** That PR
  required user-facing changes to update the public docs in the same PR, pointing
  contributors at `website/src/content/docs/`. Those pages are now generated, so
  AGENTS.md and the PR template say to edit the canonical page under `docs/user-guide/`
  or `docs/api/` and run `sync:guides` instead. Its "goes stale silently since nothing
  fails a build over it" caveat no longer applies — `check:guides` fails CI on drift.
- **The docs site now publishes the CI integration guide, and the guide and
  reference pages are generated from `docs/` rather than hand-mirrored.**
  `website/scripts/mirror-docs.mjs` renders them; the mirrors are committed, and
  CI runs `npm run check:guides` before the site build so drift fails rather
  than deploying a stale page. The two copies had drifted in
  both directions: the published authentication page still described the
  pre-scoped-token model, and the published FAQ and import guide were each
  missing whole sections.

### Deprecated
- **The webhook evaluator's literal `secret` field.** It still signs requests
  for now, and logs a warning each time. When an entry sets both `secret` and
  `secretRef`, `secretRef` wins and the literal is ignored — never used as a
  fallback.

## [0.2.0] - 2026-08-29

### Security
- Workspace commit/delete now require project write access (was unauthenticated in practice).
- Bulk import enforces own-namespace ownership (no more namespace squatting).
- Merge gate binds the merged code to the evaluated revision across every backend; force-merge
  is now **deny-by-default** (opt in with `merge.allowForce: true`).
- Magic-link tokens are single-use atomically (moved to D1); webhook SSRF filter blocks
  obfuscated IP encodings; malformed policy files fail the merge gate closed.

### Breaking
- **Force merge is deny-by-default.** Existing projects **without** a policy file that relied on
  `?force=true` will now have it rejected. Set `merge.allowForce: true` in `.stratum/policy.yaml`
  to restore it.

### Added
- **A release process.** `CHANGELOG.md` is now the source of truth for the version:
  `npm run release:prepare` moves `Unreleased` into a dated section, infers the SemVer
  bump from which groups are present, rewrites the compare links, and bumps
  `package.json`; the `Release` workflow tags the result and publishes a GitHub release
  whose notes are that section. `npm run release:check` (and `npm test`) fail on a
  changelog that would produce a dead link. See `docs/developer/releasing.md`.
- **Gated `git push` (ADR 005 slice 2b), staging-flagged.** With
  `GIT_PUSH_GATED_ENABLED`, pushing to a project's default branch lands the pack
  on a server-managed workspace fork and opens an eval-gated change through the
  same pipeline as the REST route (now extracted to
  `src/services/change-flow.ts`); the client gets a truthful per-ref `ng`
  carrying the change id and eval verdict — main only moves through the merge
  gate. On staging, off in production until validated end-to-end.
- `.stratum/policy.yaml` for this repository — the dogfood merge policy (diff
  limits, LLM review at 0.6, one human approval, fresh-base required,
  force-merge denied).
- Split/unified diff toggle on the change review page — instant, pure-CSS switch
  (no client-side JavaScript, no reload; GitHub/GitLab need a full reload).
- `git push` to a project URL now fails **in-protocol**: the receive-pack
  advertisement is served, and each ref update is answered with a legible `ng`
  report-status plus sideband guidance pointing at workspace remotes — instead of
  an opaque HTTP 403. The pkt-line/report-status machinery
  (`src/utils/git-protocol.ts`) is the groundwork for the gated default-branch
  push (ADR 005 slice 2b, #115).
- Complete OpenAPI 3.1 specification (`docs/api/openapi.yml`): 72 paths / 91
  operations generated from the route code, replacing the 4-path stub.
- Real user documentation: a full getting-started walkthrough and a 15-question
  FAQ (`docs/user-guide/`).
- `@stratum/mcp` (`mcp/`): MCP server exposing the full eval-gated change flow —
  projects, workspaces, commits, changes, reviews, merges, and issues — so any
  MCP-capable agent or editor (Claude Code, Cursor, Zed, Copilot, custom agents)
  can work against Stratum without a bespoke integration.
- Secret scanner now covers 25+ credential patterns (GitHub fine-grained PATs, GitLab,
  Slack, Stripe, OpenAI, Anthropic, Google, npm, PyPI, Hugging Face, SendGrid, Twilio,
  Azure, private-key blocks, JWTs, connection-string credentials) plus Shannon-entropy
  detection for generic high-entropy credentials in keyword context.
- LLM evaluator: review window is configurable via `maxDiffChars` in the policy
  (default raised 8k → 24k chars, capped at 100k); truncated evaluations say so in
  their result issues; the evaluator now sends a real reviewer system prompt.

- Open-source onboarding: `LICENSE` (MIT), `CONTRIBUTING.md`, `SECURITY.md`, `AGENTS.md`,
  issue and pull-request templates.
- Enforced test-coverage thresholds in `vitest.config.ts`.
- High-frequency agent commits via the Durable-Object SQLite hot index (ADR 004).

### Changed

- **Production signup is open.** The closed-beta invite gate is off in the
  production config (`BETA_GATE = "0"`); staging keeps it on so the invite path
  stays exercised. Takes effect on the next production deploy.
- **LLM evaluator fails closed.** An unparseable model response now scores 0 and blocks,
  instead of inferring a 0.8 score from "LGTM" prose. Non-finite scores (JSON
  `1e999`) fail closed rather than clamping to a pass, and `maxDiffChars` is
  floored/bounded to [1000, 100k] so a tiny or fractional window can never send
  the model an empty diff.
- README repositioned around the control plane: Stratum is the governance layer
  for AI-written code on top of wherever code lives, usable from any agent or
  editor.
- CLI and MCP clients reject project references with extra path segments instead
  of silently truncating; the MCP client enforces a request deadline (default
  120s) so a stalled API can't hang a tool call forever.

## [0.1.0] - 2026-06-11

### Added
- Initial platform: Git hosting on Cloudflare Artifacts, workspace forking, evaluation-gated
  changes, GitHub import/sync, server-rendered web UI, email and GitHub OAuth authentication,
  API tokens, agent identities, and provenance tracking.

[Unreleased]: https://github.com/stratum-eng/stratum/compare/v0.14.1...HEAD
[0.14.1]: https://github.com/stratum-eng/stratum/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/stratum-eng/stratum/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/stratum-eng/stratum/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/stratum-eng/stratum/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/stratum-eng/stratum/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/stratum-eng/stratum/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/stratum-eng/stratum/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/stratum-eng/stratum/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/stratum-eng/stratum/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/stratum-eng/stratum/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/stratum-eng/stratum/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/stratum-eng/stratum/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/stratum-eng/stratum/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/stratum-eng/stratum/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/stratum-eng/stratum/releases/tag/v0.1.0
