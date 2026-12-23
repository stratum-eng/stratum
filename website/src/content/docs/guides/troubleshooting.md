---
title: "Troubleshooting"
description: "Symptoms and fixes for auth, imports, evaluation, merges, and access."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/troubleshooting.md"
---

Symptoms grouped by where they surface. Machine-readable codes are listed in
the [error code reference](/reference/errors/).

## Invited teams

What a team meets first on the hosted instance while sign-up is invite-only.
Each heading quotes what Stratum says.

### *Invite-only for now*: "Neither is on the invite list."

Sign-up found no invite for the identity it checked, and the page says which
one. With **Continue with GitHub** it reads "We checked *address* (from GitHub)
and the GitHub account *@login*. Neither is on the invite list. You can also
sign up with the email link sent to the invited address.", where the address is
the primary verified email GitHub gives Stratum. With **Continue with Google**,
or the email form, it names the one address it checked: "It isn't on the
invite list." Stratum shows only the identity you just used, and never says
whether any other address is invited.

An invite admits one exact email address, or one GitHub login through
**Continue with GitHub**. For GitHub, the email addresses GitHub has verified
on your account count, not only the primary one: Stratum checks the primary
and then up to 19 others in the order GitHub lists them, an invite to any of
those admits the sign-up, and the new account gets the invited address. An address
GitHub lists as unverified never counts, so verify it on GitHub first, or sign
up with the email form using the invited address. Otherwise sign up again with
the identity your invite names, or ask the person who invited you to invite the
address or login the page shows.

### "Connect GitHub so Stratum can open pull requests."

