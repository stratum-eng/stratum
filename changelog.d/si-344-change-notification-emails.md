### Added
- **Opt-in emails about your changes.** Under **Notifications** in Settings you
  can turn on an email for when the AI review of a change you own finds a
  blocking problem, and one for when the change's pull request merges on
  GitHub. Both are off by default and sent at most once an hour per change, so
  a second blocked commit inside that hour gets no email of its own. They go
  only to the change's owner while they can still read the project. Each has a
  link that turns that kind off without signing in when the instance serves
  over HTTPS and has `DEPLOY_SECRET_KEY` set; otherwise it links to Settings.
