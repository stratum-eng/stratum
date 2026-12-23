# Remaining Work

Last updated: 2026-12-23 — records that an org can now require SSO for its
verified domains and revoke the credentials its members made before, and that
deploy pipelines ship with rollback for their own deployments; narrows the SSO
and deployment sections to the remaining pieces.

The master-plan feature roadmap (Phases 0–3 plus the code-level Phase 4
hardening items) is complete as of 2026-06-11. See
[CURRENT_CAPABILITIES.md](./CURRENT_CAPABILITIES.md) for what exists and its
limitations. This doc tracks everything that remains, with context on why each
item is open and what it unblocks.

## Phase 4: operational / scale (hosted, multi-tenant service)

These are the items required to run Stratum as a hosted, multi-tenant service.
None of them block current single-tenant usage.

### Load testing

Validate 1000+ concurrent workspaces per repo. Exercises the merge queue
Durable Object, D1 write throughput, and Artifacts under contention. Should
establish baseline latency/error budgets before any public hosting.

### D1 hot/cold rotation

Move data older than 30 days (events, audit entries, evaluation evidence) from
D1 to R2. Keeps the hot database small and query latency predictable as event
volume grows.

### Batch merging in the merge queue

The merge queue Durable Object currently merges changes one at a time. Batch
merging (test N queued changes together, bisect on failure) increases
throughput when the queue is deep.

### Enterprise SSO — remaining pieces