The project page shows this when the project is imported from GitHub and no
Stratum GitHub App installation linked to its owner covers the repository. Until
it does, promoting a change can't open a pull request. Open `/github/app/setup`,
install the App on the account or organization that owns the repository, pick
the repository, then link the installation, as in
[the quick start](/guides/quick-start/#2-bring-your-repository-in).

### "Your GitHub connection was reset. Connect GitHub again."

Settings shows this when you connected GitHub while Stratum was revoking an
earlier authorization for the same GitHub account, for example one you had just
disconnected. Revoking an authorization ends every token GitHub issued for it,
so GitHub ended the new one too. Stratum checks for this once the revoke
finishes, removes the connection GitHub no longer honours, and leaves this
notice instead of opening your next pull request as the app without saying why.
Press **Connect GitHub** again; the notice goes once you have. Stratum also
waits up to 10 seconds, while connecting, for such a revoke to finish first, so
this is rare.

### "This GitHub repository is private, or Stratum can't see it."

Importing a repository Stratum can't read anonymously needs a GitHub App
installation that covers it and is linked to the account or organization the
project is imported into. The full message says what to do: "Install the
Stratum GitHub App on it, link the installation at /github/app/setup, then
import again." A private repository also becomes a private project: asking for
a public one is refused with "This GitHub repository is private, so its project
has to be private too." A bulk import gives the same messages, for the one
repository they apply to; the rest of the batch goes ahead.

### "Policy file .stratum/policy.yaml is present but invalid (...); merges are blocked until it is fixed."

The policy file on the default branch doesn't parse, or names an evaluator
Stratum can't build. The merge gate fails closed, so every merge is blocked
until it is fixed; the reason in brackets says what is wrong. Check a policy
before committing it: `stratum policy check <namespace>/<project>`, the MCP tool
`stratum_check_policy`, or `POST /api/projects/{namespace}/{slug}/policy/check`
each list the problems they find with line and column. Some only show up once
the ones before them are fixed, so check again after each fix. The **Gates on
this project** card in the project's **Settings** shows the same message, and
the gates changes still meet until the file is fixed. See
[Add a policy](/guides/quick-start/#3-add-a-policy).

### "...so its only evaluators were the secret scan and the default size limits."

The default branch has neither `.stratum/policy.yaml` nor `stratum.config.json`,
so a change gets only the secret scan and the default size limits, and no AI
review. Every verdict says so, and the project page shows **No policy file**
with a starter to copy. Commit `.stratum/policy.yaml` on the default branch; the
next evaluation reads it. For a project imported from GitHub in layer mode, that
is the GitHub repository's default branch: the file syncs into Stratum from there.

## Authentication and tokens

### `401 Unauthorized`

The token is unknown, revoked, or **expired**. Named API tokens can carry a
1–365 day expiry, checked on every request, and an expired token is a `401`
everywhere — API and git alike. Check the token's expiry in Settings; revoked
and expired rows are kept, so it will still be listed.

An agent token also fails closed if its **owning user is being deleted**.

### `403 TOKEN_SCOPE_INSUFFICIENT`

You are using a `read` token for a write. On API routes a `read` token is
refused with this `403` on everything that is not a `GET` or `HEAD`. Over
**git** the same rule applies to `git push` — including the
`info/refs?service=git-receive-pack` advertisement that precedes it — but
surfaces as a plain `404` ("Not found"), deliberately identical to a missing
repository so permissions can't be probed. A push that mysteriously 404s on a
repo you can clone is this. Mint a `read_write` token, or use the one you
meant to.

Read-only bounds *damage*, not *exposure*: a `read` token still reads every
private project its owner can read.

### `403 TOKEN_BINDING_EXCLUDES_ROUTE`

The token is limited to one project or organization, and the endpoint is not a
project endpoint — account settings, usage, token or agent creation,
organization administration, bulk import, the admin API, or a web page. A
bound token reaches only project surfaces, MCP, and git. Use an account-wide
token (or the settings UI) for these.

### A bound token gets `404` on a project you can see

That project is outside the token's binding. A token limited to a project or
organization answers every other project exactly as if it did not exist —
public ones included — so the binding does not reveal what else the account
owns. Check the token's **Access** column under **Settings → API tokens**.

### `403 PROJECT_READ_ONLY`

"You can read this project but not change it. An org admin can add you to a
team with write permission." You, or the agent acting for you, tried to create
a workspace, commit or open a change on an organization's project while your
role and teams there give you read only. A Member of an organization can read
every project but needs a team with write permission to change one. Ask an
org admin to add you to such a team on the organization's members page
(**Teams**), or with `POST /api/orgs/{slug}/teams/{id}/members`. Someone outside
the organization gets the route's usual refusal instead.

### `403 SESSION_REQUIRED`

Token-management endpoints (`GET|POST /api/users/me/tokens`,
`DELETE /api/users/me/tokens/{id}`, `POST /api/users/me/legacy-token/disable`,
and `rotate-token` for scoped tokens) accept the browser session cookie
**only**, whatever the token's scope. A token that could mint or revoke tokens
would make revocation meaningless. Do it from the settings UI.

### `409 TOKEN_LIMIT_REACHED`

You hold 20 active tokens. Revoke one — revoked tokens do not count toward the
limit, so rotating never locks you out.

### A token shows as never used

`lastUsedAt` is written at most once an hour, and **not at all** on the git
smart-HTTP path, which has no execution context to defer the write to. A token
used only for `git clone` legitimately shows as never used.

## Imports

### The import is stuck in "Import in Progress" or `CANCELLING`

It is not stuck any more. A scheduled sweep moves wedged jobs to a terminal
state on their own: a cancel that never finished lands in `cancelled`,
anything else that stopped progressing lands in `failed`. A job that was never
picked up by a worker gets a much longer grace period than one that started and
stalled, and its message will say the queue message was likely lost — retry to
re-queue it.

Previously this recovery only ran when somebody happened to open the project's
progress page, so an abandoned job could claim to be running indefinitely.

### The import failed on submodules

Git submodules are **not supported**. A gitlink entry at any depth, or a
root-level `.gitmodules`, fails the import rather than silently importing a
broken tree.

On import the scan is **best-effort**: if the just-imported tree cannot be read
at all (the read token cannot be minted, the clone fails, or the scan itself
errors) the import proceeds with a warning and is left unscanned, rather than
failing a healthy repository over an infrastructure hiccup. So a completed
import is not on its own proof that a repository is submodule-free.

The same scan runs whenever a change is created — on a gated push and through
`POST /api/projects/{name}/changes` alike — and **there it is unconditional**: a
change carrying submodule content is refused, and so is one whose scan could not
run. That is the gate that keeps submodule content out of a merge. See
[Unsupported content](/guides/importing/#unsupported-content).

### The import failed on Git LFS

Git LFS is entirely absent — there is no `/info/lfs` route and no
`objects/batch` endpoint, so an LFS-enabled clone or push fails when the
`git lfs` client tries to reach them. Pointer files import as ordinary text.

### `SYNC_DIVERGED`

The upstream and the Stratum copy have genuinely diverged in content — this is
raised only for real conflicts, not for a fetch window that was merely too
shallow. The fetch window is deepened incrementally before this is reported, so
a `SYNC_DIVERGED` means the histories actually conflict, not that the clone was
too shallow.

### A push to GitHub didn't show up in Stratum

The push webhook was probably lost; GitHub does not resend one by itself.
Stratum checks once an hour for this: when GitHub's default branch is ahead of
the commit Stratum last synced, it starts the sync the push would have started,
and the project's sync history shows that run as "Auto (missed webhook)" (in
`GET …/sync/history`, `trigger: "auto"` with `reason: "missed webhook"`). So a
missed push usually catches up within about an hour, without auto-sync. It can
take longer when more than 200 projects are due, or when a run stops early at a
rate limit or its four-minute limit: projects left out go first the next hour.
To catch up at once, use **Check for updates** on the sync page or
`POST …/sync`.

If the hourly check doesn't pick it up:

- **The project has a push mirror.** It publishes to GitHub rather than
  following it, so nothing syncs from GitHub. See
  [Push mirror](/guides/push-mirror/).
- **The project neither has auto-sync on nor is linked to the Stratum GitHub
  App.** Only projects with one of the two are checked. Turn on auto-sync, or
  link the App installation.
- **The project has never finished a sync.** There is no synced commit to
  compare against yet; it catches up on its next push, or the daily sync if
  auto-sync is on.
- **GitHub rate-limited the check.** Anonymous reads share a small hourly
  allowance. The project is checked first the next hour. Linking the GitHub App
  gives the check its own allowance.
- **A sync was already running.** The check leaves it be and looks again the
  next hour.
- **GitHub's branch is not ahead of what Stratum last synced.** After a
  force-push or reset the branch is behind or has diverged, or the commit
  Stratum last synced is gone from GitHub. That is not a missed push, so the
  check starts nothing. Use **Check for updates** or `POST …/sync` to sync it
  yourself.
- **GitHub was slow.** A run stops starting checks four minutes in; the
  projects it didn't reach are checked first the next hour.

Many recurring "missed webhook" runs for one project point at its webhook:
check the deliveries in the repository's or the App's webhook settings on
GitHub.

### Only some tags came across

Tag fetching pulls only tag-reachable objects and caps the tag count, reporting
`truncated` explicitly rather than silently dropping the rest.

## Evaluation

### Every change fails on `SANDBOX binding is not configured`

Your policy names a `sandbox` evaluator on an instance without the Cloudflare
Sandboxes binding. `[[sandboxes]]` is commented out in `wrangler.toml` (it is a
gated beta), so this is the default state on the hosted instance and on a fresh
self-host.

The evaluator is **not skipped**. It is replaced with one that returns score 0 /
failed and the reason *"sandbox unavailable: SANDBOX binding is not configured —
enable `[[sandboxes]]` in `wrangler.toml` or remove the sandbox evaluator from
the policy"*. That drags the aggregate verdict down, and if `sandbox` is listed in
`merge.requiredEvaluators` it blocks **every** merge in the project.

Remove the `sandbox` evaluator (and any `"sandbox"` entry in
`requiredEvaluators`) from `.stratum/policy.yaml`, or enable the binding. Note
the recovery commit edits a protected config file, so it needs a human approval
and cannot be force-merged. `merge.postMergeCommand` behaves differently: with
no binding it is skipped with a warning rather than failing the merge.

The `llm` evaluator fails closed the same way when the `AI` binding is absent
(`llm unavailable: AI binding is not configured`), though `wrangler.toml` does
bind Workers AI in every environment.

The remaining entries in this section apply only where Sandboxes **is** enabled.

### `sandbox budget exceeded (install)` or `(command)`

The evaluation ran out of its **total** time budget — `totalBudgetMs`, default
150s — which bounds the *sum* of the install and command phases. Each phase is
granted `min(configured, budget remaining)`, and exhausting the budget returns a
failing verdict naming the phase rather than hanging.

Raise `totalBudgetMs` on the `sandbox` evaluator in `.stratum/policy.yaml`, or
make the phase cheaper. Note the per-phase defaults (`installTimeoutMs` 90s,
`timeoutMs` 60s) sum to exactly the default budget, so an unconfigured project
is never truncated.

### A native module fails when the test command loads it

Dependency installs pass `--ignore-scripts`, because the evaluated tree is code
an agent wrote and a `preinstall`/`postinstall` would run before any human
review. The symptom is **not** a failing install — the module installs unbuilt
and then fails at load. If your build genuinely needs lifecycle scripts
(native modules, a `prepare` step), set `allowInstallScripts: true` on the
`sandbox` evaluator.

### A change that passed before now fails on re-evaluation

Re-evaluating runs under the current defaults, and the default install timeout
dropped from 120s to 90s. Re-check against `totalBudgetMs` above.

### Evaluation fails with `Could not find where this workspace forked from ...`

A change is evaluated on what its workspace changed: the diff from the commit
the workspace forked from to the workspace's tip. Commits the project gained
after the fork are not part of it. To find the fork point Stratum reads the last
64 commits of each side. A workspace further behind than that fails with this
message (API code `FORK_POINT_NOT_FOUND`) instead of being judged on a diff that
would show the project's newer commits as undone.

Bring the workspace up to date, then evaluate again. From a checkout of the
workspace, merge or rebase onto the project's default branch and push; or fork a
new workspace and re-apply the change there.

The same message appears when the project's history was replaced after the
workspace forked (a break-glass resync, for example), because the two then share
no commit at all. Merging will not help there; fork a new workspace.

### The `llm` gate fails with a reason about a provider

These are all the same shape: the gate **ran and failed**, rather than being
skipped, and the reason names its own cause. That is deliberate — a policy that
requires AI review must not stop requiring it because the configuration is
wrong, so none of these fall back to the operator's model.

- **`provider "x" is not configured`** — `.stratum/policy.yaml` names a provider
  this instance's operator has not put in `LLM_PROVIDERS`. Self-hosting, add it;
  on someone else's instance, ask them which names they offer, or drop
  `provider:` to use the instance's own binding.
- **A missing or undecryptable key** — the project has no stored credential for
  that provider, or the instance has no `DEPLOY_SECRET_KEY`. Re-enter the key in
  the project's secret settings.
- **After a `DEPLOY_SECRET_KEY` rotation** — rotating that key makes every stored
  project secret undecryptable, deploy secrets and provider keys alike, so BYOK
  projects block until each re-enters its key. This is the documented cost of a
  rotation, not a fault.
- **A redirect from the provider** — a 3xx is refused rather than followed,
  because the allowlist validates the host a request is *sent* to and a redirect
  would move the prompt and your API key somewhere unvalidated. Check the
  `baseUrl` the operator configured; it usually means a missing `/v1`.
- **Two `llm` entries** — a policy declaring the evaluator twice is refused
  outright rather than one being picked. Keep one.

### The `llm` gate fails every change with `LLM error`

A reason that starts `LLM error:` means the model could not be reached at all,
and one that says `no verdict within ...ms` means it did not answer in time.
Neither says anything about the change. The usual cause is a retired model:
Workers AI withdraws models on published dates, and after that every request
for one fails with error `5028`. When a large change is reviewed in parts, a part
not yet sent when the time runs out is skipped: it is never billed, never
counts against the AI review budgets, and on a hosted plan uses none of the
monthly AI review token allowance.

- **Your policy names a `model`.** Check it against the
  [Workers AI model catalog](https://developers.cloudflare.com/workers-ai/models/)
  and replace it if it is marked deprecated. A model that reasons before it
  answers may also need a `timeoutMs` above the 30-second default.
- **Your policy names no `model`.** The instance's default is the one that
  failed, which is the operator's to fix by upgrading Stratum.

#### The instance checks this itself (self-hosting)

Once a day an instance checks its own evaluation in three ways:

- **A trial run.** It runs an `llm` review with Llama 4 Scout
  (`@cf/meta/llama-4-scout-17b-16e-instruct`) on two fixed diffs, one that
  should pass and one that should not. The two diffs are built into Stratum; no
  project's code is sent. An instance with no Workers AI binding skips this
  part and still does the next. Scout gets the time a real review of it gets,
  as below, so an instance that runs reviews as jobs doesn't hold it to the
  30-second inline timeout. Scout is not the default review model, so to
  check the models projects really review with, list them in
  `CANARY_EXTRA_MODELS` in the environment's `[vars]`, separated by commas, or
  add `in-use` for the models `llm` reviews ran with over the last 7 days on
  the instance's own AI binding (at most five models in all, Scout included;
  with `LLM_PROVIDERS` set, only Workers AI `@cf/` models, since a project's
  own provider key can record a name that looks like a catalog model).
  Each runs the same two diffs with the time a real review of it gets: the
  reviewer-job budget, capped at 4 minutes, when `ASYNC_REVIEW` and
  `ASYNC_REVIEW_TIMEOUT_MS` are set, and the inline timeout otherwise. The
  check calls the model itself, so it tests the model, not the review job
  queue. A failure names the model and the time it had. A day on which the
  models in use can't be read leaves an open alert as it is. Each added model is
  two reviews a day, or up to four when one is retried, billed like any review
  of that model. It is unset by default.
- **Counts over the last 24 hours**, from real evaluations. It reports when at
  least five `llm` reviews, and at least half of them, ended with no verdict
  from the model (a provider error or a timeout). It also reports when at least
  three changes had an evaluation that never reported back at all, which
  usually means the evaluation worker is being stopped mid-run by a memory or
  time limit; look for `exceededMemory` or `exceededCpu` on the
  `stratum-evaluations` queue consumer in the Worker's logs.
- **Advisory reviews that didn't finish**, over the same 24 hours. An advisory
  review never fails a change, so one that times out or hits a provider error
  leaves the change green with nothing reviewed, and the counts above never
  see it. The check reports when at least three advisory reviews, and at least
  a quarter of them (of the most recent 5,000 on a busier instance), ran out
  of time or hit a provider error, and says how many of each. Reviews a usage
  allowance refused, or that stopped for the project's own reasons (an
  oversized policy), are named but not counted. For
  timeouts, raise the `llm` entry's `timeoutMs` (a large change is reviewed in
  parts, and each part gets the whole timeout).
