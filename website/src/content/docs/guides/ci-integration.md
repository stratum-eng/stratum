---
title: "CI Integration (Bring Your Own CI)"
description: "Bring your own CI: run evaluations on your existing infrastructure and report verdicts back."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/ci-integration.md"
---

Stratum has **no native CI runner** — there are no workflow files, no hosted
build agents, and no GitHub Actions replacement. What Stratum *does* run for
you is its evaluation and merge pipeline, and it gives you a small, fixed set
of ways to get code executed as part of that pipeline. This page inventories
them honestly and shows how to wire an external CI system you host into the
evaluation gate.

## The complete code-execution inventory

Stratum causes code to run in exactly four places, all driven by
`.stratum/policy.yaml`. The first three run inside Stratum's own pipeline; the
fourth hands your code to a hosting provider that runs it:

> [!IMPORTANT]
> **Two of these four need the Cloudflare Sandboxes binding, and it is not
> enabled — on the hosted instance or by default anywhere.** `[[sandboxes]]` is
> commented out in every environment of the repository's `wrangler.toml`,
> because Sandboxes is a gated beta.
>
> That makes **1. the sandbox evaluator** and **3. `merge.postMergeCommand`**
> unavailable unless you self-host *and* have Sandboxes access *and* uncomment
> the binding. The consequence is not cosmetic: a policy naming the `sandbox`
> evaluator does not skip it, it **fails closed** — score 0, failed. How far
> that reaches depends on two policy settings:
>
> - Under the default `requireAll: true`, the aggregate verdict is
>   `every(passed)` (`src/evaluation/composite-evaluator.ts:63-65`), so the
>   failed `sandbox` result sinks it. The change lands in `needs_changes` and
>   **every merge in that project is blocked** until you remove the evaluator.
>   The one exception is `merge.allowForce: true`, which is off by default
>   (force is deny-by-default, `changes.ts:477-480`) and which lets a writer
>   force *other* changes past the failed evaluator — but **not the policy edit
>   that removes it**: `.stratum/policy.yaml` is protected config, and force is
>   refused on a change that touches it (`changes.ts:483-488`). So force is not
>   a way out of this particular trap.
> - Under `requireAll: false` the aggregate is `some(passed)`, so another
>   passing evaluator still carries it — *unless* `sandbox` is named in
>   `merge.requiredEvaluators`, which is checked per evaluator
>   (`src/merge/protection.ts:73-80`) and blocks the merge on its own either way.
>
> See [the sandbox evaluator](#1-the-sandbox-evaluator) for why it behaves that
> way.
>
> Neither **2. the `webhook` evaluator** nor **4. `deploys:`** needs the
> Sandbox binding, but they are not equally ready. The webhook evaluator needs
> only a reachable `https://` endpoint you host and its `url` in the policy.
> `deploys:` needs deployment setup first: a supported `target`, that
> provider's credentials in the project secret store, an instance-level
> `DEPLOY_SECRET_KEY` to decrypt them, and a `DEPLOY_QUEUE` binding — without
> those a deployment fails or is never enqueued. See
> [Deployments](/guides/deployments/). If you want tests gating your merges today,
> the webhook evaluator is the supported route.

### 1. The sandbox evaluator

The `sandbox` evaluator (`src/evaluation/sandbox-evaluator.ts`) checks the
**full workspace tree at the evaluated commit** — the same tree the merge would
land — out with git inside a fresh Cloudflare Sandbox and runs a command there
(default `npm test`, default timeout 60s, configurable via `command` and `timeoutMs`).
If the tree carries a `package.json` it installs first, using `npm ci` when a
lockfile is present and `npm install` otherwise, and passing `--ignore-scripts`
unless the policy opts in (see below). Exit code 0 scores 1.0; otherwise the
test output is parsed for `N passed / M failed` counts to derive a partial
score.

**npm lifecycle scripts are disabled by default.** The evaluated tree is
authored by an agent or by anyone who can push to the workspace, so its
`package.json` could declare `preinstall`/`install`/`postinstall` — which would
run before any human has reviewed the change. Installs therefore pass
`--ignore-scripts`. If your build genuinely needs them (native modules, a
`prepare` step), opt back in:

```yaml
evaluators:
  - type: sandbox
    allowInstallScripts: true
```

Note that a native module will usually *install* fine with scripts ignored and
then fail later, when the test command tries to load the unbuilt binary — so an
opaque `.node` load error in your suite is the symptom to look for. Because
`.stratum/policy.yaml` is a protected config file, flipping this flag requires
a human approval and cannot be force-merged.

**Every evaluation has a total time budget** (`totalBudgetMs`, default 150s)
covering the tree read, dependency install, and the command. Each phase is
granted whatever is left, and exhausting the budget returns a failing verdict
whose reason names the phase — `sandbox budget exceeded (install)` — rather
than hanging until your client times out. The per-phase defaults (90s install,
60s command) sum to exactly the budget, so you only encounter it if you have
raised a timeout or your repo is genuinely slower than the budget allows.

It **requires the optional `SANDBOX` binding**. If a policy names a `sandbox`
evaluator and the binding is absent, the evaluator does not silently
disappear — it is replaced with an "unavailable" evaluator that returns
score 0 / failed (see `buildEvaluators` in `src/services/change-flow.ts`).
In other words, it **fails closed**.

The evaluator's `diff` argument is ignored on purpose: an earlier version
reconstructed a pseudo-tree from the diff's `+` lines, which could not run a
real suite — no base tree, no untouched sources, no `package.json` unless it
happened to change. The tree is read from the repo instead.

It is still not a general CI environment — one command, one timeout, no
matrix, no artifacts, no caching between runs — but it does run against real
sources rather than a reconstruction.

### 2. The `webhook` evaluator — your CI, called synchronously

The `webhook` evaluator (`src/evaluation/webhook-evaluator.ts`) is the
bring-your-own-CI hook: Stratum POSTs the change to an HTTPS endpoint you
host, and your endpoint returns the verdict. The full contract is documented
[below](#the-webhook-evaluator-contract).

Its asynchronous sibling is the `checks` evaluator: Stratum POSTs the change to
your endpoint and returns at once, and your runner reports each job's result
later through a signed callback. It executes nothing itself either — the code
runs on your infrastructure. Use it when a suite takes longer than one request
can wait, or when you want a result per job. See [Check runs](/guides/checks/).

### 3. `merge.postMergeCommand` — post-merge smoke in a sandbox

After a merge, the policy's `merge.postMergeCommand` (if set) runs in a
Cloudflare Sandbox against the **merge commit**, checked out with git inside
the sandbox (`src/merge/post-merge.ts`), with a default timeout of 60s
(`postMergeTimeoutMs`), which also bounds the checkout. A merge that cannot be
checked out skips the check rather than reverting. On failure the merge is
automatically reverted unless `merge.autoRevert: false`. Like the sandbox
evaluator, this requires the `SANDBOX` binding; without it the check is
skipped with a warning.

### 4. `deploys:` — publishing the merged tree to a provider

After a merge survives the post-merge check, each entry in the policy's
`deploys:` list uploads the merged tree to a hosting provider —
Cloudflare (static assets or a Worker script) or Vercel — using credentials
stored in the project's encrypted secret store. Stratum does not execute that
code itself; the provider does, once it is published.

A `deploys:` entry has **no build step**: the tree is deployed exactly as
committed. A project that needs a build, database migrations or a staging
environment before production declares a **deploy pipeline** instead — its own
commands, run by the [first-party CI executor](/guides/ci/) after the merge. Either
kind can be gated behind an approval (`requiresApproval: true`), retried, and
rolled back to an earlier deployment; neither gives you a preview environment.
See
[Deployments](/guides/deployments/) for the full configuration reference, the
per-target secrets, and the limits.

That's it. Everything else — building artifacts, scheduled jobs, matrix runs,
artifact retention — must live in a system you run outside Stratum.

## The webhook evaluator contract

Configure it in `.stratum/policy.yaml`:

```yaml
evaluators:
  - type: webhook
    url: https://ci.example.com/stratum-eval
    secretRef: WEBHOOK_EVALUATOR_SECRET   # optional; names a project secret that signs the request
    timeoutMs: 10000                      # optional; default 10000 (10s)

merge:
  requiredEvaluators: ["secret_scan", "webhook"]
```

You can declare more than one `webhook` entry. Each is contacted independently,
with its own `url`, `secretRef` and `timeoutMs`, and each records its own eval run.
Because every one of them records the type `webhook`, a `requiredEvaluators`
entry for `webhook` means *every* receiver must pass — one receiver's rejection
blocks the merge even if the others approved. Re-evaluating replaces the whole
set, so a later passing round clears an earlier failure.

### The signing secret

Store the key as a **project secret** and name it with `secretRef`. Add it in
*Project → Settings → Deploy secrets*, or with
`PUT /api/projects/{namespace}/{slug}/secrets/WEBHOOK_EVALUATOR_SECRET` — the
same encrypted store, permissions, and `secret.written` / `secret.deleted`
audit trail deploys use ([Storing a secret](/guides/deployments/#storing-a-secret)).
The name must start with **`WEBHOOK_`** (uppercase letters, digits and
underscores, at most 64 characters, not ending in `_API_KEY`); anything else
fails the policy file closed. The prefix is a fence: a policy can only sign with
a secret stored *for signing*, never with a deploy credential
(`CLOUDFLARE_API_TOKEN`, `VERCEL_TOKEN`) or a BYOK provider key (`*_API_KEY`).
Otherwise anyone who can merge a policy edit could point `url` at their own
server and collect HMACs keyed with those credentials. The value is looked up each time the evaluator runs, so rotating
it takes effect on the next evaluation with no policy change.

- **A reference that does not resolve fails closed.** If the named secret is
  not stored, is empty, cannot be decrypted (`DEPLOY_SECRET_KEY` rotated), or
  the instance has no `DEPLOY_SECRET_KEY`, the evaluator records score 0 /
  failed with the reason (`Webhook: signing secret unavailable (…)`) and **does
  not contact your receiver**. It never sends the request unsigned and never
  signs with an empty key.
- **`secretRef` wins over `secret`.** If an entry sets both, the literal
  `secret` is ignored — not used even as a fallback when the reference fails —
  and a warning is logged. Delete the literal once `secretRef` is in place.
- **The literal `secret` is deprecated.** It still works for now and logs a
  warning each time it is used. A literal in `.stratum/policy.yaml` is
  **readable by anyone with read access to the repository**, and by the code
  under evaluation, which carries a copy of the policy: anyone who can read it
  can forge a signature your receiver will accept. If you used one, move the
  value to a project secret **and rotate it** — the old value is in your git
  history.

### Request (Stratum → your endpoint)

- `POST` with `Content-Type: application/json`.
- Body: `{"diff": "<unified diff of the change>", "policy": {...}, "baseSha": "<commit>"}`
  — the policy object is the parsed evaluation policy, so your endpoint can
  read its own config from `policy.evaluators`. It is passed through
  `sanitizePolicy` first (`src/evaluation/sanitize-policy.ts`), which strips
  `secret` and `secretRef` from every webhook evaluator entry, so no receiver sees any
  evaluator's signing secret — including its own. Provision your receiver's
  copy of the secret out of band; do not expect to read it from the payload.
- `baseSha` is the commit the diff was computed against: the commit the
  workspace forked from, which is the project's tip only while the workspace is
  up to date. It is resolved from the same clones that produced the diff.
  **Check out that exact commit and apply
  the diff to it.** Do not apply the diff to your mirror's current default
  branch: the branch can advance between diff generation and delivery, and
  `git apply` will often succeed anyway wherever the context lines still
  match — producing a pass or fail for a tree the change never proposed.
- `baseSha` is **omitted**, not null, when Stratum had no base to name. Treat
  its absence as "I cannot reproduce this" and reject the request rather than
  falling back to your branch tip.
- `baseSha` is inside the signed body, so it cannot be swapped in transit —
  **but only when a signing secret is configured**, because that is what produces the
  `X-Stratum-Signature` header at all. Without one nothing about the
  payload is authenticated, and an unsigned receiver must be reached over
  `https://` so the transport protects what the HMAC otherwise would.
- The field is additive: a receiver written against the earlier
  `{diff, policy}` contract keeps working, and simply keeps the failure mode
  described above.
- If `secretRef` (or the deprecated `secret`) is set, the header
  `X-Stratum-Signature: sha256=<hex>` carries an HMAC-SHA256 of the exact
  request body, keyed with the secret. Verify it
  before trusting the payload.
- The URL must be **`https://` on a public host**. An `http://` URL, localhost,
  private IP ranges, `.internal`/`.local` names, and bare single-label hostnames
  are rejected and the evaluation fails closed (score 0), with the reason in the
  result (for http: "URL not allowed (Must use https)"). Redirects are **not
  followed**; a 3xx counts as failure.

One property of the current contract is worth knowing before you point a
receiver at it. This section describes what ships today.

- **`http://` URLs are accepted**, and even a configured HMAC authenticates the
  body without encrypting it. Over plain HTTP the diff, the policy, and
  `baseSha` travel in cleartext, and an unsigned request over plain HTTP is
  neither authenticated nor confidential — anyone on the path can substitute the
  base the suite runs against. Use an `https://` URL and terminate TLS in front
  of your receiver; treat that as required, not advisory, when no secret is set.

### Response (your endpoint → Stratum)

Reply `200 OK` with JSON:

```json
{ "score": 0.95, "passed": true, "reason": "142 tests passed" }
```

- `score`: number (aggregated with the other evaluators' scores — averaged
  when `requireAll` is on, the default; max otherwise).
- `passed`: boolean verdict.
- `reason`: human-readable explanation shown in the change's evidence.

Any non-2xx status is recorded as a failed evaluation
(`Webhook failed: HTTP <status>`).

### The timeout constraint (important)

The call is **synchronous**: Stratum makes one HTTP request to your webhook and
aborts it after `timeoutMs` (default **10 seconds**, at most 120). The
evaluation run itself may be queued, so opening the change does not wait for
your CI, but the `webhook` evaluator has no callback — your CI must produce its
verdict within that one request.

**If your suite cannot finish in that window, use [check runs](/guides/checks/)
instead.** They are the asynchronous contract: your runner acknowledges the
request, works for as long as it needs (30 minutes by default, up to 6 hours),
and reports each job back through a signed callback.

If you stay on the webhook evaluator, the practical approaches are:

- Keep the webhook check fast (lint, typecheck, focused smoke tests) and
  raise `timeoutMs` moderately for slower suites.
- Pre-warm workers/caches on your CI host so a run doesn't pay cold-start.
- Run the long suite out-of-band and have the webhook return the verdict for
  the most recent equivalent state — accepting the staleness tradeoff.

A timed-out or errored webhook surfaces as an external-service error for that
evaluator, and a `merge.requiredEvaluators` entry for `webhook` will keep the
change unmergeable until a re-evaluation passes.

## Wiring your CI to the contract

The endpoint's job is narrow: authenticate the request, decide, and answer in
the verdict shape. A sketch of just that part:

```js
// Sketch — the contract, not a deployable receiver. See the note below.
import { createHmac, timingSafeEqual } from "node:crypto";

const SECRET = process.env.STRATUM_WEBHOOK_SECRET;

/** Constant-time check of the `sha256=<hex>` header against the raw body. */
function signatureValid(rawBody, header) {
  if (!SECRET) return true; // no secret configured: Stratum sends no signature
  if (typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", SECRET).update(rawBody).digest();
  const received = Buffer.from(header.slice("sha256=".length), "hex");
  // timingSafeEqual throws on a length mismatch, so compare lengths first.
  return received.length === expected.length && timingSafeEqual(received, expected);
}

// rawBody is the exact bytes Stratum sent — verify before parsing, since
// re-serializing JSON would change what you are authenticating.
if (!signatureValid(rawBody, headers["x-stratum-signature"])) {
  respond(401, { error: "bad signature" });
} else {
  const { diff, policy, baseSha } = JSON.parse(rawBody);
  if (!baseSha) {
    // Nothing to reproduce against — a verdict here would describe a tree the
    // change never proposed. Fail loudly rather than guessing at a base.
    respond(400, { error: "payload carries no baseSha" });
  } else {
    // `yourCi` must check out baseSha and apply the diff to THAT commit.
    const verdict = await yourCi(diff, policy, baseSha);
    respond(200, {
      score: verdict.score,     // 0..1, as in the contract above
      passed: verdict.passed,   // boolean — this is what gates the merge
      reason: verdict.reason,   // shown in the change UI
    });
  }
}
```

**What this deliberately leaves out.** `yourCi` is where the change under
evaluation actually gets built and tested, and that is the part this guide does
not attempt to specify. Applying a diff and running its test suite means
executing attacker-controlled code: `git apply` alone can introduce hooks and
`.gitattributes` filters, and a test suite can do anything. Doing that safely is
an infrastructure problem — separate user and PID namespaces so the workload
cannot read the receiver's environment, a fresh filesystem per evaluation so one
change cannot observe or poison another, resource and time bounds, no ambient
credentials, no reachable cloud metadata — and it is not something a copyable
snippet can be trusted to get right. Run it on disposable, least-privileged
infrastructure you already trust for untrusted builds.
[Running a Webhook Evaluator Executor Safely](/guides/webhook-executor/) covers the
isolation, bounds, credential, Git, and network requirements, with reference
setups.

Two constraints worth knowing before you build it: the response must arrive
inside the timeout window described above, and the receiver should sit behind
TLS you terminate yourself — the body carries the change diff.

### Using GitHub Actions as the executor

GitHub Actions cannot answer a synchronous webhook directly (a dispatched
workflow run is asynchronous), so the common pattern in **layer mode** is to
not use the webhook evaluator at all: keep the repo synced to GitHub, let
Actions run on the promoted PR as usual, and let humans review there. If you
want Actions *inside* the Stratum gate, you need a small always-on receiver
(like the sketch above) that runs the same checks the workflow does — or that
proxies to a pre-warmed self-hosted runner — within the timeout window.

## What's missing vs GitHub Actions

To set expectations, Stratum has none of the following today:

- Workflow definitions (`.github/workflows`-style pipelines, triggers, steps)
- Hosted or self-hosted runner management
- Matrix builds
- Build artifacts (upload/download/retention)
- Dependency/build caching
- Scheduled jobs (cron workflows)
- A general secrets store *for evaluators*. Stratum does have an encrypted
  per-project secret store, but only four things read it: the deploy runner,
  the `llm` evaluator when a policy names a provider to bring its own key to
  ([Getting started](/guides/getting-started/#bringing-your-own-model-key)), the
  webhook evaluator's `secretRef`, and the `checks` evaluator's `secretRef`
  (to sign its dispatch and verify the runner's reports). Nothing interpolates
  it into a policy file or into a receiver's environment.
- Deployment *environment protection rules* beyond one approval. A
  [deploy pipeline](/guides/deployments/#deploy-pipelines) gives you ordered
  environments (staging, then production), each optionally gated by a single
  approval (`requiresApproval: true`), with per-environment credentials and
  plain variables held by the executor, plus retry and rollback. There are no
  required-reviewer lists, wait timers or branch restrictions per environment,
  and no preview deploy of an unmerged change. See
  [Deployments](/guides/deployments/).
- Check annotations, log uploads and artifacts. [Check runs](/guides/checks/) collect
  a status, a summary and a link per named job, and can gate the merge — but
  only for checks the policy declares and Stratum dispatched. A CI system that
  reports somewhere else (a GitHub commit status, say) is invisible to the
  gate.

If you need those, run a real CI system and connect it via the webhook
evaluator (for gating) or via GitHub sync in layer mode (for everything else).

## See also

- [Check runs](/guides/checks/) — asynchronous, per-job results reported back to a change
- [First-party CI](/guides/ci/) — let Stratum run the steps itself, from `.stratum/ci.yaml`
- [Running a Webhook Evaluator Executor Safely](/guides/webhook-executor/) — isolating the code a receiver runs
- [Deployments](/guides/deployments/) — the `deploys:` policy block, targets, secrets, and limits
- [FAQ: Does Stratum replace GitHub Actions?](/guides/faq/#does-stratum-replace-github-actions)
- `docs/CURRENT_CAPABILITIES.md` — the authoritative current state