OIDC SSO and SCIM provisioning shipped (#253): per-org OIDC connections
configured via `/api/orgs/:slug/sso` with DNS-TXT domain verification, sign-in
at `/auth/sso` with JIT provisioning, and SCIM 2.0 Users at `/scim/v2` with
reversible deactivation enforced at every credential path. See
[CURRENT_CAPABILITIES.md](./CURRENT_CAPABILITIES.md) and
[api/authentication.md](./api/authentication.md). Still open:

- **SSO login enforcement toggle** — ✅ done (SI-411): an org admin can
  require SSO for the org's verified domains (`requireSsoForVerifiedDomains`
  on `PUT /api/orgs/:slug/security`, or the org settings page). Magic link,
  GitHub and Google sign-in are refused for those addresses and their browser
  sessions end on next use; the owner keeps an audited magic-link
  break-glass, emailed to the owner and every other admin, capped at 12 hours
  and not refreshable, and asking for the owner's passkey (SI-440). Tokens,
  agents and OAuth grants covered members made before can be revoked when
  turning it on, or later (SI-440).
  See [api/authentication.md](./api/authentication.md#organization-single-sign-on).
- **SAML** — only if a customer requires it; OIDC covers the major IdPs.
- **SCIM Groups** — group push / team mapping; only Users sync today.
- **SSO management UI** — configuration is API-only today.

### Multi-tenancy and billing

**Delivered.** Cost records name their payer (`owner_id`, `owner_type`) and
their source (`platform` or `byok`) and roll up into `usage_periods`, an
owner-scoped monthly aggregate. A `UsageMeter` Durable Object holds the monthly
reserve/settle counters and a bucketed sliding `evaluations_per_hour` window. An
entitlements seam fetches a subject's allowances from a billing service and is
inert with `BILLING_SERVICE_URL` unset; enforcement consults it at the LLM
evaluator, the deploy consumer, the request limiter and private-project
creation, observe-only unless `ENTITLEMENTS_ENFORCE=1`. Limits are checked
against the acting user rather than the project's owner, so an allowance follows
the person — except for an org the billing service positively reports as
pooling, which is the subject for its own projects. `.stratum/policy.yaml` can select an operator-configured LLM
provider and run the merge gate on the project's own key. Usage is visible at
`/settings/usage`, in an 80% banner and email, over MCP (`stratum_get_usage`)
and at `GET /api/users/me/usage`.

**Still open.**

- **The paid half lives outside this repository**, by design: plan definitions,
  Stripe checkout, subscription webhooks and invoicing sit behind
  `BILLING_SERVICE_URL`. Nothing in the tree knows what a plan costs, and the
  entitlements payload is the whole contract.
- **No org billing.** There is no org UI at all, so there is no seat model, no
  per-seat pricing, and no way for an org to see or manage its own usage: an
  org's threshold notice reaches the person who ran the evaluation, by email,
  because there is no org page to show it on.
- **Hard tenant isolation is still the access model, not an infrastructure
  boundary.** Every tenant shares one D1 database, one KV namespace and one
  Worker; separation is enforced by authorization checks and by scoping every
  query, which is what this item originally meant by "tenant isolation".
- **No retention or storage limits.** The metered flows are LLM tokens, sandbox
  milliseconds and deploys, plus a private-project gauge. Repository storage,
  event/audit retention and artifact size are unmetered and unbounded.
- **Org creation is still subject to no per-user quota.** Charging the actor closed the allowance
  *reset* (a new org no longer means a new allowance), but `POST /api/orgs`
  itself has no per-user cap, and the multi-account variant of the same trick is
  accepted rather than solved. The escalation ladder — rate-limit org creation,
  require OAuth beyond the first org, a card to raise limits — is designed and
  unbuilt.
- **Enforcement has never bound anything in production.** It ships observe-only
  so a month of recorded decisions can be read before any of them blocks a merge.
- **Entitlements fail open**, so a billing outage permits unmetered usage for up
  to one cache TTL, reconcilable from the ledger afterwards; an upgrade likewise
  takes effect up to one TTL late.
- **BYOK couples the merge gate to `DEPLOY_SECRET_KEY`.** Rotating that key
  already makes every stored deploy secret undecryptable, and now blocks the
  gate on every BYOK project until each re-enters its provider key.
- **The `webhook` evaluator's `secret` is a credential in a committed file.**
  Unlike `deploys:`, which takes secret *names* and resolves the values from
  D1, `evaluators: [{ type: webhook, secret: ... }]` takes the HMAC key
  literally, so it lives in `.stratum/policy.yaml` — in git, in every clone, and
  in any policy export. `sanitizePolicy` strips it before the policy reaches a
  model or a webhook body, which is the codebase already treating it as a
  credential, and the storage half is simply missing. Closing it means the
  `deploys:` shape — a name resolved from `project_secrets` — plus a migration
  path for projects using the literal form today. Predates the metering work and
  was left alone by it.

### Monitoring dashboard UI

A metrics API already exists at `/api/admin/metrics`; this item is a UI over
it (queue depth, evaluation latency, error rates, event outbox lag).

## Engineering debt

Known shortcuts that are fine at current scale but should be paid down.

### Migrate project/workspace identity from KV to D1

Project and workspace identity records live in KV, which has no listing or
transactional guarantees. Migrating to D1 unblocks `workspace.deleted` events
and removes the scan fallback in `getProject`.

### Gated `git push` still evaluates inline

Change creation and re-evaluation now run off the request path on the
`stratum-evaluations` queue, and every evaluator — including `llm` — has its
own deadline (#412, ADR 009). The one front door that still evaluates on the
request is the gated `git push` receive-pack handler: its report-status line is
how the pusher learns the verdict, and its submodule refusal tears down the
fork it created. Making it asynchronous means replying "evaluation queued" in
the push output and moving that cleanup into the consumer. Bounded today by the
per-evaluator deadlines, so a push can no longer hang indefinitely.

### Per-project team permission grants

Team write/admin grants are org-wide. Per-project grants allow finer-grained
access control within an org.

### Publish @stratum-eng/cli and @stratum-eng/agent to npm

Both packages live in the repo at full API parity but are not yet published,
so consumers must install from source.

## Feature gaps

### Deployments

Post-merge deploys shipped on 2026-09-04: `deploys:` in `.stratum/policy.yaml`
publishes the merged tree to Cloudflare static assets, a Cloudflare Worker
script, or Vercel, using per-project encrypted secrets. See
[user-guide/deployments.md](./user-guide/deployments.md) for what exists.

The shape of that first version is worth stating, because it explains every gap
below. Cloudflare's guidance for Sandboxes is explicit that live API keys must
not be passed into one, so the design separates the untrusted step from the
credentialed step: **the Worker calls the provider's HTTP API directly and the
credential never leaves it.** That is why there is no CLI in the deploy path
(and so no `npx` resolving a repo-supplied `node_modules/.bin/wrangler` with the
token in its environment), why the `command` escape hatch was cut, and why v1
needs no `SANDBOX` binding at all.

#### A build step

The single biggest limit. v1 deploys the tree *as committed*, which serves
static sites, single-file Workers, and `vercel` (whose API builds the uploaded
source remotely) — but not the median project, which runs `npm run build`.

The deploy half does not change: build in a sandbox with **no credentials** and
egress denied, then have the Worker upload the artifact. Two prerequisites:

- **Enable `[[sandboxes]]`.** It is still commented out in `wrangler.toml`, so
  nothing that executes code runs on any deployed instance — not the `sandbox`
  evaluator, not `merge.postMergeCommand`, and not a build.
- **`git clone` inside the sandbox** instead of `materializeTree`, which reads
  the tree into the Worker and writes it back file-by-file, base64-encoding
  binaries. Tolerable for uploading a committed `dist/`; not viable once
  `node_modules` is involved. Authenticated smart HTTP already exists
  (`src/routes/git-http.ts`), so a short-lived read token is enough.

If a build ever needs a private registry credential, that is the case for
Sandbox **outbound Workers**: the handler runs in the Workers runtime, holds the
secret, and attaches it to requests on the way out, so the container never sees
it.

#### Deployment status that reflects the provider

A `vercel` deployment is recorded `succeeded` when Vercel has *accepted* the
upload — its `readyState` is carried into the row's reason, but Stratum does not
poll, so a deploy that later fails to build still reads green. The same shape
will apply to any provider that builds asynchronously.

The fix is a non-terminal state completed by polling or a provider webhook,
which is the same machinery an async check-reporting API would need.

#### Rollback

Shipped for deploy pipelines (#416): each successful deployment records its
version, and a rollback redeploys an earlier one. It does not undo a migration.
Static `deploys:` targets still have no rollback: retrying an earlier
successful commit re-runs the deploy. Both Cloudflare and Vercel can promote a
previous deployment by id, so recording that id would give static targets the
same.

#### Environments and promotion

Shipped for deploy pipelines (#416): ordered environments, each created only
after the previous one succeeded, with an optional approval gate. What is still
missing is **promotion of an artifact**: each environment runs its own steps
against the same commit and does not reuse what staging built. Static
`deploys:` targets remain a flat list of names with no relationship between
them.

This is the item most worth doing for reasons beyond parity. The approval gate,
the deployment record, the audit trail, and the invariant that agent credentials
cannot approve all already exist; what is missing is the environment as a
first-class object and a "what is live where" view. Together they finish the
sentence the product has been writing since branch protection: an agent can
write code, open a change, and land it — and cannot ship it to customers.

Build provenance follows cheaply from the same records: which agent, model and
prompt produced the commit is already stored, so attesting that an artifact was
built from that commit and deployed by a named human is an extension rather than
new infrastructure.

#### Preview deploys for unmerged changes

The most-requested and the most dangerous, because it publishes agent-authored
code that no human has approved — the case v1 deliberately excluded by running
only after merge. It needs the build step first, and a **separate
preview-scoped credential**; reusing the production token behind a flag would
undo the reason the credential never enters a sandbox.

#### Netlify

The `DeployTarget` interface accommodates it and nothing else blocks it.

#### Operational gaps

- **`changes/merge-batch` runs no post-merge check.** It does now deploy
  (#416): once, for the batch's final commit. The missing post-merge check is
  a pre-existing asymmetry in that endpoint.
- **The outbox recovery window.** A failed `DEPLOY_QUEUE.send` is recorded to the
  event outbox and re-enqueued by the five-minute sweep — but only when the
  failure is *observed*. An isolate that dies between the status write and the
  send leaves a `queued` row nothing reclaims. A stale-queued sweep over
  `deployments` would close it.
- **`DEPLOY_SECRET_KEY` rotation.** Rotating it makes every stored secret
  undecryptable, with no re-encryption path; the runbook says so, but the fix is
  a re-encrypt job.
- **Approval strength.** The gate refuses agent identities, but a user's scoped
  API token and MCP OAuth grants both set `userId` and are accepted, so it means
  "not an agent" rather than "a human at a keyboard". `cannotMintLegacyCredential`
  in `src/middleware/auth.ts` shows the stronger session-vs-token distinction the
  routes would need.
- **A deploy-only policy still needs an `evaluators:` block.** A policy file
  without one is treated as malformed, which blocks *all* merges with an error
  about evaluators — a poor first-hour experience for someone who only wanted a
  deploy. Relaxing it changes when the merge gate fails closed, so it needs its
  own decision rather than being folded in.

### Git LFS support

Stratum has no Git LFS support at all — the smart-HTTP router serves only
`info/refs`, `git-upload-pack`, and `git-receive-pack`; there is no
`/info/lfs` route or `objects/batch` endpoint, so LFS-enabled clones fail at
the batch call with a 404. With the 50 MB git push body cap
(`MAX_GIT_BODY_BYTES` in `src/routes/git-http.ts`), large-binary workflows
are blocked entirely (see the "Git LFS: not supported" section in
[CURRENT_CAPABILITIES.md](./CURRENT_CAPABILITIES.md)).

An implementation would require:

- **LFS batch API**: `POST <repo>.git/info/lfs/objects/batch` plus
  upload/download transfer endpoints, authenticated with the same API-key
  Basic auth as the git router.
- **R2 object store** for LFS content, addressed by OID (SHA-256), with
  size verification on upload.
- **Pointer handling in browse/diff**: detect LFS pointer files and resolve
  or label them instead of rendering the raw pointer text.

Until then, the guidance is: keep binaries out of Stratum-hosted repos, or
keep LFS-dependent repos on GitHub in layer mode.

## Deferred UX recommendation

From [research/master-plan-alignment.md](./research/master-plan-alignment.md),
not a master-plan line item:

### Client-side unified/split diff toggle — ✅ done

The diff viewer
([`src/ui/components/diff-view.tsx`](../src/ui/components/diff-view.tsx))
now renders both views and switches instantly with a pure-CSS checkbox toggle —
no page reload, no content refetch, and no client-side JavaScript, preserving
the server-rendered-only invariant.