- **Native reads that fell back to a clone.** Evaluation reads repositories
  through the Artifacts binding and clones only when that read fails, which
  uses far more memory. Each read is counted in the `ANALYTICS` Analytics
  Engine dataset under the helper that made it. The check logs the last day's
  reads and fallbacks per helper (`nativeReadsByHelper`), and reports a helper
  that fell back on more than a fifth of at least 20 reads, since native reads
  are then broken for it. Reading the counts needs `CLOUDFLARE_ACCOUNT_ID` and
  the `REVIEW_RECONCILE_API_TOKEN` secret (a token with Account Analytics
  Read); without them the log says so (`nativeReadsUnknown`) and nothing is
  reported. When they are set but the counts can't be read, the log says why
  and an alert already open stays open.
- **Artifacts operations (a report, never an alert).** Each Artifacts call the
  instance makes (repository create, fork and delete, token mint and revoke,
  reads of files, trees, commits and logs, ref listings, clones, fetches and
  pushes) is counted in the same dataset by kind, with the weight Artifacts
  bills it at. The check logs a section headed *Artifacts operations (last 24
  hours)*: calls and billed operations per kind, the total, and a 30-day
  projection in dollars (10,000 operations a month included, then $0.15 per
  1,000; reads of files, trees, commits and logs count 1/100, token create and
  revoke 1/5, ref listings 0, since the pricing page does not list them;
  creates, forks, deletes, clones, fetches and pushes count 1). It needs the
  same two settings as the native read counts, plus `STRATUM_ENVIRONMENT`
  (set in `wrangler.toml` for each environment), since staging and production
  write to the same dataset and the check reads only its own environment's
  points. Without any of the three it says *skipped* and names the ones unset.
