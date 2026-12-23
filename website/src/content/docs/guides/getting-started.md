---
title: "Getting started"
description: "From sign-up to a merged, evaluation-gated change — policy, agent identity, and the change flow."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/getting-started.md"
---

This guide walks a new team from zero to a merged, evaluation-gated change. By the
end you will have a project, a merge policy, a registered agent identity, and the
CLI and MCP server connected to your tools.

Stratum is the open-source, agent-first code forge, where humans and AI agents are
both first-class citizens. Every proposed change — human or agent — passes through the
same evaluation gates before it can merge, and every merged change carries a
provenance record of who (or what model) produced it.

## 1. Sign up or self-host

### Hosted

The hosted instance runs at `https://app.usestratum.dev`. Sign-up there is
invite-only for now: sign up with the email address or GitHub account your
invite names, or join the waitlist the sign-up page links to. Invited teams
can start with the [quick start for invited teams](/guides/quick-start/). Signing in
to an account that already exists is not affected.

Sign in with any of:

- **Email magic link** (recommended — no external accounts needed): enter your
  email at `/auth/email` and click the link you receive.
- **GitHub OAuth** at `/auth/github`. Whichever way you sign in, linking the
  Stratum GitHub App for GitHub sync later asks you to connect a GitHub account.
- **Google OAuth** at `/auth/google`.
- **Single sign-on (SSO)** at `/auth/sso` — if your organization has
  configured OIDC SSO, enter your org's slug or your work email.

All of these resolve to the same account (matched by verified email), so you
can mix methods. Magic link, GitHub, and Google ask you to choose a **username**
the first time: it is your namespace (`@you/project` in every URL and clone
URL). SSO accounts get one derived from your work email instead. You can change
it in Settings while you own no projects; while any exists it is fixed, because
every project is keyed under it (after deleting your last project, allow up to
15 minutes before the form reappears). GitHub and Google sign-in suggest one from
your handle or email address and let you pick another before the account
exists. A separate display name, shown in the header, can be changed any time.

