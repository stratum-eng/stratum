# ADR 013: `@cloudflare/ci` and Workers Builds Against Stratum's CI Executor

## Status

Accepted, 2026-12-17. Answers SI-47 ("Decision doc: `@cloudflare/ci` and
Workers Builds vs Stratum's CI executor"). It records the decision Stratum's
CTO made on 2026-12-16 as the one in force: take the options that add no
monthly cost. It does not change ADR 012 (runtime for the first-party CI
executor); it decides what, if anything, to replace under it.

## Context

### What Cloudflare offers

Two products, both read on 2026-12-17 (sources at the end):

- **`@cloudflare/ci`** (npm, version 0.2.0 of 2026-09-14, Apache-2.0). A
  base class, `CIWorkflow`, for a Cloudflare Workflow whose `pipeline()`
  method calls `ci.runner({ name, command, ... })`. Each runner is one
  Workflow step that starts a Sandbox (a Container through
  `@cloudflare/sandbox` 0.12.1), checks out the source, runs one shell
  command, and saves the workspace as a backup in an R2 bucket. A chained
  runner restores the previous runner's backup. A runner with
  `cache: { inputs: [...] }` is skipped when the blob hashes of those files
  match an earlier run on the same ref, and its saved workspace is reused. The
  documented trigger is the `cf.artifacts.repo.pushed` event: a push to an
  Artifacts repository starts one Workflow instance for that repository,
  branch and commit.
- **Workers Builds with Artifacts.** Connect a Worker to an Artifacts
  repository in the dashboard. A push to `main` runs the build command and the
  deploy command (`npx wrangler deploy` by default). The Artifacts integration
  supports only `main` as the production branch. Pushes to other branches can
  build Worker Previews if preview builds are turned on. Deploy Hooks and the
  Builds API start a build of a branch without a push.

### What Stratum has

`ci-executor/` is its own Worker: about 4,800 lines of TypeScript in `src/`
and 650 lines of container scripts and Dockerfiles today, up from the 3,300 the
issue counted, because the deploy profile (#416) and the agent-review profile
(SI-105) were added. ADR 012 sets its trust model, and the parts of that model
this decision turns on are:

- **No credential in a job.** The job clones through `git.stratum.internal`, a
  hostname that exists only inside the job's network; an intercept handler
  outside the container attaches a one-hour read token for that one request.
  The proxy is closed once the checkout is verified, before any step runs.
- **Egress denied by default.** The container starts with
  `enableInternet: false` and reaches only intercepted hosts: npm's
  registries, `nodejs.org` and up to 16 hosts a project lists in the base
  branch's `.stratum/ci.yaml`.
- **The executor Worker has no binding to D1, KV, Artifacts or the main
  Worker** (`AGENTS.md`, `docs/developer/deployment.md`).
- **The gate is on the evaluated tree.** The job clones the base commit,
  applies the change's diff, and fails unless the result is the tree id the
  signed dispatch named. `.stratum/ci.yaml` is read from the base, so a change
  cannot edit the steps that gate it.
- **External pull requests run only under the CI profile**, never deploy or
  review, and the executor refuses an `external` job with any other profile
  by itself (#420).
- **Check runs.** Every step reports through a signed callback (ADR 011,
  check runs), and logs are served only through Stratum's authorization.

The executor is paused for Stratum's own project
(`CI_CHECKS_PAUSED_PROJECTS = "@stratum/stratum"` in `wrangler.toml`).

### What has been decided

On 2026-12-16 the CTO chose the options that add no monthly cost:

- Running costs stay small. `wrangler.toml` already caps AI review at $30 a
  month in production and $5 in staging (SI-174, review spend caps), and that
  is most of what the project spends. Any new monthly cost needs the CTO's OK,
  with a number, first.
- Code and merges move to Stratum (forge mode). Checks stay on GitHub Actions,
  which is free for standard runners on this public repository: Stratum opens
  a draft pull request for each change and reads the jobs back as checks
  (SI-301, checks from GitHub Actions). The CI executor stays paused, and
  `.stratum/ci.yaml` is removed at step 0 of the cutover.
- Deploys stay on GitHub's `ci.yml`, started by the mirror's push of each
  Stratum merge to GitHub `main`.
- Per-pull-request preview deploys are off (SI-170, PR #904), with no
  separate previews account.

`docs/developer/forge-mode-cutover.md` is the runbook for that move. Two of its
gaps bear on this ADR: there is no release pipeline on Stratum yet, and forge
mode refuses every promotion with `409 PUSH_MIRROR_ENABLED`, which is how
Release Autopilot cuts a release today (SI-166, release pipeline on Stratum);
and a project's remote does not accept tag pushes.

## Decision

### Question 1: `@cloudflare/ci` as the runner under the executor

**Not now, and not in its current form.** Keep the executor as built and
paused. If CI moves off GitHub Actions later, the first step is to turn the
existing executor back on, not to rebuild it on `@cloudflare/ci`.

What was checked, and what was found:

- **It can run against a pinned commit in a fork repository, though only the
  source says so.** The documentation describes push-triggered runs only. In
  the 0.2.0 source, `CIWorkflow.run` accepts either a push event or the
  provider-neutral `CiParams` (`owner`, `repo`, `sha`, `ref`, ...), so a
  Worker can start a run with `env.CI_WORKFLOW.create({ id, params })` for any
  commit of any repository in its bound Artifacts namespace that passes its
  repository filter. The checkout is
  `git fetch --depth=1 origin <sha>` against that repository. Stratum's
  workspaces are Artifacts forks (`forkArtifactsRepo` in
  `src/storage/rpc-dispose.ts`), so a workspace head is a pinned commit in a
  fork. This answers the issue's constraint: push-triggered branch CI is not
  the only way in. It is undocumented API in a 0.x package, so it can change
  without notice.
- **It puts the repository token in the container.** The checkout command
  runs inside the sandbox with `SOURCE_CONTROL_TOKEN` (a one-hour read token
  for the repository) in its environment. The docs do not say whether later
  commands in the same container can reach it. ADR 012's rule is that no
  token ever enters the container.
- **It needs powers ADR 012 forbids in the Worker that runs jobs.** The SDK's
  Worker holds an Artifacts namespace binding (which can create, fork and
  delete any repository in the namespace), `CF_TOKEN` (the deploy token,
  injected into a runner that sets `cloudflareCredentials`), and R2 keys, in
  the same Worker that hosts the sandbox class. Credentials are scoped per
  step, so build and test commands do not see `CF_TOKEN`, but the separation
  is the structure of one Worker's code, which ADR 012 called weaker than a
  separate Worker even for the deploy profile.
- **Egress is open by default.** The SDK's `CiSandbox` is a plain subclass of
  `Sandbox`, and Sandbox SDK 0.x allows internet access unless the class sets
  `enableInternet = false` and `allowedHosts`. A Worker can bind its own
  subclass instead, so this can be closed, but the checkout then needs the
  Artifacts host, which is the host the token is for.
- **A failing command is retried.** A non-zero exit throws inside the
  Workflow step, and the default step config retries twice, 30 seconds apart.
  For a merge gate that means a failing test runs three times, and a flaky
  test can pass on a retry. Every gate step would have to set
  `config.retries.limit` to 0.
- **It reports nothing for Artifacts.** The Artifacts provider's
  `startStepNotification` returns nothing; status and logs stay in the
  Workflow. Check runs, signed callbacks and authorized log reads would remain
  Stratum's code.
- **There is no notion of where a change came from.** The external-PR profile,
  the base-read `ci.yaml`, the tree verification and the config digest the
  merge gate compares are all Stratum's and have no counterpart.
- **Its example uses the deprecated scheduling policy.** The example's
  container entry sets `max_instances` and `instance_type`, which are settings
  of the `default` scheduling policy. ADR 012 recorded `default` as deprecated
  and chose `durable_object`. Whether the Sandbox SDK supports
  `durable_object` is not documented on the pages read.

What `@cloudflare/ci` could replace, and what would stay, if the gaps above
close:

| Executor part | With `@cloudflare/ci` |
|---|---|
| Starting and stopping a container per step, wall-clock limits per step (`job-object.ts`, the step loop in `job.ts`) | Replaced: one Workflow step per runner, durable across restarts |
| Retries after an infrastructure failure | Replaced, if retries apply only to infrastructure errors, not to a command's exit code |
| Dependency install time | Improved: a lockfile-keyed workspace cache, scoped by ref so an untrusted branch cannot seed `main`'s cache |
| Concurrency cap (`admission.ts`, `coordinator.ts`) | Partly: Workflows has per-Workflow concurrency limits; the cap on containers still has to be ours |
| Signed dispatch, profile checks, external-PR refusal (`dispatch.ts`, `signature.ts`) | Stays |
| Egress intercepts: repository proxy, registry allowlist, deploy credential, review gateway (`egress.ts`) | Stays |
| Base plus diff, tree verification (`container/prepare.sh`) | Stays, or becomes a check that the fetched head's tree id is the evaluated one |
| Signed per-step callbacks, check runs, log storage and authorized reads (`report.ts`, `logs.ts`) | Stays |
| `ci.yaml` parsing, digest, instance and allowlist (`config.ts`) | Stays |

So the orchestration part of the executor (about 1,000 to 1,500 of its 4,800
lines) is replaceable, and the trust model, which is most of the code, is not.
That is not enough to justify moving a security boundary onto a 0.x package.

### Question 2: deploying Stratum with Workers Builds from its Artifacts repo

**Not now. Deploys stay on GitHub's `ci.yml`.** Workers Builds would cost
nothing at Stratum's volume (below), so the reasons are not money:

- **The forge-mode cutover has not run.** Until it has, GitHub is the source
  of truth and the Artifacts repository is a sync target. Deploying from it
  would deploy what Stratum synced, not what merged.
- **Staging-then-production is not documented.** `ci.yml` deploys staging,
  smoke-tests it, and only then deploys production, behind GitHub's
  `production` environment. With Workers Builds, Wrangler environments are
  separate Workers, each connected to the repository, and each builds on the
  same push. Neither ordering nor an approval step between them is
  documented. It could be built (the staging build's last step calls a Deploy
  Hook for production), but a Deploy Hook URL is a credential that anyone
  holding it can use, and that hook would live in staging's build variables.
- **The build token is a person's.** Only user API tokens are supported;
  account-owned tokens are "coming soon". The token Workers Builds creates has
  Workers Scripts, KV and R2 edit, not D1, so `d1 migrations apply`, which
  `ci.yml` runs before every deploy, needs a hand-made user token with D1
  edit. Whether the build command, and so `npm ci`'s install scripts, can read
  that token is not documented; assume they can.
- **It does not help releases.** SI-166 (release pipeline on Stratum) is about
  cutting releases and publishing packages, and tags do not reach a project's
  remote. Workers Builds deploys Workers and nothing else.
- **Previews are off by decision**, so the one thing Workers Builds adds over
  `ci.yml` for branches is not wanted. Previews also do not support Durable
  Object-managed Containers, so the executor's Worker could never have one.

What it would gain, for the record: a deploy started by the merge itself
rather than by the mirror's push to GitHub, one fewer dependency on GitHub,
and build logs kept 90 days in the Cloudflare dashboard. Stratum's merge
writes `main` with a git push over smart HTTP (`src/storage/git-ops.ts`), so a
merge should start a build; that has not been tested.

## Cost comparison

Prices as the documentation states them, read 2026-12-17. A 30-day month.
Containers, Artifacts and Workers Builds' larger allowance all need the
Workers Paid plan, which Stratum's account needs anyway, so only usage beyond
the included amounts is counted.

**Assumptions.** 30 to 60 CI runs a day, each 5 to 8 minutes of container
time in total. `standard-2` containers (1 vCPU, 6 GiB memory, 12 GB disk), the
instance `.stratum/ci.yaml` asks for. CPU busy 50% to 100% of the time while a
container runs. All of the account's included Containers usage is available
to CI (it is shared with everything else on the account, so this flatters
Cloudflare). 10 deploys a day.

**Container time.** Low: 30 × 5 min × 30 = 4,500 min = 75 hours. High:
60 × 8 × 30 = 14,400 min = 240 hours.

**Containers, per the pricing page** (billed per 10 ms; memory and disk on
provisioned size, CPU on active use; included: 25 GiB-hours, 375 vCPU-minutes,
200 GB-hours a month):

| | Low (75 h) | High (240 h) |
|---|---|---|
| Memory: 6 GiB × hours − 25, × $0.0000025/GiB-s ($0.009/GiB-h) | 425 GiB-h = $3.83 | 1,415 GiB-h = $12.74 |
| Disk: 12 GB × hours − 200, × $0.00000007/GB-s ($0.000252/GB-h) | 700 GB-h = $0.18 | 2,680 GB-h = $0.68 |
| CPU at 50%: vCPU-min − 375, × $0.000020/vCPU-s ($0.0012/min) | 1,875 min = $2.25 | 6,825 min = $8.19 |
| CPU at 100% | 4,125 min = $4.95 | 14,025 min = $16.83 |
| **Total** | **$6.26 to $8.96** | **$21.61 to $30.25** |

This is the cost of Stratum's own executor if it were turned on, since it
runs every step of a job in one container. `@cloudflare/ci` pays the same
rates for the same container time, plus:

- **Workflows.** About 8 steps a run, so at most 1,800 runs × 8 = 14,400 steps
  a month, against 500,000 included; requests and CPU well inside the included
  10 million and 30 million CPU-ms. Storage: a step's result carries up to
  300,000 bytes of each log stream inline (SDK source), and new Workflows keep
  finished instances 7 days; at most about 2 GB resident, so under $1 a month
  above the included 1 GB-month. The pricing page says step and storage
  billing starts on a date in a changelog post not read here.
- **R2 for workspace backups.** Every successful runner saves `/workspace`,
  `node_modules` included. In this worktree that is about 550 MB
  uncompressed (524 MB of `node_modules`, 25 MB of source); assume 0.2 GB
  compressed, which was not measured. At about 5 backups a run: 900 to 1,800
  GB written a month. The SDK keeps a backup restorable for 30 days by
  default, so if expired backups stay in R2 for that long, the bucket holds
  about one month's writes: (900 − 10 free) to (1,800 − 10) GB-month ×
  $0.015 = **$13.35 to $26.85 a month**. Setting
  `config.snapshotRetentionSeconds` to an hour brings that to about 1.5 GB
  resident, inside R2's free 10 GB-month. Whether expiry deletes the objects
  is not documented on the pages read.
- **Retries.** With the default retry config, every failing step costs three
  times its container time.

**Workers Builds for deploys.** Each push builds two Workers (staging and
production). Assume 4 to 8 minutes each, the length of `ci.yml`'s deploy job:
10 × 2 × 4 to 8 × 30 = 2,400 to 4,800 build minutes a month, inside the 6,000
included on paid plans. **$0**, then $0.005 a minute. The allowance is
account-wide.

**GitHub Actions.** Standard GitHub-hosted runners are free in public
repositories. **$0** for checks and for deploys.

| Option | Monthly cost at Stratum's volume |
|---|---|
| Checks on GitHub Actions (current) | $0 |
| Stratum's executor on Containers (paused) | $6 to $9 low, $22 to $30 high |
| `@cloudflare/ci` | the same, plus $0 to $1 Workflows, plus $0 to $27 R2 depending on backup retention |
| Deploys on GitHub's `ci.yml` (current) | $0 |
| Deploys on Workers Builds | $0 |

Every row above $0 is new monthly spend that needs that OK. At the high end
the executor alone would cost about as much as production's AI review cap.

## Migration sketch, for when the budget allows

Nothing here starts without the CTO's OK on a monthly number.

**CI.**

1. Turn the existing executor back on for `@stratum/stratum`: restore the
   header and check steps of `.stratum/ci.yaml` from git history (cutover step
   0's rollback) and remove the project from `CI_CHECKS_PAUSED_PROJECTS`.
   Leave out its `deploy:` section, which deploys the same Workers as
   `ci.yml`: deploys stay on `ci.yml` until the steps below move them, so two
   systems never deploy the same Worker. This is the cheapest path, because
   it is built and tested.
2. If step orchestration needs to be durable, move the executor's step loop
   onto a Workflow inside the executor Worker, using Workflows directly rather
   than `@cloudflare/ci`. The executor keeps its bindings as they are (no
   Artifacts, D1 or KV), and retries apply only to infrastructure errors.
3. Adopt `@cloudflare/ci` itself only when all of these hold: a source
   adapter that keeps the token outside the container (the SDK's `archive`
   checkout fetches a URL, which could be an intercepted hostname like
   `git.stratum.internal`, and `CIWorkflow.getProvider()` can be overridden);
   no requirement for an Artifacts namespace binding in the job Worker;
   default-deny egress in the sandbox class; retries off for a command's exit
   code; documented on-demand runs at a pinned commit; a 1.0 release.

**Deploys.**

1. After the forge-mode cutover and the move to Stratum's own Cloudflare
   account (SI-170).
2. Move staging and production together, not staging first. In `ci.yml`,
   `production-guard` and `deploy-production` both list `deploy-staging` in
   `needs`, so removing the staging job alone would stop the whole workflow,
   and with it production deploys and the rule that production follows a
   passing staging run of the same commit.
3. Wait until Workers Builds has a documented way to deploy production only
   after staging succeeded for the same commit, an approval step, and an
   account-owned token with D1 edit. Then connect both Workers, with deploy
   commands that run what `ci.yml`'s jobs run (migrations, queues, deploy,
   smoke test), and remove both deploy jobs and their guards from `ci.yml` in
   the same change, so two systems never deploy the same Worker.
4. Rollback: disconnect both Workers in Workers Builds and put the deploy
   jobs and their guards back in `ci.yml`.

## When to revisit

- The CTO approves a monthly amount for CI that covers the executor.
- GitHub Actions stops being free for standard runners on public
  repositories, or the mirror stops starting `push` workflows.
- The forge-mode cutover needs a release pipeline on Stratum (SI-166) or
  needs GitHub less than it does now.
- `@cloudflare/ci` reaches 1.0, documents runs on a given commit, or ships a
  checkout that keeps the token out of the container.
- Workers Builds supports account-owned tokens, or documents ordered
  environments with an approval step.
- The executor is turned back on for any reason.

## Consequences

- No new monthly cost. Checks and deploys keep depending on GitHub Actions
  and on the mirror's push to GitHub `main`.
- The executor's code stays as it is, paused. ADR 012 stands unchanged.
- A forge-mode project gated by GitHub Actions is gated by jobs that run on
  GitHub's infrastructure, outside Stratum's trust model. That is the
  arrangement the cutover runbook already documents.

## Alternatives considered

- **`@cloudflare/ci` now, under the executor.** Rejected for the reasons under
  Question 1: it would move the boundary that keeps credentials and the
  Artifacts namespace away from unreviewed code, and it adds cost the budget
  does not have.
- **`@cloudflare/ci` instead of the executor, for every project.** Rejected for
  the same reasons, and because the external-PR profile, base-read config and
  tree verification would all have to be rebuilt on top of it.
- **Workers Builds for deploys now.** Rejected under Question 2: it costs
  nothing, but it lacks staging-then-production ordering and an approval
  step, needs a person's token with D1 edit, and the source it would deploy
  from is not authoritative until the cutover runs.

## Sources

Read on 2026-12-17 unless a date is given.

- Build and deploy Artifacts repos (the `@cloudflare/ci` guide):
  https://developers.cloudflare.com/artifacts/guides/build-and-deploy-on-push/
  (the copy served was retrieved 2026-12-16)
- Changelog, 2026-08-04, Build and deploy Artifacts repos on every push:
  https://developers.cloudflare.com/changelog/post/2026-08-04-build-and-deploy-on-push/
- Artifacts event subscriptions:
  https://developers.cloudflare.com/artifacts/guides/event-subscriptions/
- Artifacts local development (push events not published locally):
  https://developers.cloudflare.com/artifacts/guides/local-development/
- Artifacts Workers binding (`fork()`):
  https://developers.cloudflare.com/artifacts/api/workers-binding/
- Artifacts pricing: https://developers.cloudflare.com/artifacts/platform/pricing/
- `@cloudflare/ci` repository and source, version 0.2.0:
  https://github.com/cloudflare/ci (README copy retrieved 2026-11-05; source
  cloned 2026-12-17: `src/pipeline/ci-workflow.ts`, `src/pipeline/types.ts`,
  `src/ci/capabilities.ts`, `src/ci/runners/sandbox.ts`,
  `src/shared/source-checkout.ts`, `src/artifacts/source-control.ts`,
  `src/artifacts/events.ts`, `src/ci/dispatch.ts`, `src/env.ts`)
- Workers Builds, Artifacts integration:
  https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/artifacts-integration/
- Workers Builds limits and pricing:
  https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/
- Workers Builds configuration (API token permissions):
  https://developers.cloudflare.com/workers/ci-cd/builds/configuration/
- Workers Builds build branches:
  https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/
- Workers Builds Deploy Hooks:
  https://developers.cloudflare.com/workers/ci-cd/builds/deploy-hooks/
- Workers Builds API reference:
  https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/
- `cf` projects (previews do not support Durable Object-managed Containers):
  https://developers.cloudflare.com/cf/projects/
- Containers pricing: https://developers.cloudflare.com/containers/platform/pricing/
- Containers limits and instance types:
  https://developers.cloudflare.com/containers/platform/limits/
- Workflows pricing: https://developers.cloudflare.com/workflows/reference/pricing/
- Sandbox SDK outbound traffic (0.x):
  https://developers.cloudflare.com/sandbox/sdk/guides/outbound-traffic/
- Sandbox security: https://developers.cloudflare.com/sandbox/concepts/security/
- R2 pricing: https://developers.cloudflare.com/r2/pricing/
- GitHub Actions billing (copy retrieved 2026-12-15):
  https://docs.github.com/en/billing/concepts/product-billing/github-actions
- In this repository: `docs/adr/012-ci-executor-runtime.md`,
  `docs/developer/forge-mode-cutover.md`, `docs/developer/deployment.md`,
  `ci-executor/README.md`, `ci-executor/src/`, `.stratum/ci.yaml`,
  `.github/workflows/ci.yml`, `wrangler.toml`.