- **The AI Gateway spend limit.** When the gateway refuses a model call for its
  spend limit (a `402`, or a `403` or `429` whose body names a spend limit, a
  budget or a balance), the review is recorded as not run with the reason
  *AI review limit reached: the AI Gateway spend limit refused the call, so
  nothing was reviewed.* It is not retried, in the call or by the queue, and an
  advisory review still passes. The check reports these as one finding that
  starts *AI Gateway spend limit reached*, from the first such review in the
  day, apart from the counts above. Raise the limit in the AI Gateway
  dashboard, or wait for it to reset. An ordinary `429` rate limit is not
  treated this way. The agent reviewer stops at the first such refusal too,
  and its report says the same.

Set `OPS_ALERT_PROJECT` in the environment's `[vars]` to a project on the
instance, as `"@namespace/slug"`, and a failed check opens an issue there
titled *Evaluation health check is failing*, authored by *Stratum (automated)*.
It lists what failed. While it is open no second issue is filed: when a later
check finds something different, such as a new problem starting while an older
one is still open, the new findings are added to the issue as a comment. It is
closed automatically when the check passes again. Left unset, which is the
default, the result is written to the Worker's logs only.

To be emailed as well, set the `OPS_ALERT_EMAIL` secret to an address. A secret
belongs to one deployment: for a top-level deployment run
`wrangler secret put OPS_ALERT_EMAIL`, and for a named environment add
`--env <name>`, for example `--env production`. The instance then sends one
message when the issue is opened and one when it is closed. This needs the
instance's email sending to be configured (`EMAIL` binding and
`EMAIL_FROM_ADDRESS`). With no `OPS_ALERT_PROJECT`, with one that cannot be
found, or when the issue could not be opened, there is no issue to mark the
alert as already raised, so a failing check sends a message every day until it
passes, and none when it does. Each of those messages says why no issue was
opened.

