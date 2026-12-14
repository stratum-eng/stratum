### Changed

- The `stratum.change.evaluated` analytics event is now sent under the change author's id instead of the personless `system` id, so "first change evaluated" can be a step in a per-account funnel. `actor_type` stays `system`, and the author's telemetry opt-out applies to it like any other event of theirs.
