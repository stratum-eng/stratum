# Security checks in Stratum CI

Stratum's own CI (`.stratum/ci.yaml`) runs the same security checks as
`.github/workflows/security.yml`, so they keep gating merges once merges move
from GitHub to Stratum ([forge mode cutover](forge-mode-cutover.md)). Until
the cutover both run, and the GitHub jobs stay as they are. This page records
what runs where, and the decision on code scanning (SI-291).

> **Decided Dec 16, 2026: these checks stay on GitHub Actions after the
> cutover.** Our project's CI executor stays paused, so the cutover removes
> `.stratum/ci.yaml` (step 0 of the [runbook](forge-mode-cutover.md)), and the
> steps below with it. `security.yml`'s **Dependency audit** and **Secret scan**
> run on each change's draft checks pull request and reach Stratum through the
> policy's `github_checks` entry (SI-301), shown on the change and not
> required checks, as on GitHub today. Stratum's own `secret_scan` evaluator
> still gates every merge. The steps below come back from git history if
> the executor is turned on for the project.

## What runs

| Check | GitHub Actions | Stratum CI step | Required in Stratum |
|---|---|---|---|
| Dependency audit | `security.yml`, job **Dependency audit** | `audit` | Yes |
| Secret scan (gitleaks) | `security.yml`, job **Secret scan** | `secret-scan` | Not yet (see below) |
| Secret scan (built in) | none | the `secret_scan` evaluator on every change | Yes, as a gate |
| Code scanning (CodeQL) | `codeql.yml` | none (see below) | No |

**Dependency audit.** The step runs `scripts/security-audit-check.ts`, the
script behind `npm run security:audit`, with the same rules and the same
allowlist, `.github/audit-allowlist.json`. It reads lockfiles only, so no
package's install script runs for it. It runs the base commit's copy of the
script and its rules (`git show refs/stratum/base:…`), so a change can't
loosen the audit that gates it. The allowlist is protected configuration:
editing it needs a person's approval either way.

**Secret scan.** gitleaks covers many more kinds of credential than the
built-in `secret_scan` evaluator (its default rule set, extended by
`.gitleaks.toml`), so it runs too. The step downloads the release
`security.yml` builds (v8.30.1), checks it against the release's published
sha256 before running it, and scans the commits the change adds
(`refs/stratum/base..HEAD`) with the base commit's `.gitleaks.toml`, so a
change can't allowlist its own secret. `--redact` keeps any value out of the
log. The download needs `github.com` and `release-assets.githubusercontent.com`,
which `network.allow` adds for the job.

It starts as `optional`: it has not run in the executor yet. Once it has run
green on a few changes, drop `optional: true` so it gates merges, as the audit
does. That edit is to protected configuration and needs a person's approval.
Neither step has run in the executor yet: production's
`CI_CHECKS_PAUSED_PROJECTS` keeps the executor off for `@stratum/stratum`, so
these steps cost nothing until that line is removed. The audit step was run by
hand against a checkout, with the same commands.

## Code scanning: CodeQL stays on GitHub

Decision: don't run CodeQL in the Stratum CI executor. Keep `codeql.yml` on
GitHub, before and after the cutover.

Why:

- **It doesn't gate merges today.** `codeql.yml` is not a required check, so
  leaving it out of Stratum's required steps loses no gate.
- **It keeps running after the cutover.** The push mirror pushes every merge
  to GitHub `main` with the Stratum GitHub App's token, and pushes made with an
  App token start workflows (only `GITHUB_TOKEN` pushes don't). `codeql.yml`
  runs on `push` to `main`, on pull requests opened on the mirror, and weekly,
  so findings still land in the repository's Security tab.
- **It is heavy for the executor.** The CodeQL bundle is several hundred MB
  per download, and building the JavaScript/TypeScript database and running the
  query suites takes several minutes on a `standard-2` instance, on every
  change. That is executor time we pay for, against a $50 a month budget for
  all running costs.
- **Its licence ties it to how the code is licensed.** The CodeQL CLI's terms
  allow it on code released under an OSI-approved licence. The repository's
  licence files disagree today (MIT in `website/package.json`, AGPL in
  `LICENSING.md`); both are OSI-approved, but that should be settled before
  CodeQL runs anywhere other than GitHub's own code scanning.

What would change this: making code scanning a required gate. Then the
options are a CodeQL step in a dedicated executor image with the bundle baked
in (no per-run download), once the licence question is settled and the cost is
measured, or a lighter open-source scanner as an `optional` step.