### *Evaluations are waiting too long on the queue* (self-hosting)

With an evaluation queue bound, the queue consumer records how long each run
waited between being requested and being picked up. A run that waited so long
that the stuck-run sweep replaced it before any consumer picked it up counts
too, as if it started when the sweep found it, with its wait up to that point.
Once an hour (the `30 * * * *` cron trigger) the instance looks at the runs
that started in the last hour. When at least five did and their
95th-percentile wait (the p95) was over 10 minutes, it opens an issue titled
*Evaluations are waiting too long on the queue* in `OPS_ALERT_PROJECT` and
mails `OPS_ALERT_EMAIL`, as above. The p95 is the wait of the run at the 95%
mark when the hour's runs are sorted by wait: with 20 runs or more, at least
one in twenty waited that long; with fewer, the slowest run decides it.

The issue gives the hour's p50, p95 and longest wait. It closes itself once an
hour's p95 is under 5 minutes, or an hour passes with no run started. While it
stays open, each hour that again has at least five runs and a p95 over 10
minutes adds its numbers to the issue as a comment. An hour with fewer runs
that is not under 5 minutes, or one between 5 and 10 minutes, leaves it as it
is. The daily evaluation health check also logs the last day's p50 and p95
(`queueWaitP50Ms`, `queueWaitP95Ms`), and each run's `Evaluation run started`
log line carries its own `queueWaitMs`.

