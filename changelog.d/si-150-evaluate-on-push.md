### Added
- **`evaluateOnPush` policy setting (off by default).** With `evaluateOnPush: true` in the base branch's `.stratum/policy.yaml`, a push to an open change's workspace starts an evaluation of the new revision, charged to the change's author. A revision already evaluated, or a push while an evaluation is running, starts nothing.
