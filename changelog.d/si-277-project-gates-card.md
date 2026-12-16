### Added
- **See a project's gates before its first change.** Project settings has a **Gates on this project** card that lists what every change meets, in order: the secret scan, then each evaluator in the policy, each marked blocking or advisory. It names the AI review's model (or the default model, by name), its named review checks, and the secrets the policy uses by name only, never their values. With no policy file it lists the defaults that run and offers the starter policy. When the policy file can't be parsed, it shows the same error the evaluator reports. The card reads the policy the evaluator already caches. Like the rest of project settings, only people who can write to the project see it.

### Changed
- On a project imported from GitHub, the project page's **No policy file** notice now says that in layer mode the policy file goes on the GitHub repository's default branch and syncs into Stratum.
