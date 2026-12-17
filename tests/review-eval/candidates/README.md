# Review eval candidates

`npm run eval:candidates` (SI-320) writes one JSON file here for each AI review run whose findings
people marked Useful or Wrong on the change page. Each is in the case format of `../cases/`:

- the change's diff at the commit the review read (`source.base` to `source.sha`, from your
  checkout's git),
- each **Useful** finding as an `expected` entry: the reviewer must keep finding it (recall),
- each **Wrong** finding as a `falseAlarms` entry, with the mark's note as `why`: reporting it again
  counts as a false positive (precision), never against recall.

**Nothing here is used by `npm run eval:review`.** It reads `../cases/*.json` only. To use a
candidate, a person checks it against its diff (are the Useful findings real and anchored on the
right lines, are the Wrong ones really wrong, is `shouldPass` right?), edits it as needed, gives it a
`pr-<number>-<sha7>` name if it has a pull request, and moves it into `../cases/`. The JSON files
here are ignored by git; only this README is kept.

See `docs/developer/review-evals.md`, "Candidates from marks".
