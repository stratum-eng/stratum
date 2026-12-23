# Deployment Guide

This document covers deployment procedures for Stratum to Cloudflare Workers.

## Overview

Stratum deploys to Cloudflare Workers with:
- **Production**: `your-instance.workers.dev`
- **Staging**: `your-instance-staging.workers.dev`

## Prerequisites

- Cloudflare account
- Wrangler CLI authenticated
- Access to required Cloudflare services:
  - Workers
  - D1
  - KV
  - Artifacts
  - Queues

## Environments

### Production

```toml
# wrangler.toml (default)
name = "stratum"
main = "src/index.ts"

[[artifacts]]
binding = "ARTIFACTS"
namespace = "stratum-prod"

[[kv_namespaces]]
binding = "STATE"
id = "your-kv-id"

[[d1_databases]]
binding = "DB"
database_name = "stratum"
database_id = "your-d1-id"

[[r2_buckets]]
binding = "BACKUPS"
bucket_name = "stratum-backups"
```

Audit log retention is off by default: every `audit_log` entry is kept. Set
`AUDIT_LOG_RETENTION_DAYS` (a whole number of days from 90 to 36,500) in the env's
`[vars]` block and the `0 6 * * *` housekeeping deletes up to 5,000 older entries
a day. A value outside that range or not a whole number is ignored with a warning, and
the database trigger from migration 109 refuses to delete anything from the last
90 days whatever the setting.

Backups also read these optional vars (see the
[backup/restore runbook](../runbooks/backup-restore.md)):
`BACKUP_ENCRYPTION_SECRET` (set in production — encrypts backup blobs),
`BACKUP_RETENTION` (runs to keep, default 14), `MAX_REPOS_PER_RUN` (default 25),
`MAX_BACKUP_BYTES` (per-repo budget, default 128 MiB), and
`BACKUP_PINNED_PROJECTS` (comma-separated `@namespace/slug` projects snapshotted
in every run, on top of `MAX_REPOS_PER_RUN`). The daily backup runs on
its own `0 4 * * *` cron — isolated from the `0 6 * * *` housekeeping so a slow
project sync can't starve it of the invocation budget.

### Staging

```toml
[env.staging]
name = "stratum-staging"

[[env.staging.artifacts]]
binding = "ARTIFACTS"
namespace = "stratum-staging"

[[env.staging.kv_namespaces]]
binding = "STATE"
id = "your-staging-kv-id"

[[env.staging.d1_databases]]
binding = "DB"
database_name = "stratum-staging"
database_id = "your-staging-d1-id"

[[env.staging.r2_buckets]]
binding = "BACKUPS"
bucket_name = "stratum-backups-staging"
```

