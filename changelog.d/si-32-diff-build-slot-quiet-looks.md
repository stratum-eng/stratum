### Fixed
- **A long build is no longer taken over while it is still running.** Builds of a
  change's diff run one at a time in each worker, and a build whose request was
  cancelled is taken over once its heartbeat stops. A long synchronous step could
  make a live build look stopped, so a second build could start beside it and run
  the worker out of memory. A waiting build now takes over only after six of its
  own checks, five seconds apart, find the heartbeat unmoved.
