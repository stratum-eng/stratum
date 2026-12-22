### Fixed
- **The review eval's automatic run on a ready pull request reviews again.** With no model named it used the gate's default, a third-party model, but sent it down the Workers AI `/ai/run/` route, so every case failed with "No route for that URI" and the run measured nothing. It now goes to the Unified Billing endpoint, like a run that names the model.

### Changed
- **The launch-bar set has 23 expected findings, not 25.** Two near-duplicates were folded away: a finding that only restated another on the same lines, and a wording nit. Earlier bar scores are out of 25.