**Terms of Service.** When an instance publishes its Terms (`LEGAL_PAGES_ENABLED`
set; see [deployment](https://github.com/stratum-eng/stratum/blob/main/docs/developer/deployment.md)), the sign-up forms link to
them, and your account records which version you accepted and when. If your
account has no record yet (it predates the Terms, or was made by SSO or SCIM),
or the Terms change later, a short notice at the top of the app's pages links
to them with an **OK** button. Choosing OK records the current version; the
notice blocks nothing, and only you can accept it, in a signed-in browser.

**Or let your agent sign you up.** An agent can request the account for you
with `POST /api/agent-signup` (your email, a username, and its own name). The
agent shows you a short code, and you get an email naming the agent. Follow the
link, type the code, and your account is created and you're signed in. The agent
then receives its own agent token under it. The agent can work on your
projects but can never approve a change. An agent that drives the CLI does
all of this with [`stratum signup`](/guides/cli/#signing-up-from-an-agent). See
[Agent-initiated signup](/reference/authentication/#agent-initiated-signup).

### Self-hosting

Stratum is AGPL-3.0-or-later and self-hostable on your own Cloudflare account. You
need Node.js 22.13+ and a Cloudflare account with Workers, **Artifacts (beta)**,
D1, KV, Queues, and Durable Objects. R2 is optional — it backs the scheduled
backup run, which logs a warning and skips when `BACKUPS` is unbound
(`src/backup/run-backup.ts:116`). The Workers AI binding is optional too, and
only needed for the LLM evaluator. Sandboxes — needed by the `sandbox`
evaluator and by `merge.postMergeCommand` — is a **gated Cloudflare beta**, and
its `[[sandboxes]]` binding ships **commented out** in `wrangler.toml`, so
neither the hosted instance nor a fresh self-host has it. Leave both features
out of your policy until you have Sandboxes access and have uncommented the
binding in every `[env.*]` block you deploy. Follow the
[Quick Start in the README](https://github.com/stratum-eng/stratum/blob/main/README.md#quick-start) — everywhere this guide
says `app.usestratum.dev`, substitute your own instance's origin.

#### Inviting a team

If your instance runs invite-only sign-up (`SIGNUP_MODE = "invite-only"`),
sign in as its `ADMIN_EMAIL` account and open `/admin/invites`. Add each person
by email address or GitHub login, with a note if you like; the list shows
which invites have been used, and an unused one can be withdrawn. An email
invite also emails the person the sign-up link and the quick start, unless you
clear the box; a GitHub invite sends nothing, so tell that person yourself. If
the email failed or got lost, **Resend** on an unused email invite sends it
again, once every 10 minutes at most. The
[deployment guide](https://github.com/stratum-eng/stratum/blob/main/docs/developer/deployment.md#invite-only-sign-up) has the
same steps through the admin API.

#### Feature flags

A few on/off switches can change without a deploy: sign-up mode, the referral
gate, browser analytics, queued AI reviews, plan enforcement, gated pushes, the
per-repository merge object and paused CI checks. Signed in as `ADMIN_EMAIL`,
open `/admin/flags` to see each one's current value and where it comes from
(a stored value or the env var), and change it for the whole instance or for one
org or project. The two that decide who can sign up ask you to type the flag's
name to confirm. Every change is recorded in the audit log. The same is
available to that account's browser session at `GET /api/admin/flags` and
`PUT /api/admin/flags/{name}`; no
API token or agent can call it. Changing a switch for one org and for everyone at
the same moment keeps both changes. When flags are read from Cloudflare Flagship,
the page (and a `warning` in the API's answer) tells you if the flag's rules or
default were changed in Flagship while your change was saved, so you can check it
there. With nothing stored, each switch keeps the value
of its env var, so an instance you don't touch behaves as before. The
[feature flags page](https://github.com/stratum-eng/stratum/blob/main/docs/developer/feature-flags.md) covers the rest.

Self-hosting an unmodified Stratum obliges you to nothing. If you modify it and
other people use your instance over a network, AGPL §13 asks you to offer them
that version's source — one constant, `STRATUM_SOURCE_URL` in `src/version.ts`,
points both the page footer and the `X-Source-Code` response header at your
repository. The code you *host in* Stratum is untouched by this.

## 2. Create or import a project

### Create a fresh project

From the dashboard, click **New project** and pick a name and visibility, or use
the API. The API examples here read your API token (from **Settings → API
tokens**) from `$STRATUM_TOKEN`, which keeps it out of your shell history:

```bash
curl -X POST https://app.usestratum.dev/api/projects \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "my-project", "visibility": "private"}'
```

Projects live under a namespace — `@your-username` for personal projects, or an
org slug for org-owned projects. Org membership grants read access; the org
owner/admin role or membership in a write/admin team grants write access.

### Import an existing repository

Stratum imports from **GitHub, GitLab, and Bitbucket**. Imports run as background
jobs, so large repositories don't block the request:

```bash
curl -X POST https://app.usestratum.dev/api/projects/@you/my-project/import \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://github.com/your-org/your-repo", "branch": "main"}'
```

### Browsing files and READMEs

A project's page shows its README as formatted text, and any Markdown file opens
the same way. Relative links open the file they name, on the branch you're
browsing. An image stored in the repository (PNG, JPEG, GIF, WebP or AVIF) shows
in place, in a README and on its own file page; an SVG shows as a link to its
file.

Each file's raw bytes are at `/@namespace/project/raw/<path>` (add
`?ref=<branch>` for another branch), readable by exactly the people who can read
the project: to anyone else a private project's files are not found. Only those
image types are shown in the browser. Every other file, HTML and SVG included,
downloads instead, so nothing in a repository runs on Stratum's site. Files over
10 MB aren't served there.

### Choose your level of buy-in: layer mode vs. forge mode

You do not have to leave your current forge to use Stratum. The same codebase
supports two modes:

- **Layer mode (minimal buy-in).** Stratum sits between your agents and GitHub.
  Import a GitHub repo and enable **bidirectional GitHub sync**: inbound webhooks
  keep the Stratum project current with pushes and PRs, and outbound sync
  promotes a Stratum change to a GitHub PR. The verdict is posted to the PR as a
  comment and a `stratum/evaluation` commit status when it is opened, and again
  whenever the change is re-evaluated (the comment is edited in place). Agents work through
  Stratum's gates; your team keeps reviewing in GitHub PRs.
- **Forge mode (full buy-in).** Stratum is the source of truth for repos,
  workspaces, and changes. No GitHub required — email magic links mean no
  external accounts at all.

Start in layer mode if you're evaluating; nothing about the change flow below
differs between the modes.

## 3. Write your evaluation policy

Merge gates are configured in a `.stratum/policy.yaml` file at the root of your
repository. Commit it like any other file. Here is a realistic policy for a
TypeScript service:

```yaml
# Evaluators live at the TOP level — not nested under any other key.
evaluators:
  # Bound the blast radius of any single change. Patterns match FILE PATHS
  # in the diff, not file contents.
  - type: diff
    maxFiles: 30
    maxLines: 1000
    forbiddenPatterns:
      - "*.lock"
      - "node_modules/"
      - ".env"

  # Call your existing CI system. secretRef names a project secret (stored
  # in project settings, never in this file) that signs the request, and
  # timeoutMs is capped at 120000 (2 minutes).
  - type: webhook
    url: "https://ci.example.com/evaluate"
    secretRef: WEBHOOK_EVALUATOR_SECRET
    timeoutMs: 120000

  # Hand long-running CI to your own runner and let it report back per job.
  # Stratum POSTs each evaluated revision here and returns at once; the
  # runner reports through a signed callback. See "Check runs".
  # - type: checks
  #   url: "https://ci.example.com/stratum/checks"
  #   secretRef: WEBHOOK_CI_SIGNING_KEY
  #   checks: [lint, test]

  # Run the test suite in a Cloudflare Sandbox. LEFT COMMENTED ON PURPOSE:
  # Sandboxes is a gated beta and its binding is off by default, and this
  # evaluator does not skip when the binding is missing — it returns
  # score 0 / failed. Uncomment only once [[sandboxes]] is enabled.
  # - type: sandbox
  #   command: "npm test"
  #   timeoutMs: 120000
  #   totalBudgetMs: 150000
  #   allowInstallScripts: false

  # AI review of the diff, scored 0.0-1.0. With no `provider` this runs on
  # the instance's Workers AI binding, and omitting `model` uses the default
  # (openai/gpt-6-luna, through AI Gateway); a model id the binding doesn't serve makes
  # this evaluator fail closed. Naming a `provider` runs the review on your own
  # key instead (see below) and then `model` is required.
  - type: llm
    threshold: 0.7
    # provider: anthropic
    # model: claude-sonnet-4-5

merge:
  requiredApprovals: 1
  # Only evaluators that actually run belong here. "sandbox" would block every
  # merge in this project while the Sandboxes binding is absent.
  requiredEvaluators: ["secret_scan", "diff"]
  # Check runs that must have passed. Every name must be declared by a
  # `checks` evaluator above, so this stays commented out with it.
  # requiredChecks: [lint, test]
  allowForce: false
  requireFreshBase: true
  # Sandboxes-only, so also commented out. Unlike the evaluator, this one
  # degrades quietly: with no binding the smoke test is skipped with a warning.
  # postMergeCommand: "npm test"
  # postMergeTimeoutMs: 120000
  # autoRevert: true
```

A malformed policy file **fails closed**: the merge gate blocks rather than
silently falling back to defaults, so a typo in a stricter policy can't quietly
downgrade your governance.

To catch that before it reaches the default branch, check the file first.
`stratum policy check acme/billing` reads `.stratum/policy.yaml` (or the file
you name) and runs the same rules the merge gate uses: YAML syntax, the shape of
`evaluators`, each entry's type, and the per-entry checks that would make the
gate drop an evaluator, such as an `llm` entry naming a provider the instance
doesn't offer or a `webhook` entry with no `url`. Each problem comes back with
its line and column, and the command exits non-zero, so it fits a pre-commit
hook or a CI step. Agents use the MCP tool `stratum_check_policy`, and anything
else can `POST /api/projects/{namespace}/{slug}/policy/check` with
`{"content": "..."}`. Nothing is written, and files over 64 KB are refused.
The API's and the MCP tool's answer also says which policy the project's
changes meet now (see below).

The same fail-closed instinct is why the Sandboxes-dependent entries above are
commented out. `merge.requiredEvaluators` is enforced against the *latest run*
of each named evaluator, and an evaluator whose binding is missing runs and
fails rather than being skipped — so naming `sandbox` on an instance without
Sandboxes makes every change in that project permanently unmergeable. Recovering
means editing `.stratum/policy.yaml`, which is itself a protected config file
requiring a human approval and refusing force-merge. A change counts as editing a
protected config file only when the diff's own file headers name it: a test
fixture or a doc that merely shows a policy file's diff is not one.

### An organization's default policy

A team that imports many repositories doesn't need to commit the same policy
file to each one. An org admin can set one **default policy** for the
organization, and every project of the org whose default branch has no
`.stratum/policy.yaml` (or `stratum.config.json`) of its own is evaluated with
it. A repository's own policy file always wins entirely: the two are never
merged, so a project that commits a file gets exactly that file. Projects in a
personal namespace are not affected, and a default applies only to its own
org's projects.

Set it in one of three places:

- In the browser, the org's **Settings** page (`/orgs/{slug}/settings`, linked
  from the members and activity pages): paste the YAML under **Default policy**
  and choose **Save default policy**, or **Remove default policy**.
- Over the API, `PUT /api/orgs/{slug}/default-policy` with
  `{"content": "..."}`, and `DELETE` to remove it
  ([Organizations API](/reference/endpoints/#default-policy-org-adminsowner)).
- Over MCP, the tool `stratum_set_org_default_policy`, from a connection
  signed in as you that isn't bound to an agent: an agent credential is
  refused, since a person sets the default.

Only org admins can set it, and only as themselves: an agent token, or a
connection bound to an agent, is refused. The YAML is checked with the same
rules and limits as a repository's policy file before it is saved, and an
invalid one is refused with the same message `stratum policy check` would give,
so nothing broken is stored. A default can't declare `deploys`, which belong to
one repository. Everything else a repository file can say, it can say, and the
instance's limits apply to it exactly as they do to a file: it can't do anything
a repository file can't. If it later stops loading (say the instance no longer
offers a provider it names), it blocks merges on those projects until an admin
fixes it, as a broken file would. Every set, change and removal is written to
the org's audit log and listed on the org's activity page.

Three places say which policy applies, in the same words: **This repository's
policy file**, **Your organization's default policy** or **No policy**. They
are the **Policy** line under a change's verdict, the **Gates on this project**
card in project settings, and the answer of the policy check API and
`stratum_check_policy` (`policySource` and `policySourceLabel`).

### The evaluators

- **Secret scan — always on, always blocking.** You don't configure it and you
  can't turn it off. Every change is scanned for API keys, tokens, and other
  credentials; a hit blocks the merge.
- **`diff`** — pure analysis of the change, no code execution. Caps the number
  of files (`maxFiles`, default 20) and lines (`maxLines`, default 500)
  changed, and can reject diffs touching `forbiddenPatterns` or missing
  `requiredPatterns`. Files and lines are read from the diff's own headers and
  markers, so a line of content that looks like a diff header (a test fixture,
  a doc showing a diff) is counted as a changed line, never as a file.
  **Patterns match file paths, not file contents** — `*`
  is a wildcard and anything else is a substring match, so `node_modules/`
  works and `console.log(` matches nothing. The verdict is **scored, not
  binary**: each violation costs 0.25 off a 1.0 score, and the evaluator
  passes at `minScore` — so under the default 0.7, a *single* violation
  (0.75) still passes and it takes two to fail. Set `minScore` above 0.75 if
  any one violation should block. Cheap, fast, and the first line of defense
  against runaway agent edits.
- **`webhook`** — POSTs the change to an external URL (your existing CI) and
  waits up to `timeoutMs` (default 10s, capped at 120s) for a verdict.
  `secretRef` names a project secret whose value signs the delivery so your CI
  can verify it; a missing or empty one fails the evaluation closed. The older
  literal `secret` field still works but is deprecated: it is readable by
  anyone with repository read access. See
  [the signing secret](/guides/ci-integration/#the-signing-secret).
- **`checks`** — for CI that takes minutes, or reports per job. Stratum POSTs
  each evaluated revision to `url`, signed with the project secret `secretRef`
  names (required here; a literal `secret` is refused), and returns
  immediately. Your runner then reports each name in `checks` as `running`,
  `passed`, `failed` or `errored` through a signed callback. Unlike every
  other entry it is **not scored** and does not affect whether a change is
  accepted; it gates the merge only through `merge.requiredChecks`. A check
  that has not finished by `deadlineMs` (default 30 minutes) becomes
  `errored`. See [Check runs](/guides/checks/).
- **`sandbox`** — **needs the Sandboxes beta, which is off by default
  everywhere, including the hosted instance.** `[[sandboxes]]` is commented out
  in `wrangler.toml`, so unless you self-host, have Sandboxes access, and
  uncomment the binding, this evaluator is unavailable — and *unavailable does
  not mean skipped*: it is substituted with an evaluator that returns score 0 /
  failed, so it drags the aggregate verdict down, and listing it in
  `merge.requiredEvaluators` blocks every merge in the project. Where the
  binding *is* enabled it materializes the workspace tree at the evaluated
  commit into a fresh Sandbox and runs `command` (default `npm test`), passing
  or failing on exit code. `timeoutMs` and `installTimeoutMs` bound the scored
  command and the dependency install separately (defaults 60s and 90s, each
  clamped to 1s–120s); `totalBudgetMs` (default 150s) bounds their
  *sum* — each phase gets `min(configured, budget remaining)`, and running out
  fails the evaluation instead of hanging. Dependency installs pass
  `--ignore-scripts` by default, since the evaluated tree is untrusted code an
  agent wrote and a `preinstall`/`postinstall` would otherwise run before any
  human review; set `allowInstallScripts: true` if your build genuinely needs
  them (native modules, a `prepare` step) — the usual symptom of leaving it off
  when you need it is *not* a failing install, but a native module that
  installs unbuilt and then fails when the test command loads it.
- **`llm`** — sends the diff to an LLM for review against your criteria.
  `model` picks the reviewer (default: `openai/gpt-6-luna`. A Workers AI model, such as
  `@cf/meta/llama-4-scout-17b-16e-instruct`, runs on the **Workers AI binding** itself; a
  third-party model in the binding's catalog, such as the default, runs through AI Gateway and is billed to the account's
  Cloudflare credits, so the operator must have credits loaded. It uses the gateway named by the
  Worker variable `REVIEW_AI_GATEWAY_ID` when one is set, and otherwise the account's `default`
  gateway, which Cloudflare creates on first use, so its limits and logs are the `default`
  gateway's. One exception to the billing: if that gateway stores an OpenAI key under the
  `default` alias, the call uses that key and is billed by OpenAI to that key's account, not
  to the Cloudflare credits); `threshold` is the minimum passing score
  (0.0–1.0); `maxDiffChars` bounds how much diff one call sends (default
  24,000, clamped to 1,000–100,000); `maxReviewChars` bounds how much diff the
  whole review reads across its calls, the review's cost ceiling (default eight
  times `maxDiffChars`, clamped to between one and twelve times it and to
  1,000,000); `ignore` lists globs for files the review leaves out (see below);
  `defaultIgnore: false` turns the built-in list of left-out files off, so only
  `ignore` decides what is left out (see below);
  `timeoutMs` is how long each call may take (default 30s, or 90s when the entry names no
  `model`, since the default model reasons before it answers;
  clamped to 1s–120s; on an instance that runs AI reviews in the background, a
  value of 120s means "as long as the background review's time budget allows") — a model that has not answered by then **fails closed**,
  score 0 (a model that reasons before it answers can take longer than the
  default on a large diff, so raise `timeoutMs` if you name one); `maxOutputTokens` is how many tokens each answer may use (default 3,000, clamped to 500–32,000), and a model that reasons before it answers spends its reasoning from the same budget, so raise it if you name one; `reasoningEffort` (`none`, `low`, `medium` or `high`) sets how hard such a model thinks, on Workers AI, OpenAI-compatible providers and Anthropic, where `none` means `low` (unset, the model's own default); `contextChars` turns on repository context and bounds how much each call carries beside its diff (off by default; 24,000 is a good value; clamped to 0–100,000; see below); `explore: true` lets the reviewer read the repository itself before its verdict (off by default; see below); `block: [blocker]` (or `[blocker, major]`) makes the review pass or fail on findings of those severities alone, not its score (unset, blocker and major findings and a score under `threshold` fail the change; see [Which findings block](/guides/code-review/#which-findings-block)); `advisory: true` makes the review advisory: it still runs, posts its findings and counts toward the spend caps, but its verdict never fails the change, and its reason starts "Advisory, would have failed:" or "Advisory, would have passed:" so you can see what a blocking review would have decided before you make it one; the change page and the pull request's evaluation comment show it as "advisory · would pass" or "advisory · would block", never a plain pass, and any review that produced no verdict (a timeout, a provider error, a used-up allowance) as "didn't finish", with no score, the reason in plain words and the files in the parts that got no verdict; a review that would have failed also adds that reason to the change's own, which `git push` and the change page show, and one that failed without reading the change (a timeout, say) leaves earlier review threads on the pull request open (off by default); `provider` runs the review on your own key instead of the
  instance's binding (see [Bringing your own model key](#bringing-your-own-model-key)).
  An unavailable model or unparseable verdict fails closed. Token usage is
  recorded on the change as a cost record — the counts the provider reports,
  or an estimate marked as estimated when a response omits them.

  **A diff is never truncated.** One larger than `maxDiffChars` is reviewed in
  parts, up to twelve calls, four at a time, and every part has to pass. The
  review leaves out lockfiles (`package-lock.json`, `yarn.lock`, `go.sum` and
  the like), generated files (`worker-configuration.d.ts`, `*.min.js`, `*.map`,
  snapshots) and vendored or built code (`vendor/`, `node_modules/`, `dist/`),
  plus anything your `ignore` globs match; a glob with no `/` matches the file
  name in any directory, one ending in `/` a directory, and a `**` path
  segment (`docs/**`, `**/gen/`) crosses directories. A repository that keeps
  hand-written code under `dist/` or `vendor/` can set `defaultIgnore: false`
  to turn the built-in list off: the review then leaves out only what `ignore`
  names, so `ignore` becomes the project's own list, or, left empty, nothing
  is left out (see [Files the AI review leaves out](/guides/code-review/#files-the-ai-review-leaves-out)).
  Only `false` turns the list off. Nothing under `.stratum/` or `.github/` is ever left out. The
  rest is read most important first: `.stratum/`, `.github/`, migrations and
  security-sensitive code, then `src/`, other code, tests, config and docs.
  Each part is sized to fit one call with its line numbers, so every line the
  reviewer reads carries its number in the new file. The one exception is a
  file whose header alone leaves too little room in a call: that piece goes in
  a call of its own without numbers. A docs file (Markdown, a changelog entry,
  an OpenAPI file) goes in the part with the code it names or shares path
  words with, when that part has room and the plan leaves no file unread and
  takes no extra call, so a doc that disagrees with its code is seen beside
  it. When the code's part is full, the doc goes in the first part with room. A
  file larger than one call is split at hunk boundaries, and each part that
  holds only some of it is told so: a finding that calls such a file
  truncated, unterminated or invalid JSON at the line where its part stopped
  is dropped, since the reviewer never saw the whole file. The reviewer sees
  only the changed lines and a little context, so it is told not to call a
  name undefined just because its declaration is out of view, and a finding
  that still does is checked against the file at the change's commit: it is
  dropped when the file declares or imports that name at its top level
  (also as a later name in `const a = 1, logger = make()`). The
  check itself sends nothing more to the model, and a finding about a
  declaration the change really removed is kept. At most 20
  files are read for this check in one review; findings in any further file
  are kept as they are. The verdict's reason
  says which files were reviewed and which were left out. When `maxReviewChars`
  runs out before every file is read, the review **fails**: its reason starts
  "Partial review, a person must review the rest" and names the files nobody
  reviewed, so a large change is never passed on a part of it. A change made
  only of left-out files gets no model call, and the reason says so; it passes
  unless something else blocks it, such as a [named check](/guides/code-review/#named-checks)
  in `error` mode, which has nothing to be answered from.

  **The reviewer can read the code around the change, not only the diff.** Set
  `contextChars` (for example `contextChars: 24000`) and each call also
  carries, read from the change's own commit: the rule sections of
  your repository's `AGENTS.md` (or `CLAUDE.md`), such as its conventions and
  rules, at most 6,000 characters; each changed code or config file, whole when
  it is up to 400 lines, otherwise the declarations that enclose each change;
  the code elsewhere that uses what the change edits, adds or removes (its
  callers first, then the tests that exercise it), found by searching the
  repository at that commit for those names in files that import the changed
  module, and in the changed files themselves; and the definitions of what the
  change uses from other files, found from its relative imports. Docs and the
  files the review leaves out are not read. A call gets about as much context
  as diff, never less than 12,000 characters and never more than
  `contextChars`; the code around each change goes first, with 40% kept for
  callers and tests until they are placed, and what does not fit is left out.
  The search for callers reads at most 1,500 files and stops after five
  seconds, nearest the change first; files over 512 KB are skipped. Every
  line carries its line number, so findings point at the right line. If the
  files cannot be read, the review goes on with the diff alone. It is off by
  default because on Stratum's own review evals it has not yet found more
  problems, and it adds about half again the tokens each review reads.

  **The reviewer can also read the repository itself.** Set `explore: true`
  and, before it answers, the reviewer may ask to read a file or a range of
  its lines (at most 200), search the repository for a word or phrase (at most
  30 matching lines) or list a directory, all at the change's own commit. It
  gets, for each part of the review, at most three rounds of at most six
  requests, twelve and 30,000 characters of results in all, and must give its
  verdict after the last; every round is another model call, each allowed its
  own `timeoutMs` and metered like the first. A review that explores may take
  up to four times as long as one that does not, and never more than ten
  minutes. Files the review leaves out (lockfiles, generated and vendored code,
  your `ignore` globs, but never `.stratum/` or `.github/`) are not read, and a
  read that fails is reported to the reviewer rather than failing the review. It is off by default while
  Stratum's review evals measure whether it finds more problems.

  The reviewer sees the change's title and description as well as the diff,
  marked as the author's own text, so it can judge whether the change does what
  it says. It answers with **findings**: each names a file and line, a severity
  (`blocker`, `major`, `minor` or `nit`), a category and how confident it is.
  The review **fails** when any finding is a `blocker` or `major` with
  confidence 0.7 or more, or when its score is below `threshold`; other findings
  are reported without blocking. Findings are listed on the change page and in
  the pull request comment, most severe first, the first ten in the open and
  the rest folded. Each call asks the model for up to `maxOutputTokens` output tokens.
  **A policy may declare at most one `llm` entry** — a second one is a
  merge-blocking policy error, because the two entries cannot both be the
  configuration in force.

  Those seven keys are the *only* keys this entry accepts. It is a whitelist:
  anything else you write here — including `baseUrl` — is ignored with a
  warning in the instance's logs and never reaches the reviewer. There is
  deliberately no way for a policy file to name an endpoint; a project may
  only select a provider the operator has already configured.

  To tell the reviewer your project's own rules, use `.stratum/review.md` or
  a top-level `review:` block, not this entry: see
  [Teaching the AI review your project's rules](/guides/code-review/#teaching-the-ai-review-your-projects-rules).

Evaluators run **off the request** on an instance with an evaluation queue
(the hosted instance has one): opening a change returns at once with the change
`evaluating`, and the verdict lands a few seconds to a few minutes later — use
the change page's **Refresh** link to see it. A change cannot merge, and cannot
be approved, while it is `evaluating`; you can still request changes, and that
request stands even if the evaluation then passes. Every evaluator runs under its own deadline (its configured
timeout plus a short grace; for `llm`, three waves of `timeoutMs`, since a large
diff is reviewed in up to twelve calls four at a time, plus 10 seconds; with
`explore: true`, four times the three waves, capped at 10 minutes, plus the same
10 seconds, so 6 minutes 10 seconds at the default `timeoutMs`), so one
that hangs fails closed on its own and the rest still report. See [ADR 009](https://github.com/stratum-eng/stratum/blob/main/docs/adr/009-asynchronous-evaluation.md).

**Re-evaluating reviews only what is new.** After a follow-up push, the `llm`
evaluator reads only the commits since its last finished review, and re-checks
the findings it left open; see
[Follow-up pushes](/guides/code-review/#follow-up-pushes-are-reviewed-as-their-new-commits).

**Only the newest run counts.** Re-evaluating a change that is still
`evaluating` replaces the run in progress: a run still waiting in the queue is
dropped, and one already building its diff stops before any evaluator runs, so
nothing is spent on a verdict that would be thrown away.

A policy may declare **at most 16 `evaluators:` entries**; more than that is a
policy error and blocks merges, the same as any other unusable entry. (The
`deploys:` list has the same cap, for the same reason: one merge must not turn
into an unbounded number of external calls.)

Two top-level knobs sit alongside `evaluators`: `requireAll` (default `true`)
makes the aggregate verdict demand every evaluator pass — set it to `false` to
pass when any one does — and `minScore` (default `0.7`, clamped to 0–1) is the
per-evaluator pass threshold the `diff` and `sandbox` evaluators score against.

A third, `evaluateOnPush` (default off), evaluates a change again on its own
whenever its workspace is pushed to. With `evaluateOnPush: true` on the base
branch, a push to the workspace of an open change starts an evaluation of the
new revision, charged as if the change's author had asked for it. It is read
from the base branch only, so a change can't turn it on for itself, and only a
literal `true` turns it on. A push whose revision was already evaluated, or
that arrives while the change is being evaluated, starts nothing, so each push
costs at most one evaluation. It needs the instance's evaluation queue; without
one, pushes evaluate nothing and changes are evaluated on request as before.

A fourth, `promotion.openAs`, decides how a promoted change's pull request
opens: `draft` (the default) or `ready_when_gates_pass`, which opens a change
whose gates passed ready for review, even when an agent promotes it. Like
`evaluateOnPush` it is read from the base branch only. See
[Reading the change page](/guides/code-review/#reading-the-change-page).

### Bringing your own model key

By default the `llm` evaluator runs on the instance's Workers AI binding, and
the operator pays for the tokens. A project can instead run the merge gate on
its own account — its own provider, its own model, its own bill.

It takes two things, and both are deliberate:

1. **The operator configures the provider.** A named allowlist lives in the
   instance's `LLM_PROVIDERS` variable; each entry has a `name`, a `kind`
   (`anthropic` or `openai-compatible`), and the `baseUrl` for that endpoint.
   Self-hosting? That variable is yours to set. Unset — the default — the
   binding is the only option and everything below is inert.
2. **The project stores the key.** The credential goes in the project's secret
   store, the same one deploys use (*Project → Settings → Deploy secrets*, or
   `PUT /api/projects/{namespace}/{slug}/secrets/{name}`), under the name
   derived from the provider: provider `anthropic` reads `ANTHROPIC_API_KEY`,
   provider `my-gateway` reads `MY_GATEWAY_API_KEY`. Only a project admin who
   is not an agent may write it, and no route, log line or evaluation reason
   ever reads it back.

Then name the provider in the policy:

```yaml
evaluators:
  - type: llm
    provider: anthropic
    model: claude-sonnet-4-5
    threshold: 0.7
```

**`model` is required whenever `provider` is set.** The default model id is a
Workers AI one and would fail every call against any other endpoint, so a
provider entry that does not name its model is rejected rather than guessed at.

**Everything here fails closed, and never falls back to the instance's
binding.** A provider name the instance has not configured, a missing or
undecryptable key, an instance with no `DEPLOY_SECRET_KEY`, a provider that
answers with a redirect — each one fails the `llm` gate with a reason naming
which of them it was, and none of them quietly moves your review back onto the
operator's account. The corollary is worth planning for: a policy that names a provider
this instance does not have is a **policy error, and policy errors block
merges**.

Two more consequences to know before you switch:

- **Any project *writer* can spend your credit** by opening changes. BYOK moves
  the token bill to your provider account; it does not add an approval step in
  front of it.
- **On a hosted instance, your own key lifts the token allowance and nothing
  else.** The evaluation rate ceiling below is independent of who is billed for
  tokens: it bounds evaluation and Worker capacity, which are the operator's
  no matter who owns the model account.

### Usage limits on a hosted instance

Self-hosted, there are no limits: the whole metering path is inert unless the
operator has configured a billing service, and every allowance reads as
unlimited. On a hosted instance the shape is:

- **A monthly token allowance**, plus monthly sandbox time and deploy counts.
  Only platform-billed usage counts against it — spend on your own provider key
  is billed by that provider and is tracked separately.
- **An hourly ceiling on evaluations**, which bounds burst rather than spend.
  **Bringing your own key does not lift it.**
- **An allowance follows the person, not the project.** By default it is checked
  against whoever ran the evaluation (an agent spends its owner's), so it is the
  same allowance whether you work in your own namespace or an organization's, and
  creating another organization does not hand you a fresh one. The one exception
  is an organization on a plan that pools: there the organization is the subject
  and its members draw on its allowance rather than their own. An organization
  the billing service has never heard of is not that — pooling has to be
  positively granted, or creating an organization would be the reset this rule
  exists to close.

You can see all of it — consumption, allowance, and when the period resets — at
`/settings/usage`, or over MCP with `stratum_get_usage`. Crossing 80% of a meter
raises a banner and sends one email. Where an operator has switched enforcement
on, an exhausted allowance surfaces as a **failing gate** on the change that hit
it — never as a skipped one — naming what ran out, when it resets, and both ways
out. An operator who has not switched it on records the same decisions and
admits every one of them, which is how a new limit gets measured before it
blocks anything.

### The merge protections

Everything under `merge:` is branch protection, enforced at the merge step:

- **`requiredApprovals`** — how many **human** approvals a change needs before
  it can merge. Agent approvals never count (see the invariant below).
- **`requiredEvaluators`** — evaluator types whose *latest run* must have
  passed. A change with a failing required evaluator cannot merge.
- **`requiredChecks`** — [check-run](/guides/checks/) names whose *newest run for
  the evaluated revision* must be `passed`. A check that is missing, `queued`,
  `running`, `failed` or `errored` blocks the merge, so a runner that never
  reports can never let a change through. Each name must be declared by a
  `checks` evaluator or be a step in [`.stratum/ci.yaml`](/guides/ci/); a name
  nothing declares, or a value that is not a list of names, makes the policy
  file invalid and blocks every merge until it is fixed. Steps in
  `.stratum/ci.yaml` are required without being listed here.
- **`allowForce`** — force-merge is **deny-by-default**. The `?force=true`
  override is rejected unless the policy explicitly sets `allowForce: true`.
  Leave it off (or set it to `false`, as above) unless you have a specific
  break-glass need.
- **`requireFreshBase`** — when true, a change whose recorded base is behind
  the project HEAD is rejected with `409 STALE_BASE`; re-evaluate on the new
  base first. Independently of this flag, a merge is always rejected if the
  workspace advanced after it was evaluated (`409 STALE_WORKSPACE`) — you can
  never merge commits the evaluators didn't see.
- **`postMergeCommand`** + **`postMergeTimeoutMs`** — a smoke command run in a
  Cloudflare Sandbox against the merged HEAD (e.g. `npm test`), with a default
  timeout of 60 seconds. This needs the same Sandboxes beta binding as the
  `sandbox` evaluator, but unlike the evaluator it fails *open*: with no binding
  the check is skipped with a log warning and the merge stands, so a policy that
  sets it on an instance without Sandboxes is silently getting no smoke test.
- **`autoRevert`** — if the post-merge command fails, Stratum lands a forward
  revert commit, marks the change `reverted`, and emits a `change.reverted`
  event. On by default when a `postMergeCommand` is set.

### Freezing merges

A project admin can stop every merge into a project for a while, for example
during a cutover or a rollback, when a merge would put the project ahead of
the history being moved or restored. In the project's **Settings**, under
**Merge freeze**, give an optional reason and choose **Freeze merges**. Or:

```bash
curl -X PUT https://app.usestratum.dev/api/projects/@acme/widgets/merge-freeze \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"frozen": true, "reason": "Rollback in progress"}'
```

While merges are frozen:

- Every merge into the project is refused with `409 MERGE_FROZEN`: from the
  change page, the API, the CLI, the batch merge and `stratum_merge_change`
  alike, with or without `force`. The refusal says why, in the admin's words.
- The change page says who froze merges and when, in place of the **Merge
  change** button.
- Everything else works as usual. Changes can still be opened, evaluated,
  reviewed and promoted.

Choose **Lift the freeze** in the same place, or send `{"frozen": false}`, to
open merging again. Only a project admin can freeze or lift merges, signed in
or with a personal API token: agents and editor connections (OAuth grants)
cannot, so an agent can never lift a freeze to merge its own change. Both are
recorded in the audit log, as `project.merge_frozen` and
`project.merge_unfrozen`. See the
[API reference](/reference/endpoints/#merge-freeze).

## 4. Register an agent identity

Agents are not shared service accounts — each one is a first-class identity.
Create one in **Settings → Agents**, signed in. The API route,
`POST /api/agents`, takes a browser session or the legacy API key; a scoped API
token (from **Settings → API tokens**) is refused with `403 SESSION_REQUIRED`,
because an agent token never expires and must not outlive the credential that
minted it. See the [Agents API](/reference/endpoints/).

This returns an **agent token** (`stratum_agent_...`). Two things to
know about its scope:

- The token is **bounded by the owning user**: the agent inherits your project
  access (including org access) and nothing more. Agent tokens do **not**
  expire and carry no read/`read_write` scope of their own. Within that
  inherited access an agent can read, fork workspaces, commit, open changes,
  comment, open issues, and promote an **accepted** change to a GitHub pull
  request — but the **deciding** endpoints require a user identity and refuse an
  agent token outright: review verdicts (approve *and* request changes), merge,
  reject, re-evaluate, and issue triage (edit/close). Promotion is not one of
  them: a change can only be promoted after its gates have passed, and whether
  the pull request merges is still decided on GitHub. The exceptions are a
  change that touches `.github/` (its workflows would run with the repository's
  secrets as soon as the pull request opened) or the merge-protection config: a
  person has to promote those from the change page, signed in. A read-write scoped
  API token or an `mcp:write` OAuth connection (an MCP client, the CLI) acting
  for that person is refused too, and one without write scope cannot promote at
  all; the legacy account-wide `stratum_user_` key is not. Session-only endpoints (creating and revoking tokens)
  are out of reach for agent tokens as for scoped ones — the lone exception,
  `rotate-token` accepting the legacy credential, is covered in the
  [authentication reference](/reference/authentication/). Revoke an agent token
  by deleting the agent from the
  settings UI (or `DELETE /api/agents/{id}`); that is the only way to retire
  it.
- All writes made with an agent token are attributed to the agent in
  **provenance** — merged changes record which agent and which model produced
  them, not just which human owned the token.

### The human-approval invariant

Reviews (approve / request changes) are **human-only**. An agent token cannot
approve any change — not its own, not another agent's. This holds across every
surface (REST API, CLI, MCP): if your policy sets `requiredApprovals: 1`, a
human must look at the change before it merges. There is no configuration that
relaxes this.

The reference agent in [`agent/`](https://github.com/stratum-eng/stratum/blob/main/agent/README.md) shows the intended
shape: it creates its own identity, forks a workspace, asks Claude for edits,
commits, and opens a change — then stops. Review and merge stay on the platform.

## 5. The change flow

Every contribution — human or agent — follows the same path:

```text
workspace  →  commit  →  change (evaluation runs)  →  review  →  merge
```

1. **Fork a workspace.** A workspace is an isolated fork of the project — the
   equivalent of a branch, with its own git remote.

   ```bash
   stratum workspace create @you/my-project --name fix-n-plus-one
   ```

2. **Commit.** Commit files to the workspace via the CLI (`stratum commit` sends
   your staged files), the API, or `git push` to the workspace remote (see
   section 6).

   ```bash
   stratum commit --project @you/my-project --workspace fix-n-plus-one -m "Fix N+1 query"
   ```

3. **Create a change.** A change is Stratum's merge proposal (a PR, roughly).
   Creating it runs your full evaluation policy. On an instance with an
   evaluation queue (the hosted one has one) it comes back `evaluating`, and each
   gate's verdict lands when the run finishes; pass `--wait` to block until then.

   ```bash
   stratum change create --project @you/my-project --workspace fix-n-plus-one --wait
   stratum change show chg_xxxxx   # eval evidence + costs
   ```

4. **Review.** A human approves or requests changes; this moves the change's
   state machine. Agents cannot perform this step.

   ```bash
   stratum change review chg_xxxxx --verdict approve --comment "LGTM"
   ```

5. **Merge.** The default is a **true three-way merge commit** (`--squash` /
   `strategy: "squash"` opts into a squash), serialized per-project through a
   Durable Object merge queue so there are no races. The merge is rejected if a
   required evaluator is failing, approvals are short, the base is stale
   (`requireFreshBase`), or the workspace moved since evaluation. A conflicting
   three-way merge is refused with `409 MERGE_CONFLICT` and a conflict id rather
   than silently falling back to a squash. A squash replaces the project's files
   with the workspace's, so it is refused with `409 WORKSPACE_BEHIND` when the
   workspace lacks the project's latest commits; bring the workspace up to date
   or merge three ways. If a `postMergeCommand` is configured
   *and* the Sandboxes binding is present, it runs against the merged HEAD and a
   failure auto-reverts.

   ```bash
   stratum change merge chg_xxxxx
   ```

### What a merged change carries

Every merged change keeps:

- **Provenance** — the author (human or agent), the model and prompt hash
  snapshotted at change creation, and the evaluation score, per merged commit.
- **Evaluator evidence** — the full per-evaluator results (score, findings,
  duration), linked by change and browsable in the UI.
- **Cost records** — resource usage per change: LLM tokens (as the provider
  reported them, or an estimate marked as such), sandbox execution time, and
  git operations.

If a change was linked to an issue, the issue auto-closes on merge.

## 6. Connect your tools

### CLI — `@stratum-eng/cli`

The CLI wraps the full REST API: projects, workspaces, commits, changes
(including review and merge), issues, and activity. It is not yet published to
npm — install it from the `cli/` directory of the repo:

```bash
git clone https://github.com/stratum-eng/stratum.git
cd stratum/cli && npm install && npm run build
npm link   # puts the `stratum` binary on your PATH

stratum login          # opens your browser; no token to create or paste

# Headless (CI, containers), where there is no browser:
# stratum login --host https://app.usestratum.dev --key stratum_user_xxxxx
# or: export STRATUM_HOST=... STRATUM_API_KEY=...   (env overrides the config file)

stratum status        # who am I
stratum projects      # list your projects
```

See [the CLI guide](/guides/cli/) for the full command reference, configuration, and
the commit path's limits.

### MCP server — `/mcp`

Stratum serves MCP from the Worker itself, so **any** MCP-capable agent or
editor (Claude Code, Cursor, Zed, Copilot, custom agents) reaches the eval-gated
change flow with nothing to install.

How much of that flow depends on the credential. An OAuth grant with `mcp:write`
— or a `stratum_user_` token with write access — gets all of it: read files,
fork workspaces, commit, create changes (with each gate's verdict returned),
review, merge, and track issues. An `mcp:read` grant reads only. An **agent
token** can read, fork, commit and open a gated change, but never review, merge
or reject: those are human decisions, and that is the point.

Claude Code:

```bash
claude mcp add --transport http stratum https://app.usestratum.dev/mcp
```

Any MCP client that supports remote servers:

```json
{
  "mcpServers": {
    "stratum": {
      "type": "http",
      "url": "https://app.usestratum.dev/mcp"
    }
  }
}
```

Replace the host with your own instance if you self-host. The first tool call
opens your browser to sign in and approve a consent screen; the client registers
itself and manages tokens from there, so no Stratum credential is ever pasted
into an editor's config. Revoke access from **Settings → Connected
applications**. A headless client with no browser can send a `stratum_user_` or
`stratum_agent_` token as a bearer token instead.

All governance invariants hold over MCP exactly as over REST: agent tokens can't
submit review verdicts, merge, or reject, failing evaluators block merges, and
provenance is recorded. See [the MCP server guide](/guides/mcp/) for the full tool
reference, the OAuth details, and exactly what each credential kind may do.

### Plain git over smart HTTP

Stratum projects and workspaces are real git remotes. Authenticate with your API
key as the HTTP Basic password (username is ignored) — when prompted, or via a
[git credential helper](https://git-scm.com/docs/gitcredentials). Don't embed
the key in the URL: it ends up in shell history and `.git/config`.

```bash
# Clone a project (read) — enter your API key at the password prompt
git clone https://app.usestratum.dev/@you/my-project.git

# Clone AND push to a workspace (read + write)
git clone https://app.usestratum.dev/@you/my-project/workspaces/fix-n-plus-one.git
cd fix-n-plus-one
# ...edit, commit...
git push
```

Note the asymmetry: a push to the **project** URL does not update `main`
directly — a direct push to a protected ref would bypass the evaluation gate.
The push is answered in-protocol: each ref reports `remote rejected` with the
reason, and on instances with gated push enabled, a single-ref push to `main`
lands your commits on a server-managed workspace and opens an eval-gated
change whose id is streamed back in the push output. Otherwise, push to a
**workspace** remote and open a change as usual.

### Project webhooks

A project webhook POSTs a JSON payload to your URL for each event it subscribes
to (a change merged, an issue opened, a deployment failed, and so on). Project
writers add them on the project's **Webhooks** page (`/@you/my-project/webhooks`)
or through the [API](/reference/openapi/). The URL must be a public `https://`
address; private, loopback and link-local addresses are refused, and are checked
again before every delivery. A webhook added with an `http://` URL before
December 22, 2026 no longer delivers: each attempt is recorded as failed with
the reason. Add a new webhook with its `https://` URL and delete the old one.

A webhook belongs to its project, not to the person who added it. When that
person leaves the org, is removed from it, or has their account deactivated,
the webhook keeps delivering, and the project's writers can still change or
delete it on the **Webhooks** page. The org's admins see every such webhook on
the org's members page, under **Webhooks from former members**. The email about a paused webhook (below)
goes only to its creator while they can still write the project, so after
they leave, a pause shows on the Webhooks page alone.

Each delivery carries these headers:

| Header | What it is |
|---|---|
| `X-Stratum-Event` | The event type, such as `change.merged` |
| `X-Stratum-Delivery-Event` | The event's id. The same on every attempt, so use it to drop a repeat |
| `X-Stratum-Delivery-Attempt` | `1` for the first attempt, up to `5` for the last retry |
| `X-Stratum-Signature` | `sha256=` and the HMAC-SHA256 of the body, keyed with the webhook's signing secret |

The signing secret is shown once, when you create the webhook or regenerate the
secret. Every attempt, retries included, is signed with the secret the webhook
has at that moment.

**The body.** Every JSON delivery has the same envelope: `id` (the event's id),
`type`, `project`, `actorType` (`user`, `agent` or `system`), `actorId` when
there is one, `createdAt`, and the event's own fields in `payload`. The events a
webhook can subscribe to are:

| Event | When | `payload` |
|---|---|---|
| `change.created` | A change is opened | `changeId`, `workspace`, `title` when the change has one |
| `change.evaluated` | Its gates give a verdict | `changeId`, `score`, `passed`, `title`, and on a failure `blockingGate`: the evaluator type of the gate that blocked it, such as `secret_scan`, `llm` or `checks` (left out when the run could not finish) |
| `change.promoted` | The change is linked to a new pull request on GitHub | `changeId`, `pullRequestNumber`, `pullRequestUrl`, `title` |
| `review.findings_posted` | A review with findings is posted to the change's pull request | `changeId`, `pullRequestNumber`, `count`, `reviewer` (`stratum_review` or `agent_review`), `title` |
| `change.merged` | The change merges, in Stratum or on GitHub | `changeId`, `commit`, `title`; `via: "github"` and `githubMergedBy` for a GitHub merge |
| `change.rejected`, `change.reverted`, `change.commented`, `change.reviewed` | The change is rejected, reverted after a post-merge check, commented on, or reviewed | `changeId`, and `revertCommit` or `verdict` |
| `project.created`, `project.imported`, `workspace.created`, `sync.completed` | Project and workspace activity | Nothing, `sourceUrl` for an import, `workspace`, or `commit` for a sync |
| `issue.opened`, `issue.commented`, `issue.closed` | Issue activity | `issueNumber`; `title` when opened or closed; `changeId` when a change closed it |
| `deployment.requested`, `deployment.succeeded`, `deployment.failed` | A deployment's progress | `deploymentId`, `name`, `target`, `commit`; `changeId` when a change asked for it, `url` on success, `reason` on failure |
| `mirror.diverged`, `mirror.failed`, `branch.resynced` | The push mirror stops, or an admin resyncs a branch | `repo` and `reason`; for a resync, the branch, its old and new tips and the commits it took in |

`title` is the change's title as its author wrote it, left out when it has
none. `change.promoted` fires once per pull request: pushing a new revision to
the pull request a change already has does not send it again, while promoting
after that pull request was closed opens a new one and does.
`review.findings_posted` carries the number of findings only, never their text,
file or line, and fires only for a review that posted something new: findings
already on the pull request are not posted, or counted, again.

**Retries.** A delivery that fails with a network error, the 10-second timeout,
a `5xx`, `408` or `429` answer is tried again for that webhook alone: after about
1 minute, 5 minutes, 30 minutes and 2 hours, so 5 attempts in all. Any other
`4xx`, and a redirect (redirects are never followed), is not retried. A webhook
deleted or turned off before a retry is due is not called again. Each attempt
is its own row in the webhook's **Recent deliveries**, marked with its attempt
number.

**Pausing.** When 20 events in a row fail to reach a webhook (an event counts
once, after its last attempt), Stratum turns the webhook off, records why in the
audit log, and the Webhooks page shows it as **Paused after repeated failures**.
A delivery that gets through in between starts the count again. If you created
the webhook and have change emails turned on in Settings, you also get one
email about it; it names the receiver's host, not its full URL. Fix the
receiver, then press **Resume**: the webhook is active again and its count
starts from zero. Events that happened while it was paused are not sent.

#### Send events to Slack or Discord

Paste a Slack or Discord incoming webhook URL as the payload URL and Stratum
posts a short, readable message there instead of its JSON. The format comes
from the URL, and the Webhooks page shows it next to each webhook as **Slack
message**, **Discord message** or **JSON**:

- `https://hooks.slack.com/services/...` gets a Slack message.
- `https://discord.com/api/webhooks/...` or
  `https://discordapp.com/api/webhooks/...` gets a Discord message.
- Any other address, including one that only looks similar, gets JSON.

A chat webhook gets one line, with a link to the change, when a change is
opened, when its evaluation passes or blocks it, when it is promoted to a pull
request on GitHub, when review findings are posted to that pull request, and
when it merges (in Stratum or on GitHub). Other events are not sent to it, and
are not counted as failed deliveries. The line names the project, the change's
title, the workspace for an opened change, the gate that blocked it, the pull
request's number, how many findings were posted, and who merged it for a
GitHub merge; it never holds code, a diff, a finding's text or a secret. For
example:

> Change “Fix the login redirect” in @acme/web was blocked by evaluation (Secret scan): View change

Titles and names are escaped so they can't mention `@channel`, `@everyone` or
anyone else, or add a link of their own. An address in them, such as
`https://example.com` or `example.com`, gets an invisible zero-width space after
each `:` and `.`, so Slack and Discord show it as text rather than a link. The
link, always to the change in Stratum, appears only when the instance's
`APP_URL` is set.

Chat messages are not signed and carry none of the `X-Stratum-*` headers, since
Slack and Discord don't check them; the webhook keeps its signing secret, unused.
Retries and pausing work as above.

## Where to go next

- [Code Review](/guides/code-review/) — comment threads, line anchors, and verdicts
- [Issues](/guides/issues/) — the built-in tracker, and linking issues to changes
- [CI Integration](/guides/ci-integration/) — bring your own CI via the webhook evaluator
- [FAQ](/guides/faq/) — common questions, including honest current limitations
- [Importing from GitHub](/guides/importing/) — import and sync details
- [Troubleshooting](/guides/troubleshooting/) — common issues
- [API reference](/reference/openapi/) — the complete REST surface
