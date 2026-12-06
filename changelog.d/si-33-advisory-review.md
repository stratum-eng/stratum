### Added
- **An advisory AI review.** `advisory: true` on a policy's `llm` entry keeps the review running, its findings posted and its cost counted, but its verdict never fails the change. Each verdict says whether a blocking review would have failed it, so a project can try a stricter reviewer before letting it gate merges.
