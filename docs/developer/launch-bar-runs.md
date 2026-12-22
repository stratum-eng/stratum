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

Before starting an approved run, run `npm run eval:review -- --check` with the run's `--model` and
credentials. It checks that the token is active, can read Workers AI and can see the AI Gateway, and
that the model has a price, using free read endpoints only, so a missing permission doesn't stop a
run partway after some cases are paid for.

## Cost in production

The weekly AI review cost report gives the cost of real reviews in production: the median, the
90th percentile and the number of reviews that called a model, overall and per model. The
housekeeping job posts it each Monday as a comment on the `Weekly AI review cost` issue in
`@stratum/stratum`. `npm run launch-bar:status` reads the newest one through the Stratum API and
prints it in one table beside the newest run recorded below.

The production figure is the cost bar of record. The eval's median is the bar of record only when
production has no figure for the eval's model.

## Runs

| Date | Commit | Reviewer | Budget | Repeats | Bar recall placed | Median $/review | Mean $/review | Recall bar | Cost bar |
|---|---|---|---|---|---|---|---|---|---|
