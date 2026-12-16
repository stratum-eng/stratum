# PR Preview Environments

Pull request previews are **off**. Pull requests get no preview Worker, database or URL.

## Why

A preview deployed a pull request's own code (`npm ci`, the build, `wrangler deploy`) with a Cloudflare API token in its environment. An agent can open a pull request by promoting a Stratum change, so that code could reach the token. Previews are off so that this workflow never runs a pull request's code with a Cloudflare token (SI-170). `review-eval.yml` still runs a ready pull request's code with a Cloudflare token, but a token of its own that can only run Workers AI models.

## What `pr-preview.yml` still does

It only deletes previews made before previews were turned off. It never runs on a pull request event and never checks out or runs a pull request's code.

- **Daily sweep** (`schedule`): lists the account's `stratum-pr-<N>` Workers and D1 databases, `stratum-preview-state-pr-<N>` KV namespaces and `stratum-evaluations-pr-<N>` queues, and dispatches the cleanup for each whose pull request is no longer open.
- **Cleanup** (`workflow_dispatch`, input `pr_number`): refuses a pull request that is still open, then deletes that pull request's Worker, D1 database, evaluation queue and KV namespace, and comments on the pull request.

Both read the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

## Turning previews back on

That would need a token that cannot reach production: a separate Cloudflare account on Workers Paid (the Free plan has no Artifacts and a 10 ms CPU limit), with its own token read only by the preview workflow. The deploy and its "a person marked it ready" guard are in this file's git history.
