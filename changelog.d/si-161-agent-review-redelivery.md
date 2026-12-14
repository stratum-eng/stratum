### Fixed

- The agent reviewer tries a review again when its hand-off to the CI executor was uncertain (a timeout or a server error). Before, the queue's retries all came while Stratum still held the review, so they were skipped, and a review the executor never received sat pending until the deadline sweep marked it errored. Stratum now queues one more attempt for just after that hold runs out, up to three times.
