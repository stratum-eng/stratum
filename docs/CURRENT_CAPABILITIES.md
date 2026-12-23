# Stratum Current Capabilities

Last updated: 2026-12-23 — reflects completion of the master-plan feature roadmap
(Phases 0–3 plus the code-level Phase 4 hardening items), plus post-merge
deployments and deploy pipelines, scoped API tokens, the MCP server and
browser-based CLI login, check runs, the push mirror to GitHub and break-glass
resync, enterprise OIDC SSO + SCIM provisioning (#253) with org-required single
sign-on, and the Git LFS and submodule limitations recorded below.

> **Read the caveats, not just the bullets.** Two capabilities below exist in
> code but cannot be used on a stock instance, because the Cloudflare Sandboxes
> binding they need is a gated beta and is **commented out in `wrangler.toml`**
> (`# [[sandboxes]]`, `wrangler.toml:170` — the only occurrence in the file, and
> named environments do not inherit top-level bindings). See
> [Sandbox-dependent features](#sandbox-dependent-features-unavailable-by-default).

## Core platform

- Cloudflare Worker (Hono) on Artifacts, KV, D1, Queues, R2 (backups), Workers
  AI, Analytics Engine, Email, and four Durable Objects — `MergeQueue`,
  `RepoDO`, `MagicLinkRateLimiter` and `UsageMeter` (`src/index.ts:58-61`,
  `wrangler.toml:87-105`).
- Project create/import (GitHub/GitLab/Bitbucket), workspace fork/commit/delete,
  change creation with queued evaluation, evaluation-gated merge, provenance
  (records the agent, the model and prompt hash snapshotted at change creation, and
  the eval score per merged commit; full per-evaluator evidence is linked by change).
- Project resolution accepts namespace/slug refs, legacy names, and falls back to a
  scan — the change/review APIs work for all project generations.
- Org-owned projects: org membership grants read; org owner/admin role or a
  write/admin team grants write. Agents inherit their owning user's access.

## Evaluation & merge pipeline

- Evaluators: secret scan (always on, blocking), diff, webhook, LLM, sandbox
  (Sandboxes binding — **unavailable by default**, see below; fails closed when
  absent). The LLM evaluator runs on the Workers AI binding by default, or on the
  project's own credential against an operator-configured provider (`anthropic`
  or an OpenAI-compatible endpoint) — see BYOK below. Per-change evaluator
  evidence and resource costs (LLM tokens, sandbox time, git ops); token counts
  are the ones the provider reported, and fall back to a `~4 chars/token`
  estimate — marked `estimated` on the cost record — only for a response that
  omits them.
- **Check runs** (#414, ADR 011): a `checks` evaluator entry dispatches each
  evaluated revision to an external runner (signed POST, returns immediately)
  and the runner reports per-job results — `queued → running →
  passed|failed|errored` — through a signed callback, `POST /api/checks/:id`.
  Check names are declared in the base policy; a runner cannot create one. A
  check that has not finished by its deadline (default 30 minutes) is flipped
  to `errored` by the five-minute cron. Shown on the change page, listed and
  re-run over the API and MCP. Status, summary and a link only: no logs,
  annotations or artifacts, no cancellation, no events, no CLI commands.
- Branch protection in `.stratum/policy.yaml` (`merge:`): required evaluators
  (latest run per type), required check runs (`requiredChecks`: the newest run
  per name for the evaluated revision must be `passed`; missing, queued,
  running, failed and errored all block), required human approvals, force-merge control
  (**deny-by-default** — force is only allowed when the policy sets
  `merge.allowForce: true`), and staleness rejection: `requireFreshBase` blocks a
  moved project base (409 STALE_BASE), and a merge is rejected if the workspace
  advanced since it was evaluated (409 STALE_WORKSPACE).
- Post-merge smoke command in a sandbox with auto-revert (forward revert commit,
  change marked `reverted`, `change.reverted` event) — **unavailable by
  default**, see below.
- Post-merge deployments in `.stratum/policy.yaml` (`deploys:`): a named list of
  deploys, each with a `target` (`cloudflare-pages`, `cloudflare-workers`,
  `vercel`), an optional `dir`, declared `secrets`, and an optional
  `requiresApproval` gate. Triggered only when the post-merge check did not
  revert or fail — a check that was *skipped* (no `postMergeCommand`, or no
  Sandboxes binding) does not hold a deploy back
  (`src/queue/deploy-queue.ts:361`), so deployments work on a stock instance even
  though the smoke check does not. Run from a queue consumer against the tree at
  the pinned merge commit, with per-project AES-GCM-encrypted secrets
  (`DEPLOY_SECRET_KEY` required; project admins only, agents refused),
  supersession of older deploys of the same name, retry as a new attempt (open to
  an agent with write access, unlike approval), and `deployment.requested` /
  `deployment.succeeded` / `deployment.failed` events. Static targets have
  **no build step**; **deploy pipelines** (#416, the `deploy:` section of
  `.stratum/ci.yaml`) run a project's own steps per environment on the CI
  executor, in order, with an approval gate between environments, one
  deployment per environment at a time, a recorded version and a rollback
  action. Pipeline credentials live in the executor, not in Stratum. A
  rollback redeploys an earlier version and does not undo a migration. **No
  preview deploy** — see `user-guide/deployments.md`. A batch merge
  (`changes/merge-batch`) runs no post-merge check and triggers one deploy, of
  its final commit. Pipelines have not yet been run against a deployed
  executor. The deploy DLQ (`stratum-deploys-dlq`) has no consumer: dead-lettered
  messages sit there for manual inspection.
- Push mirror to GitHub (#417): a per-project, admin-configured, fast-forward-only
  copy of the default branch and tags, pushed from the `stratum-mirrors` queue
  after each merge with a GitHub App installation token limited to the mirror
  repository (`src/github/mirror.ts`, `src/github/remote.ts`). Never force-pushes
  or deletes; a non-ancestor target is marked `diverged` and waits for an admin.
  A mirrored project is in forge mode: inbound sync and PR promotion are refused.
  **Tags are mirrored but there is still no way to create one on a project** —
  the project remote refuses tag pushes (#182) — so only tags that arrived by
  import or restore exist to mirror. See `user-guide/push-mirror.md`.
- Break-glass resync (#418): `POST /api/projects/:namespace/:slug/resync` and a
  settings card fast-forward a project's default branch to the same branch on
  its mirror (or, with no mirror, its linked GitHub repository)
  (`src/github/resync.ts`, `src/routes/resync.ts`). Fast-forward only; project
  admins only, with no OAuth grants, no agents and no MCP tool. **The commits it
  brings in bypass evaluation, the post-merge check and deploys**, and the audit
  entries and `branch.resynced` event say so. Default branch only: no tags, no
  other branches, no dry run. The operator procedure is
  `runbooks/break-glass-self-hosting.md`, **not yet rehearsed on staging**.
- Human reviews (approve / request changes) move the change state machine and are
  human-only; agents cannot approve work.

### Sandbox-dependent features (unavailable by default)

`[[sandboxes]]` is a gated Cloudflare beta and is commented out in
`wrangler.toml` (`wrangler.toml:169-171`; it appears nowhere else, and named
environments do not inherit top-level bindings). Unless an operator has
Sandboxes access and uncomments it, `env.SANDBOX` is absent on **every**
environment, including the maintainer's hosted instance, with two consequences:

- **The `sandbox` evaluator is not skipped — it fails closed.**
  `buildEvaluators` substitutes an `UnavailableEvaluator` that returns score 0
  / failed (`src/services/change-flow.ts:242-256`), so naming `sandbox` in
  `merge.requiredEvaluators` **blocks every merge in that project** until the
  binding is enabled or the evaluator is removed from the policy.
- **`merge.postMergeCommand` is skipped with a warning**: `post-merge.ts`
  logs `Post-merge command configured but SANDBOX binding is absent` and returns
  `{ status: "skipped", reason: "Sandbox binding is not configured" }`
  (`src/merge/post-merge.ts:39-44`). Nothing runs and nothing is reverted, but
  the skip is reported — it is in the logs and in the merge's post-merge status,
  not swallowed.

This repo's own `.stratum/policy.yaml` uses only `diff` and `llm` and sets no
`postMergeCommand`, so it avoids both. The `llm` evaluator has the same
fail-closed shape when the AI binding is absent
(`src/services/change-flow.ts:235-241`), but `[ai]` **is** bound in every
environment (`wrangler.toml:84-85`), so it works out of the box.

## Usage metering, entitlements, and BYOK

- Every cost record names who pays for it (`owner_id`, `owner_type`) and whether
  it was `platform` or `byok` spend, and rolls up into `usage_periods`, an
  owner-scoped monthly aggregate keyed `(owner_id, period, meter, source)`.
  Metering is **always on**, including self-hosted: it is a ledger, not a
  paywall.
- BYOK for the `llm` evaluator: an operator allowlist (`LLM_PROVIDERS`) of named
  providers (`anthropic`, `openai-compatible`), selected by name from
  `.stratum/policy.yaml`, with the project's own credential read from
  `project_secrets`. A policy can never supply a `baseUrl`. Every failure path
  fails the gate closed and none falls back to the operator's `AI` binding.
  See `adr/008-llm-provider-byok-threat-model.md`.
- A `UsageMeter` Durable Object holds the monthly reserve/settle counters and a
  bucketed sliding `evaluations_per_hour` window (a rate ceiling BYOK does not
  lift).
- An entitlements seam (`BILLING_SERVICE_URL` + `BILLING_SERVICE_SECRET`) that
  is **inert when unset** — every allowance reads as unlimited, no meter binding
  is touched, and nothing can be refused. Plan definitions and payment live
  outside this repository. Enforcement is additionally observe-only unless
  `ENTITLEMENTS_ENFORCE=1`: a decision is evaluated and recorded, and admits.
- Limits are checked against the **acting user** (an agent resolves to its
  owner), not the project's owner, so an allowance follows the person. The one
  exception is an organization whose plan is positively known to pool usage:
  for that organization's projects the organization is the subject. Recording
  still names the true owner, so the ledger is unaffected.
- Visibility: `/settings/usage`, an 80%-of-a-meter banner and one email per
  crossing, `stratum_get_usage` over MCP, and `GET /api/users/me/usage`. The
  billing surface is read-only everywhere — no tool or endpoint can raise a
  limit, buy capacity, or set a provider key.

## Events & integrations

- Durable event outbox in D1 → queue consumer with handler registry → 5-minute
  sweep cron re-enqueues stale events. At-least-once processing.
- Per-project activity feed (UI + API) over the event stream.
- Per-project webhooks with HMAC-SHA256-signed deliveries, event filters,
  delivery log, SSRF-guarded URLs, and in-place signing-secret regeneration.
- Issue tracker with per-project numbering and auto-close when a linked change
  merges. Bidirectional GitHub sync (inbound webhooks, outbound PR promotion).
- Remote **MCP server** at `/mcp` (a protected resource of the OAuth server
  above), advertising `tools` only — 40 tools spanning whoami, usage, projects
  (create/import/import status/sync/branches), files, activity, workspaces,
  workspace git remotes, commits, changes (create/list/get/review/merge/reject/re-evaluate/comment/
  promote to GitHub), check runs (list/re-run), issues, and organizations, members and teams
  (`buildTools` in `src/mcp/tools.ts`). The tools call the same route
  handlers as the REST API, so scope and agent-identity rules apply unchanged.

## Auth & security

- Magic-link email auth, GitHub OAuth, Google OAuth (email-identity model), and
  named API tokens (`read` or `read_write`, optionally expiring after 1–365
  days, individually revocable, 20 active per user —
  `src/storage/api-tokens.ts:15-21`); agent tokens bounded by an owning user's
  access. A `read` token is refused on every non-`GET`/`HEAD` request before
  routing (`src/middleware/auth.ts:227-241`) and on `git push`. OAuth logins
  persist a stable (issuer, subject) identity per provider — GitHub links to an
  existing account only via a verified email.
- Stratum is itself an **OAuth 2.1 authorization server** (RFC 7591 dynamic
  registration, PKCE `S256` only): grants carry `mcp:read`/`mcp:write`, a
  1-hour access token and a rotating 30-day refresh token capped at 180 days
  absolute (`src/storage/oauth.ts:58-71`), and are revocable at
  `POST /oauth/revoke` or from **Settings → Connected applications**.
- Enterprise SSO: one OIDC connection per org, configured by an org
  admin/owner via `PUT/GET/DELETE /api/orgs/:slug/sso` (plus
  `verify-domains`, `enable`/`disable`, and `scim-token` sub-endpoints).
  Email domains must be DNS-TXT-verified (checked over DoH) before enabling.
  Users sign in at `/auth/sso` (org slug or work email) via authorization-code
  + PKCE; verified-domain emails are JIT-provisioned into the org. Requires
  the `SSO_ENCRYPTION_SECRET` secret (endpoints 501 without it). An org
  admin can require SSO for the verified domains (SI-411,
  `requireSsoForVerifiedDomains`): other browser sign-ins for those addresses
  are refused and their sessions end on next use, with an audited magic-link
  break-glass for the org owner (emailed to the owner and every other admin,
  12-hour session, not refreshable) that also asks for the owner's passkey,
  so it can be turned on only while the owner has one (SI-440). Turning it on
  shows how many tokens, agents, OAuth grants and legacy keys covered members
  made, with an opt-in to revoke them (the owner's own only by the owner,
  SI-443), also available afterwards
  (`POST /api/orgs/:slug/security/sso-credentials/revoke`).
- SCIM 2.0 Users provisioning at `/scim/v2` (per-connection
  `stratum_scim_*` bearer): Users CRUD with userName/externalId eq filters,
  adopt-existing-account semantics, and reversible deactivation
  (`users.disabled_at`) enforced at every credential path — legacy and scoped
  API tokens, OAuth grants, agent tokens, session cookies, git smart-HTTP, and
  all login flows — with session purge on deactivation. SCIM Groups are not
  implemented.
- CSRF protection (Origin/Referer enforcement for session-cookie mutations),
  API key rotation, settings UI for API token, agent token and OAuth grant
  management. Token management endpoints accept the browser session **only**
  (`SESSION_REQUIRED`, `src/routes/users.ts:130-142`).
- Append-only audit trail for sensitive operations with an admin query API;
  admin access requires `ADMIN_API_KEY` or the `ADMIN_EMAIL` user (fails closed),
  and an OAuth grant is refused on `/api/admin/*` before routing even when its
  owner is the instance admin (`src/middleware/auth.ts:344-358`).
- Rate limiting (global + import-specific), secret scanning on every change,
  workspace TTL sweep.

## UI

- Server-rendered (Hono JSX): dashboard, repo browser with collapsible file tree,
  syntax-highlighted file viewer (dependency-free lexer), commit log, changes with
  diff viewer + evaluator evidence + costs + reviews + comments, issues, activity,
  webhooks management, deployments (history, log tail for writers, Approve and
  Retry buttons), deploy-secret management in project settings, settings, and a
  per-account usage page (`/settings/usage`). Open changes poll via meta
  refresh.

## Tooling

- `cli/` — @stratum-eng/cli covering projects, workspaces, commits, changes incl.
  review/merge, issues, activity and account. `stratum login` is a
  browser-based OAuth 2.1 + PKCE flow against a loopback redirect (RFC 8252),
  with `--read-only` for an `mcp:read` grant and `--key <token>` as the
  headless path for CI (`cli/src/index.ts:54-133`); `stratum logout` always
  clears the local credential and revokes the grant on a best-effort basis
  (`cli/src/index.ts:148-171`). Deployments have no CLI command yet — use the
  API or the UI.
- `agent/` — @stratum-eng/agent reference agent: identity → fork → Claude edit plan
  → commit → Change with evaluation.

## Known limitations / future work

- Project/workspace identity lives in KV; changes, issues, events, costs, and
  audit live in D1. Full identity migration to D1 is future work (so is
  `workspace.deleted` event emission, blocked on an id→name index).
- Change creation and re-evaluation run on `EVALUATION_QUEUE`, or inline on the
  request if it is unbound or the send fails. A gated `git push` always evaluates
  inside its own request, because its response is how the pusher learns the
  verdict (ADR 009).
- Team permissions are org-wide; per-project team grants are not implemented.
- The Cloudflare Sandboxes binding is a gated beta and is commented out in
  `wrangler.toml`, so the `sandbox` evaluator and `merge.postMergeCommand` are
  unusable on a stock instance — see
  [Sandbox-dependent features](#sandbox-dependent-features-unavailable-by-default).
- Deployments have no preview environment, a rollback does not undo a
  database migration, deploy pipelines need the CI executor and have not been
  exercised end to end on a deployed one, and the deploy DLQ has no consumer.
- Phase 4 operational items remain: load testing at 1000+ concurrent workspaces,
  D1 hot/cold rotation, and the rest of multi-tenancy/billing for
  a managed offering — the metering, entitlement and enforcement machinery above is
  in the tree, but plan definitions, checkout and subscription state are not,
  and there is no org billing UI, no seat model, and no retention or storage
  limit. OIDC SSO + SCIM and the SSO enforcement toggle shipped; SAML, SCIM Groups,
  and an SSO management UI (API only today) remain.
- Durability is covered: D1 and KV identity back up to R2 daily and on demand,
  along with the reachable history of a rotating slice of repos (coverage rotates
  across runs under a per-run cap), with a tested restore path
  (`docs/runbooks/backup-restore.md`).
- Git submodules are not supported (#258). A gitlink tree entry (mode 160000)
  at any depth, or a root-level `.gitmodules` file, is detected and rejected at
  the three points repo content enters Stratum — GitHub import, a gated push,
  and REST change creation (the last two share one scan, in the diff the change
  gate computes). The rejection carries the `SUBMODULES_UNSUPPORTED` code
  internally, but each entry point reports it in its own transport's terms: a
  gated push answers 200 with a per-ref `ng` reason and a permanent
  `push rejected` message, `POST /api/projects/{name}/changes` answers 400 with
  the explanatory message, and an import records the queue job as `failed`
  rather than answering any request at all. Change creation fails
  closed unconditionally: submodule content is refused, and so is a change
  whose scan could not run — that is the gate that keeps submodule content out
  of a server-side merge, which would otherwise corrupt it silently
  (isomorphic-git's checkout drops a gitlink from the materialized working
  tree). The import guard is deliberately best-effort: if the imported tree
  cannot be read at all — the read token cannot be minted, the clone fails, or
  the scan itself errors — the import proceeds with a warning and is left
  unscanned rather than failing a healthy repo on an infrastructure hiccup, so
  a completed import is not on its own proof the repo is submodule-free.
  Recursive submodule clone/browse is future work; see
  `user-guide/importing.md#unsupported-content`.

## Git LFS: not supported

Git LFS is entirely absent from Stratum:

- The git smart-HTTP router (`src/routes/git-http.ts`) exposes only
  `info/refs`, `git-upload-pack`, and `git-receive-pack` for projects and
  workspaces. There is **no `/info/lfs` route and no `objects/batch`
  endpoint**, so an LFS-enabled clone or push fails when the `git lfs` client
  calls the batch API — the request falls through to the app's 404 handler
  (`{"error": "Not found"}`).
- Nothing server-side understands LFS pointer files: browse and diff render a
  pointer file as its small text content, and imports bring over pointers,
  not the binaries behind them.
- Git push request bodies are capped at **50 MB**
  (`MAX_GIT_BODY_BYTES = 50 * 1024 * 1024` in `src/routes/git-http.ts`), so
  committing large binaries directly instead of via LFS is also blocked
  beyond that size.

Together these mean large-binary workflows are not viable on Stratum today.
Practical guidance:

- Keep binaries out of Stratum-hosted repos (generated assets, models, media
  belong in object storage referenced by URL).
- Keep LFS-dependent repos on GitHub and use **layer mode** (bidirectional
  sync) so agent work still flows through Stratum's gates.

Supporting LFS would require, at minimum: implementing the LFS batch API
(`POST <repo>.git/info/lfs/objects/batch`) plus the transfer endpoints, an R2
object store for LFS content addressed by OID, and pointer-file awareness in
the browse/diff surfaces so pointers resolve to their objects. This is
tracked as future work in `REMAINING_WORK.md`.
