### Security
- **Every change is now checked for known-vulnerable dependencies, leaked secrets and
  code flaws.** A dependency audit and a gitleaks secret scan run on each pull request
  and weekly, CodeQL scans the TypeScript and the GitHub Actions workflows, and Stratum's
  own AI review now runs a security pass from `.stratum/review.md`.
