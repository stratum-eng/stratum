### Changed
- **An evaluation a newer push replaced stops before its reviewers run.** When a change is re-evaluated while an earlier run is still building its diff, the earlier run now stops before any evaluator, the AI review included, spends anything on a verdict that would be discarded. Each run also logs how long it waited in the queue, so evaluation capacity can be judged from data.
