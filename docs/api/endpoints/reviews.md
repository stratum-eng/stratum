# Reviews and Comments API

Comment threads and human review verdicts on a change. See the
[Code Review user guide](../../user-guide/code-review.md) for the concepts, and
the [OpenAPI specification](../openapi.yml) for exact schemas.

## Add a Comment
`POST /api/changes/{id}/comments`

Read access to the project is enough — users **and agents** may comment.
`body` max 20,000 chars.

```json
{ "body": "…", "file": "src/x.ts", "line": 214, "side": "new", "commitSha": "a1b2…" }
```

- `file` and `line` must be passed **together** to anchor the comment to a diff
  line. `line` is 1-based.
- `side` (`old` | `new`) and `commitSha` are accepted **only** alongside a
  `file`+`line` anchor.
- `parentCommentId` posts a reply into an existing thread. The parent must
  belong to the same change, replies inherit the thread's anchor (so anchor
  fields must be omitted), and a reply to a reply is flattened onto the thread
  root.

## List Comments
`GET /api/changes/{id}/comments`

## Resolve a Thread
`POST /api/changes/{id}/comments/{commentId}/resolve`

## Unresolve a Thread
`POST /api/changes/{id}/comments/{commentId}/unresolve`

Allowed for **project writers or the comment's author**. Only a thread *root*
can be resolved — resolving a reply is refused. Resolution is bookkeeping and
does not gate a merge.

## Submit a Review
`POST /api/changes/{id}/reviews`

**Users only** — agent tokens are refused, on every surface. Requires **write**
access to the project. Valid on changes in `open`, `evaluating`,
`needs_changes`, `accepted`, or `approved`.

While a change is `evaluating`, `approve` is refused with `409
EVALUATION_PENDING`. Until the evaluation pins the revision it judged, an
approval cannot be tied to the code the reviewer actually saw. `request_changes`
and `comment` are accepted but do not change the status; the evaluation's
verdict sets it — except that a `request_changes` made while it was pending
outranks a pass: the change lands on `needs_changes`, not `accepted`.

On an instance without an evaluation queue, `POST /changes/:id/evaluate` runs
the evaluation inline and the change keeps its status while it runs, so a
`request_changes` made meanwhile moves it to `needs_changes` at once. The same
rule holds there: when the evaluation then passes, its results are recorded and
the change stays `needs_changes`. A `request_changes` made before the
evaluation started does not hold a pass back.

An approval is recorded only if the change is still exactly as it was loaded —
same status, evaluation run, evaluated revision and base. If it moved in
between, nothing is recorded and the response is `409 EVALUATION_PENDING` (an
evaluation started) or `409 REVIEW_STALE` (anything else); reload and review
again.

**Approvals are made by a signed-in human.** `approve` requires a browser
session (or the legacy user key). A scoped API token or an OAuth grant — what
MCP clients and the CLI hold, and what agents are handed — gets
`403 SESSION_REQUIRED` with an `approveUrl` (the change page) instead. Those
credentials can still send `request_changes` and `comment`, which can only
block a merge.

```json
{ "verdict": "approve", "comment": "…" }
```

| `verdict` | Effect |
|---|---|
| `approve` | Change → `approved`; counts toward `requiredApprovals` |
| `request_changes` | Change → `needs_changes` |
| `comment` | Comment-only; status untouched |

A `comment` verdict **requires** a non-empty `comment` (else `400`). It never
counts toward required approvals, never blocks a merge, and never replaces an
existing `approve`/`request_changes` verdict by the same reviewer — a verdict
row is recorded only if that reviewer has none yet. Its text is written to the
change's discussion and emits `change.commented`.

The response carries `changeStatus`: the new status after an
`approve`/`request_changes`, or the unchanged status after a `comment`.

The **change author's own approval never counts** toward `requiredApprovals`;
for an agent-created change the excluded author is the agent's owning user.

## List Reviews
`GET /api/changes/{id}/reviews`

## Report an agent review (CI executor callback)
`POST /api/agent-reviews/{id}`

Called by the instance's CI executor when an [agent review](../../user-guide/code-review.md#the-agent-reviewer-advisory)
ends, not by API clients. There is no bearer token: the request is
authenticated by `X-Stratum-Signature`, `sha256=` followed by the hex
HMAC-SHA256 of the raw body under `CI_EXECUTOR_SECRET`.

```json
{
  "reviewId": "arv_…",
  "attemptId": "…",
  "changeId": "chg_…",
  "headSha": "…",
  "status": "passed",
  "sequence": 1,
  "summary": "Reviewed: 1 finding.",
  "findings": [
    { "file": "src/a.ts", "line": 12, "endLine": 14, "severity": "major", "summary": "…" }
  ],
  "usage": { "requests": 21, "inputTokens": 466000, "cachedInputTokens": 420000, "outputTokens": 4000 }
}
```

- `401 INVALID_SIGNATURE` — missing or wrong signature. Checked before the
  review is looked up, so it does not reveal which ids exist.
- `400 INVALID_REPORT` — signed, but malformed (including a `usage` without all
  four counts as non-negative integers, or with more `cachedInputTokens` than
  `inputTokens`), no `attemptId`, `reviewId` is not the id in the URL, or the
  body names another change or revision.
- `409 REVIEW_NOT_WAITING` — no review with this id is waiting for a report: it
  already finished or was never dispatched, or the report's `attemptId` is not
  the review's current dispatch (a late report from an earlier hand-off).
  Not retryable.

`attemptId` is the id Stratum sent in the dispatch. A review whose hand-off was
uncertain can be dispatched again once its claim lapses, possibly with another
model; only the report naming the latest dispatch is applied, so a late one
cannot finish the review or be priced at the other attempt's model.

A report is accepted while the review is `pending` (recorded, and possibly
handed to the executor but not yet marked dispatched) or `dispatched`. The
first report to commit wins: the cost, priced from `usage`, is recorded against
the instance's AI review budgets whatever the status, in the same write that
finishes the review. Any later report for that review, a retry included, gets
`409 REVIEW_NOT_WAITING` and records no spend. `sequence` counts the executor's
reports for the job but does not order them. Only a `passed` review's findings
are posted, and only while the change is still on the reviewed revision and the
pull request's head, read from GitHub just before posting, is that revision.
