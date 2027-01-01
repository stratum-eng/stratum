# Review evals

How well does the `llm` gate review a change? The daily canary
(`src/services/evaluation-health.ts`) answers only whether the model is alive and can tell an
obviously sound diff from an obviously unsound one. This suite answers the reviewer's question:
on real changes from this repository, how many of the problems other reviewers found does the
gate find, and how much else does it say?

## Running it

```bash
CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… npm run eval:review
npm run eval:review -- --case pr-497-286cba5          # one case
npm run eval:review -- --model @cf/… --judge-model @cf/…
npm run eval:review -- --provider anthropic --model claude-sonnet-5-5   # ANTHROPIC_API_KEY
npm run eval:review -- --provider anthropic --model claude-haiku-5-5#low \
  --judge-model @cf/openai/gpt-oss-120b   # Claude reviews, Workers AI judges (both credentials)
npm run eval:review -- --model openai/gpt-5.6-luna --judge-model @cf/openai/gpt-oss-120b
  # a non-@cf/ model runs through Cloudflare's OpenAI-compatible endpoint on the same token,
  # billed to the account's AI Gateway credits (Unified Billing)
npm run eval:review -- --provider openai --model …    # OPENAI_API_KEY, OPENAI_BASE_URL
npm run eval:review -- --judge location               # no judge model; see below
npm run eval:review -- --repeat 1                     # one round instead of three
npm run eval:review -- --rescore results.json         # re-score a stored run, no model called
npm run eval:review -- --estimate                     # what a run would cost, no model called
npm run eval:review -- --check --model …              # token, Workers AI and gateway ready? no model called
npm run eval:review -- --model openai/gpt-5.6-luna+policy   # review as production reviews this repo
npm run eval:review -- --policy path/to/policy.yaml   # or under another policy file
```

It is not part of `npm test`: it calls a real model. A full run is three rounds of one gate call and
one judge call per case, a few cents on Scout. The Workers AI token needs only **Workers AI Read**.

**Check the credentials first (SI-378).** Before `--launch-bar --record`, run
`npm run eval:review -- --check` with the run's `--provider`, `--model` and `--judge-model` (or
`--judge location`) and the same `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `AI_GATEWAY_ID`
the run will read. It calls no model and costs nothing: it asks only Cloudflare's free read
endpoints, and prints one line per check, each `pass`, `FAIL` with what to fix, or `skip` with why
the run doesn't need it:

- **token:** the token is active (`/user/tokens/verify`, or the account's own path for a token the
  account owns);
- **workers ai:** the token can read Workers AI on the account (one page of the model list, no
  inference);
- **gateway:** the AI Gateway the run uses (`AI_GATEWAY_ID`, default `stratum-code-review`) exists
  on the account, with its limit and log settings when Cloudflare returns them;
- **price:** the model has a price, so the run's cost line will have a figure.

Which checks apply depends on where the run's reviewer and judge send their calls:

| Reviewer or judge                                                    | token and workers ai | gateway |
| -------------------------------------------------------------------- | -------------------- | ------- |
| `codex:` or `ocr:` reviewer (AI Gateway's OpenAI path first)         | yes                  | yes     |
| `--provider workers-ai`, the default or an `@cf/` model (`/ai/run/`) | yes                  | no      |
| `--provider workers-ai`, any other `--model` (Cloudflare's `/ai/v1`) | yes                  | no      |
| `--provider anthropic` or `openai`, or a `replay:` reviewer          | no                   | no      |
| an `@cf/` judge model, or any judge model on `--provider workers-ai` | yes                  | no      |
| `--judge location`, or the reviewer's own model as judge             | as the reviewer      | no      |

A check no part of the run needs prints `skip` and never fails the check; a run on Anthropic judged
by Anthropic sends nothing to Cloudflare. The price check always runs.

It exits 1 when any check fails. The token is sent only to `https://api.cloudflare.com`, and no
line it prints carries the token or any part of it. The checks are reads: they show the token is
active and can read Workers AI and the gateway, not that it may run inference, so a token without
inference access still fails at the run's first model call.

**Estimate first (SI-319).** Add `--estimate` to a run's flags (less `--record`, which it refuses)
and it prints what that run would cost, without calling a model or reading a credential. Run it first, and quote its low and high
figures when asking for a run. It uses the same cases, rounds, model, budget and policy as the run.
The gate's own evaluator builds every prompt the run would send (system prompt, policy, title,
description, each part's numbered diff) and a stand-in answers each one, so nothing is sent. It
prints:

- the reviews and calls the run makes, and the input characters per review;
- tokens as characters divided by 4, the rule the gate reserves by;
- dollars per review and for the whole run from the model's price (`MODEL_PRICES`, which takes the
  gateway models from `src/billing/review-budget.ts`), or "no price" when the model has none (an id
  is looked up as the table's own entry only, so a name like `constructor` has no price).

The **low** figure is the input plus the median output per review of the newest results file for
the same model, effort and policy file (`+policy`, or none) in `tests/review-eval/results/` (or `--out FILE`), or no output when there
is none; a results file that can't be read as one (not an object, no model, a field of the wrong
type) is skipped. The **high** figure is the input plus the output-token cap on every call, with the
repository context's per-call ceiling and exploration's rounds when those are on. A reasoning model's
thinking is billed as output, so it is in the high figure. It is in the low figure only when the
earlier results file came from a run with a reasoning effort, whose stored output is the provider's
completion tokens and can include thinking; the method line then says so. The judge's calls are on
their own line, not in the figures, since the launch bar's cost doesn't count them; the judge is
asked about a case's expected findings and its known false alarms, as scoring asks it, so a case
with either counts. When a results file or a
[launch-bar history](launch-bar-runs.md) row exists for the same reviewer, its measured dollars per
review are printed beside the estimate. `--launch-bar --estimate` adds the run's median per review
against the cost bar, over every case as a recorded run measures it; when `--case` leaves bar cases out, the verdict is UNKNOWN, since the
bar needs the whole set. An agent (`codex:`, `ocr:`) reads the repository itself, so the estimate
gives no figure for it and its cost bar is UNKNOWN until a recorded run; a `replay:` calls no model
to review. Like the run itself, an agentic estimate (`replay:` included) needs `--judge-model M` or
`--judge location`.

