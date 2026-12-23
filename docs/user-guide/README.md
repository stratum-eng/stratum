# User Guide

Welcome to Stratum! This guide helps you get started.

## Quick Start

1. Sign in via email magic links
2. Create your first project
3. Fork a workspace
4. Make changes
5. Create a change proposal
6. Merge after evaluation passes

## Sections

- [Quick start for invited teams](quick-start.md) — a first verdict on a GitHub pull request in layer mode, on the hosted instance
- [Getting Started](getting-started.md) — the whole flow, end to end
- [Importing from GitHub](importing.md) — import, sync, and what doesn't come across
- [Mirroring a project to GitHub](push-mirror.md) — a read-only, fast-forward-only copy on GitHub
- [Pull requests on the mirror](mirror-pull-requests.md) — bringing a contributor's GitHub pull request in as a change
- [Code Review](code-review.md) — comment threads, line anchors, and review verdicts
- [Issues](issues.md) — the built-in tracker, and linking issues to changes
- [CI Integration (Bring Your Own CI)](ci-integration.md) — the webhook evaluator
- [Check runs](checks.md) — asynchronous, per-job CI results reported back to a change
- [First-party CI](ci.md) — `.stratum/ci.yaml`: Stratum runs your steps in a fresh container and gates the merge on them
- [Running a Webhook Evaluator Executor Safely](webhook-executor.md) — isolating the code your receiver runs
- [Deployments](deployments.md) — publishing the merged tree after a change lands
- [The CLI](cli.md) — the change flow from the terminal
- [The MCP server](mcp.md) — the change flow for any MCP-capable agent or editor
- [Passkeys and two-factor sign-in](passkeys.md) — passkeys, recovery codes, and the org policy
- [Organization IP allowlists](org-ip-allowlist.md) — limit an org's resources to its own networks
- [Organization API token lifetime](org-token-lifetime.md) — require tokens that reach an org to expire
- [Organization credentials](org-credentials.md) — see and revoke the tokens, agents and connected apps that reach an org
- [Troubleshooting](troubleshooting.md) — symptoms and fixes
- [FAQ](faq.md) — including honest current limitations
- [Trust and data residency](trust.md) — architecture, subprocessors, encryption, backups, and compliance status

These pages are also published at
[docs.usestratum.dev](https://docs.usestratum.dev/).