The usual cause is too few consumer slots for the volume: `max_concurrency` on
the `stratum-evaluations` consumer in `wrangler.toml`. Raise it only with the
memory math in the comment above it. Turning on `ASYNC_REVIEW` moves the AI
review onto its own queue, which shortens each evaluation run a lot.

### *Production is behind main* (self-hosting)

An instance deployed from GitHub Actions can tell you when production has
stopped following its branch. Set `DEPLOY_LAG_PROJECT` in the production
environment's `[vars]` to the project on the instance that is linked to the
GitHub repository you deploy from, as `"@namespace/slug"`. Every 5 minutes the
instance compares the commit it was built from with the head of `main` (or
`DEPLOY_LAG_BRANCH`). When production has been behind for longer than
`DEPLOY_LAG_MINUTES` (default 15), counted from the oldest commit it is missing,
and no push-triggered CI run on the branch is queued or running, it opens an
issue titled *Production is behind main* in `OPS_ALERT_PROJECT` and mails
`OPS_ALERT_EMAIL`, as above. The issue closes itself once production is on the
branch head. The usual causes are a cancelled run, a failed deploy step, or a
deploy guard that skipped the head commit; re-running the latest run on the
branch deploys its head. The check needs a deploy that records its commit
(`deployed.commit` in `GET /api/health/simple` is not `null`) and does nothing
when `DEPLOY_LAG_PROJECT` is unset.

With `DEPLOY_LAG_PROJECT` set, each change merged in Stratum also gets a comment,
"Deployed to production in commit `abc1234`", once a deploy carrying its merge is
running. A failed deploy or a rollback adds none.

### A scheduled GitHub workflow starts hours late (self-hosting)

GitHub can start a repository's `schedule` runs hours late or skip them. For the
workshop workflow (`.github/workflows/workshop.yml`), the instance can start it
instead: set `WORKSHOP_DISPATCH_PROJECT` in the production environment's
`[vars]` to the project linked to that repository, as `"@namespace/slug"`. On
its `30 * * * *` cron, from 8 AM to 8 PM Central, it dispatches the workflow on
`main`, unless the workflow's newest run is still queued or running or started
under 45 minutes ago. It uses the instance's GitHub App, which needs Actions
read and write on the repository, with a token limited to that repository's
Actions. `WORKSHOP_DISPATCH_WORKFLOW` and `WORKSHOP_DISPATCH_REF` change the
workflow file and branch (`workshop.yml` and `main` by default); a value that
isn't a plain file or branch name stops it. Unset, the default, it does
nothing; a missing project or credential, or a GitHub error, skips that hour.

### `... allowance is used up` or an evaluation rate limit

Only reachable on an instance whose operator has configured a billing service
**and** switched enforcement on. The reason names what ran out, when it resets,
and both ways forward: bring your own provider key, or raise the plan. Your own
key lifts the **token** allowance only. The hourly evaluation ceiling still
applies whichever account owns the model key, because what it bounds is
evaluation and Worker capacity on the instance rather than model spend.

Check `/settings/usage` (or `GET /api/users/me/usage`, or `stratum_get_usage`
over MCP) for what is left and when the period rolls over. Self-hosted, none of
this is reachable: every allowance reads as unlimited and nothing is refused.

Work in an organization's namespace is recorded against the organization, not
against you. Those totals are listed separately, under **Recorded against your
organizations** on `/settings/usage` and as `organizations` in the API and MCP
answers.

### `AI review was not run: ... AI review budget ... is used up`

The instance's operator caps what it spends on AI review it pays for, in
dollars, separately from any plan allowance and whether or not a billing
service is configured:

| Budget | Default | Setting |
|--------|---------|---------|
| Whole instance, per UTC month | $300 | `REVIEW_BUDGET_MONTHLY_USD` |
| Each project, per UTC day | $2 | `REVIEW_BUDGET_PROJECT_DAILY_USD` |

