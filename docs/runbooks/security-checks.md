# Security checks

What runs, what to do when one fails, and how to accept a finding that does not
affect us. None of these is a required status check yet; making one required is
a ruleset change on `main`.

| Check | Where | Runs on | Fails on |
| --- | --- | --- | --- |
| Dependency audit | `.github/workflows/security.yml`, `npm run security:audit` | PRs, `main`, Mondays | High or critical npm advisory in any lockfile, not in the allowlist |
| Secret scan | `.github/workflows/security.yml`, gitleaks with `.gitleaks.toml` | PRs (their commits), `main` (pushed commits), Mondays (whole history) | Any secret gitleaks recognises outside the allowed fixtures and placeholders |
| CodeQL | `.github/workflows/codeql.yml` | PRs, `main`, Mondays | Reports to the Security tab and annotates the PR |
| Dependabot | `.github/dependabot.yml` | Mondays | Opens grouped update PRs |
| Stratum's secret scan | `src/evaluation/secret-scanner.ts` | Every Stratum change | Always on and blocking, tests included |
| AI review security pass | `.stratum/review.md`, `AGENTS.md` "Security" | Every review | Advisory findings with a severity |

## Dependency audit failed

Run `npm run security:audit` locally. It reads the lockfiles only (root, `cli/`,
`agent/`, `ci-executor/`, `website/`) and prints the same table as the job
summary.

1. **Fix it.** `npm audit fix` in that directory takes every fix that stays in
   the declared semver range. Run the directory's tests, then commit the
   lockfile. If npm crashes with `Cannot read properties of null (reading
   'edgesOut')`, `npx npm@11 install` works and npm 10's `npm ci` reads its
   lockfile.
2. **A fix that needs a major upgrade** (`fixAvailable.isSemVerMajor`) is its
   own change. Until it lands, accept the advisory as below and open an issue
   for the upgrade.
3. **Accept it** only when the vulnerable code can't be reached from how we use
   the package (a dev-only tool, build-time only on our own content, a code path
   we never call). Add an entry to `.github/audit-allowlist.json`:

   ```json
   {
     "id": "GHSA-xxxx-xxxx-xxxx",
     "package": "the-package",
     "dirs": ["website"],
     "reason": "Why it does not reach us, and the issue that fixes it.",
     "expires": "YYYY-MM-DD"
   }
   ```

   `expires` is at most 120 days out. An expired or malformed entry fails the
   check, so someone looks again. The file is under `.github/`, so adding to it
   needs a person's Promote. Entries that no longer match anything are listed
   in the job summary; delete them.

Moderate and low advisories are listed in the summary and never fail the check.

## Secret scan failed

The job log gives only the number of findings. To see where they are, scan
locally with `--verbose`, which names the rule, file, line and commit. Keep
`--redact`: it hides the flagged value, but not the rest of that line, which
can hold a second credential. So don't paste verbose output into an issue, a
pull request or a chat.

```bash
go install github.com/zricethezav/gitleaks/v8@v8.30.1
"$(go env GOPATH)/bin/gitleaks" git --verbose --redact --config .gitleaks.toml --log-opts="origin/main..HEAD" .
```

Drop `--log-opts` to scan the whole history, as the Monday run does.

1. **Treat it as real until shown otherwise.** If it is a live credential,
   rotate or revoke it first: removing it from the branch does not remove it
   from git history or from anyone who fetched it.
2. Remove it from the commit that added it, not with a later commit: the scan
   reads every commit in the range, so a deletion on top still fails. Rewrite
   the workspace's commits (amend or interactive rebase), push the workspace
   again and re-evaluate. Load the value from a Wrangler secret or `.dev.vars`.
   Once the bad commit has reached `main`, history can't be rewritten: the
   credential must be revoked, and the Monday run keeps reporting that commit
   until it is added to a `.gitleaksignore` file with its fingerprint.
3. **A false positive** in a test fixture or a doc placeholder: test files under
   `tests/`, `cli/tests/`, `agent/tests/` and `ci-executor/tests/` are already
   allowed. For docs, use a placeholder the config recognises (`$TOKEN`,
   `<token>`, `YOUR_TOKEN`, `stratum_user_xxxxx` (lowercase
   words joined by `_`, then four or more `x`), an ALL_CAPS name ending in
   `_TOKEN`, `_KEY` or `_SECRET`) rather than widening `.gitleaks.toml`.

## CodeQL findings

Findings appear in the repository's Security tab under Code scanning, and on the
PR as annotations. Fix real ones in the same change. Dismiss a false positive
in the Security tab with the reason ("used in tests", "false positive"), so the
dismissal is recorded. If the repository also has CodeQL "default setup" turned
on in its settings, turn that off: it and this workflow can't both upload.

## Dependabot pull requests

Dependabot opens its pull requests on GitHub directly. They are not promoted from
Stratum, so they carry no `stratum/evaluation` status and can't merge under the
`main` ruleset. To land one, bring the change in through Stratum: in a workspace
from `main`, make the same update, run the suite, open a change that names the
Dependabot PR, then close the Dependabot PR once the Stratum change merges.

- **Within the declared range** (most minor and patch groups): `npm update
  <package>` in that directory, for each package the PR names. Check the
  diff shows the versions the PR proposes; `npm audit fix` is not a
  substitute, because it moves only packages with an advisory.
- **Outside the declared range**, such as a major bump or an exact pin:
  install the version the PR proposes, `npm install <package>@<version>`
  (add `-D` for a dev dependency, and `--save-exact` where `package.json`
  pins an exact version, or npm widens it to a `^` range), or apply the PR's
  `package.json` and lockfile diff as it is.
- **GitHub Actions**: copy the PR's new commit SHA and version comment into
  each workflow. That edits `.github/`, so it needs a person's Promote.

Security updates (PRs for open Dependabot alerts) are turned on in the
repository's Security settings, not in `dependabot.yml`.

## Reporting a vulnerability in Stratum

Never in a public issue, PR or commit message. See [`SECURITY.md`](../../SECURITY.md).
