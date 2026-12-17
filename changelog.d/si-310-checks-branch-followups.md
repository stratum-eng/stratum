### Fixed
- **Deleting a project closes its GitHub checks pull requests.** In forge mode, the draft pull requests and `stratum/checks/<change id>` branches Stratum opened on the mirror were left on GitHub when the project was deleted. The deletion now closes them first, and lists any it could not close among its leftovers.
- **The Changes list flags a change that edits `.github/` as soon as it is accepted.** It used to say so only after an agent's promote was refused, while Awaiting you already showed it.
