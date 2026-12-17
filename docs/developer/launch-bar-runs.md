# Launch-bar runs

One row per review eval run recorded with `npm run eval:review -- --launch-bar --record`
(see [Review evals](review-evals.md)). Newest at the bottom; earlier rows are never rewritten.

The launch bars, from `tests/review-eval/launch-bar.json`:

- **Recall:** at least 83% of the bar set's expected findings placed at the right spot, the mean
  of the rounds. The bar set is the #495 to #502 cases.
- **Cost:** a median under $0.06 per review.

A bar reads `unknown` when the run can't say: no price for the model, or bar cases left out.

Before asking for a run, run `npm run eval:review -- --launch-bar --estimate` with the run's flags
less `--record`, and quote the low and high figures it prints. It calls no model.

| Date | Commit | Reviewer | Budget | Repeats | Bar recall placed | Median $/review | Mean $/review | Recall bar | Cost bar |
|---|---|---|---|---|---|---|---|---|---|