Spend is priced at the list price of the model the policy names, a Workers AI
model or a third-party model in the built-in table such as `openai/gpt-6-luna`
(an unknown model is priced at the dearest known rate). When a review would carry
either budget past its cap, the `llm` gate is not run and **fails** with this
reason, so the change reads `needs changes` and a person has to review it. It
never passes silently. Re-run the evaluation after the budget resets (00:00 UTC
for a project, the first of the month for the instance), or move the project to
its own provider key: review on a project's own key (BYOK) is never counted.
If the budget could not be read at all, the reason says so instead; re-run the
evaluation.

An operator can set the per-project budget to `0` to pay for no review outside
its own namespaces. The reason then reads `AI review was not run: this instance
pays for no AI review on this project`: re-running won't help, but the
project's own provider key will. The hosted instance does this for now, while
signup is invite-only.

The check runs before each model call, so it counts that call at an estimate:
its prompt plus the evaluator's whole `maxOutputTokens`. A large change reviewed
in parts also counts the other parts of the same review still running, at their
estimates, until each records what it actually cost. So close to a cap, a review
can be refused before the money is spent; what is recorded afterwards is what
the provider reported, or an estimate from the prompt and answer when it
reported none.

For operators: `off` or a negative number switches a budget off, and
`REVIEW_BUDGET_EXEMPT_NAMESPACES` (comma-separated, e.g. `@stratum`) exempts
your own namespaces from the daily cap while still counting them toward the
month. Crossing `REVIEW_BUDGET_ALERT_PERCENT` (default 50) and 100% of the
monthly budget raises an operational alert in `OPS_ALERT_PROJECT` and mails
`OPS_ALERT_EMAIL`; a project's daily crossings are logged.

Prices come from a built-in table of list prices for Workers AI models and the
third-party models listed there (GPT-5.6 Luna at $0.20 input and $1.20 output
per million tokens; GPT-6 Luna at $0.10 input, $0.01 cached input and $0.50
output).
`REVIEW_MODEL_PRICES` replaces it model by model, as JSON in dollars per
million tokens, with `*` for any model not listed:

```toml
REVIEW_MODEL_PRICES = '{"@cf/meta/llama-4-scout-17b-16e-instruct": {"input": 0.27, "output": 0.85}, "*": {"input": 1.4, "output": 4.4}}'
```

An optional `cachedInput` rate prices input that came from Workers AI's prompt
cache, on the models that report it; without one, cached input counts at the
full input price. Review calls carry one session-affinity id per project, so
repeated reviews of a project can reuse the cached system prompt and policy.
An entry that is not two non-negative numbers is ignored and logged; an
unusable `cachedInput` is dropped on its own and logged, leaving the entry's
other rates in force. JSON that does not parse leaves the built-in table in
force.

To have Cloudflare see the same calls, name an AI Gateway in your account in
`REVIEW_AI_GATEWAY_ID`: review calls are then routed through it, tagged with
`stratum_project` metadata, so its logs, cost analytics and any spend policy
you put on it cover exactly what the budgets count. The daily reviewer canary
goes through it too, tagged `stratum_source: canary`. Every call also carries
`stratum_env`, set from `STRATUM_ENVIRONMENT`, so deployments that share one
gateway (production and staging, say) can be told apart. Set `AI_GATEWAY_ZDR`
to `on` to have review calls to a third-party model (such as
`openai/gpt-6-luna`) ask the gateway for Zero Data Retention
(`cf-aig-zdr: true`), so the model's provider keeps neither the request nor the
response. It is off unless the value is exactly `on`, it is never sent for a
Workers AI (`@cf/`, `@hf/`) model, and it applies only to models Cloudflare's
catalog serves under Zero Data Retention: for one it can't, reviews may fail.
With the gateway, your
account id in `CLOUDFLARE_ACCOUNT_ID`, `STRATUM_ENVIRONMENT` set, and a token
with **Account Analytics Read** in the `REVIEW_RECONCILE_API_TOKEN` secret, a
daily job at 06:00 UTC compares yesterday's recorded spend with the gateway's
cost for this deployment's review calls, from every provider on the gateway,
leaving the canary out. A day with untagged calls on the gateway (before
`stratum_env` was set) is skipped.
A difference over `REVIEW_RECONCILE_DRIFT_PERCENT` (default 10) raises an
operational alert, closed again by the next day that agrees. Days under $0.05
on both sides are not compared. The gateway's cost is Cloudflare's estimate
from its own token counts and prices, not your invoice.

### `AI review was not run in full: it could pass this project's per-review budget`

