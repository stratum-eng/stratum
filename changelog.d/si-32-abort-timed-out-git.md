### Fixed

- A clone or fetch that times out while building a change's diff now stops its download instead of carrying on in the background. Stratum aborts the step's requests and waits up to 5 seconds for it to stop before the next diff build in that worker starts. A build that takes longer than that to stop can still overlap the next one.
