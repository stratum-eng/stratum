### Fixed
- **The "Deployed to production" pull request comment is posted once, however long the thread.** The production deploy now reads every page of a pull request's comments when checking for its earlier notice, instead of only the first 100, so re-running a deploy no longer posts a second comment on a busy pull request.
