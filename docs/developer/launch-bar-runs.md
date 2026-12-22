# Launch-bar runs

One row per review eval run recorded with `npm run eval:review -- --launch-bar --record`
(see [Review evals](review-evals.md)). Newest at the bottom; earlier rows are never rewritten.

The launch bar, from `tests/review-eval/launch-bar.json`, is cost only: a median under
$0.06 per review. The bar reads `unknown` when the model has no price.

Recall is not a launch bar (product decision, Dec 22, 2026). It is still measured and recorded,
for information: the share of the bar set's expected findings placed at the right spot, the mean
of the rounds. The bar set is the #495 to #502 cases. The "Recall (info)" column held the
recall bar's verdict while recall was a bar; rows recorded since read `info`, and earlier rows
keep the verdict as recorded.

Before asking for a run, run `npm run eval:review -- --launch-bar --estimate` with the run's flags
less `--record`, and quote the low and high figures it prints. It calls no model.

Before starting an approved run, run `npm run eval:review -- --check` with the run's flags and
credentials. Using free read endpoints only, it checks that the token is active and can read
Workers AI and the AI Gateway, where the run uses them, and that the model has a price. It reads
and calls no model, so it does not prove the token may run inference.

## Cost in production

The weekly AI review cost report gives the cost of real reviews in production: the median, the
90th percentile and the number of reviews that called a model, overall and per model. The
housekeeping job posts it each Monday as a comment on the `Weekly AI review cost` issue in
`@stratum/stratum`. `npm run launch-bar:status` reads the newest one through the Stratum API and
prints it in one table beside the newest run recorded below.

The production figure is the cost bar of record. The eval's median is the bar of record only when
production has no figure for the eval's model.

## Precision in production

The same table's last row is production precision: of the AI review findings people marked Useful
or Wrong on the change page, the share marked Useful, `useful / (useful + wrong)`. It adds up the
marks in the newest four weekly reports, the last 28 days, and names the models marked and how many
marks each had. Below 20 marks it reads "not enough marks" with the count, not a percentage. A week
whose report could not count its marks, or counted only part of them, is named in the row.

Precision is shown for information only. No bar is set for it yet, so it passes or fails nothing and
is not in the summary lines under the table.

## Runs

| Date | Commit | Reviewer | Budget | Repeats | Bar recall placed | Median $/review | Mean $/review | Recall (info) | Cost bar |
|---|---|---|---|---|---|---|---|---|---|
| 2026-12-22 | 28f4d72596c2 | workers-ai openai/gpt-5.6-luna | reviewer job, 600 s per review (wrangler.toml production) | 3 | 0.12 (3.0 of 25; rounds 0.08 to 0.16) | $0.0044 | $0.0058 | fail | pass |
