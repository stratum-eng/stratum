### Fixed
- **An import update stays on the job it started with.** If a new import of the same project started between an update's two reads, the update could land on the new job instead. It now keeps to the job it first read and retries on any change.