The policy's `review.budgetUsd` caps what one AI review of a change may spend,
and the review's next call to the model could have gone past it. The check
counts what the review had already spent plus the most the next call could
cost, so it refuses before the budget is crossed, not after. The gate **fails**
and asks for a person, as an instance budget refusal does. Raise
`review.budgetUsd` in `.stratum/policy.yaml` on the base branch and re-run the
evaluation, or have a person review the change. A large change reviewed in
parts reaches the cap soonest. See
[Teaching the AI review your project's rules](/guides/code-review/#teaching-the-ai-review-your-projects-rules).

## Merging

### `STALE_BASE` / `STALE_WORKSPACE` / `WORKSPACE_UNVERIFIABLE`

The change was evaluated against code that is no longer what would land.
Re-evaluate on the current base. `STALE_WORKSPACE` specifically means the
workspace advanced *after* evaluation, so unevaluated commits can never slip in.

### Approvals disappeared

Approvals are dismissed when the evaluated **base** moves, not only when the
tip does — a change re-evaluated against a newer base was previously keeping
approvals that had been granted against different code.

### `PROTECTION_BLOCKED`

The response lists the specific `reasons`. Common ones:

- Not enough approvals. Remember the **change author's own approval does not
  count**; for an agent-created change the excluded author is the agent's
  owning user.
- The change edits the merge-protection config, which requires an approval
  even when `requiredApprovals` is 0.

### `WORKSPACE_BEHIND` on a squash merge

A squash merge replaces the project's files with the workspace's. If the
workspace does not contain the project's latest commits, that would undo them,
and the gates never saw that: a change is evaluated on what its workspace
changed since it forked. Bring the workspace up to date and evaluate again, or
merge without `squash`, which merges three ways and keeps both sides.

For the same reason a batch merge skips such a change with `workspace is behind
the project; merge this change on its own`.

### `MERGE_CONFLICT`

The response carries a conflict id for
`POST /api/projects/conflicts/{id}/resolve`. Manual resolutions are **not** a
back door: they are secret-scanned and run through the full merge gate,
reusing the originating change's review trail.

## Projects and access

### `404` on a project you believe exists

Read access is checked before existence is revealed, so an unauthorised private
project is a `404`, not a `403`. Check the namespace and slug, and that your
token's owner has access.

### `409 TARGET_DELETING`

The project, or its owner's account, is being deleted. Writes are refused so
the cascade is not fighting new rows.

## Pushes and commits

### `git push` says the push is over a limit

Stratum's storage takes at most 50,000 objects (commits, folders and file
versions) in one push and at most 32 MiB per file, and Stratum's git remote
reads at most 50 MiB of one push. A push over the object count or the size is
refused before anything is stored, and `git push` names the limit. Push in
smaller steps: push an earlier commit first with
`git push <remote> <commit>:<branch>`, then the rest.

If the push says `Stratum's storage refused the push as too large (HTTP 413)`,
the storage itself turned it down; the message lists the limits it may have
hit, and the same advice applies. If it says `Stratum's storage could not take
the push (HTTP …)`, nothing was stored and it is not a size problem: try
again, and report it with the time of the push if it keeps failing.

### A commit through the API or MCP is refused for a file's size

A commit through the API, the CLI or `stratum_commit` takes files and patches
up to 10 MiB each, and 25 MiB in all (8 MB over MCP). Push a larger file over
the workspace's git remote instead, which takes files up to 32 MiB.

### A file says it is too large to display or serve

The file page shows text files up to 512 KB and the raw file link serves files
up to 10 MB. Stratum's storage also refuses to read any file over 32 MiB; such
a file shows as too large to display, and its raw link answers `413`, rather
than as an error. Clone the repository to get the file.

### How close is the repository to its storage limit?

Project settings show the repository's size under **General**, against its
limit: 1 GB for a project created on or after 2026-09-29, 10 GB before. The
nightly backup measures it from a full copy of the history, so the figure can
be a day old, says when it was measured, and reads "Not measured yet" until
the first backup reaches the project. From 80% the row says the repository is
nearly full. At the limit, storage refuses pushes: remove large files from the
history, or move them out of the repository. (An import always creates a new
repository, so it is checked against 1 GB whatever the project's age.)

## A page or API call is slow

Every response carries a `Server-Timing` header that splits its time into `d1`
(the database), `artifacts` (repository storage), `github` (calls to GitHub),
`render` (building the page) and `total`, in milliseconds. In your browser's
devtools, open **Network**, pick the request and look under its **Timing** tab,
or run `curl -sI <url> | grep -i server-timing`. Error responses carry only
`total`. MCP tool calls count toward the `/mcp` request that made them. Quote
the header when you report a slow page; developers can read more in
[Server-Timing and slow-request logs](https://github.com/stratum-eng/stratum/blob/main/docs/developer/server-timing.md).

## Getting help

Include the machine-readable `code` where there is one, the project path, and
the change or issue number. Open an issue on
[GitHub](https://github.com/stratum-eng/stratum/issues).
