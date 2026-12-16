### Changed
- **Awaiting you lists a change that edits GitHub workflows as soon as it is accepted.** Until now
  such a change showed there only after an agent had tried to promote it and been refused. Whether
  a change's diff edits `.github/` is now read from its evaluation, so it is listed with "Edits
  GitHub workflows" before any promotion is attempted, and drops off once it is promoted or
  evaluated again without the edit.
