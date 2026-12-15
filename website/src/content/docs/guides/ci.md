---
title: "First-party CI"
description: "First-party CI: commit a .stratum/ci.yaml and Stratum runs each step in a fresh, network-restricted container and gates the merge on it — the file format, what a job can reach, results and logs, the merge gate, and deploying the executor when self-hosting."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/ci.md"
---

Stratum can run a project's own lint, type-check and test commands for every
change, and gate the merge on them, without you operating a CI system. You
commit a `.stratum/ci.yaml` listing named steps; Stratum's **CI executor** runs
them in a fresh container for each evaluated revision and reports each step as
a [check run](/guides/checks/).

This is the same machinery as [check runs](/guides/checks/) — statuses, deadlines,
re-runs, the merge gate — with Stratum's executor in the place of your runner.
If you already run CI elsewhere, keep it: [bring your own CI](/guides/ci-integration/)
and first-party CI can gate the same change side by side.

> **Self-hosters:** first-party CI needs a second Worker, the executor, which is
> not deployed with Stratum. Until it is, a project with a `.stratum/ci.yaml`
> gets `errored` checks saying so. See
> [Self-hosting: deploy the executor](#self-hosting-deploy-the-executor).

## Quick start

Commit this to the project's default branch as `.stratum/ci.yaml`:

```yaml
version: 1
steps:
  - name: install
    run: npm ci
  - name: lint
    run: npm run lint
  - name: test
    run: npm test
    timeoutMinutes: 20
```

and make sure `.stratum/policy.yaml` on the same branch sets
`merge.requireFreshBase` (why is [below](#set-requirefreshbase)):

```yaml
evaluators:
  - type: diff
merge:
  requireFreshBase: true
  requiredApprovals: 1
```

From then on, every change gets three checks — `install`, `lint`, `test` — and
cannot merge until all three have `passed` on the revision that was evaluated.
You did not list them under `merge.requiredChecks`: **declaring a step is what
makes it required.**

Because `.stratum/ci.yaml` is [protected configuration](#what-reading-from-the-base-protects),
the change that adds it — and every later change that edits it — needs an
approval from someone other than its author before it can merge.

## `.stratum/ci.yaml`

```yaml
version: 1              # optional; 1 is the only version
timeoutMinutes: 30      # the whole job; default 30, max 120
instance: standard-1    # optional container size; see below
network:
  allow:                # optional extra hostnames; see "Network"
    - registry.example.com
steps:
  - name: test          # the check's name
    run: |              # a bash script
      npm ci
      npm test
    timeoutMinutes: 20  # this step; default 10, max 120
    optional: false     # true = reported, but does not gate the merge (unless merge.requiredChecks names the step)
deploy:                 # optional; what runs AFTER a merge. See Deployments.
  environments: [...]
```

| Field | Meaning |
|---|---|
| `steps` | 1 to 16 steps. They run in file order. |
| `steps[].name` | The check's name: letters, digits, `.`, `_`, `-` or `/`, starting with a letter or digit; 1–64 characters; unique in the file and different from every name a `checks` evaluator in the policy declares. |
| `steps[].run` | A bash script, up to 4000 characters, run with `bash -eo pipefail` at the repository root. The first failing command fails the step. |
| `steps[].timeoutMinutes` | Whole minutes, 1–120. Default 10. |
| `steps[].optional` | `true` makes the step advisory: reported, but not a merge gate. Default `false`. A step that `merge.requiredChecks` names is required whatever this says. |
| `timeoutMinutes` | Wall-clock limit for the whole job, 1–120. Default 30. The executor's operator may set a lower maximum. |
| `instance` | `lite`, `standard-1`, `standard-2`, `standard-3` or `standard-4`. Omit it for the executor's default. A size above the executor's configured maximum is refused. |
| `network.allow` | Up to 16 exact hostnames added to the default network allowlist. No wildcards, ports, IP addresses or URLs. |
| `deploy` | Not CI. It describes what runs **after** a merge, per environment, and has its own rules and its own page: [Deployments](/guides/deployments/#deploy-pipelines). Nothing in it affects whether a change may merge. |

The CI part of the file, everything except `deploy`, is validated strictly. An
unknown field, a misspelled key (`optinal: true`), an out-of-range timeout or a
duplicate name makes it invalid, and **an invalid CI configuration blocks every
merge** in the project until it is fixed — the reason is shown on the blocked
merge. A gate that silently ignored the line it did not understand would be a
gate nobody wrote.

The `deploy` section is the exception, because it is not a gate. A mistake
there **does not block merges**: the merge goes through, nothing is deployed,
and the mistake is shown as a failed deployment on the project's deployments
page. The two halves are also run differently. Steps run on an unreviewed
change, before the merge, with no credentials. A deploy pipeline runs only for
a commit that has already merged, in a separate class of job, and is the only
kind that is given credentials.

A project with no `.stratum/ci.yaml` is unaffected by any of this.

## What reading from the base protects

`.stratum/ci.yaml` is read from the project's **default branch**, never from
the change being tested. A change that edits the file is still tested, and
gated, by the version already on the default branch. So a change cannot remove
a step, rename it, mark it optional, shorten its timeout, ask for a bigger
container or widen the network allowlist for itself.

**That protects the list of steps. It does not protect what a step runs.** A
step that says `npm test` runs the `test` script of the tree under test, and a
change can make that script `exit 0`. A change can equally edit the test files,
the lint configuration or a build script an earlier step calls. This is true of
any CI that tests a change's own code; reading `ci.yaml` from the base does not
alter it.

What covers it is review:

- **`merge.requiredApprovals`** in `.stratum/policy.yaml` requires a person
  other than the author to approve every change. A project whose changes are
  written by agents, and which relies on first-party CI as a gate, should set
  it. An agent's change is authored by the agent's owner, whose own approval
  does not count — so this needs a second person with write access.
- **Protected configuration.** A change that touches `.stratum/ci.yaml`,
  `.stratum/policy.yaml` or `stratum.config.json` always needs one independent
  approval, whatever `requiredApprovals` says.

Stratum's merge policy has no path-specific approval rule yet ("require
approval when `package.json` changes"). Until it does, `requiredApprovals` is
the control.

## How a job runs

For each evaluated revision of a change, Stratum sends the executor one job.

1. **A fresh container.** Every job gets its own, started for it and destroyed
   when it ends. Nothing is shared between jobs: no cache, no workspace, no
   leftover process.
2. **The checkout is rebuilt and verified.** The job fetches the change's
   **base commit**, applies the change's diff, and compares the resulting git
   tree with the tree Stratum evaluated. If they differ, **no step runs** and
   every check is `errored`. The job never tests something other than what was
   evaluated.
3. **Steps run in order**, in that one checkout, each as its own check. A
   failing step does not stop the ones after it: a lint failure is no reason to
   withhold the test results. Because they share a checkout, a later step sees
   what an earlier one left behind — `install` first, then the steps that need
   `node_modules`.
4. **The container is destroyed**, whatever happened.

### The environment

- **Image:** Debian with Node.js (the current LTS line), npm and git. Nothing
  else is installed; there is no Docker, no browser and no database. The image
  belongs to the executor, so a project cannot choose another.
- **Working directory:** the repository root, at `/workspace`. The tree is
  committed, so `git status` is clean. The base commit is available as the ref
  `refs/stratum/base` (for example `git diff refs/stratum/base`). History is
  shallow: one base commit.
- **Environment variables:** `CI=true`, `STRATUM_CI=true`, `HOME`, `PATH`,
  `LANG` and a few tool settings. Nothing from the project, and no secrets.
- **User:** root, inside the container.

### No credentials

A job holds **no credential of any kind**: no Stratum token, no repository
token, no deploy key, no project secret. The repository is fetched through a
hostname that exists only inside the job's network; the executor attaches a
short-lived, read-only token for that one repository *outside* the container,
and closes that path as soon as the checkout is verified. The code under test
cannot read the token, cannot push, and cannot call Stratum's API as anyone.

There is deliberately no way to give a step a secret. Jobs run code from
changes nobody has reviewed yet.

Deployments do need credentials, and are a separate **profile** of the same
executor: a [deploy pipeline](/guides/deployments/#deploy-pipelines) runs only for a
commit that has already merged, in a different container class, and even there
the job does not hold the credential — the executor attaches it to requests
for specific hosts, outside the container. A CI job cannot obtain it: the class
that runs CI jobs is built without the handler that holds one, and a CI
dispatch has no field that could name one.

### Network

A job's container has **no internet access**. It can reach only:

| Host | Why |
|---|---|
| `registry.npmjs.org` | npm packages |
| `registry.yarnpkg.com` | Yarn's alias of the npm registry |
| `nodejs.org` | Node headers for native addons; Corepack downloads |
| anything in `network.allow` | what the project added, if the executor's operator allows additions |

HTTPS only, by exact hostname. Everything else fails to resolve — including
`github.com`, so a dependency installed from a git URL needs its hosts added to
`network.allow`, and a test that calls a public API will fail unless it is
mocked.

An allowlist limits where a job can send what it can read; it does not make
that impossible. A dependency's install script can send the checkout to a
registry it is allowed to reach. That is why the job holds nothing but the
checkout.

### Pull requests from the mirror

A change that began as a [pull request on the project's GitHub
mirror](/guides/mirror-pull-requests/) gets no job until a maintainer imports it.
After that its job is the same kind as any other: the same image, the same
allowlist, no credential but the read of the project's repository, and the
steps of the default branch's `.stratum/ci.yaml`, never the pull request's.

The job is marked as external in the dispatch. The executor refuses an external
job under any profile but `ci`. That is true of every job today, because `ci`
is the only profile. The rule is there so that a future deploy or publish
profile cannot be reached from a stranger's pull request.

## Results

Each step's check ends in one of three states:

| Status | Meaning |
|---|---|
| `passed` | The script exited `0` within its time limit. |
| `failed` | The script exited non-zero, was killed by a signal, or ran past **its own** `timeoutMinutes`. The step's fault. |
| `errored` | The step did not produce a result: the tree could not be verified, the checkout could not be built, the **job's** wall-clock limit ran out, the container stopped, the executor was at capacity, or the instance has no executor. Not evidence about the code. |

Neither `failed` nor `errored` lets a change merge. The check's summary says
which it was and why.

Limits are enforced from outside the container, by the executor, so the code
under test cannot extend them. A step that ignores its timeout takes the
container with it: that step is `failed`, and the steps after it are `errored`
as not run.

### Logs

Every step has a log — its combined stdout and stderr — linked from the check
as **details**, and available at
`GET /api/changes/{id}/checks/{checkId}/log`. A running step's log updates
about every ten seconds.

- **Who can read it:** exactly who can read the project. A log is whatever the
  change's code printed, which for a private repository can be the repository.
  Logs are stored in a private bucket bound to the executor; Stratum fetches a
  log on your behalf only after checking your access to the project.
- **Size:** the first 1 MiB of a step's output is kept (the operator can change
  this). Beyond that the log keeps its beginning and its last 64 KiB, with a
  line saying how much was dropped.
- **Retention:** set by the executor's operator.

## The merge gate

- **Every step is a required check**, unless it is marked `optional: true`. This
  is in addition to anything in `merge.requiredChecks`. Naming a step there
  makes it required even if the file marks it optional.
- A required step blocks the merge unless its newest run **on the evaluated
  revision** is `passed` — exactly as for [any required check](/guides/checks/#the-merge-gate).
- **The checks must be the base's steps.** At merge time Stratum reads
  `.stratum/ci.yaml` from the default branch again. If the file has changed
  since the change's checks were dispatched — a step added, removed or renamed,
  a command or a timeout edited — the earlier results no longer answer the
  question the file now asks, and the merge is blocked with:

  > CI steps 'lint', 'test' have not run for the evaluated revision under the
  > base branch's current .stratum/ci.yaml; re-evaluate the change

  Re-evaluating the change runs the steps the base declares now. The same
  happens when a `ci.yaml` is added to a project that has open changes: they
  must be re-evaluated before they can merge.
- If the file is invalid, or cannot be read from the default branch, merges are
  blocked until it can be. If the default branch cannot be read **at all** —
  Stratum cannot then tell a project with no CI from one whose repository is
  unavailable — every merge in a project that has run first-party CI before is
  refused ("…could not be read from the base branch to confirm which steps are
  required; try again"), and a project that never has is treated as it always
  was.

A change to the policy or CI file on the default branch can take up to a minute
to be seen by the merge gate.

### Set `requireFreshBase`

A job tests the change's head: its base commit plus its diff. If the default
branch has moved on since, a merge combines the tested tree with commits it was
never tested against. `merge.requireFreshBase: true` refuses such a merge with
`STALE_BASE`; the author rebases, re-evaluates, and the steps run again on the
new base.

**A project that gates on first-party CI should set `requireFreshBase`.**
Without it, "CI passed" describes a tree that may not be the one that lands.

Under `requireFreshBase`, a merge is refused — not waved through — when
freshness cannot be established: `STALE_BASE` if the change has no recorded
base, and `503 BASE_UNVERIFIABLE` if the project's head cannot be read right
now (retry).

Know its limits:

- It is checked just before the merge, not atomically with it. Two merges
  racing each other can both pass the check.
- A force merge bypasses it, like every protection, where the policy sets
  `merge.allowForce`. Leave `allowForce` off.

## Re-running

Re-run a step from the change page, with
`POST /api/changes/{id}/checks/{checkId}/rerun`, or with the MCP tool
`stratum_rerun_check`. Because steps share one checkout, **re-running any step
re-runs the whole job**: every step gets a new run and the earlier results stop
counting. A re-run uses the same revision and the steps the default branch
declares now.

## Capacity

The executor runs a fixed number of jobs at once, set by its operator. When all
slots are busy a job waits, and its checks stay `queued`. If the wait queue is
also full, the job is refused: its checks are `errored` with "the CI executor is
at capacity", and you re-run once other jobs have finished. A job that waits so
long it could no longer finish before its checks' deadline is given up the same
way.

## Limits and what is not here yet

- **Binary files.** A change that adds or modifies a file that is not UTF-8
  text cannot be rebuilt from its diff, so its tree does not verify and its
  checks are `errored`. Until this is lifted, such a change cannot pass
  first-party CI.
- **One image.** Node.js and git. No service containers, no Docker-in-Docker,
  no other language toolchains unless a step installs one from an allowed host.
- **No caching.** Every job installs dependencies from scratch.
- **No secrets, no artifacts, no test-report parsing.** A step produces a
  status, a summary and a log. (Deploying a merged commit, with credentials,
  is the [`deploy:` section](/guides/deployments/#deploy-pipelines) of this file.)
- **No matrix.** One job per revision; steps run one after another.
- **No cancel button.** When a change is re-evaluated or its checks are re-run,
  the executor drops that change's earlier job if it is still waiting, and stops
  it if it is running. A stopping job keeps its slot until its container is
  gone, so the newer job can wait briefly behind it; if the container can't be
  torn down, the slot is held until the job's own time limit runs out.
- **Changes from outside the project's trust boundary** (forks) are not
  handled differently from a member's change.
- **Per-project limits.** Each project may run at most
  `CI_MAX_CONCURRENT_JOBS_PER_PROJECT` CI jobs at once and keep at most
  `CI_MAX_QUEUED_JOBS_PER_PROJECT` waiting, and a freed slot goes to the
  project running the fewest jobs, so one project's burst cannot take every
  slot or fill the queue. A dispatch past its project's queue limit is refused
  and its checks are `errored`. An operator can also cap each project's CI
  minutes per month with `CI_EXECUTOR_MONTHLY_MINUTES`, and the whole
  instance's CI spend per month with `CI_EXECUTOR_MONTHLY_USD`. An operator can restrict which projects use the executor with
  `CI_EXECUTOR_PROJECTS` on Stratum and `CI_ALLOWED_PROJECTS` on the executor
  ([Self-hosting](#self-hosting-deploy-the-executor)).
- **Size.** A change whose dispatch exceeds 4 MiB — in practice, a very large
  diff — is refused by the executor and its checks are `errored`.

## Self-hosting: deploy the executor

The executor is a separate Cloudflare Worker in [`ci-executor/`](https://github.com/stratum-eng/stratum/tree/main/ci-executor),
deployed separately from Stratum **on purpose**: it runs unreviewed code, so it
is bound to nothing a CI job can reach — no D1, no KV, no Artifacts. It holds
one shared secret, one R2 bucket for logs, and its own Durable Object classes.

If you use [deploy pipelines](/guides/deployments/#deploy-pipelines) it also holds
your deploy credentials, as Wrangler secrets named `DEPLOY_CRED_*`. Those are
reachable only by deploy jobs — a separate class and container application —
and only as a header the executor adds to a request outside the container. An
executor with no `DEPLOY_TARGETS` holds none and runs no deploy job. Setting
them up is step 10.

You need: the Workers Paid plan (Cloudflare Containers), **Docker running
locally** when you deploy (Wrangler builds the job image), and Wrangler logged
in to the account Stratum runs on. The executor pins its own Wrangler version;
use it (`npx wrangler` inside `ci-executor/`), because the Containers
scheduling policy it uses is in public beta.

Do these in order.

**1. Install the executor's tooling.**

```bash
cd ci-executor
npm install
```

**2. Create the log bucket.** Private; do not attach a public domain to it.

```bash
npx wrangler r2 bucket create stratum-ci-logs
# Optional but recommended: expire logs. 30 days here.
npx wrangler r2 bucket lifecycle add stratum-ci-logs expire-ci-logs logs/ --expire-days 30
```

**3. Set the executor's variables** in `ci-executor/wrangler.toml` under
`[vars]`:

| Variable | Required | Meaning |
|---|---|---|
| `STRATUM_ORIGIN` | **yes** | The public origin of your Stratum instance, e.g. `https://stratum.example.com` — the same value as Stratum's `APP_URL`. The executor reports only there. |
| `CI_MAX_CONCURRENT_JOBS` | **yes** | Containers running at once. There is no "unlimited" and no default in code: without a valid value the executor refuses every job. Start at `2`. |
| `CI_MAX_QUEUED_JOBS` | no (`10`) | Jobs that may wait for a slot. |
| `CI_MAX_CONCURRENT_JOBS_PER_PROJECT` | no (`1`) | CI jobs one project may run at once. It cannot raise `CI_MAX_CONCURRENT_JOBS`. Deploy jobs are not counted against it. |
| `CI_MAX_QUEUED_JOBS_PER_PROJECT` | no (half of `CI_MAX_QUEUED_JOBS`, rounded up) | CI jobs one project may have waiting. |
| `CI_ALLOWED_PROJECTS` | no (every project) | The projects the executor runs jobs for, by `namespace/slug`, comma-separated (a leading `@` optional, case-insensitive). A dispatch for any other project is refused with `403 PROJECT_NOT_ALLOWED`. A second gate behind Stratum's `CI_EXECUTOR_PROJECTS`. |
| `CI_DEFAULT_INSTANCE` | no (`standard-1`) | Container size when `ci.yaml` asks for none. |
| `CI_MAX_INSTANCE` | no (`standard-2`) | Largest size `ci.yaml` may ask for. |
| `CI_MAX_JOB_MINUTES` | no (`60`) | Longest job wall-clock limit. |
| `CI_ALLOW_PROJECT_HOSTS` | no (`true`) | Whether `network.allow` may extend the default allowlist. |
| `CI_GIT_HOST_SUFFIX` | no (`.artifacts.cloudflare.net`) | Repositories are fetched only from hosts ending in this. |
| `CI_LOG_MAX_BYTES` | no (`1048576`) | Output kept per step. |

The bucket name under `[[r2_buckets]]` must match step 2.

**4. Deploy the executor.** This builds the image from
`ci-executor/container/Dockerfile` and pushes it to Cloudflare's registry.

```bash
npx wrangler deploy
```

It deploys with `workers_dev = false` and no route: it has no public URL, and is
reached only through the service binding in step 7.

**5. Generate the shared secret and give it to the executor.** At least 32
characters; the executor refuses every job until it is set.

```bash
openssl rand -hex 32          # copy the output
npx wrangler secret put CI_EXECUTOR_SECRET     # in ci-executor/
```

**6. Give Stratum the same secret.** From the repository root, for each
environment you deploy:

```bash
cd ..
npx wrangler secret put CI_EXECUTOR_SECRET                   # production
npx wrangler secret put CI_EXECUTOR_SECRET --env=staging     # if you run staging
```

Use a different secret, and a different executor, per environment.

**7. Bind Stratum to the executor.** In the root `wrangler.toml`, for the
environment you are configuring (top level, or `[[env.<name>.services]]`):

```toml
[[services]]
binding = "CI_EXECUTOR"
service = "stratum-ci-executor"
```

A service binding is the recommended path: the dispatch carries a repository
token, and this keeps it off the public internet. If the executor must live
elsewhere, give it a route and set `CI_EXECUTOR_URL = "https://…"` in Stratum's
`[vars]` instead (https only).

To limit which projects may run jobs on the executor, list them in Stratum's
`CI_EXECUTOR_PROJECTS` var, by `namespace/slug` (the leading `@` is optional) or
by project id, separated by commas or spaces:

```toml
CI_EXECUTOR_PROJECTS = "@acme/api, @acme/web"
```

Unset or empty, every project may. A project outside the list gets its checks
`errored` with "first-party CI is not enabled for this project on this
instance", its deploy pipelines fail the same way, and nothing is sent to the
executor. The executor limits how many jobs each project runs and queues, and
Stratum can cap each project's minutes per month and the instance's spend
across projects (below). An instance where anyone can sign up should still
list only its own projects here, and in the executor's `CI_ALLOWED_PROJECTS`,
unless it sets both caps.

To cap how many minutes of first-party CI each project may use per calendar
month (UTC), set `CI_EXECUTOR_MONTHLY_MINUTES`, and list the projects it does
not apply to, usually your own, in `CI_EXECUTOR_MINUTES_EXEMPT_PROJECTS` (same
format as `CI_EXECUTOR_PROJECTS`):

```toml
CI_EXECUTOR_MONTHLY_MINUTES = "600"
CI_EXECUTOR_MINUTES_EXEMPT_PROJECTS = "@acme/api"
```

Minutes are the steps' own run time, from their check runs' start and end
(container start-up is not counted), by the month each step started. A job
still queued or running also holds what it may yet use, up to its own time
limit, and so does a job replaced by a newer one after it started, until its
deadline, since its container may run on if the executor's cancel doesn't
reach it. Jobs are let through one at a time, each counted with every job
admitted before it, so jobs sent at the same moment cannot all slip under the
cap; a project can go over by at most the length of the last job let
through. Once a
project's used and held minutes reach the cap, a new job is not sent and its
checks are `errored` with "this project has used N of its M first-party CI
minutes this month; the limit resets on YYYY-MM-01 (UTC)". A job already
running finishes.
Unset or empty, there is no limit; a value that is not a whole number from 1
up stops first-party CI checks for every project it applies to until it is
fixed. Deploy pipelines are not counted or stopped by this cap: the executor
deploys only the projects and environments its operator lists in
`DEPLOY_TARGETS`, and a cap must not block a rollback.

A project's **Settings** page shows its first-party CI minutes this month
under *CI minutes this month*: the minutes used, the limit with a meter, any
minutes its queued or running jobs hold, and the date the limit resets. Where
no limit applies, it shows the minutes alone. The row is not shown where
first-party CI does not run for the project.

To cap what first-party CI costs the whole instance per calendar month (UTC),
across every project, set `CI_EXECUTOR_MONTHLY_USD` in US dollars. Set
`CI_EXECUTOR_DEFAULT_INSTANCE` to the executor's own `CI_DEFAULT_INSTANCE` if
you changed it (default `standard-1`):

```toml
CI_EXECUTOR_MONTHLY_USD = "40"
CI_EXECUTOR_DEFAULT_INSTANCE = "standard-1"
```

Each step is priced by the container size its job ran on (`instance:` in
`.stratum/ci.yaml`, or the default size), at Cloudflare's Containers list
prices: memory and disk as provisioned, and CPU at the size's full vCPUs, so
the count errs high. The Workers Paid plan's included usage is not subtracted.
Minutes count as for the monthly minutes cap, held minutes of queued or
running jobs included, and exempt projects count too. Once the month's spend
reaches the cap, every new CI job is refused with its checks `errored` and
"this instance's first-party CI has reached its monthly spend limit; it resets
on YYYY-MM-01 (UTC)". The message names no amounts, because any project's
owner sees it. The first refusal of a month raises an operational alert with
the figures. Unset or empty, there is no cap; a value that is not a positive
number stops first-party CI checks until it is fixed. Deploys are not counted
or stopped.

To switch a project's CI checks off without refusing it, list it in
`CI_CHECKS_PAUSED_PROJECTS`, in the same format:

```toml
CI_CHECKS_PAUSED_PROJECTS = "@acme/api"
```

Its `.stratum/ci.yaml` then creates no check runs at all: nothing is sent to
the executor, no `stratum/check/*` status is posted for its CI steps (a
`checks` evaluator still posts its own), and a re-run of an older step is
refused with `CI_PAUSED`. This is for a project that already runs the
same steps somewhere else, such as GitHub Actions, and should not pay for them
twice. Deploy pipelines are not affected. Stratum's own merge gate still
requires the steps, so the project merges where its CI does run. Jobs sent
before the setting took effect finish and report as usual, and a run the
executor never reports on is errored at its deadline, so none stays pending.
Delete the setting to switch the checks back on.

`APP_URL` must also be set on Stratum, as for [check runs](/guides/checks/#self-hosting-notes):
it is the callback origin, and it must equal the executor's `STRATUM_ORIGIN`.
Deploy pipelines need it too: the executor reports a deployment's outcome to
`<APP_URL>/api/deploy-reports/<id>`.

**8. Apply the database migration and deploy Stratum** the way you normally do.
The executor needs migration `077_checks_ci_config_digest.sql`:

```bash
npx wrangler d1 migrations apply stratum --remote
npx wrangler deploy
```

**9. Check it.** Add a `.stratum/ci.yaml` to a test project, open a change, and
watch its checks go `queued` → `running` → `passed`. If they are `errored`
instead, the check's summary names what is missing. `npx wrangler tail` in
`ci-executor/` shows the executor's side.

**10. (Optional) Deploy pipelines.** To let projects on this instance deploy
through the executor, give it a **deploy target** for each project and
environment — `DEPLOY_TARGETS` in the executor's `[vars]` — and store each
credential it names as a Wrangler secret on the executor
(`npx wrangler secret put DEPLOY_CRED_…`, in `ci-executor/`), then deploy the
executor again. The format, what each field means and how the credential is
scoped are in
[Deployments: Setting it up](/guides/deployments/#setting-it-up). Stratum itself
needs nothing new for this beyond migration `081_deployment_pipelines.sql`,
the deploy queue it already uses for static targets, and `APP_URL`; it never
holds the credential.

**11. (Optional) Review jobs.** The executor can also run review jobs: an
advisory review of a change by Codex CLI reading the whole repository, with
its model calls going through your AI Gateway. Set `REVIEW_GATEWAY_URL` in the
executor's `[vars]` to your AI Gateway route,
`https://gateway.ai.cloudflare.com/v1/<account id>/<gateway id>/openai`, and
store a Cloudflare API token with AI Gateway's Run permission and nothing else
as its secret (`npx wrangler secret put REVIEW_GATEWAY_TOKEN`, in
`ci-executor/`), then deploy the executor again. `REVIEW_CODEX_SANDBOX`
(`read-only` by default) sets Codex's own sandbox for the commands it runs.
Review jobs run in their own container class and image
(`container/Dockerfile.review`, with Codex CLI pinned), share
`CI_MAX_CONCURRENT_JOBS` and CI's queue, and reach nothing but that route: the
token is attached outside the container, a call to any other host, path or
model is refused, and every call counts against the review's token and call
budget, which the dispatch sets. `GET /health` reports whether review jobs are
accepted. Without `REVIEW_GATEWAY_URL` every review job is refused.

### Operating notes

- **Cost.** Containers bill for memory and disk while running and for CPU used.
  `CI_MAX_CONCURRENT_JOBS` × `CI_MAX_INSTANCE` × `CI_MAX_JOB_MINUTES` bounds the
  worst case. The per-project limits share that out between projects but do not
  lower it. `CI_EXECUTOR_MONTHLY_MINUTES` caps each project's minutes per month,
  and `CI_EXECUTOR_MONTHLY_USD` the instance's CI spend per month.
- **Rotating the secret.** Set the new value on the executor and on Stratum.
  Jobs in flight when you rotate report with the old secret and are refused;
  their checks reach their deadline and become `errored`. Re-run them.
- **Changing the image.** Edit `ci-executor/container/Dockerfile` (for example
  `ARG NODE_VERSION`) and deploy the executor again. Running jobs keep the image
  they started with.
- **The executor is at capacity for everyone at once.** It is one queue for the
  whole instance.
- **Isolation.** Each job runs in its own container (a VM-backed Cloudflare
  Container) with no internet. Inside it, every process has root's
  capabilities; the boundary is the container, not the user.

## See also

- [Check runs](/guides/checks/) — the statuses, the callback contract, deadlines and the merge gate this is built on
- [CI Integration (Bring Your Own CI)](/guides/ci-integration/) — run evaluations on your own infrastructure instead
- [Deployments](/guides/deployments/) — deploying a merged commit: static targets, and deploy pipelines run by this executor
- [Changes API: check runs](/reference/endpoints/#check-runs)