Staging declares the production crons in its own `[env.staging.triggers]`
(wrangler does not inherit the top-level crons once an environment has a
triggers table, and staging's event triggers give it one), so it backs up daily
at 04:00 UTC like production, and on Mondays it drills the restore of its own fixture repo and any
pinned repos (including the Artifacts push, which CI cannot cover); see the
restore drill in
[`docs/runbooks/backup-restore.md`](../runbooks/backup-restore.md#restore-drill).
`POST /api/admin/backup` triggers a run by hand.

Staging also binds `REPO_OBJECTS` (`stratum-repo-objects-staging`) for the fast
merge path. Any bucket bound as `REPO_OBJECTS` needs the `staged-sha/` lifecycle
rule from the [staged-tree retention runbook](../runbooks/staged-tree-retention.md).
Without it, staged-tree copies for unmerged commits are never reclaimed.

## Deployment Process

### Manual Deployment

**Staging:**
```bash
# Deploy to staging
npx wrangler deploy --env=staging

# Apply database migrations
npx wrangler d1 migrations apply stratum-staging --env=staging --remote
```

**Production:**
```bash
# Deploy to production
npx wrangler deploy

# Apply database migrations
npx wrangler d1 migrations apply stratum --remote
```

### Automated Deployment (GitHub Actions)

```yaml
# .github/workflows/deploy-staging.yml
name: Deploy to Staging

on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      
      - uses: actions/setup-node@v3
        with:
          node-version: 20
          
      - run: npm ci
      
      - run: npm run lint
      
      - run: npm run typecheck
      
      - run: npm test
      
      - name: Deploy to Staging
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          command: deploy --env=staging
          
      - name: Apply Migrations
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          command: d1 migrations apply stratum-staging --env=staging --remote
```

```yaml
# .github/workflows/deploy-production.yml
name: Deploy to Production

on:
  workflow_dispatch:

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v3
        with:
          ref: main
          
      - uses: actions/setup-node@v3
        with:
          node-version: 20
          
      - run: npm ci
      
      - run: npm test
      
      - name: Deploy to Production
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          command: deploy
          
      - name: Apply Migrations
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          command: d1 migrations apply stratum --remote
```

### Is my commit live?

A merged pull request's own `CI - Main Branch` run may show its deploy as
skipped: the deploy guard (`scripts/deploy-guard.mjs`) deploys only `main`'s
head, so when a newer merge is queued behind it, that run deploys both. Ask the
deployment instead:

```bash
npm run is-live -- <commit>              # staging and production
npm run is-live -- <commit> production   # just one
```

It reads the commit each deployment was built from (`deployed.commit` in
`GET /api/health/simple`) and checks that yours is that commit or behind it.
It prints `yes`, `no` or `unknown` per environment and exits 0, 1 or 2. Set
`STRATUM_PRODUCTION_URL` or `STRATUM_STAGING_URL` to ask another instance.

`wrangler deploy` stamps the commit into the bundle through the custom build in
`wrangler.toml` (`scripts/write-build-commit.mjs`), from `STRATUM_BUILD_COMMIT`
or else `GITHUB_SHA`. A self-hosted deploy from outside GitHub Actions sets
`STRATUM_BUILD_COMMIT=$(git rev-parse HEAD)` to get the same; without it the
deployment reports `commit: null`. `stratum_whoami` returns the same block as
`server`.

After each production deploy, `ci.yml` checks that `/api/health/simple`
reports the commit it deployed, then comments "Deployed to production in run N
(commit abc1234)" once on every pull request merged since the previous
successful production deployment (`scripts/deployed-pr-comments.mjs`). A pull
request whose own run skipped its deploy gets the comment from the run that
carried it.

## Pre-Deployment Checklist

### Code Quality

- [ ] All tests passing
- [ ] Linting passes (`npm run lint`)
- [ ] Type checking passes (`npm run typecheck`)
- [ ] Code review approved
- [ ] No console.log statements (use logger)

### Database

- [ ] Migrations written and tested locally
- [ ] Migrations are idempotent
- [ ] Backwards compatible (if needed)
- [ ] Migration order is correct

### Configuration

- [ ] Environment variables set
- [ ] Secrets configured (`wrangler secret put`)
- [ ] Bindings configured in wrangler.toml
- [ ] Domain/routing configured

### Testing

- [ ] Tested locally
- [ ] Tested on staging
- [ ] Critical paths verified
- [ ] Performance acceptable

## Database Migrations

### Creating Migrations

```bash
# Create new migration file
touch migrations/013_add_feature.sql
```

**Migration Template:**
```sql
-- migrations/013_add_feature.sql
-- Description: Add X feature to support Y

-- Create new table
CREATE TABLE IF NOT EXISTS new_feature (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Add column to existing table
ALTER TABLE existing_table ADD COLUMN new_column TEXT;

-- Create index
CREATE INDEX IF NOT EXISTS idx_new_feature_name ON new_feature(name);

-- Backfill data (if needed)
UPDATE existing_table SET new_column = 'default' WHERE new_column IS NULL;
```

### Testing Migrations

```bash
# Test locally
npx wrangler d1 migrations apply stratum --local

# Verify schema
npx wrangler d1 execute stratum --local --command ".schema"

# Rollback (manual)
npx wrangler d1 execute stratum --local --command "DROP TABLE new_feature"
```

### Deployment Order

1. **Apply migrations first** - Before code deployment
2. **Deploy code** - New code uses new schema
3. **Verify** - Check application health

### Rollback Procedure

**If migration fails:**
```bash
# Check status
npx wrangler d1 execute stratum --remote --command "SELECT * FROM d1_migrations"

# Manual rollback (if needed)
npx wrangler d1 execute stratum --remote --command "<rollback SQL>"
```

## The CI executor (a second Worker)

First-party CI (#415) is run by a separate Worker in `ci-executor/`, with its
own Wrangler config, its own pinned Wrangler version and a container image. It
is **not** deployed by `ci.yml` and not by `wrangler deploy` from the repo
root: nothing deploys it automatically. Stratum without it works as
before; a project with a `.stratum/ci.yaml` gets `errored` checks.

For our own instances it is deployed by hand with the **Deploy CI Executor**
workflow (`.github/workflows/deploy-ci-executor.yml`, forge #10): run it from
the Actions tab with `staging` or `production`. It creates the environment's
log bucket if missing, deploys `ci-executor/` with `--env <environment>` (the
`[env.staging]`/`[env.production]` sections in `ci-executor/wrangler.toml`),
and sets a freshly generated `CI_EXECUTOR_SECRET` on both the executor and the
matching Stratum Worker. Run it before Stratum's `CI_EXECUTOR` service binding
for that environment is deployed. Running it again rotates the secret.

Setting a secret creates and deploys a new version of the Stratum Worker,
made of the code already deployed plus the new secret. Nothing is uploaded
from the checkout, so this is not a second way to deploy `main`. After a
rollback, Wrangler refuses the secret edit while the latest uploaded version is
not the deployed one, and the workflow fails before it changes Stratum. Deploy
the version you mean to keep (`wrangler versions deploy`), then run it again.

The ordered procedure — bucket, variables, deploy, the shared
`CI_EXECUTOR_SECRET` on both Workers, the `CI_EXECUTOR` service binding,
migration 077 — is in the public guide, because self-hosters need it:
[First-party CI → Self-hosting: deploy the executor](../user-guide/ci.md#self-hosting-deploy-the-executor).

Two rules when changing it:

- It runs unreviewed code. It must never be given a binding to D1, KV,
  Artifacts or the main Worker. See `docs/adr/012-ci-executor-runtime.md`.
- Deploy the executor **before** a Stratum deploy that adds the `CI_EXECUTOR`
  service binding: Wrangler refuses a binding to a Worker that does not exist.

### Deploy pipelines run there too (#416)

A project's `deploy:` section in `.stratum/ci.yaml` is run by the same Worker
under a separate profile: its own Durable Object class (`DeployRunner`), its
own container application and image, started only for a merged commit. The
executor holds the deploy credentials — Wrangler secrets named `DEPLOY_CRED_*`,
mapped to projects and environments by `DEPLOY_TARGETS` — and attaches them to
requests for specific hosts outside the container. Stratum's database holds
none of them. Setup is in the public guide:
[Deployments → Setting it up](../user-guide/deployments.md#setting-it-up).

Rules when changing it, in addition to the two above:

- `readDeploySecret` is the only function that returns a deploy credential's
  value, and the credential intercept handler is its only caller. Do not read
  `env.DEPLOY_CRED_*` anywhere a job, a container or Durable Object storage is
  in reach.
- The CI class's egress (`egressFor("ci")`) has no credential factory. That is
  the property the tests in `ci-executor/tests/deploy-job.test.ts` hold; a
  change that gives it one is a change to the trust model in ADR 012.
- Stratum's own repository has no `.stratum/ci.yaml`. Its project's CI
  executor stays paused, and `.github/workflows/ci.yml` deploys staging and
  production, before and after the forge mode cutover
  ([runbook](forge-mode-cutover.md), step 0). The pipeline it used to declare
  is in git history (SI-292).

## Secrets Management

### Setting Secrets

**Production:**
```bash
# GitHub OAuth — an OAuth App (Settings -> Developer settings -> OAuth Apps),
# NOT a GitHub App. Its "Authorization callback URL" must equal this env's
# OAUTH_REDIRECT_URI exactly. GitHub allows one callback per app, so production,
# staging, and local each need their own app.
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET

# Google OAuth — a Web application client in Google Cloud console (APIs &
# Services -> Credentials), with this env's GOOGLE_REDIRECT_URI listed under
# "Authorized redirect URIs". Google's OAuth policies ask for a separate Cloud
# project per deployment tier, so give production, staging, and local each
# their own client rather than sharing one. The requested scopes are
# openid/email/profile only, which keeps the consent screen in the
# non-sensitive tier.
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET

# GitHub App — outbound GitHub calls (sync, PR promotion push + create, eval
# verdict comments/statuses). A GitHub App this time, separate from the OAuth
# App above. Permissions: Contents RW, Pull requests RW, Commit statuses RW,
# Metadata R. Without Workflows RW, GitHub rejects a promotion push whose
# history touches .github/workflows/. Grant it only if agents' promoted
# changes may edit CI: it lets a pushed branch change what your workflows run.
# Webhook events: push, pull_request, pull_request_review (the
# installation events arrive without subscribing). For a repo the app is
# installed on, Stratum mints a 1h installation token and caches it in KV.
# Elsewhere it uses GITHUB_TOKEN, but only for owners bound in
# GITHUB_ALLOWED_OWNERS below. The private key MUST be PKCS#8
# (`-----BEGIN PRIVATE KEY-----`): WebCrypto can't import the PKCS#1 key GitHub
# downloads, so convert it first:
#   openssl pkcs8 -topk8 -nocrypt -in app.private-key.pem -out app.pkcs8.pem
#
# An installation token is only used for projects whose owner the installation
# is LINKED to at /github/app/setup, or whom an operator binding below names.
# Without one of the two, any user could import another org's repo and act on
# it with that org's installation.
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_APP_PRIVATE_KEY < app.pkcs8.pem
# Linking is authorized by asking GitHub, at link time, what the person manages
# NOW: a current owner of the GitHub org the app is installed on (or the
# personal account itself) can link it; who installed it decides nothing. That
# takes the app's user-to-server OAuth, so on the GitHub App's settings page:
#   - "Callback URL": https://<host>/github/app/callback. Give each
#     environment its own app: an app may list several callbacks, but GitHub's
#     post-install redirect only ever goes to the first.
#   - tick "Request user authorization (OAuth) during installation". GitHub
#     then sends people to the Callback URL after installing and greys out the
#     "Setup URL" field; the callback forwards them to /github/app/setup.
#     (Left unticked, set "Setup URL" to https://<host>/github/app/setup with
#     "Redirect on update". Linking works either way; it just asks for the
#     authorization on the first link instead of during the install.)
#   - no extra permissions: the two calls made with the user's token
#     (GET /user/installations, GET /user/memberships/orgs) need none. Stratum
#     reads the person's own membership list on purpose: asking about one
#     organization (GET /user/memberships/orgs/:org) would need "Members: read".
# Then set the app's own client ID and a client secret generated on that same
# page. These are NOT GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET above, which
# belong to the sign-in OAuth App. Until both are set, every link attempt is
# refused with 501 NOT_CONFIGURED and the setup page says so; there is no
# fallback rule. Existing links and unlinking keep working. The user token a
# link uses lives inside the callback request only: never stored, never logged,
# revoked on the way out.
npx wrangler secret put GITHUB_APP_CLIENT_ID
npx wrangler secret put GITHUB_APP_CLIENT_SECRET
# Optional: let people connect their GitHub account (Settings -> GitHub) so the
# pull requests they promote are opened as them, not with the instance's own
# credential (the app's bot, or the GITHUB_TOKEN account under a binding). This is
# the one case where Stratum KEEPS a GitHub user token, encrypted with this
# secret in the github_user_connections table. Generate it once
# (openssl rand -base64 48) and do not change it: changing it makes every
# stored connection unreadable, and people have to connect again. Unset, nobody
# can connect, nothing is stored, and every pull request is opened with the
# instance's own credential, as before.
# It needs the two secrets above, and on the GitHub App:
#   - "Pull requests: Read and write" (already needed to open them at all);
#   - "Expire user authorization tokens" left ON (GitHub's default), so a
#     stored token is good for eight hours and is renewed when next used.
#     Turned off it still works: the stored token then never expires, which
#     makes a leak of it worth more.
# Stored connections are left out of D1 backups on purpose.
npx wrangler secret put GITHUB_USER_TOKEN_SECRET
# Optional operator bindings: comma-separated githubOwner=org:<orgId> or
# githubOwner=user:<userId> entries. Each lets that Stratum org or user (and,
# for a user, their agents) act on that GitHub owner's repos without an
# installation link, and is the ONLY way any project can use GITHUB_TOKEN.
# Bindings take stable ids, never @namespaces: a namespace can be renamed or
# deleted and then claimed by someone else. Any other entry is ignored.
# Find the id with
#   npx wrangler d1 execute <db> --remote --command "SELECT id FROM orgs WHERE slug='stratum'"
#   (or "SELECT id FROM users WHERE username='you'")
# or, signed in as a member, GET /api/orgs/<slug> (org.id) / GET /api/users/me (id).
# A plain var, not a secret: add it under [vars] / --var, e.g.
#   GITHUB_ALLOWED_OWNERS = "stratum-eng=org:org_0123abcd..."
# (GITHUB_APP_ALLOWED_OWNERS, the former name, is still read.)
npx wrangler secret put GITHUB_WEBHOOK_SECRET
# Optional PAT for repos the app isn't installed on (or every repo when no app
# is configured), usable only by owners bound in GITHUB_ALLOWED_OWNERS. A
# PAT-only instance MUST set the bindings, or GitHub sync/promotion stops.
npx wrangler secret put GITHUB_TOKEN

# Email
npx wrangler secret put EMAIL_FROM_ADDRESS

# Analytics — each request event carries the request properties: the matched
# route pattern (e.g. /:namespace/:slug/files), method, status, and latency;
# concrete paths (namespaces, repo slugs, change ids, file paths) are never
# sent. A request that never reached a registered route (e.g. rejected by
# global middleware before routing) is captured with route: "*"; a 404 is
# excluded entirely, not captured with route: "*". Events also carry identity
# attribution: distinctId is the acting user/agent id, or "server" for
# unattributed requests (those are marked $process_person_profile: false so
# no person profile is created). Note: the event property was renamed
# `path` -> `route`; dashboards and queries keyed on `path` must switch to
# `route` — old `path` references receive no new data.
#
# A second stream, stratum.<event type>, is emitted per repository activity by
# the queue consumer; it carries the event type, actor type, and an opaque
# projectId. Note: it previously carried `project`, the concrete project NAME —
# that property was removed (#257) because it identified private source the
# request path already redacts. Dashboards grouping on `project` must switch to
# `projectId`; old `project` references receive no new data.
#
# Both streams are suppressed for a user who has turned analytics off in
# Settings → Privacy, and for agents whose owner has.
npx wrangler secret put POSTHOG_API_KEY

# Optional: lets account deletion delete the account's PostHog person and its
# events. A PostHog personal API key with the person:write scope, scoped to the
# one project, plus that project's numeric id as POSTHOG_PROJECT_ID in [vars].
# Unset, account deletion leaves PostHog alone.
npx wrangler secret put POSTHOG_PERSONAL_API_KEY

# Backups — encrypts backup blobs at rest (D1 dumps contain secrets).
# Restore requires this exact value; do not rotate without retaining the old one.
npx wrangler secret put BACKUP_ENCRYPTION_SECRET

# Optional: encrypts outgoing webhook signing secrets in D1 (openssl rand -base64 32,
# at least 32 characters). Unset, they are stored in plaintext. The daily
# webhook-secret-seal job seals existing rows. To rotate, move the old value to
# WEBHOOK_SECRET_KEY_PREVIOUS and set a new WEBHOOK_SECRET_KEY; the job re-seals.
# See "Rotating WEBHOOK_SECRET_KEY" below before rotating a second time.
npx wrangler secret put WEBHOOK_SECRET_KEY
```

**Rotating `WEBHOOK_SECRET_KEY`.** The daily `webhook-secret-seal` job
re-seals at most 200 webhook signing secrets a run, so a rotation finishes over
as many days as you have hundreds of webhooks. Only two keys are ever
configured: rotating again before the job has finished strands every row still
under the oldest key, and those webhooks fail to deliver until each project
regenerates its secret. So:

1. Move the current value to `WEBHOOK_SECRET_KEY_PREVIOUS` and set a new
   `WEBHOOK_SECRET_KEY`.
2. Wait until the job logs `Webhook secret rotation complete`. Each run also
   logs how many rows are `remaining`, and warns if any row is sealed under a
   key that is no longer set.
3. Only then delete `WEBHOOK_SECRET_KEY_PREVIOUS`, or rotate again.

To check by hand, count rows per key. A sealed value is
`enc:v1:<key id>:<ciphertext>`, and a key id is 16 hex characters:

```bash
npx wrangler d1 execute stratum --remote --command \
  "SELECT CASE WHEN secret LIKE 'enc:v1:%' THEN substr(secret, 8, 16) ELSE 'plaintext' END AS key, COUNT(*) AS rows FROM webhooks GROUP BY key"
```

The key id that rows sealed since the rotation carry is the current one. The
rotation is finished when no row is plaintext or carries the previous key's id.
Rows under any other id were sealed under a key that is already gone: they stay
unreadable, and they don't hold up a rotation.

**Staging:**
```bash
npx wrangler secret put GITHUB_CLIENT_ID --env=staging
npx wrangler secret put GITHUB_CLIENT_SECRET --env=staging
npx wrangler secret put GOOGLE_CLIENT_ID --env=staging
npx wrangler secret put GOOGLE_CLIENT_SECRET --env=staging
# The staging GitHub App's own client ID and secret (see above); its Callback
# URL is https://<staging host>/github/app/callback.
npx wrangler secret put GITHUB_APP_CLIENT_ID --env=staging
npx wrangler secret put GITHUB_APP_CLIENT_SECRET --env=staging
# Optional, as in production: lets people connect their GitHub account so the
# pull requests they promote are opened as them. Use a different value from
# production's.
npx wrangler secret put GITHUB_USER_TOKEN_SECRET --env=staging
```

Each provider is independent, and neither blocks magic-link sign-in.
`/auth/github` answers `501 {"error": "GitHub OAuth is not configured"}` until
its pair of secrets is present; `/auth/google` answers the same until its pair
of secrets *and* `GOOGLE_REDIRECT_URI` are present.

A first-time GitHub or Google identity (one matching neither an existing GitHub
id nor an account's email) creates nothing at the callback: it is sent to a
username step, and the account is created when that form is submitted. Staging
runs with `BETA_GATE = "1"`, where that form also demands an invite code —
signing in to staging with a brand-new Google or GitHub account and being asked
for one is the invite gate doing its job, not a misconfigured provider.
Production sets `BETA_GATE = "0"`, where no code is asked for.

### Invite-only sign-up

`SIGNUP_MODE = "invite-only"` creates new accounts only for identities an
admin has invited. Production runs this way for now. Signing in to an existing
account, its sessions and its tokens are unaffected; only account creation is
checked, on every path that creates one: email sign-up, agent sign-up, the
GitHub and Google username step, organization SSO and SCIM. The check fails
closed: if the invite list can't be read, the sign-up is refused.

Invites live in D1 (`signup_invites`), so adding one needs no deploy.

#### Inviting a team

Signed in as the `ADMIN_EMAIL` account, open `/admin/invites`. It lists every
invite, newest first, with its note, who added it, when, and whether it has
been used. Type an email address or a GitHub login (with or without its `@`)
and an optional note, then choose **Invite**. An unused invite has a
**Withdraw** button that asks you to confirm; a used one stays, and the
account it created is unaffected either way. An unused email invite also has a
**Resend** button, which emails the same address the sign-up link again, for
when the first email failed or got lost. The page is a 404 for everyone
else, signed in or not, and the admin API key does not open it.

The same list, add, resend and withdraw are in the admin API, with the `ADMIN_API_KEY`
secret or while signed in as `ADMIN_EMAIL`:

```bash
# Invite an address, or a GitHub login
curl -X POST https://app.example.com/api/admin/signup-invites \
  -H "X-Admin-API-Key: $ADMIN_API_KEY" -H "Content-Type: application/json" \
  -d '{"email": "person@example.com", "note": "design partner"}'
curl -X POST https://app.example.com/api/admin/signup-invites \
  -H "X-Admin-API-Key: $ADMIN_API_KEY" -H "Content-Type: application/json" \
  -d '{"github": "their-login"}'

# List invites, or withdraw one by id
curl https://app.example.com/api/admin/signup-invites -H "X-Admin-API-Key: $ADMIN_API_KEY"
curl -X DELETE https://app.example.com/api/admin/signup-invites/sinv_... \
  -H "X-Admin-API-Key: $ADMIN_API_KEY"

# Email an unused email invite again
curl -X POST https://app.example.com/api/admin/signup-invites/sinv_.../resend \
  -H "X-Admin-API-Key: $ADMIN_API_KEY"
```

An email invite admits a sign-up whose address was verified (by the magic link,
or by GitHub, Google or the organization's identity provider). A GitHub invite
admits a GitHub sign-up as that login, whatever its email. Each invite creates
one account. Someone without an invite sees that sign-up is invite-only, with a
link to `SIGNUP_WAITLIST_URL` when it is set. With `BETA_GATE` on as well, a
valid referral code also admits. Remove `SIGNUP_MODE` to reopen sign-up.

Adding an email invite, on the page or through the API, emails the person the
sign-up link (`APP_URL` and `/auth/signup`) and the
[quick start for invited teams](../user-guide/quick-start.md)
(`https://docs.usestratum.dev/guides/quick-start/`), from `EMAIL_FROM_ADDRESS`
through the `EMAIL` binding. Clear **Email them the sign-up link** on the page,
or send `"notify": false` to the API, to skip it; adding the same address
again sends nothing. The email holds no token or code, and leaves out your
note. If the email can't be sent, or the instance has no email set up, the
invite still stands and the page (or the API's `emailed` field) says so. A
GitHub invite sends no email: tell that person yourself. Either way, send them
the install link for the instance's GitHub App, which step 2 of the quick start
asks for.

To send an unused email invite's email again, choose **Resend** on the page or
`POST` to the invite's `/resend` path. It goes to the address the invite holds,
and says what became of it the same way. Each invite can be resent once every
10 minutes; a second try within that time is refused, as is a used invite or a
GitHub invite. A resend that fails still counts; one on an instance with no
email set up does not. Agent credentials can't resend. Each resend is audited
as `signup_invite.resent`, written before the email goes (that row is the
limit), and `signup_invite.resend_outcome`, with what became of the email; an
instance with no email set up writes only the outcome. Invites don't expire.

For local `wrangler dev`, put the four secrets in a gitignored `.dev.vars`
rather than in `wrangler.toml`.

### Terms and Privacy pages

`/terms` and `/privacy` render `docs/legal/terms.md` and `docs/legal/privacy.md`
(their `title` and `last_updated` front matter, then Markdown) with the app's
renderer and sanitizer. After editing either file, run `npm run sync:legal`,
which copies them into `src/ui/legal-text.ts` for the Worker build; a test
fails while the two differ. They answer 404, and nothing links to them, until
`LEGAL_PAGES_ENABLED = "true"` is set in `[vars]`. Once set, the app footer and
the sign-up forms link to both. The files ship as placeholders: publish the
text by replacing them (and syncing), then set the var. The docs site footer links to both
when its build runs with `LEGAL_PAGES_ENABLED=true` in the environment.

With the var set, each account also records which Terms it accepted (SI-262):
`users.terms_version` is the `last_updated` date of `docs/legal/terms.md` and
`users.terms_accepted_at` the time. A sign-up form that names the Terms (email,
GitHub, Google, an agent sign-up's approval page) records them as it creates
the account. SSO, SCIM, the legacy one-field email form and dev-login show no
Terms, so they record nothing. A signed-in person whose account has no version,
or an older one, sees a notice on the app's pages with an **OK** button
(`POST /settings/terms/accept`, browser sessions only) that records the current
version. So to ask everyone to accept changed Terms, publish the new text with
a later `last_updated` date. Run migration 113 before deploying this code; it
only adds the two nullable columns, so the code deployed before it keeps working.

### Viewing Secrets

```bash
# List secrets (names only)
npx wrangler secret list

# For staging
npx wrangler secret list --env=staging
```

⚠️ **Note:** Secret values cannot be retrieved after setting.

### Dev-login (local only)

`GET /dev-login` mints a session without credentials and is gated on the
`DEV_LOGIN_ENABLED` var being `"true"` **and** a localhost request host. It is set
`"true"` in the top-level `[vars]` for local `wrangler dev`; named environments do
not inherit top-level vars, so `[env.production]` and `[env.staging]` declare it
explicitly as `DEV_LOGIN_ENABLED = "false"`. Any value other than `"true"` keeps
the route inert, but declaring it `"false"` makes the intent provable (and stops
wrangler warning about the missing per-environment override). Never set it
`"true"` outside local dev.

### Security headers

All non-git responses carry `X-Content-Type-Options: nosniff`,
`X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, HSTS
(over HTTPS), and a CSP of `frame-ancestors 'none'; object-src 'none'; base-uri
'self'`. The CSP intentionally omits `script-src`: the server-rendered UI uses
inline event handlers that a `script-src` policy would break. Git smart-HTTP
responses are exempt.

## Monitoring Deployments

### Logs

```bash
# Tail production logs
wrangler tail

# Tail staging logs
wrangler tail --env=staging

# Filter for errors
wrangler tail --format pretty | grep "ERROR"
```

A scheduled job that fails, whether it throws or its promise rejects, logs one
`Scheduled job failed` error line with the job's name (`job`), the cron that
started it (`cron`), and the error's `errorName`, `errorCode` (when it has one)
and `errorMessage`. The message has email addresses, URL credentials and query
strings, and secret-shaped values taken out, and is cut at 300 characters. The
other jobs on that cron still run. The job then counts as settled, so the
runtime's own log does not repeat the raw error.

A failed email send (sign-in links, invites, change and security notices,
promotion notices, usage and ops alerts, import failure notices, webhook pause
emails) logs only the error's `errorName` and `errorCode`, never its message,
since the mail binding's message can quote the recipient's address.

### Health Checks

Two endpoints, with different jobs:

```bash
# Liveness ping — static, does not touch the data plane. Use for uptime monitors.
curl https://your-instance.workers.dev/health
# {"status": "ok", "service": "stratum"}

# Deep health — checks D1 (incl. load-bearing schema), KV, queue, and artifacts.
# Used by the deploy smoke tests: returns HTTP 503 on any critical failure.
curl -i https://your-instance.workers.dev/api/health
```

`/api/health` severity model:

- **`unhealthy` → HTTP 503**: any *critical* dependency (database, KV, artifacts) is down, or the
  database is reachable but missing a load-bearing table (unapplied migrations — the #118 failure
  mode). Deploy smoke tests gate on this, so a broken data plane fails the deploy instead of
  shipping green.
- **`degraded` → HTTP 200**: only the non-critical queue is down (async delivery degrades; the app
  still serves).
- **`healthy` → HTTP 200**: all checks pass.

### Metrics

Monitor via Cloudflare Dashboard:
- Request volume
- Error rates
- CPU time
- Memory usage

## Rollback Strategy

### Code Rollback

Cloudflare keeps previous Worker versions, so a rollback re-points the Worker at
a prior version — no rebuild or redeploy needed.

> **Worker-code only.** `wrangler rollback` reverts the deployed **code**, not the
> database. It does **not** undo an applied D1 migration or restore data — if the
> bad version also ran a migration, roll the schema/data back separately (see
> **Database Rollback**). Always pass an explicit `--env` so you act on the
> intended environment.

```bash
# Find the version to roll back to (lists the 10 most recent deployments + IDs)
npx wrangler deployments list --env=production
npx wrangler deployments list --env=staging

# Roll back to the previous version (prompts to confirm)…
npx wrangler rollback --env=production --message "reason for rollback"
# …or roll back to a specific version by ID (quote it — bash reads <…> as redirection)
VERSION_ID="paste-the-ID-from-the-list-above"
npx wrangler rollback "$VERSION_ID" --env=production --message "reason for rollback"
```

Or via git: revert the offending commit and push — this triggers a fresh forward
deploy of the reverted code (slower than `wrangler rollback`, but re-runs CI).

### Database Rollback

⚠️ **Caution:** D1 migrations are **forward-only** — there is no down-migration
and no `wrangler d1 migrations rollback`. To reverse a schema change:

1. Write a **new** migration that undoes it (e.g. drop the added column/table).
   Note SQLite's limited `ALTER TABLE DROP COLUMN` support — a table rebuild may
   be required.
2. **Validate on staging first.** Apply the corrective migration to staging and
   confirm the schema/app are healthy before touching production:
   `npx wrangler d1 migrations apply stratum-staging --env=staging --remote`.
3. **Back up and verify before the production migration.** Trigger a backup
   (`POST /api/admin/backup`) and verify it via the restore-plan check in the
   [backup/restore runbook](../runbooks/backup-restore.md), then apply forward:
   `npx wrangler d1 migrations apply stratum --env=production --remote`.
4. If the bad migration **destroyed or corrupted data**, a forward "undo" only
   fixes the schema — you must restore the data. Restore a **verified,
   last-known-good** backup (⚠️ *not* necessarily the most recent — a backup taken
   after the corruption contains it). Restore it into a fresh/staging instance and
   validate the data **before** promoting to production, per the runbook.

### Emergency Procedures

**Service Down:**
1. Check Cloudflare status
2. Check logs: `wrangler tail`
3. Rollback to last known good version
4. Enable maintenance mode (if implemented)

**Database Issues:**
1. Check D1 status in dashboard
2. Review recent migrations
3. Consider restoring from backup (if available)

## Performance Optimization

### Before Deployment

1. **Bundle size check:**
```bash
npm run build
ls -la dist/
```

2. **Test cold start:**
```bash
wrangler dev --local
# Measure first request time
```

### Post-Deployment

1. **Monitor p95 latency:**
```bash
# Via Cloudflare Dashboard
# Analytics → Workers → stratum
```

2. **Check error rates:**
```bash
wrangler tail | grep "ERROR"
```

## Environment Variables

### Non-Secret Variables

Set in `wrangler.toml`:

```toml
[vars]
POSTHOG_HOST = "https://app.posthog.com"
OAUTH_REDIRECT_URI = "https://your-instance.workers.dev/auth/github/callback"
GOOGLE_REDIRECT_URI = "https://your-instance.workers.dev/auth/google/callback"
STRATUM_TELEMETRY_DISABLED = "false"
# TELEMETRY_CONSENT_AT_SIGNUP = "true"
STRATUM_ENVIRONMENT = "production"

[env.staging.vars]
OAUTH_REDIRECT_URI = "https://your-instance-staging.workers.dev/auth/github/callback"
GOOGLE_REDIRECT_URI = "https://your-instance-staging.workers.dev/auth/google/callback"
STRATUM_TELEMETRY_DISABLED = "true"
STRATUM_ENVIRONMENT = "staging"
```

`OAUTH_REDIRECT_URI` is the **GitHub** callback and `GOOGLE_REDIRECT_URI` the
Google one; the names are asymmetric for backwards compatibility. Because named
environments replace top-level `[vars]` rather than inheriting them, each
`[env.<name>.vars]` block you deploy must declare both — a missing
`GOOGLE_REDIRECT_URI` disables Google sign-in in that environment even when the
secrets are set.

> **Named environments do not inherit top-level `[vars]` — they replace them.**
> Setting `STRATUM_TELEMETRY_DISABLED` only under `[vars]` has no effect on
> `wrangler deploy --env=production` or `--env=staging` (what `npm run
> deploy:production` and `deploy:staging` run). Declare it in **each**
> `[env.<name>.vars]` block you actually deploy, or the switch stays off.
>
> The same applies to `STRATUM_ENVIRONMENT`, which labels every analytics event
> so staging traffic can be told apart from production's in one PostHog
> project. An instance that leaves it unset reports `environment: "unknown"` —
> harmless, but every funnel built across both deployments is then wrong.

`OPS_ALERT_PROJECT` names the Stratum project, as `"@namespace/slug"`, where the
instance files an issue when one of its own health checks fails
(`src/services/ops-alerts.ts`). Those checks include the daily
`evaluation-health` job on the `0 6 * * *` cron
(`src/services/evaluation-health.ts`) and, when `DEPLOY_LAG_PROJECT` is set,
the deploy-lag check below. Unset, a failure is logged at error level
and, unless `OPS_ALERT_EMAIL` is set, nothing else happens. The hosted instance
sets it to `@stratum/stratum` in `[env.production.vars]`; staging leaves it
unset.

`OPS_ALERT_EMAIL` adds an email when the issue is opened and when it is closed.
It is a secret, and a secret belongs to one deployment:
`wrangler secret put OPS_ALERT_EMAIL` for a top-level deployment, with
`--env <name>` (for example `--env production`) for a named environment. It
does nothing on its own: the same deployment also needs the `EMAIL` binding and
`EMAIL_FROM_ADDRESS`, and without either no message is sent. With no `OPS_ALERT_PROJECT`, or when the
issue cannot be filed, there is no issue to mark the alert as already raised:
the instance then mails on every failing run, and sends no message when the
check recovers. It is deliberately not `ADMIN_EMAIL`: that secret also makes
the matching account an instance administrator (`src/utils/admin.ts`), so it
must not be set just to receive mail.

`REVIEW_EVAL_SOURCE_PROJECTS` decides which private projects' marked AI review
findings the Monday list in `OPS_ALERT_PROJECT` may show (SI-386; see
[Review evals](review-evals.md#candidates-from-marks)). Name them as
comma-separated `"@namespace/slug"`. Public projects and the ops project itself
are always shown; any other private project's marks are counted with nothing
about them shown. Unset, the default, that is the ops project only.

`DEPLOY_LAG_PROJECT` turns on an alert for production falling behind the
branch it deploys from (`src/services/deploy-lag.ts`). Name the Stratum project,
as `"@namespace/slug"`, that is linked to the GitHub repository the instance is
built from. Every 5 minutes the instance compares the commit it was built from
(`BUILD_COMMIT`, written at deploy) with the head of `DEPLOY_LAG_BRANCH`
(default `main`), reading the repository with that project's GitHub credential.
When production has trailed for longer than `DEPLOY_LAG_MINUTES` (default 15),
counted from the oldest commit it is missing, and no push-triggered CI run on
the branch is queued or running, it raises an alert through `OPS_ALERT_PROJECT`
and `OPS_ALERT_EMAIL`; the issue closes itself once production is on the branch
head. While the lag lasts it raises again about once an hour, so an instance
that alerts by mail alone gets an hourly reminder, not one every five minutes.
Waiting for queued and running runs keeps the deploy guard's normal skips
quiet: when a newer commit is behind it, the run deploys nothing and the later
run catches production up. The usual causes of a real alert are a
cancelled run, a failed deploy step, or a guard that skipped the head commit;
re-running the latest run on the branch deploys its head. A build that does not
know its commit, a project without a GitHub link or credential, and a GitHub
error all skip the check for that tick rather than raise anything. The hosted
instance sets it to `@stratum/stratum` in `[env.production.vars]`; staging
leaves it unset. To see which commit is live by hand, `npm run is-live` and the
`deployed.commit` field of `GET /api/health/simple` answer it.

The same `DEPLOY_LAG_PROJECT` also notes on each change merged in Stratum when it
reached production (`src/services/deployed-notes.ts`, SI-296), which `ci.yml`'s
"Deployed to production" pull request comments can't do for a change with no
merged pull request. Every 5 minutes the instance compares the commit it was
built from with the one it saw last (kept in KV). When the build has moved
forward, it lists the commits between the two with GitHub's compare call, finds
the changes whose Stratum merge landed one of them (the project's
`change.merged` events), and comments once on each that is still merged:
"Deployed to production in commit `abc1234`". A failed deploy leaves the old
Worker running, so it notes nothing; a rollback notes nothing and the next
deploy is measured from it; the first run only records the commit. At most 30
notes go out per tick, and the rest follow on the next. A change reverted after
its merge, and changes merged on GitHub in layer mode, are not noted. A failed
storage read keeps the last commit, so the next tick tries the range again. If
GitHub can't compare from the last commit (it was removed by a force-push, for
example) but can still read the repository, the job logs a warning and starts
again from the running build, and that range gets no notes; if the repository
can't be read either, it keeps the last commit and retries. A deploy carrying
more than 2,500 commits gets notes for the first 2,500 only, with a warning.

`WORKSHOP_DISPATCH_PROJECT` starts the workshop workflow
(`.github/workflows/workshop.yml`, see `docs/workshop/actions.md`) every hour,
because GitHub starts a repository's own scheduled runs hours late
(`src/services/workshop-dispatch.ts`). Name the Stratum project, as
`"@namespace/slug"`, linked to the repository that holds the workflow; the
instance's GitHub App needs Actions read and write on it. On the `30 * * * *`
cron, from 8 AM to 8 PM Central, it reads the workflow's newest run and, unless
that run is still queued or running or started under 45 minutes ago, dispatches
the workflow on `main` with an App token limited to that repository's Actions.
It also keeps a KV marker of its own last dispatch, so a cron tick delivered
twice normally starts one run; KV has no compare-and-set, so in the rare case
both deliveries read before either writes, the second run queues behind the
first (the workflow runs one at a time) and plans again within the workshop's
daily cap. A missing project, credential or GitHub error skips the tick. The
hosted instance sets it to `@stratum/stratum` in `[env.production.vars]`;
staging leaves it unset.
`WORKSHOP_DISPATCH_WORKFLOW` and `WORKSHOP_DISPATCH_REF` name the workflow file
and the branch it starts, `workshop.yml` on `main` by default. Each must be a
plain file or branch name; anything else skips every tick without a request.
On an instance that copies this `wrangler.toml` but has no project at that path,
every tick finds no project and stops: nothing reaches GitHub.

`ASYNC_REVIEW` moves an advisory AI review out of the evaluation and into a
job of its own (`src/services/review-job.ts`). Unset or `"off"`, the default,
every review runs inside the evaluation, as before. With `"advisory"`, an
evaluation that runs on `EVALUATION_QUEUE` and whose policy has an `llm` entry
with `advisory: true` records its verdict from the other evaluators straight
away. Its `llm` row shows the review as in progress, and the change can be
approved and merged under the usual rules: an advisory review never decides
whether a change passes. The review then runs as a `review.run` message on the
same queue (or on `stratum-reviews`, below), with the same time budget as an
inline review unless `ASYNC_REVIEW_TIMEOUT_MS` sets one. When it lands it
fills in that row, updates the change's score and reason, and reports to the
pull request again, inline comments included. A job whose change has been
re-evaluated, whose workspace has moved, or that ran out of retries or past its
deadline is recorded as a review that didn't finish. The five-minute
evaluation sweep sends a job whose message was lost once more, then records it
the same way. A gated `git push`, and an evaluation that runs inside its
request (no queue bound, or a failed send), still review inline.

With `"all"`, a blocking review (an `llm` entry without `advisory: true`) runs
as a job too. The change stays `evaluating` on the same run while it does, so
merging, promoting and approving it are refused as for any pending evaluation,
and the change page says the AI review is in progress. The job keeps the other
evaluators' results; when the review lands it records the verdict, the rows,
the checks and the pull request report exactly as an inline run would have. A
review that ran past its deadline, whose workspace moved, that ran out of
retries, or that the sweep gives up on fails the change closed (`needs_changes`,
the other gates' rows kept), as an inline review that timed out does. A
re-evaluation while the review runs supersedes the job, which then records
nothing. Advisory reviews behave as with `"advisory"`.

`REVIEW_QUEUE` gives review jobs a queue of their own, `stratum-reviews`. By
default jobs share `stratum-evaluations`, whose consumer runs at most two
messages at once, so a review waiting minutes on the model holds one of the
two slots evaluations need. With `REVIEW_QUEUE` bound, `review.run` messages,
and the evaluation sweep's re-sends of overdue jobs, go to `stratum-reviews`,
whose consumer has its own concurrency (four in the commented sample). The
evaluation consumer still handles any `review.run` message already on its
queue, so switching over loses nothing. The blocks in `wrangler.toml` are
commented out for every environment because a bound queue that does not exist
fails the deploy. To turn it on, create the queue and its dead-letter queue:

```bash
wrangler queues create stratum-reviews
wrangler queues create stratum-reviews-dlq
```

(`stratum-reviews-staging` and `stratum-reviews-dlq-staging` for
`[env.staging]`; for the two hosted environments the deploy jobs create the
queues they read from `wrangler.toml`), then uncomment the `REVIEW_QUEUE`
producer and the `stratum-reviews` consumer in the environment you deploy. A
message carries the job, change and run ids only. To switch back, comment the
blocks out again after the queue has drained; the sweep re-sends to the
evaluation queue any job whose message was left behind.

`ASYNC_REVIEW_TIMEOUT_MS` gives review jobs a time budget of their own, in
milliseconds, in place of the inline review's. It sets the job's deadline and
lease and the AI review's own deadline, and, when the policy's `llm` entry
sets no `timeoutMs` or sets the inline ceiling (`120000`), the per-call timeout
too (so one large part may use the whole budget). A shorter policy `timeoutMs`
still bounds each call. It must be a
positive whole number; anything else is ignored, and values above `900000`
(15 minutes, a queue consumer's wall-clock limit) are clamped to it. Keep it a
minute or so under that limit, so a review that uses all of it still has time
to record its result. Unset, jobs keep the inline budget, and inline reviews
never read it. Staging and production set `ASYNC_REVIEW = "all"` and a 600000
budget.

`CANARY_EXTRA_MODELS` adds models to the daily evaluation canary, which
otherwise reviews only with Llama 4 Scout. List model names separated by
commas or spaces, or add `in-use` for the models `llm` reviews ran with over
the last 7 days on the instance's AI binding (a project's own provider key is
left out, and with `LLM_PROVIDERS` set only `@cf/` models are taken, since a
provider-key run can record a catalog-looking name); at most five models run
in all, Scout included. Each, Scout included, gets the
time a real review of it gets (the reviewer-job budget when `ASYNC_REVIEW` and
`ASYNC_REVIEW_TIMEOUT_MS` are set, capped at 4 minutes so the canary fits in
its cron; the inline timeout otherwise), and a failure names the model and
that time in the *Evaluation health check is failing* issue. All models and
both diffs run side by side, so the canary takes at most 8 minutes. The cron
calls the model itself, so this checks the model, not the review job queue. Each
added model costs two reviews a day, or up to four when one is retried.
Unset, the default.

`TELEMETRY_CONSENT_AT_SIGNUP` makes telemetry opt-in for **new** accounts. Only
the literal `"true"` turns it on. With it on, every signup form (magic link, the
username step after GitHub or Google, and the approval page of an
agent-requested signup) shows an unticked consent box, and the account is
created with `users.telemetry_opt_out = 1` unless the box was ticked. Accounts
created with nobody to ask — SCIM provisioning, SSO just-in-time, the legacy
`POST /auth/email/send` form, `/dev-login` — are created opted out. The value is
written by the same `INSERT` that creates the account, so there is no window in
which an account that did not consent is opted in. It never changes an existing
account, and it does not affect anonymous capture (requests with no account
behind them). Unset — the default — signup is unchanged: no box, new accounts
opted in. The hosted instance sets it in both `[env.production.vars]` and
`[env.staging.vars]`; like the kill switch, it must be declared in each named
environment you deploy. It is independent of `STRATUM_TELEMETRY_DISABLED`, which
still switches telemetry off for everyone regardless of any account's setting.

#### `DO_JURISDICTION`

Restricts every Durable Object — all four classes — to a Cloudflare
jurisdiction. Accepted values are `eu`, `us` and `fedramp`; unset (the default,
and what production and staging run) means no restriction.

```toml
[vars]
DO_JURISDICTION = "eu"
```

- **It is for a fresh deployment.** A jurisdiction-restricted namespace
  addresses different objects than the unrestricted one, so setting or changing
  this on a deployment that has already run leaves its existing Durable Object
  state unreachable and still stored where it was. See
  [Do not switch an existing deployment](../user-guide/trust.md#do-not-switch-an-existing-deployment)
  for what each class holds.
- **The value must match exactly.** `EU`, `europe` or a value with whitespace is
  rejected: `configGuardMiddleware` answers `503` to every request, `/health`
  included, and logs the reason, and `durableObjectNamespace` throws in queue
  and cron handlers when they reach for a Durable Object. A typo takes the
  deployment down instead of leaving it unrestricted. The one value that is
  not rejected is the empty string: `DO_JURISDICTION = ""` means unset, and the
  deployment runs unrestricted.
- **Named environments do not inherit it.** Like every var above, it must be
  declared in each `[env.<name>.vars]` block you deploy. Set only under
  top-level `[vars]`, it has no effect on `wrangler deploy --env=…`, and nothing
  can warn about that — to the Worker, unset is the valid default.
- **New Durable Object code must use the helper.** Read a namespace with
  `durableObjectNamespace(env, "REPO_DO")` (`src/utils/durable-objects.ts`),
  never `env.REPO_DO`. `tests/durable-object-jurisdiction.test.ts` fails on a
  direct read, and on a binding added to `wrangler.toml` or `Env` without being
  registered in `DURABLE_OBJECT_BINDINGS`.

This variable is one step of several. The full, ordered procedure — storage
jurisdictions, queues, `workers_dev = false`, Regional Services — and the list
of what it cannot guarantee (queue consumers and cron handlers run wherever
Cloudflare schedules them) is in
[Deploying EU-only](../user-guide/trust.md#deploying-eu-only-self-hosted).

### Per-Environment Configuration

```typescript
// In code
const redirectUri = c.env.OAUTH_REDIRECT_URI;
const isStaging = redirectUri.includes("staging");
```

## Blue-Green Deployment

For zero-downtime deployments:

1. **Deploy to green environment:**
```bash
# Deploy with different name
name = "stratum-green"
npx wrangler deploy
```

2. **Test green environment**

3. **Switch traffic:**
   - Update DNS/routing
   - Or use Cloudflare Load Balancing

4. **Keep blue for rollback:**
```bash
# Old version remains as "stratum"
# Can switch back quickly
```

## Security Considerations

### Pre-Deployment Security Check

- [ ] No hardcoded secrets
- [ ] Dependencies scanned (`npm audit`)
- [ ] Input validation in place
- [ ] Rate limiting configured
- [ ] CORS properly configured

### Security Headers

Verify security headers in responses:

```bash
curl -I https://your-instance.workers.dev/api/projects

# Expected:
# X-Content-Type-Options: nosniff
# X-Frame-Options: DENY
```

## Troubleshooting

### Deployment Fails

**Check:**
1. Wrangler authentication: `npx wrangler whoami`
2. Valid wrangler.toml
3. All bindings configured
4. No syntax errors in code

### Migration Fails

**Check:**
1. Migration file syntax
2. Idempotency (IF NOT EXISTS)
3. No conflicting migrations
4. Database connectivity

### Service Unavailable After Deploy

**Check:**
1. Logs for errors: `wrangler tail`
2. Health endpoint: `/health`
3. Secrets configured correctly
4. Bindings accessible

### High Error Rate

**Check:**
1. Recent code changes
2. Database migrations
3. External dependencies
4. Resource limits hit

## Maintenance Windows

### Scheduled Maintenance

1. **Announce:** Notify users in advance
2. **Enable maintenance mode:** (if implemented)
3. **Deploy:** During low-traffic period
4. **Verify:** All systems operational
5. **Disable maintenance mode:**

### Database Maintenance

```bash
# Backup before major changes
npx wrangler d1 export stratum --remote --output=backup-$(date +%Y%m%d).sql

# Apply changes
npx wrangler d1 migrations apply stratum --remote
```

## Checklist Templates

### Minor Deployment

- [ ] Tests passing
- [ ] Code reviewed
- [ ] Deploy to staging
- [ ] Verify on staging
- [ ] Deploy to production
- [ ] Verify health check
- [ ] Monitor for 30 minutes

### Major Deployment

- [ ] All tests passing
- [ ] Load testing complete
- [ ] Documentation updated
- [ ] Migration tested
- [ ] Rollback plan prepared
- [ ] Deploy to staging
- [ ] QA sign-off on staging
- [ ] Schedule maintenance window
- [ ] Backup database
- [ ] Deploy to production
- [ ] Run smoke tests
- [ ] Monitor for 2 hours
- [ ] Team notification sent

## See Also

- [Wrangler Documentation](https://developers.cloudflare.com/workers/wrangler/)
- [Workers Deployment](https://developers.cloudflare.com/workers/platform/deployments/)
- [D1 Migrations](https://developers.cloudflare.com/d1/platform/migrations/)
- [Architecture Overview](./architecture.md)