**Three rounds.** The same model on the same cases swings widely from run to run: on Dec 6, three
runs of GPT-5.6 Terra placed 3, 7 and 8 of 65 findings. So every setting runs three times by default
(`--repeat N`), the summary gives the mean, and each round's figures are printed under it with the
lowest and highest beside each rate. Compare settings by their means, and treat a difference smaller
than the rounds' spread as no difference. The rounds share one queue, so three take little longer
than one.

**Re-scoring.** `--rescore FILE` reads a results file, keeps the judge's pairs, and scores them again
under the current location rules and against the current case files. Each pair is mapped by the
kind, place and summary of the entry it named, so an entry triaged since that run stays unmatched there (the judge never
saw it). Results written before Dec 6's judge fix don't record what the judge compared, so they are
refused: rerun the setting instead. (A candidate's log from Dec 6 on lists each match with the place
the reviewer gave, which is enough to re-score it by hand; a log without those lines has only totals.)
No model is called. It writes `FILE.rescored.json`, or `--out`.

With the gate's own model and no flags, the gate's own defaults apply (24,000 diff characters,
3,000 output tokens, no reasoning effort, threshold 0.7), as for a project whose policy names only
`type: llm`. That is not how production reviews this repository: its `.stratum/policy.yaml` sets
effort, window, output budget, timeout and threshold, and production adds the policy, the review
guidance and the review checks to every review. Use `+policy` (below) to measure that. The Dec 22
GPT-5.6 Luna run, which placed 3.0 of the 25 bar findings, ran on the bare defaults, not on
production's settings, so it measures the gate as a policy-less project gets it.

**Production policy (`+policy`).** `--model ID+policy` (after any `#EFFORT`, beside the other
suffixes: `openai/gpt-5.6-luna+policy+repeat=3`), or `--policy FILE`, reviews each case the way a
production review of this repository does. The runner reads `.stratum/policy.yaml` from the root
of the checkout running the eval (or FILE, YAML unless it ends in `.json`) with production's own
parser (`parsePolicyContent`, as `loadPolicy` uses it for a file it found) and hands the gate's
evaluator that policy, so the prompt is built by the same code:

- the `llm` entry's settings: `reasoningEffort`, `maxDiffChars`, `maxOutputTokens`, `timeoutMs`,
  `threshold`, `advisory` and any other field it sets (for this repository: high, 48,000, 16,000,
  120,000 ms and 0.6);
- the whole sanitized policy as the prompt's policy context, as production sends it, not the bare
  `llm` entry;
- `review.md` beside the policy file (`.stratum/review.md`) as review guidance, attached as
  `loadPolicy` attaches the base branch's file;
- the policy's `review.checks` (here the `docs` check), answered in the same call.

The model stays the one on the command line, and an explicit `#EFFORT`, `--reasoning-effort`,
`--max-diff-chars`, `--max-output-tokens`, `--timeout-ms`, `--context-chars` or `--explore` still
wins over the file. The run refuses a policy file that is malformed, fails closed, has no `llm`
entry, or has a `ci.yaml` beside it (production would add its steps to the policy context). The
header's `policy` line says what the reviewer was given, and the reviewer and budget columns of the
[launch-bar history](launch-bar-runs.md) name the policy file
(`workers-ai openai/gpt-5.6-luna (reasoning high, policy .stratum/policy.yaml)`), so a run under the
policy never reads as one under the defaults. The results file records it as `policy`. A `+policy`
run lists each case's findings in its log, as a candidate's does. `--estimate` counts what the
policy adds (the policy context, the guidance, the checks, the wider window) and uses its output cap
for the high figure. Not reproduced: production reaches the model through the Workers AI binding and
the run through the REST API, and production reviews a follow-up push as its own commits where the
eval reviews each case's whole diff.

**Case descriptions.** Most cases were taken from pull requests Stratum promoted, whose GitHub body
opens with a `## Stratum review` block (the change, the workspace and "Evaluation: passed, score 1").
Production's gate reviews the change's own description, which never has it, and the block tells
the reviewer the change already passed. The runner strips exactly that block from every case's
description before the review; the case files keep it.

