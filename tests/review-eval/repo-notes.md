# Stratum repository map for reviewers

A fixed summary of the codebase, given to an agentic reviewer before it explores, so it opens the
files that matter instead of mapping the repository itself. It describes structure and the rules a
change must follow; it says nothing about any particular pull request. Regenerate it when the
layout changes (in production, once per commit to main).

## What Stratum is

An agent-first code forge on Cloudflare: one Worker (Hono) in `src/`, with D1 (SQL, `migrations/`),
KV (project and workspace identity), R2, Queues, Durable Objects and Cloudflare Artifacts for git.
The web UI is server-rendered JSX and must work with JavaScript off. GitHub (`stratum-eng/stratum`)
holds `main`; Stratum opens the pull requests ("layer mode").

## Where things live

| Area | Files |
|---|---|
| Change lifecycle (create, evaluate, review, promote, merge) | REST handlers `src/routes/changes.ts` (very large: search it, don't read it whole); pipeline `src/services/change-flow.ts`; storage and status guards `src/storage/changes.ts`, `src/storage/change-evaluation.ts`, `src/storage/eval-runs.ts`, `src/storage/change-reviews.ts`; page `src/ui/pages/change-detail.tsx`, list `src/ui/pages/changes.tsx` + `src/storage/change-list.ts` |
| Change statuses | open, evaluating, external, needs_changes, accepted, approved, promoted, merged, rejected. A promoted change has a GitHub pull request and can be re-evaluated; promoting again force-pushes the workspace tip to the same PR |
| Asynchronous evaluation | queue consumer `src/queue/evaluation-queue.ts`, runner `src/services/evaluation-run.ts` (ADR 009) |
| Evaluators (the gates) | `src/evaluation/`: policy file and merge-protection files `policy-loader.ts`; AI review `llm-evaluator.ts`, `review-plan.ts`, `review-context.ts`, `review-findings.ts`, `review-guidance.ts`, `advisory.ts`; diff parsing `diff-lines.ts`, `diff-evaluator.ts`; `secret-scanner.ts`, `sandbox-evaluator.ts`, `webhook-evaluator.ts`, `ci-config.ts`; shared types `types.ts` |
| Reporting to GitHub | commit statuses and verdict comment `src/github/sync.ts`; `report-standing.ts`; inline review `inline-review.ts`; reconciling promoted changes with their PRs `pr-reconcile.ts`; check runs as statuses `check-status.ts`; webhooks in `src/github/webhooks.ts`; GitHub API `client.ts`, app auth `app-auth.ts`; pushing a change `src/storage/github-push.ts` |
| Pull requests from the GitHub mirror | `src/github/mirror-pulls.ts`, `src/storage/external-pull-requests.ts` |
| Git and workspaces | `src/storage/git-ops.ts` (very large), native Artifacts reads `artifacts-reads.ts`, `native-diff.ts`, `native-reads.ts`; workspace commits `src/routes/workspaces.ts`, `src/storage/commit-edits.ts`; smart HTTP `src/routes/git-http.ts`; per-repo ref authority `src/queue/repo-do.ts` |
| MCP server | tools `src/mcp/tools.ts`, argument schemas `src/mcp/schema.ts`, API calls `src/mcp/client.ts` |
| Auth, orgs, security | `src/middleware/auth.ts`, `csrf.ts`, `rate-limit.ts`, `security-headers.ts`; `src/routes/auth.ts`, `orgs.ts`, `sso.tsx`, `passkeys.ts`, `mcp-oauth.tsx`; tokens `src/storage/api-tokens.ts` |
| Checks and CI | check runs `src/services/check-runs.ts`, `src/routes/checks.ts` (ADR 011); main Worker side of the CI executor `src/services/ci-executor.ts`; the executor itself is a separate Worker in `ci-executor/` (ADR 012) that runs unreviewed code and must never get a D1, KV, Artifacts or main-Worker binding |
| Deploys of Stratum itself | `.github/workflows/ci.yml` (deploys staging then production from main, with `scripts/deploy-guard.mjs` deciding whether a run's commit may deploy); manual `deploy-production.yml`; `deploy-ci-executor.yml`; Worker config `wrangler.toml` (top level and `[env.*]` sections) |
| Other CI | `pr-checks.yml` (lint, typecheck, unit, package suites, integration), `pr-docs.yml` (docs and changelog rule, `scripts/pr-docs.ts`), `review-eval.yml`, `pr-preview.yml` |
| Tests | Vitest: `tests/*.test.ts`, `tests/integration/`; packages `cli/`, `agent/`, `ci-executor/` have their own suites |

## What a change must update alongside the code (AGENTS.md is authoritative)

- A user-visible change under `src/`, `cli/src/`, `agent/src/` or `migrations/`: a new fragment in
  `changelog.d/` (never an edit to `CHANGELOG.md`), unless the PR says `No changelog: <why>`.
- A change to an API route's shape or behaviour: `docs/api/openapi.yml` and the matching page in
  `docs/api/endpoints/` (changes.md, projects.md, workspaces.md, issues.md, ...). Error codes:
  `docs/api/errors.md`.
- A change to MCP tools: `docs/user-guide/mcp.md`. CLI: `docs/user-guide/cli.md`. Evaluator or
  `.stratum/policy.yaml` behaviour: the user guide page for it (`code-review.md`, `checks.md`,
  `ci.md`, `trust.md`, ...).
- `website/src/content/docs/` is generated from `docs/user-guide/` and `docs/api/`: a docs change
  without the regenerated mirror fails CI; a hand edit there is overwritten.
- A D1 schema change: a new numbered file in `migrations/`.
- UI (`src/ui/`, `src/routes/*.tsx`): `docs/design/DESIGN.md` tokens and checklist.
- Never a skipped test; no `any`; errors as `Result` values, never swallowed.

## How to spend your exploration

Reading is what this review costs, so read with purpose:
1. Read `diff.patch` and `pr.md` first. The diff already shows the changed code: don't reopen whole
   changed files to see it again.
2. Use this map to pick the few places that could break: callers of a changed function, the other
   writers of a changed column or status, the docs and OpenAPI entries the rules above require.
3. Search with `rg -n` and read line ranges (`sed -n 'START,ENDp' file`), never a whole large file
   (`src/routes/changes.ts`, `src/storage/git-ops.ts`, `src/routes/ui.tsx`, `src/routes/projects.ts`
   and `docs/api/openapi.yml` are thousands of lines). Don't list directories this map already covers.
4. Aim for about 15 shell commands. Stop exploring once each candidate problem is confirmed or
   dropped, and answer.
