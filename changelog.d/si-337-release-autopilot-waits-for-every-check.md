### Fixed

- Release Autopilot now waits until every check `main` requires has reported on the release pull request before it merges. It used to start watching as soon as the first one appeared, so a release could try to merge before its tests had started and fail. (SI-337)