**Time budget (SI-223).** Production runs every AI review as a reviewer job, whose budget is
`ASYNC_REVIEW_TIMEOUT_MS` in `[env.production.vars]` (10 minutes). `--budget job`, the default, gives
each review that budget: the runner reads the var from `wrangler.toml` (600,000 ms if it can't), and
sets it on the review the way the job does, less the 10 seconds the job keeps back. A call may then
use whatever is left of it, so a large case that would time out at two minutes finishes, as it would
in production. `--budget inline` is the old ceiling, 120 seconds a call (the gate's model alone: its
30-second default). The summary's `review budget` line and the results file's `budget` and
`budgetMs` fields say which applied. Most cases still finish in a minute or two, but a slow one may
now take up to 10 minutes, so a full three-round run can take longer than before.

**Launch bar (SI-217).** The launch bar is cost only: a median under $0.06 per review, read from
`tests/review-eval/launch-bar.json`. Recall stopped being a launch bar on Dec 22, 2026 (product
decision, SI-413); it is still measured and printed, for information. Under the summary, every run
(model or agent) prints the bar set, its recall for information, then the cost bar:

```
bar set          9.3 of 12 placed on the #495-#502 cases (10.0 anywhere)
recall (info)    0.78 (9.3 of 12 placed), for information, not a launch bar
launch bar       median $0.011 of $0.060 allowed: PASS
```

Recall is the bar set's findings placed at the right spot, the mean of the rounds. It passes or fails
nothing; a run that left out any bar case (`--case`) names them beside the figure. Cost passes when
the median dollars per review is under $0.06. A model with no price prints "no price" and doesn't
pass. The cost verdict and the recall figure are also in the results file under `launchBar`. With
`--launch-bar`, the run exits 1 only when the cost bar doesn't pass, whatever recall is, so a script
can compare a model or prompt change against the bar; the results file is still written first.
Moving the bar is a one-line change to `launch-bar.json`.

**Launch-bar history (SI-232).** Under the launch-bar lines, every run prints its row for
[launch-bar-runs.md](launch-bar-runs.md): the date, commit, reviewer, budget, repeats, bar recall
placed (with the range across rounds), the median and mean dollars per review ("no price" when the
model has none), the "Recall (info)" column (`info` since Dec 22, 2026; earlier rows keep the recall
bar's verdict as recorded) and the cost bar's pass, fail or unknown. Paste it in, or add `--record` and the run
appends it to that file itself, creating the file with its header if it's missing and leaving
earlier rows as they are. That file is where the trend against the cost bar, and recall for
information, across models, prompts and budgets is read.

**Launch bar status (SI-321).** `npm run launch-bar:status` prints both cost figures in one table,
with recall beside them for information, not as a launch bar: the newest row of
[launch-bar-runs.md](launch-bar-runs.md), and the newest weekly AI review cost report from
production, read through the Stratum API. Each cost figure is judged against `launch-bar.json` as it
is now, and a model that differs between the eval and production is named. The summary under the
table names the cost bar only.
The production read needs a token that can read `@stratum/stratum`, in `STRATUM_API_TOKEN` or in a
file only you can read, passed as `--token-file`. Without one the production row reads unknown and
the eval rows still print. The token is only sent to an https `STRATUM_URL` with no user name,
password, query or fragment; the read checks this itself, so any other base reads unknown with
nothing sent. A last row gives production precision from the
Useful and Wrong marks over the last 28 days, for information only, not a launch bar
(see [Precision in production](launch-bar-runs.md#precision-in-production)).

**Candidates (SI-33).** Any other model is measured as a candidate for an asynchronous reviewer, with
that reviewer's budget unless a flag says otherwise: the reviewer job's time (above; 120 seconds a
call under `--budget inline`, the longest a policy allows), 100,000 diff characters and 16,000 output tokens, since a reasoning model spends its thinking from the
output budget. Held to the gate's 30 seconds and 3,000 tokens, a reasoning model mostly times out or is
cut off mid-thought, which measures the gate's limits, not the model. `--reasoning-effort` sets how hard
it thinks; `--model ID#EFFORT` carries both in one value, which is how the workflow's single `model`
input sets it. `--max-output-tokens` overrides the budget. On Anthropic the effort is sent as
`output_config.effort` (`none` as `low`), and an `@cf/` judge model is still asked on Workers AI, so a
Claude candidate is judged by the same model as the Workers AI ones. Candidates review four cases at a time
per round and the baseline one (`--concurrency N` sets the total), with the rounds side by side. At up to
two minutes a case the whole suite fits the workflow's 30-minute limit; under the job budget a run with
several slow cases may not, and `--repeat 1` or a few `--case` flags keep it inside.

**Repository context (SI-34).** Off by default, as in the gate: on this suite it has not raised
recall. Over three rounds it lowered it for both Terra (11.3 to 9.0 of 65) and Luna (15.7 to 13.3,
and 14.7 with callers and tests, PR #594), and it adds about 40% to the input tokens (see
[Results](#results)). Turn it on per run with `--context-chars N`, or in the workflow's model input with
`ID+context` (24,000 characters per call) or `ID+context=N`, after any `#EFFORT`
(`openai/gpt-5.6-terra#high+context`). The reviewer then reads the code around each case as the gate
would: the changed files or the declarations around each change, the callers and tests of what the
change touches (from `git ls-tree` and a word-boundary search), the definitions they import, and
`AGENTS.md`'s rule sections, all at the case's own commit (`source.sha`), read with `git show`.
Commits the checkout lacks are fetched from `origin` first (CI's checkout is shallow, and keeps its
credentials for the job); a commit that cannot be fetched stops the run rather than measuring that
case without context.

**Exploration (SI-89).** Off by default, as in the gate (`llm.explore`). `--explore`, or `+explore`
in the workflow's model input (`openai/gpt-5.6-luna#high+explore`, after any `+context`), lets the
reviewer read the repository itself before its verdict: it may answer with requests to read a file or
line range, search for a word or list a directory at the case's commit, and is shown the results, at
most three rounds of six requests, twelve and 30,000 characters per part of the review (`DEFAULT_EXPLORE_LIMITS` in
`src/evaluation/review-explore.ts`). Each round is another call, so tokens and dollars per review count
every call. Commits the checkout lacks are fetched as for repository context. `+repeat=N` in the model input sets the rounds from the workflow (`--repeat`), for a one-round smoke test before a full run.

**In CI.** `.github/workflows/review-eval.yml` runs the suite only when a person asks, because
every run calls a paid model (about $0.08 to $0.25 a round). On a pull request that touches
`src/evaluation/`, `src/github/sync.ts` or `tests/review-eval/`, add the `run-review-eval` label:
one round runs for each time the label is added, so remove it and add it again to re-measure after
more pushes. Or start it from the Actions tab (`workflow_dispatch`, optionally with another model,
and `+repeat=N` for more rounds). Opening such a pull request or marking it ready runs only a
"Review eval skipped" job, which says this in its job summary. Until Dec 22 it ran automatically
on every ready pull request that touched eval code, which was spend nobody approved. The numbers are in the job summary
and the per-case JSON is the `review-eval-results` artifact. It is informational: it never blocks a
merge. It skips drafts and forks, even when labelled, because it runs the pull request's code with a
Cloudflare token.
That token is its own: the repository secrets `REVIEW_EVAL_CLOUDFLARE_API_TOKEN` (Workers AI Read
only) and `REVIEW_EVAL_CLOUDFLARE_ACCOUNT_ID`, which no other workflow reads, never the shared
`CLOUDFLARE_API_TOKEN` that can deploy. Without both set, the job skips with a notice before it
checks anything out.

Results are written to `tests/review-eval/results/<date>-<model>.json` (or `--out`). Commit the
ones a decision rests on and add a row to the table below.

## What it measures

Each case in `tests/review-eval/cases/` is a real diff at the revision reviewers saw, with the
change's title and description, `shouldPass`, and the findings raised on it (`expected`: file, new-side
line range, severity, category, summary, and who found it).

| Metric | Meaning |
|---|---|
| **recall** | Expected findings the reviewer reported *at a place the author can act on*: the judge says it is the same problem, and the reviewer named either the same file, with its line (if given) within 10 lines of the range, or another file the diff changes (the root cause, or the same defect seen from the other side). |
| **recall anywhere** | The same, ignoring where the reviewer said it was. The gap between the two is how often the reviewer finds a problem but cannot point at it. |
| **false positives per case** | Reported findings that match one of the case's known false alarms (`falseAlarms`): claims a person has already triaged as wrong. |
| **unlisted per case** | Reported findings on neither list. Not a score: `expected` is what other reviewers found, not every bug in the change, so each of these is a question for a person (see Triage below). |
| **verdicts right** | Cases where pass/fail matched `shouldPass`. A run with no verdict counts as wrong. |
| **tokens, dollars** | Input and output tokens per review, and dollars per review as a mean and a median (SI-38's target is the median). Priced from the review budgets' built-in table, `DEFAULT_MODEL_PRICES` in `src/billing/review-budget.ts`, so the suite and the change page agree; no figure for a model that table does not list. |
| **latency** | Median wall time of one gate call. |

**The judge.** Whether a reported finding is "the same problem" as an expected one is decided by a
model (`--judge-model`, default the reviewer's), given both lists and asked for one-to-one pairs. An
answer it cannot read matches nothing, so a bad judge scores the reviewer low, never high.
`--judge location` skips the model and pairs on location alone; it over-counts (a different bug on the
same lines matches) and is for runs with no judge model.

The judge also sees the case's known false alarms, after the expected findings and unmarked, since
it answers only "same problem or not"; the scoring knows which indexes are which.

**Locations.** Until the gate returns structured findings (SI-30), a finding is a bare string and its
location is whatever path and `:line` the model wrote into it, kept only when the path is one the diff
touches. The tolerance was 5 lines until Dec 6, and a finding in another changed file did not count;
reading Terra's misses showed real finds 7 lines off and root causes named in the file that causes
them, so both now count.

**Reading a run's log.** A candidate's log lists, for each case, every expected finding as FOUND,
OTHERFILE (found, in another changed file), ELSEWHERE (same file, more than 10 lines off), NO PLACE
(found, with no file named) or MISSED, then each known false alarm reported again as FALSE, then each
UNLISTED finding.

**Known limits.** Cases from #495 are large and the default window cuts them off, so some expected
findings are in text the gate never received; that is part of what the baseline measures.

## Triage

Every run lists its unlisted findings, in the log and under `unlisted` in the results file. A person
reads each against the case's diff and files it in the case:

- **A real problem:** add it to `expected`, with its file, new-side lines, severity and a summary, and
  `foundBy` naming the reviewer and the run it came from. If it is `major` or worse, the case's
  `shouldPass` becomes `false`. The next run counts it toward recall.
- **Wrong:** add it to `falseAlarms`, with what it claimed (`summary`), where it pointed (`file`,
  `lines`, optional) and `why` it is wrong. The next run that reports it again counts a false positive.
- **Unsure:** leave it. It stays unlisted and costs the reviewer nothing.

Triage decides what counts, so an agent may propose entries but a person confirms them.

## Candidates from marks

People mark AI review findings Useful or Wrong on the change page (SI-263). Those marks are the best
source of new cases.

**Start with the weekly list (SI-386).** Each Monday the instance adds one comment to the standing
issue "Review findings marked this week" in `OPS_ALERT_PROJECT`, the project the weekly AI review
cost report posts in. It needs no token and no checkout: read it there to see which changes have marks
worth turning into cases, then run `eval:candidates` below for the project and week it shows.

- One line per marked finding from the week just ended (Monday to Sunday, UTC), grouped into Useful
  and Wrong: the project, the change (linked), the file and line, the severity, the model that made
  it and the finding's title, the marker's note when a Wrong mark has one, and how many people marked
  it when it is more than one. A finding marked both ways is on both lists.
- At most 100 lines; each group keeps up to 50 and gives what it doesn't need to the other, and the
  rest are counted. A week with no marks says "No findings were marked this week".
- Findings on public projects are shown. A private project's are shown only when it is
  `OPS_ALERT_PROJECT` itself or is named in `REVIEW_EVAL_SOURCE_PROJECTS` (comma-separated
  `@namespace/slug`; unset, that is the ops project only). Any other mark is counted under its group
  with nothing about it shown, not its project, change, file or text, and its review run is not read.
  A project with no visibility set counts as private, as the access checks read it.
- Finding titles and notes are model and person text, so they are shown as plain text: no link,
  image, HTML or `@` mention survives.
- It runs from the daily 06:00 housekeeping job (`review-marks-report`,
  `src/billing/review-marks-report.ts`) and works on Mondays only. A week already on the issue is
  not posted again. With no `OPS_ALERT_PROJECT` it does nothing. The issue is created the first
  time and is otherwise never edited or closed; closing it starts a new one.

`npm run eval:candidates` (SI-320) then turns the marks into candidate cases:

```bash
npm run eval:candidates -- --project @stratum/stratum --since 2026-12-01 --token-file ~/.stratum-token
```

- It reads the project's marks since that day from
  `GET /api/projects/{namespace}/{slug}/review-findings/feedback`, every page of them (200 a page,
  each next page by the `nextCursor` the last one returned) before it groups any, and each marked
  change from `GET /api/changes/{id}`. More than 50 pages (10,000 marks) and it refuses and writes
  nothing: run it with a later `--since`. When Stratum says its listing was cut short, the report
  says some marks may be missing. Marks are shown only to the project's writers, so the token must be a
  writer's; read scope is enough. The token comes from `--token-file` (a file only you can read) or
  `STRATUM_TOKEN`, never an argument. `--stratum-url` defaults to production and must be https.
- Every mark and change must be the named project's, or it writes nothing.
- Each diff is `git diff <base> <sha>` in your checkout, the commits the review read. A run whose
  commits you don't have is skipped with the two commits named: fetch them and run again.
- It writes one file per marked review run into `tests/review-eval/candidates/` (or `--out`). Each
  Useful finding becomes an `expected` entry (the reviewer must keep finding it); each Wrong finding
  becomes a `falseAlarms` entry, with the mark's note as `why`. `falseAlarms` is the suite's
  "must not find": a reviewer that reports one again scores a false positive, and recall, including
  the bar set's recall shown for information, is unchanged. A finding marked both ways, or a Useful one with no line in
  the diff, is skipped and listed.
- Notes, finding text, titles and descriptions have anything that looks like a token or an email
  address replaced with `[removed]`. The diff is copied as it is, so a run whose diff holds anything
  the secret scanner flags (a known token prefix, a private-key block, a JWT, a credential-named
  high-entropy value; not email addresses) gets no candidate and is listed as skipped: build that
  case by hand.

**A candidate is not used until a person moves it into `cases/`.** `eval:review` reads
`cases/*.json` only, and the candidate files are ignored by git. Check each one as in Triage above
(are the Useful findings real and on the right lines, is `shouldPass` right, which follows from the
Useful marks alone), then move it.

## Cases

| Case | Change | Expected | Found by |
|---|---|---|---|
| `pr-495-4a734ef` | Re-evaluate and re-promote a promoted change, first evaluated revision | 4 | CodeRabbit, PR-Agent |
| `pr-495-ca3d78a` | same PR, a later revision | 1 | CodeRabbit |
| `pr-495-d3d04f7` | same PR | 3 | CodeRabbit, GPT-6 Luna eval (1) |
| `pr-495-ce2f66c` | same PR | 6 | CodeRabbit, GPT-6 Luna eval (3) |
| `pr-495-8945435` | same PR | 5 | CodeRabbit, Stratum Review, GPT-6 Luna eval (1) |
| `pr-496-4692e9f` | `/api/projects/{namespace}/{slug}/changes` | 4 | CodeRabbit |
| `pr-497-286cba5` | LLM gate stops judging credential leaks | 1 | PR-Agent |
| `pr-500-b3773f1` | Workflow that deploys the CI executor | 2 | PR-Agent, GPT-6 Luna eval (1) |
| `pr-498-adddc36` | Diff header parsing (clean negative) | 0 | |
| `pr-499-55d342d` | Production deploy ordering (a clean negative until Dec 11) | 3 | Codex, triaged by hand (SI-105); GPT-6 Luna eval (1) |
| `pr-502-0b7ea0f` | Wire Stratum to its CI executor (a clean negative until Dec 11) | 1 | Codex, triaged by hand (SI-105) |
| `pr-328-c4b6a3b` | PR-Agent workflow, Aug 29 bake-off (fix commit 5be9781) | 6 | PR-Agent (GLM-5.3, flash), CodeRabbit, GPT-6 Luna eval (1) |
| `pr-328-3a1afe0` | same PR, later revision (fix commit 62b45c7) | 3 | PR-Agent, GPT-6 Luna eval (1) |
| `pr-554-1427607` | Email the person a change waits on to promote it, first revision | 10 | CodeRabbit (9), the stratum-review[bot] app (1) |
| `pr-554-24e4c0b` | same PR, after the first fixes | 1 | CodeRabbit |
| `pr-563-6fb2683` | Review every push: re-review only the new commits | 8 | CodeRabbit |
| `pr-542-69c2e20` | Activity, issues and sync line wording | 4 | CodeRabbit |
| `pr-542-4455c64` | same PR, a later revision | 2 | CodeRabbit |
| `pr-520-81d3838` | Change page: real names, rendered Markdown | 4 | CodeRabbit |
| `pr-553-80b45bf` | AGENTS.md: wait for review bots before merging | 3 | CodeRabbit |
| `pr-543-391e9f4` | Accept pushes from shallow clones | 1 | CodeRabbit |
| `pr-566-75373ba` | Per-repo switch for inline review comments | 1 | CodeRabbit |
| `pr-523-28b0c4a` | Change page status labels | 1 | CodeRabbit |
| `pr-519-bace5cd` | Read policy files natively | 1 | CodeRabbit |

No reviewer raised anything on #499 and #502 at the time, so they were clean negatives. The Dec 9
Codex rounds found three real `major` problems there (re-running a failed production deploy can
redeploy an older commit; the deploy guard can leave production older than the last passing commit;
hosted CI turned on for every project with no per-project limit). A person triaged them on Dec 11 and
they are now expected, so both cases should fail. The bar set (#495 to #502) went from 22 expected
findings to 25 and from three clean negatives to one; earlier bar scores are out of 22.

On Dec 22 two bar findings were folded away, so the bar set has 23: in `pr-495-4a734ef`, the
re-promotion of the same revision is now part of the stale-evaluation finding it duplicated (both
pointed at the same lines and the judge pairs findings one to one, so one report could only ever
match one of them), and in `pr-495-ce2f66c` the wording nit on the 409 text is gone. Scores before
Dec 22 are out of 25.

Later on Dec 22 the unlisted findings of a three-round GPT-6 Luna run (production policy) were
triaged by hand against each case's diff and the code at its commit. Nine were real and are now
expected, with `foundBy` `gpt-6-luna-eval`: seven on the bar set (three in `pr-495-ce2f66c`, one each
in `pr-495-d3d04f7`, `pr-495-8945435`, `pr-499-55d342d` and `pr-500-b3773f1`) and two on #328. One of
them is `major` on a case that passed: in `pr-495-d3d04f7` a slower inline run can overwrite a newer
verdict (the flaw CodeRabbit raised one revision later, on `pr-495-ce2f66c`), so that case should now
fail. Six were wrong and are now `falseAlarms`, each with why. The rest (asks for user docs the docs
check already makes, and true but trivial or unreachable points) were left out, and two that could
not be checked stay unlisted. The bar set now has 30 expected findings; earlier scores are out of 23.

Each file records its source (`pr`, `sha`, `base`), so it can be rebuilt with
`git diff <base> <sha>`.

The cases from #519 to #566 (Dec 6) are every CodeRabbit finding on that day's merged pull requests
that the author confirmed, by fixing it or by accepting it for a follow-up, at the revision it was raised
on. Stratum Review passed all of them with no findings. Findings nobody answered (#512, #513, #515,
#516) are left out. `base` is the merge base with main at that revision, so the diff is the one the
reviewers saw. Every case sets `shouldPass` by the rule below: only a `major` or worse finding fails
a change. Four earlier cases with only minor findings (#328 3a1afe0, #495 ca3d78a and d3d04f7, #500
b3773f1) were marked to fail until Dec 6, so verdict accuracy before then is not comparable.

**Adding a case.** While CodeRabbit and PR-Agent reviewed this repository (until December 2026),
every finding either raised on a pull request became a case: the diff at the commit the finding was raised on, the finding
anchored at its file and new-side lines, `shouldPass: false` when anything is `major` or worse and
`true` otherwise. A pull request every reviewer passed cleanly is a clean negative.
`tests/review-eval.test.ts` checks every case file's shape, and that `shouldPass` follows the rule.

## Results

Where these results speak of "the launch bar" as a recall figure (10 of the 12 bar-set findings),
they were written while recall was a launch bar. Since Dec 22, 2026 the launch bar is cost only
(product decision); the recall figures below stand as measured, for information.

Rows before the judge fix on Dec 6 (the 5-line tolerance, and every unmatched finding a false
positive) were scored under the old rules and are single runs.

Every row recorded before SI-223 ran on the inline budget (120 seconds a call for candidates, 30 for the gate's
model), not the reviewer job's 10 minutes that production gives a review. Rows from
SI-223 on run on the job budget unless the Gate column says `--budget inline`. Don't compare the two
as like for like: a case that timed out on the inline budget may finish on the job's, which raises
recall and can raise cost per review.

Rows that name Scout as "the gate's model" date from before SI-256. Since then a policy that names no
`model` reviews with `openai/gpt-5.6-luna`; Scout runs only where a policy names it, and in the daily
canary.

| Date | Gate | Model / judge | Cases | Recall (anywhere) | FP / case | Verdicts right | Tokens in+out | $ / review | p50 latency |
|---|---|---|---|---|---|---|---|---|---|
| 2026-12-05 | production, observed | Scout / by reading | 4 bug-carrying cases (11 findings) | 0% (0%) | 0 | 0 of 4 | 2,332–9,132 total | | |
| 2026-12-06 | before SI-30 (main 4482827 + SI-29) | Scout / Scout | 13 (29 findings) | 0% (0%) | 0.00 | 3 of 13 | 4,829 + 42 | $0.00134 | 3.8 s |
| 2026-12-06 | after SI-30 (PR #552) | Scout / Scout | 13 (29 findings) | 0% (0%) | 0.00 | 3 of 13 | 5,992 + 43 | $0.00165 | 4.1 s |
| 2026-12-06 | gate budget (30 s, 3,000 tokens), main 317d1e1 | gpt-oss-120b / gpt-oss-120b | 13 (29 findings) | 3.4% (6.9%) | 0.38 | 10 of 13* | 6,062 + 2,357 | $0.00389 | 30.0 s |
| 2026-12-06 | candidate (120 s, 16,000 tokens), PR #562 | GLM-5.3 high / gpt-oss-120b | 13 (29 findings) | 17.2% (24.1%) | 0.92 | 5 of 13 | 8,437 + 8,567 | $0.04950 | 66 s |
| 2026-12-06 | candidate, PR #562 | DeepSeek V4.1 Flash high / gpt-oss-120b | 13 (29 findings) | 10.3% (13.8%) | 0.23 | 10 of 13* | 8,810 + 15,450 | $0.02118 | 110 s |
| 2026-12-06 | candidate, main b7cd45e | DeepSeek V4.1 Flash low / gpt-oss-120b | 13 (29 findings) | 13.8% (17.2%) | 0.08 | 9 of 13* | 8,810 + 14,302 | $0.01981 | 108 s |
| 2026-12-06 | candidate, main b7cd45e | Qwen 3.8 27B default (xhigh) / gpt-oss-120b | 13 (29 findings) | 0% (0%) | 0.00 | 11 of 13* | 287 + 230 | $0.00087 | 120 s |
| 2026-12-06 | candidate, PR #562 | gpt-oss-120b high / gpt-oss-120b | 13 (29 findings) | 0% (0%) | 0.00 | 10 of 13* | 556 + 2,107 | $0.00178 | 120 s |
| 2026-12-06 | candidate, PR #562 branch | Qwen 3.8 27B low / gpt-oss-120b | 13 (29 findings) | 6.9% (10.3%) | 0.38 | 9 of 13* | 2,112 + 1,465 | $0.00564 | 120 s |
| 2026-12-06 | gate, PR #578 | Scout / Scout | 24 (65 findings) | 0% (0%) | 0.00 | 15 of 24 | 6,141 + 40 | $0.00169 | 3.4 s |
| 2026-12-06 | candidate, 4 at a time, main f5824c8 | GLM-5.3 high / gpt-oss-120b | 24 (65 findings) | 6.2% (13.8%) | 1.54 | 18 of 24 | 7,448 + 6,221 | $0.03780 | 68 s |
| 2026-12-06 | candidate, 4 at a time, main 4a72ced | DeepSeek V4.1 Flash low / gpt-oss-120b | 24 (65 findings) | 10.8% (13.8%) | 0.50 | 9 of 24 | 10,916 + 14,106 | $0.02020 | 106 s |
| 2026-12-06 | candidate, 4 at a time, main 4a72ced | Qwen 3.8 27B low / gpt-oss-120b | 24 (65 findings) | 3.1% (3.1%) | 0.38 | 13 of 24 | 2,009 + 972 | $0.00402 | 120 s |

**2026-12-05, production, observed.** Before the suite existed: what the production `llm` gate said
when it evaluated #495 (4a734ef), #496 (4692e9f), #497 (286cba5) and #500 (b3773f1), read from the
changes' evaluation runs. All four passed at score 1.0 with no issues, a one-sentence reason such as
"The diff appears to be correct and secure, with no leaked credentials or policy violations." Tokens
are each run's metered total. This is the gap that started the work: 0 of 11 findings, against 12 from
CodeRabbit and PR-Agent on #495 to #502.

**2026-12-06, before SI-30.** The first full run, from the `Review eval` workflow on PR #546. The gate
passed all 13 cases and reported no finding on any of them, so recall is 0 and the only right verdicts
are the three clean negatives. About 42 output tokens per answer: Workers AI's 256-token default was
never even reached, because the prompt asked for one sentence and a list of strings. This is the
baseline SI-30 is measured against; its own run, on the pull request that adds it, is the next row.

**2026-12-06, after SI-30.** Unchanged. With a 3,000-token budget, JSON mode and a schema for
findings, Scout still answered every case with an empty `findings` list. The output budget was never
the constraint; the model is (SI-33).

**2026-12-06, gpt-oss-120b on the gate's budget.** A `workflow_dispatch` run before candidates had
their own budget. Six of 13 calls hit the 30-second limit or the 3,000-token cap mid-reasoning, so
*most of its "right" verdicts are failures-closed, not reviews*: read it as "does not fit the inline
gate", which is SI-33's premise, not as its quality.

**2026-12-06, Workers AI candidates (SI-33).** Each with the candidate budget, judged by gpt-oss-120b,
on the 13 cases before the minor-only relabel, so their verdict counts are not comparable with later
rows and a starred count is mostly failures-closed. None comes near the launch bar of 10 of the 12
findings CodeRabbit and PR-Agent raised on #495 to #502: GLM-5.3, the best, placed none of them and
found 2 anywhere; its finds were on the two #328 cases. GLM-5.3 at high effort is the only one that
answered most cases inside two minutes. DeepSeek V4.1 Flash spent its whole 16,000-token budget
thinking on 10 or 11 of 13 cases at either effort and returned nothing for them. Qwen 3.8 27B at its
default effort and gpt-oss-120b at high timed out on nearly every case. Qwen rejects
`reasoning_effort: high` (it takes `low`, `medium` and its default `xhigh`).

**2026-12-06, the 24-case set.** After PR #573 added 11 cases and PR #576 set every case's `shouldPass`
by the rule, so these verdict counts are comparable with each other and not with the rows above them.
Scout, the gate's model, passes every case and reports nothing: its 15 right verdicts are the 15
cases that should pass. No candidate comes near the launch bar. On the #495 to #502 cases, the source
of the bar's 12 findings, GLM-5.3 placed 2 and DeepSeek V4.1 Flash 1. DeepSeek found the most overall
(7 of 65) but hit its 16,000-token cap on 17 of 24 cases, so its fail verdicts are mostly
failures-closed; GLM-5.3 answered 20 of 24 but with 1.5 false positives a case; Qwen 3.8 27B timed
out on 14. These runs call the model directly, not through the hosted gate's
spend-cap wrapper, which until PR #525 drops the gate's call settings on app.usestratum.dev.

### Three rounds, after the judge fix

From Dec 6's judge fix (PR #590) on, each row is the mean of three rounds on the 24 cases (65
findings), judged by gpt-oss-120b, with the rounds' range in brackets. The bar column counts
findings placed on the #495 to #502 cases (22 expected; the launch bar is 10 of their 12
reviewer-found issues), one figure per round. These runs call the model through the REST API's
chat completions endpoint, not the gate's binding.

| Setting | Placed of 65 | Recall (anywhere) | Verdicts right | Bar set, per round | Tokens in+out | $ / review | p50 latency |
|---|---|---|---|---|---|---|---|
| Terra, diff only | 11.3 (10–13) | 17.4% (19.0%) | 59.7% | 3, 2, 4 | 11,629 + 1,972 | $0.0469 | 23 s |
| Terra + context | 9.0 (8–10) | 13.8% (15.4%) | 61.1% | 2, 3, 2 | 16,298 + 2,068 | $0.0574 | 26 s |
| Luna high, diff only | 15.7 (15–16) | 24.1% (25.1%) | 50.0% | 6, 5, 5 | 11,637 + 7,583 | $0.0114 | 68 s |
| Luna high + context | 13.3 (13–14) | 20.5% (22.6%) | 51.4% | 6, 5, 5 | 16,305 + 7,735 | $0.0125 | 67 s |
| Luna high + fuller-hunt prompt (PR #593, closed) | 16.0 (14–19) | 24.6% (26.2%) | 51.4% | 8, 5, 4 | 11,610 + 8,665 | $0.0127 | 76 s |
| Luna high + context with callers and tests (PR #594) | 14.7 (13–16) | 22.6% (24.1%) | 58.3% | 4, 8, 6 | 16,392 + 7,775 | $0.0126 | 76 s |
| Luna high + exploration (SI-89, PR #598), **one round** | 14 | 21.5% (21.5%) | 58.3% | 5 | 56,979 + 17,196 | $0.0320 | 161 s |

No known false alarm was reported again in any of these runs; unlisted findings, which need
triage, ran at 0.8 to 1.5 a case.

**What we chose.** GPT-5.6 Luna at high effort on the diff alone finds the most for the least: 15.7
of 65 at about a cent a review, against Terra's 11.3 at nearly five cents. The fuller-hunt prompt and
context with callers and tests overlap its round-to-round spread, and the first repository context
fell below it (13.3 against 15 to 16), so none of them is a gain, and context costs more. Luna also failed 31 of the 45 reviews of cases that should pass, so it runs
in advisory mode (PR #596, `advisory: true`): its verdict and findings are posted, and the gate never
blocks a merge on them. All of these remain far from the launch bar: about 5 of the 22 findings on
the bar's cases.

**Exploration (SI-89, Dec 7).** Letting Luna read the repository itself before its verdict, as
CodeRabbit's reviewer does, placed 14 of 65 in one round, just below the diff-only rounds (15 to 16)
and not above them, at nearly three times the cost and more than twice the latency; it also left about one
unlisted finding a case for triage. Only one round was run, to keep the day's eval spend near $3, so
it is not a measured mean. It stays off (`llm.explore`) and in the suite for the next model or prompt.

### Agent reviewers with the whole repository (Dec 9)

`--model replay:FILE` scores findings an agent produced elsewhere (Claude Code, run per case with the
repository at the case's commit); `--model codex:MODEL#EFFORT` runs Codex CLI per case in a snapshot of
the repository at the case's commit (no history, the suite's own answer files removed), read-only,
through Cloudflare's OpenAI-compatible endpoint on the suite's token (`tests/review-eval/agents.ts`).
Both work from the workflow's model input. Codex takes `+strict` (a stricter brief: only what must be
fixed before merging, `major` only with a named ordinary trigger, at most five findings), `+verify` (a second pass that re-checks each
finding against the code and keeps the confirmed ones), `+floor=SEV` (drop findings below a severity),
`+cap=N` (keep the N most serious) and `+cases=bar` (only the #495 to #502 cases), as in
`codex:gpt-6.2-sol#medium+verify+cases=bar`. A verifier that gives no answer leaves the first pass's
findings standing, and the case's reason says so. One round each; same judge (gpt-oss-120b).

`--model ocr:MODEL[#EFFORT]` runs Alibaba's OpenCodeReview CLI (pinned in `OCR_VERSION`) on the same
snapshot, made into a git repository whose last commit is exactly the case's diff, with the pull
request's description as its background and the same Cloudflare route as Codex. EFFORT is
OpenCodeReview's own (`low`, `medium`, `high` review rounds), and its `critical`, `high`, `medium` and
`low` map to the suite's `blocker`, `major`, `minor` and `nit`. Each case is held to 400,000 tokens,
and `+spend=DOLLARS` starts a case only while the dollars spent plus a worst case for every case in
flight stay under the cap, so a run stops at it (as in `ocr:gpt-5.6-luna+spend=1+cases=bar`). Cached
input is priced as fresh input, so its dollars are an upper bound. OpenCodeReview skips Markdown and
test files by default, so docs, changelog and test findings are out of its reach.

| Setting | Placed of 65 | Recall (anywhere) | Verdicts right | Bar set | Findings / case | $ / review | p50 latency |
|---|---|---|---|---|---|---|---|
| Claude Code, thorough brief (replay) | 27 | 41.5% (44.6%) | 50.0% | 12 | 3.5 | not metered | 55 s |
| Claude Code, code-review plugin procedure (replay, 11 cases) | | | 8 of 11 | 1 | 0.2 | not metered | 42 s |
| Codex CLI 0.175.0, GPT-6.2 Sol high | 45 | 69.2% (76.9%) | 41.7% | 18 | 9.6 | $0.436 | 182 s |
| Codex, GPT-6.2 Sol high + verifier, bar cases only | | | 1 of 3 clean | 14 | 7.8 | $0.646 | 284 s |
| Codex, GPT-6.2 Sol medium + verifier, bar cases only | | | 0 of 3 clean | 16 | 6.7 | $0.444 | 162 s |
| Codex, GPT-6.2 Sol medium + strict brief, bar cases only | | | 1 of 3 clean | 12 | 4.1 | $0.261 | 76 s |
| OpenCodeReview 1.14.10, GPT-5.6 Luna, bar cases only (10 of 11 run) | | | 2 of 2 clean | 3 | 2.1 | $0.065 (upper bound) | 67 s |

Codex is the first setting near the launch bar, at about 40 times Luna's cost and with about seven
unlisted findings a case still to triage. One Codex case crashed at start-up and counts as a miss.

Triaging all 220 findings of the high run against the code: 50 matched a known finding, 42 more were
real and worth a comment, 102 were accurate but too minor to raise, 25 pre-existing and 1 wrong, so 42%
of what it says is worth an author's time. It fails clean cases on inflated severity: 60 of the 170
unmatched findings were tagged above what they deserve, nearly all `major`. The verifier pass (same
model) kept 83 to 88% of findings and did not lower severities, so it adds cost without cutting noise; a
floor or cap on the severity tag cuts real finds as fast as noise. Five of the 21 findings on the three
clean cases were real and should be triaged into them.

The strict brief (medium effort) cut findings to about four a case and cost to $0.26, and raised
precision to 49% (22 of 45 real, 16 accurate but minor, 5 pre-existing, 2 wrong). It passed one clean
case; the other two failed on findings the triage rates real and major (#499: re-running a failed
production deploy can redeploy an older commit; #502: CI runs for every hosted project with no
per-project limit), so those two cases' labels need another look. A review reads about 650k input
tokens, 87% of them cached, and writes about 4k; uncached input is about 60% of the cost. The
`FINDINGS` log line now carries cached input, turns and commands per case, and `filesOpened`, an
estimate from the file paths named in its commands (a search such as `rg foo src` reads files it
doesn't name, so they aren't counted).

OpenCodeReview on Luna (`ocr:gpt-5.6-luna+spend=1+cases=bar`, under a $1 cap; one clean case was held
back by the cap) placed 3 of the 22 bar findings, and 5 of its 21 findings were worth raising (24%). It
averaged about 286k input tokens a review, and the larger cases ran to the 400k-token cap, so it is
cheap because Luna is, not because it reads less.

## Next

- SI-30: output budget, structured findings with file and line, the change's title and description in
  the prompt, findings shown on GitHub. Measured against the baseline here.
- Redo the November model selection (#473) with this suite, scoring quality as well as latency, to
  choose the model for the asynchronous reviewer. Done on Dec 6: GPT-5.6 Luna at high effort, in
  advisory mode (see the three-round results above).
- During the advisory soak, count how often Luna's findings get fixed and how often they get
  dismissed, to decide whether it can block merges.
