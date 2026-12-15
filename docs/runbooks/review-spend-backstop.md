# Review spend backstop: AI Gateway setup (SI-60)

Stratum's own review budgets (production: $30 a month platform-wide, and no
platform-paid review for projects outside `@stratum`; staging: $5 a month;
SI-174. The code's defaults for other instances are $300 and $2 a day per
project) are the only hard stop on platform-paid AI review today. They depend on
Stratum's own price table and bookkeeping. This runbook puts Cloudflare on the
same calls, so that:

1. Cloudflare logs and prices every review call (AI Gateway analytics).
2. A daily job compares Stratum's recorded spend with Cloudflare's figure and
   opens an issue in `@stratum/stratum` past 10% drift.
3. A gateway spend policy can stop review spend even if Stratum's accounting is
   wrong.

Steps 1 and 2 ship in code and switch on with configuration. Step 3, and every
step that creates something on the Cloudflare account, is for the account
owner.

## What the docs establish, and what is still open (checked Dec 6, 2026)

- **Account spending limits do not cover Workers AI.** Billing > Spend
  Management limits cover Workers and Durable Objects only.
  <https://developers.cloudflare.com/billing/manage/spend-management/>
- **Budget alerts are account-wide and notify only**, and fire the day after
  the threshold is reached, because usage is processed daily.
  <https://developers.cloudflare.com/billing/manage/budget-alerts/>
- **There is no documented API for billable usage.** The Billable Usage page is
  dashboard-only, so the daily job compares against AI Gateway's cost, which
  Cloudflare documents as an estimate from sampled data and its own token
  counts, not the invoice.
- **Gateway spend controls and Workers AI.** The billing pages say "AI Gateway
  supports per-user and per-model budgets for Workers AI and other AI
  providers, applied to requests routed through your gateway." The June 2026
  spend-limits announcement says they apply to "Unified Billing and BYOK
  requests for models with known pricing", and Workers AI billed the normal way
  (neurons on the Workers plan) is neither. Spend limits are now Policies, and
  the Policies page does not say either way.
  <https://developers.cloudflare.com/ai-gateway/features/policies/>
  **This is not confirmed and must be tested** (step 2 below) before the cap is
  relied on. If it turns out to apply only under Unified Billing, the gateway's
  Workers AI billing setting can be switched to Unified Billing (prepaid AI
  Gateway credits), which is a billing decision in its own right.
- It could not be tested from the agent environment: there are no Cloudflare
  credentials there and creating gateways or policies is the owner's call.

## Steps for the account owner

### 1. Create the gateway

Dashboard: **AI** > **AI Gateway** > **Create gateway**, name it
`stratum-review`. Leave it with no policies for now: once a gateway has any
policy, requests that match none are refused with 403.

### 2. Test whether a policy stops Workers AI calls

Use a throwaway gateway so production review is never affected:

1. Create a second gateway, `stratum-review-test`.
2. Add one policy: everyone, provider Workers AI, a **daily** spend cap of
   $0.01. Use the dashboard's **Test policies** to check that a Workers AI
   request matches it.
3. Send Workers AI requests through it until they cost more than a cent, for
   example with the REST API and the `cf-aig-gateway-id: stratum-review-test`
   header, model `@cf/meta/llama-4-scout-17b-16e-instruct`, a long prompt.
4. **Expected if Policies cover Workers AI:** requests start failing with 429
   once the gateway's cost passes $0.01. If they keep succeeding while the
   gateway's analytics show cost above the cap, Policies do not cover Workers
   AI billed the normal way; record that on SI-60.
5. Delete `stratum-review-test`.

### 3. Route review calls through the gateway (done)

Production and staging both set, in `wrangler.toml`:

```toml
REVIEW_AI_GATEWAY_ID = "stratum-code-review"
```

`stratum-code-review` is the gateway the account owner created and put the
spend limit on (Dec 12). Every platform-paid model call goes through it: review
calls tagged with `stratum_project` metadata, and the daily evaluation canary
tagged `stratum_source: canary`. Every call also carries `stratum_env`, the
deployment's `STRATUM_ENVIRONMENT`, because production and staging share the
gateway. The review eval suite's Codex route uses it
too (`AI_GATEWAY_ID` overrides it for a run). Projects on their own provider
key are not routed there, since that spend is theirs. Before this was set,
third-party models such as `openai/gpt-5.6-luna` went to the account's
`default` gateway, outside the limit.

### 4. Turn on the daily reconciliation

1. Create an account API token with **Account Analytics Read** only.
2. `wrangler secret put REVIEW_RECONCILE_API_TOKEN --env production`
3. Add `CLOUDFLARE_ACCOUNT_ID = "<account id>"` to `[env.production.vars]`.

From the next 06:00 UTC run, the job compares the previous day: what this
deployment recorded against projects with the gateway's cost for calls tagged
with its own `stratum_env`, leaving staging's calls and the canary out. It
counts every provider on the gateway, so the third-party reviewer model is in
the figure. A day with any calls from before the `stratum_env` tag is skipped. Until all three
settings exist it logs `Review spend reconciliation skipped` with what is
missing. A difference over 10% opens "Recorded AI review spend disagrees with
Cloudflare" in `@stratum/stratum`; the next day that agrees closes it. Raise
`REVIEW_RECONCILE_DRIFT_PERCENT` if sampling noise trips it.

### 5. Add the spend cap, if step 2 showed it works

On `stratum-review`, add a **monthly** spend-cap policy of about **$330**, a
little above Stratum's own $300, so Stratum's refusal (a failing review that
asks for a person) fires first and the gateway only stops runaway spend. Make
sure the policy matches all of Stratum's traffic, or add an allow policy for
it: with deny-by-default, anything unmatched gets 403. A gateway refusal reaches
the review as an LLM error, which fails the gate closed.

### 6. Add an account budget alert

**Manage Account** > **Billing** > **Billable Usage** > budget alert, at a
threshold above the account's normal monthly usage plus $300. It notifies only
and covers every product on the account, so it is a last warning, not a cap.

## Weekly cost per review

Every Monday the 06:00 UTC housekeeping run posts what platform-paid AI review
cost over the week just ended (Monday to Sunday, UTC) as a comment on the
"Weekly AI review cost" issue in `OPS_ALERT_PROJECT` (`@stratum/stratum` in
production), and mails it to `OPS_ALERT_EMAIL` where that is set. It gives the
median per review against SI-38's $0.06 target, the mean, the 90th percentile
and the total, with a row per model, so a model change can be judged on cost
as well as on the eval suite's recall. Reviews that needed no model call (only
lockfiles or other generated or ignored files changed) are counted on their own
line, outside the median. Review on a project's own key has no dollar figure
and is not counted. Leave the issue open: closing it makes the next report open
a new one. The figures come from `eval_runs.usd_micros` and `llm_model`; runs
from before migration 094 show their model as "Not recorded".

## Keeping prices current

`REVIEW_MODEL_PRICES` in `[env.production.vars]` holds the per-model prices the
budgets charge. When Cloudflare changes a price, or a review policy adopts a
model the table lacks, update it there. A reconciliation alert that says
Stratum counts less than Cloudflare usually means this table is behind.
