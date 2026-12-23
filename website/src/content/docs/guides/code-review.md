---
title: "Code Review"
description: "Line-anchored comment threads, replies, resolve/unresolve, and the three review verdicts."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/code-review.md"
---

Stratum's merge gate decides whether a change *may* land. Code review is how
people say whether it *should*. The two are independent: a change can be green
on every evaluator and still sit unapproved, and no amount of approval lets a
change past a failing required evaluator.

Everything here works on a change, from the change page in the web UI or
through the API.

## Reading the change page

The change page is built to answer two questions before you give a verdict:
what is this change, and what did the gates look at.

- **The heading** is the change's title, and its description follows. Whoever
  opened the change sets them, and anyone who can write to the project can edit
  them afterwards. A change that has no title at the moment is headed by the
  subject of its first commit instead. The change id, who opened it and the
  agent that wrote it are on the line beneath.
- **Files changed** gives the totals, lists the commits the workspace adds, and
  shows the diff. The diff is what the workspace changed since it forked from
  the project. If the project has moved on since, the page says how many commits
  the workspace is behind and which commit the diff starts from; those newer
  commits are not part of the change. The diff is saved when the change is
  evaluated, so the page usually opens without recomputing it. A saved diff
  expires after a week and is computed again on the next view; a diff over
  5 MiB is never saved, so it is computed on every view. Right after the project
  moves on, the page shows the saved diff and says it may be out of date. When
  that view starts bringing it up to date in the background, the page says so,
  and a reload a minute later shows the current one; while the change is being
  evaluated no refresh starts, since the evaluation saves the current diff
  itself. If Stratum cannot read the project's branch to check, the page says
  the diff may be out of date. While the change is being evaluated, the page shows its last saved diff, or
  says the diff appears once the evaluation finishes.
- **Evaluator evidence** shows the latest evaluation: when it ran, which
  revision it judged, and each evaluator's verdict and findings. Earlier
  evaluations of the same change are folded away beneath it, since a newer one
  replaces them. The exception is an evaluator the latest evaluation did not
  run: merging is decided on each evaluator's newest result, so that earlier
  result still counts, and it stays in view under "Still counted from an
  earlier evaluation".
- **Checks**, where the project declares any, are the results its runner
  reported for that same revision.

Once a change has been promoted to a GitHub pull request the page says so and
links to it: review and merging then happen on GitHub (see
[Reviewing in GitHub instead](#reviewing-in-github-instead)). The diff stays
visible here so the page still says what the change is.

Promotion opens the pull request as a draft. While it is one, the page's button
is **Mark ready for review**, which takes it out of draft on GitHub without
leaving Stratum. Once the pull request is ready, whichever side that happened
on, the button becomes **Open GitHub PR**. The text above it links to the pull
request in both states. If you have connected your GitHub account, Stratum
marks it ready with your account first, so GitHub shows you; if you have not, or
GitHub refuses your account, it uses the Stratum app instead.

Marking ready is a person's step, done here signed in or on GitHub: an agent, a
scoped API token or an OAuth connection (an MCP client, the CLI) can only open a draft
and cannot mark one ready. When one of them promotes a change again after a
review asked for changes, its pull request goes back to draft before the new
commits are pushed, and a person marks it ready again. On a repository whose
workflows deploy or test pull requests with secrets, that step is what decides
when the new code runs with them.

A project can choose to skip that step for changes that passed. With
`promotion: { openAs: ready_when_gates_pass }` in `.stratum/policy.yaml` on the
default branch, a change whose gates passed on the revision being pushed opens
ready for review, whoever promotes it, and promoting it again keeps it ready.
A change whose gates did not all pass still opens as a draft, and so does one
promoted with `draft: true`. Turn it on only if your workflows may run a passed
change's code with their pull request secrets without a person looking first.
Changing the setting is itself a promotion only a person can make, since the
policy file is protected config.

### Changes waiting on you

A change that edits GitHub workflows (`.github/`) or the merge-protection
config can only be promoted by a person signed in to Stratum: an agent's
promotion is refused. Its project's **Changes** list says so on the change's
row as soon as the change is accepted: "Edits GitHub workflows · only a person
can promote", or "Edits merge protection config · only a person can promote".
In forge mode the row reads "… · needs a person's approval" instead, since
such a change also needs an approval to merge. If an agent's promotion was
refused, the row says that instead. **Awaiting you**, in the account menu under your name, lists every
such change across all your projects and orgs on one page (`/awaiting`). Each
row gives the project, the change's title, why it needs a person ("Edits GitHub
workflows" or "Edits merge protection config") and how long it has waited, and
links to the change page, where **Promote** is. When nothing waits, the page
says "Nothing is waiting on you."

A change is listed as soon as it is accepted: whether its diff edits `.github/`
or the merge-protection config is recorded when it is evaluated, so it does not
wait for an agent's promotion to be refused first. It drops off once it is
promoted, or once it is evaluated again without that edit. A change last
evaluated before Stratum recorded `.github/` edits shows only after an agent's
promotion of it is refused, until it is evaluated again.

It lists only changes you could promote yourself: accepted, in a project you
can write to (after its org's second-factor and IP-allowlist rules), that
promotes to GitHub. The dashboard says how many are waiting when there are
any, and the menu link shows the same count there. Changes waiting on your
approval under `merge.requiredApprovals` are not listed. An agent connected as
you can read the same list from
[`GET /api/me/awaiting`](/reference/endpoints/#changes-waiting-on-you);
an agent token gets nothing from it.

### Email about your changes

Two emails can tell you about changes you opened, or your agents opened, so you
don't have to keep the change page open. Both are off until you turn them on
under **Notifications** in Settings (`/settings#notifications`):

- **When the AI review finds a blocking problem.** Sent when a review of the
  change reports at least one blocking finding: one email per reviewed commit,
  however many findings. It says how many and links to the change page; the
  findings themselves stay there. A later review with nothing blocking sends
  nothing. A review that runs in the background is emailed about when it
  finishes.
- **When a change's pull request merges on GitHub.** Sent once when the pull
  request Stratum opened for the change is merged on GitHub, naming who merged
  it.

Each kind is sent at most once an hour for the same change. A later commit
whose review also blocks within that hour gets no email of its own; the next
one goes out for the first blocking review after the hour ends. If Stratum
fails while getting one of these emails ready, a later attempt for the same
commit (a retried or repeated event) can send it once ten minutes have passed,
and that failed attempt doesn't count toward the hour. An email already handed
to the mail service is never sent again, even if the mail service reported an
error. They go only to
the change's owner, at the account's email address, and only while that account
can still read the project. Each email ends with a link that turns that kind off
without signing in, when the instance serves over HTTPS and has
`DEPLOY_SECRET_KEY` set; otherwise the email links to Settings instead. The link
opens a page with a **Turn off** button, works for 30 days, and turns off only
that kind for only your account. The instance needs `EMAIL_FROM_ADDRESS`, the
email binding and `APP_URL` for these emails.

## Comment threads

A comment is either **floating** — attached to the change as a whole — or
**anchored** to a line of the diff.

```bash
# A floating comment on the change
curl -X POST https://app.usestratum.dev/api/changes/chg_123/comments \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"body": "Worth a follow-up issue, not a blocker."}'
```

To anchor a comment to a line, pass `file` and `line` together. `line` is
1-based. `side` (`old` or `new`) picks which half of the diff the line belongs
to, and `commitSha` records the commit the anchor was taken against — both are
accepted only alongside a `file`+`line` anchor.

```bash
curl -X POST https://app.usestratum.dev/api/changes/chg_123/comments \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
        "body": "This retries on a 4xx — the circuit breaker will trip on client errors.",
        "file": "src/github/client.ts",
        "line": 214,
        "side": "new",
        "commitSha": "a1b2c3d4..."
      }'
```

Anyone who can **read** the project may comment — including agents. Comments
are capped at 20,000 characters.

### Replies

Passing `parentCommentId` posts a reply into an existing thread:

- The parent must belong to the same change.
- Replies inherit the thread's anchor, so the anchor fields must be omitted.
- Replies to replies are flattened onto the thread root — threads are one
  level deep, not a tree.

```bash
curl -X POST https://app.usestratum.dev/api/changes/chg_123/comments \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"body": "Good catch — fixed in the next commit.", "parentCommentId": "cmt_456"}'
```

### Resolving a thread

```bash
curl -X POST https://app.usestratum.dev/api/changes/chg_123/comments/cmt_456/resolve \
  -H "Authorization: Bearer $STRATUM_TOKEN"
```

`POST .../unresolve` reopens it. Two rules are worth knowing:

- Only **project writers or the comment's author** may resolve a thread, so a
  reader cannot quietly close feedback they received.
- Only a **thread root** can be resolved. Resolving a reply is refused —
  resolution is a property of the conversation, not of an individual message.

Resolving is bookkeeping, not a gate: an unresolved thread does not block a
merge. Use `request_changes` for that.

## Review verdicts

A review is a verdict on the whole change:

```bash
curl -X POST https://app.usestratum.dev/api/changes/chg_123/reviews \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"verdict": "request_changes", "comment": "Needs a test for the 429 path."}'
```

**Approving takes a signed-in person.** A scoped API token or an OAuth grant
(what MCP clients and the CLI hold) can request changes or comment, but
`approve` from one is refused with `403 SESSION_REQUIRED` and an `approveUrl`
(the change page): approve there, signed in.

| Verdict | Effect on the change |
|---|---|
| `approve` | Moves the change to `approved`; counts toward `requiredApprovals`. An approved change whose gates passed can still be promoted to GitHub: approving doesn't open or approve the pull request. |
| `request_changes` | Moves the change to `needs_changes`; blocks the merge. |
| `comment` | Records the text in the discussion. Status untouched. |

Submitting a verdict requires **write** access to the project — commenting only
needs read access, but a verdict moves the change's state. Only open,
`needs_changes`, `accepted`, or `approved` changes can be reviewed.

### Comment-only reviews

`{"verdict": "comment"}` is for saying something substantive without taking a
position. It requires a `comment` (an empty one is a `400`), and it is
deliberately inert:

- It **never counts toward required approvals** and never blocks a merge.
- It **never replaces an existing verdict** by the same reviewer. If you have
  already approved or requested changes, a later comment-only review leaves
  that verdict standing — a verdict row is only recorded when you have none
  yet.

The body lands in the change's append-only discussion rather than in the
verdict row, which is why it survives alongside a verdict you gave earlier.
It emits `change.commented`, so activity feeds and webhook subscribers see it
like any other comment.

## Reviews are human-only

`POST /api/changes/{id}/reviews` rejects agent tokens on every surface. An
agent can read a diff, comment on it, and anchor those comments to lines — but
it cannot approve, and it cannot clear `requiredApprovals`. This is the
human-approval invariant described in
[Getting Started](/guides/getting-started/#the-human-approval-invariant), and it is
enforced in the route, not in the UI.

**Approvals are made by a signed-in human.** The same goes for credentials
that act *for* a human: an `approve` verdict sent with a scoped API token or
an OAuth grant (an MCP client, `stratum login` in the CLI) is refused with
`403 SESSION_REQUIRED`, because those are exactly the credentials an agent
ends up holding. Approve on the change page in the browser. Those credentials
can still request changes and comment, which can only block a merge.

Separately, the **change author's own approval never counts** toward
`requiredApprovals` — otherwise a lone writer could open a change, approve it,
and self-merge. For a change an agent created, the excluded author is the
agent's owning user, so an operator cannot approve their own agent's work
either. (Changes created before authorship was recorded have no author to
exclude, so on those every approval counts — including what may in fact be a
self-approval. The strict fail-closed rule applies on the manual
conflict-resolution path when the originating change is unknown.)

## Reviewing in GitHub instead

In layer mode, promoting a change to a GitHub PR moves the conversation to
GitHub, and your team reviews there as usual. Stratum posts the evaluation
verdict to the PR as a comment (edited in place on re-evaluation) and as a
`stratum/evaluation` commit status: the verdict that let the change be promoted
when the PR is opened, and each later one after that. That makes
`stratum/evaluation` usable as a required check in GitHub's branch protection.
Each of the change's [checks](/guides/checks/#seeing-check-runs) is posted beside it
as `stratum/check/<name>`, since checks finish after the verdict.

The AI review's findings are also posted as a **pull request review**, with each
finding as an inline comment on the line it names, so authors and agents can
reply to it and resolve it where they work. The review only comments: it never
requests changes, so it is not a second gate beside `stratum/evaluation`. Each
finding is posted once. A later evaluation skips findings already on the pull
request, open or resolved, and resolves Stratum's open threads whose finding a
complete review no longer reports; a review that failed without findings, was
refused by a budget, or read only part of the change resolves nothing. A finding on a line
the pull request's diff does not show is listed in the review's text instead,
since GitHub only takes comments on those lines. Minor and nit findings
(wording, style) are listed in the review's text too, under "Smaller points",
so they never open a thread to resolve; set `inlineMinorFindings: true` in the
policy's `review:` block to post them inline like the rest. Findings are never posted as
committable suggestions. Nothing is posted for a verdict on commits the pull
request does not have yet. To turn the inline review off for a project, set
`inlineComments: false` in the policy's `review:` block (see
[Teaching the AI review your project's rules](#teaching-the-ai-review-your-projects-rules));
the verdict comment and the `stratum/evaluation` status are posted either way.
To answer review on the pull request, push the fix to the change's workspace and
evaluate the change again, then promote it again once it is accepted: the new
revision goes to the same pull request, so it reaches GitHub only after passing
the gates. Fetch the pull request's branch first and base the fix on it:
promoting again force-pushes the workspace's tip over that branch, so a commit
that is on the branch but not in the workspace (an edit made on GitHub, say) is
removed from the pull request. A verdict on commits the pull request does not have yet updates the
comment but sets no commit status, since the pull request's head is still the
earlier revision. Promotion only ever pushes an evaluated revision, so when the
workspace has commits newer than the one evaluated, the change page offers
**Run evaluations again** in place of **Push to the pull request**.
Posting it is best-effort and is not retried: if GitHub refused it when the PR
was opened, the PR has no status until the change is evaluated again, and a
required check would hold the merge. Promote the change again to re-post it. See
[Getting Started](/guides/getting-started/#choose-your-level-of-buy-in-layer-mode-vs-forge-mode).

### Seeing review state on the changes list

The project's **Changes** list shows each promoted change's pull request,
linked to GitHub, and where its review stands there: **Draft**, **Awaiting
review**, **Approved**, **Changes requested**, **Merged** or **Closed**. The
state comes from GitHub's review webhook, so the list never asks GitHub while it
loads. The newest approval or request for changes decides it; a comment-only
review leaves it as it was. A dismissed review no longer counts, and the newest
one left decides, or awaiting review when none is. **Changes requested** next to the filters
lists only the open pull requests whose newest review asks for changes. It looks
through the 200 most recent open changes that have a pull request, so an older
one past that point doesn't appear in it.

The same two fields are on each change from `GET
/api/projects/{namespace}/{slug}/changes` and `stratum_list_changes`:
`prNumber` (or `null`) and `prReviewState` (`draft`, `awaiting_review`,
`approved`, `changes_requested`, `merged`, `closed`, or `null` with no pull
request).

A GitHub approval is shown, never acted on. A GitHub account isn't a Stratum
user, so an approval there doesn't count toward Stratum's
[human-only reviews](#reviews-are-human-only) or move a change toward merge.
Only a request for changes does, by marking the change **Needs changes**.

### Who the pull request is opened as

GitHub records whoever's credential created a pull request as its author. By
default that is the instance's own credential, normally the Stratum GitHub App,
so a promoted pull request is authored by a bot. Tools that look at the author treat it accordingly: a review tool may
skip it or ask for a seat for the bot, and the person whose agent wrote the code
can approve it themselves.

To have your promotions opened as you, connect your GitHub account under
**Settings → GitHub**. After that:

- a pull request **you** promote is opened as you, unless one of the
  exceptions listed below applies at that moment;
- so is a pull request **an agent you own** promotes, with the same
  exceptions, since you are the person answerable for that agent;
- nobody else's promotion is ever opened as you. When a teammate promotes a
  change you opened, the pull request is theirs, or the instance's if they have
  not connected.

GitHub then applies its own rules to you as the author. In particular you
cannot approve your own pull request, including one your agent promoted.

Connecting stores an authorization for your GitHub account, encrypted. Stratum
uses it for two things, opening the pull request at promotion and marking a
pull request ready when you press **Mark ready for review**, and through it
can act as you only where the Stratum app is installed and you already have
access. The branch is still pushed by the app. Disconnect at any time from the
same settings card, or by revoking the app in your GitHub settings; pull
requests already opened as you stay yours. Whenever Stratum removes a stored
authorization (you disconnect or connect again, the GitHub account your
Stratum account is linked to changes, or your account is deleted), it also asks
GitHub to revoke it, so it does not stay valid until it expires. Where nothing
else Stratum keeps belongs to that GitHub account, it revokes your whole
authorization of the Stratum app, so the refresh token that renews it stops
working too. An authorization whose short-lived token has already expired is
renewed once first, since GitHub only accepts a current token to name it. Only
the old token is revoked, so the authorization in use keeps working, when you
connect again, when another Stratum account still holds an authorization for
the same GitHub account, or when GitHub sign-in on your instance uses the same
GitHub App. When you revoke the app in your GitHub settings, GitHub has already
ended the authorization, so Stratum only removes its copy.

Stratum creates the pull request with the instance's own GitHub credential
instead, exactly as it would have if you had never connected, when:

- you are not connected;
- your authorization has lapsed or been revoked (connect again);
- another promotion of yours is renewing your authorization at that same
  moment, which lasts a few seconds. A promotion that gets there after the
  renewal is stored uses the renewed authorization instead, and two at once
  never cost you the connection;
- your stored authorization cannot be read or renewed just then;
- GitHub will not let you open a pull request on that repository.

The change page says which happened, under the link to the pull request:
"Opened as @your-handle", or "Opened as the Stratum app" with the reason when
it fell back. So does the promote response: see
[Promote to a GitHub PR](/reference/endpoints/#promote-to-a-github-pr).
A pull request that already existed keeps what its first promotion recorded,
and a change promoted before Stratum recorded this says nothing about it.

The account you authorize must be the GitHub account you sign in to Stratum
with. An account that has only ever signed in by email has none yet: sign in
with GitHub once, using a GitHub account whose verified email is your Stratum
account's, and the two are linked. If the GitHub account linked to your Stratum
account later changes, the connection ends: connect again as the new account.
A GitHub account can be connected to only one Stratum account, the one it is
linked to. The card is absent when the instance's operator has not turned the
feature on.

## Follow-up pushes are reviewed as their new commits

Every finished AI review (the `llm` evaluator) records the commit it read the
change up to. When you push more commits to the workspace and re-evaluate, the
reviewer reads only the diff since that commit, and re-checks every finding the
last review left open against it. A finding the new commits fix is dropped, and
its inline comment on the pull request is resolved. One they do not fix is
listed again, without the line it was first reported at, since the code may
have moved; if it failed the last review (a confident blocker or major), it
keeps the change failing even when the new code is clean. A finding that never
failed the change, such as a nit, does not start failing it later.

The reviewer's reason says how far the change has been reviewed, on the change
page, in the pull request summary and in the API's `evalRuns`, whose `llm` entry
carries `review` (`scope`, `toSha`, `fromSha`, `findings`):

```text
The index is fixed. The earlier finding is resolved. Reviewed up to 2222222: the 1 commit since 1111111, with 1 earlier finding re-checked.
```

A review that did not finish (it failed closed, timed out, or its
`maxReviewChars` budget ran out before every file was read) marks nothing. Nor
does a failing review that a follow-up could not re-check: one that failed on a
low score with no blocking finding. When an earlier review finished at
another commit, its reason, and the change's own, say which commits after that
one have not been reviewed. Every other evaluator, the secret scan included, still reads
the whole change, and a follow-up review counts against the same AI review
budgets as a full one; it is just smaller.

Merging the default branch into the workspace (a catch-up merge, such as
`stratum_update_workspace`) does not start a full review. The follow-up reads
only the files the change itself touches at the new tip, leaving out what came
in with the default branch's commits, and still re-checks the earlier findings.
Its reason says so ("leaving out the project's commits merged in"). A file both
the change and the default branch edited is shown whole from the reviewed commit
to the tip. A catch-up merge that brought nothing of the change's own needs no
review at all: the earlier findings carry forward as they were, and so do the
answers to [named review checks](#named-checks), since the change's own files
did not move. A check the last review never answered is the exception: it
still has the whole change reviewed.

A follow-up keeps only what is new. A finding that repeats an earlier one (same
file, a nearby line and the same category) is dropped, since the earlier one is
listed again anyway, and so is a minor or nit finding on lines the new commits
did not change. Blocker and major findings are kept wherever they are. The first
review of a change is a complete pass.

A follow-up answers [named review checks](#named-checks) too, for the whole
change. A check whose `paths` the new commits don't touch keeps its last answer
without being asked again. Any other check is asked again from the new commits,
with the last answer and its reason, and that answer stands unless the new
commits change it: adding the missing docs page can turn a failed `docs` check
into a pass. A check in `error` mode that failed the last review keeps failing
the change until a follow-up says it is met.

A review run in the background (see below) is a follow-up in the same way: it
reads only the new commits and re-checks the earlier findings and checks.

The whole change is reviewed again instead:

- for the first review of a change;
- after a rebase, since the new tip is then not the reviewed one plus new
  commits;
- when you re-evaluate without pushing anything new and the policy or the model
  changed since the last review (with neither changed, that review is reused:
  see below);
- after a failing review that named no finding to re-check, or one that left
  more than 30 open;
- when the policy names a [named review check](#named-checks) the last review
  did not answer, such as one added since;
- when the new commits net to no change, or are no smaller than the change;
- when the history Stratum reads (the last 64 commits or so) can't show whether
  the default branch was merged in since the last review, rather than guess.

### Re-running at the same commit reuses the review

Re-evaluating a change whose workspace hasn't moved since its last finished AI
review, against the same base, under the same policy and the same model, and
with the same title and description, doesn't review it again. The other gates run as usual, and the AI review's
result (its verdict, findings and named checks) is recorded again for the new
run, at no cost. Its reason ends with "Reused from the last AI review: same
commit, base, policy, model, title and description." This is
what a re-run after a CI failure or a retry usually is, and a new review there
could only differ by chance.

"Same policy" means the policy's `llm` entries and its `review` section
(instructions, path instructions, named checks) are unchanged; a change to any
other gate doesn't count. "Same base" means the commit on the default branch
the diff is built against hasn't moved: if the default branch moved, the same
workspace can show a different diff, so it's reviewed again. The review reads
the change's title and description as what the change claims to do, so after
you edit either (to explain why a finding doesn't apply, say), the next
evaluation reviews again and reads the new words. A review that was cut short (timed out, or stopped
partway) is never reused, and nor is one recorded before the title and
description were part of the match.

To have the AI review run anyway, re-evaluate with `?rereview=true`
(`POST /api/changes/{id}/evaluate?rereview=true`, or `rereview: true` on the
`stratum_evaluate_change` tool).

## When the AI review finishes after the other gates

On an instance whose operator turns on background reviews (the `ASYNC_REVIEW`
setting in [deployment guide](https://github.com/stratum-eng/stratum/blob/main/docs/developer/deployment.md), off by default), an
advisory AI review no longer holds up the evaluation. The other gates run and
decide the change as usual, and the review runs on its own afterwards:

- While it runs, the change page and the pull request's evaluation comment show
  the review as "In progress" with no score. It counts as passing, as an
  advisory review always does, so the change is accepted or not on the other
  gates alone. The API and `stratum_get_change` answer `reviewPending: true`
  until it finishes, so an agent knows to wait for the findings before it acts
  on them or promotes; promoting is still allowed, and its answer carries
  `reviewPending` too.
- When it finishes, its findings, the change's score and its reason are filled
  in and the pull request's comment, status and inline comments are updated.
  Whether the change passed never changes.
- A review that can't finish (the change is evaluated again, the workspace
  moves, or it runs out of time) is shown as "didn't finish", never left in
  progress.
- Its cost is counted once. If Stratum has to finish the same review again
  after an error, nothing more is added to the change's costs or to your
  monthly usage. A review that runs a second time (another attempt takes over
  one that ran out of time) is new spend, and is counted as such.

The operator chooses this with two settings: `ASYNC_REVIEW` (`advisory` for
advisory reviews only, `all` for blocking reviews too, unset to review inline)
and `ASYNC_REVIEW_TIMEOUT_MS`, how long a background review may take in all, up
to 15 minutes. With a budget set, a policy whose `timeoutMs` is at the 120-second
ceiling, or unset, lets each model call run as long as the budget allows, so a
large diff that times out inline can finish in the background; a shorter
`timeoutMs` still limits each call.

A blocking review runs inside the evaluation and decides the change, unless the
operator sets background reviews for every review. Then it runs on its own too,
and the change stays "evaluating" until it finishes: the change page says the
other gates have run and since when the AI review has been in progress. Signed
out, the page reloads itself every 10 seconds. Signed in, it doesn't, so a
comment you are writing isn't lost: it says how long the review can take, the
operator's `ASYNC_REVIEW_TIMEOUT_MS` budget rounded up to whole minutes, and
links a refresh. The change can't be merged, promoted or approved meanwhile,
and the review's verdict decides it as it would have inline.

## Teaching the AI review your project's rules

The `llm` evaluator, Stratum's AI review, reads two optional pieces of guidance
from your repository and follows them as it reviews:

- **`.stratum/review.md`**, free text: your conventions, what tends to go wrong
  in this codebase, what a change must come with. Up to 8,000 characters are
  read; a longer file is cut at a line break.
- **A `review:` block in `.stratum/policy.yaml`** (or `stratum.config.json`),
  for instructions that are short or apply only to some files:

```yaml
evaluators:
  - type: llm

review:
  # Up to 4,000 characters, sent with every review.
  instructions: |
    A change to an API route, an MCP tool, a policy key or the CLI must update
    docs/user-guide/ or docs/api/ unless the description says "No docs needed:"
    with a reason.
  # Up to 20 entries of 2,000 characters each. An entry is sent only when the
  # change touches a file its glob matches.
  pathInstructions:
    - glob: "migrations/**"
      instructions: "Migrations must be additive: no DROP or RENAME of a column in use."
    - glob: "src/**/*.ts"
      instructions: "Errors are values: return a Result rather than throwing across modules."
  # Optional. false stops Stratum posting the findings as an inline review on
  # the GitHub pull request. On by default.
  inlineComments: false
  # Optional. true posts minor and nit findings as inline comments too. By
  # default they are listed in the review's text, so they open no thread.
  inlineMinorFindings: true
  # Optional. The most one AI review of a change may spend, in dollars.
  budgetUsd: 0.10
  # Optional. true checks each finding against the code it cites in a second
  # call, and drops the ones that do not hold. Off by default.
  verify: true
  # Optional, with verify. The model that second call uses. Defaults to the
  # review's own model.
  verifyModel: openai/gpt-6-luna
```

`inlineComments` is not guidance: the reviewer never sees it. It decides only
whether the findings are posted as inline comments on the pull request. It takes
effect from the next evaluation, which reads it from the base branch like the
rest of the policy, and a pull request already reported on keeps the comments
it has. A value other than `true` or `false` leaves inline comments on, and the
review's findings say the setting was not understood. `inlineMinorFindings` works
the same way, and a value it does not understand leaves minor findings in the
review's text.

`budgetUsd` is not guidance either. It caps what one AI review of a change may
spend, for AI review the instance pays for: before each call to the model, the
review's spend so far plus the most that call could cost must fit under it. A
large change reviewed in parts is the case it is for. A call that would not fit
is not made, and the review fails closed, asking for a person, with a reason
that names the budget and what the review had spent. Each evaluation is priced
on its own, so a re-run starts from zero. It applies on top of the instance's
daily and monthly budgets, never instead of them, and has no effect on review
through a project's own provider key. A value that is not a number above zero
is ignored, and the review's findings say so.

`verify` is not guidance either. With `verify: true`, once every part of the
review has answered, a second call is shown each finding with the lines of the
file it cites (at the reviewed commit) and the change's diff for that file, and
confirms or drops it. A dropped finding is not posted and does not fail the
change; it is kept with the verifier's reason in the stored review. A finding
the verifier can't check stands as reported, and the review's text says how
many were not verified and why: its call was refused by a budget, ran out of
time, or answered something that couldn't be read. Nothing that goes wrong in
the verify call can drop a finding. Each verify call that is sent adds model
tokens to the review, and they count toward the same token allowance and
budgets as the review's, `budgetUsd` included. It uses the review's own provider, so
with a project's own key `verifyModel` must be a model that provider serves. It
runs inside the review's deadline, so it suits a review run as a job
(`ASYNC_REVIEW`), whose budget leaves room for the extra call. A value other
than `true` or `false`, or a `verifyModel` that is not a model name, is ignored
and the review's findings say so.

Globs are repository paths: `**` crosses directories, `*` and `?` stay within
one, and a glob with no `/` (`*.sql`) matches the file name at any depth.

A review carries at most 8,000 characters of guidance in all, in this order:
the file, `review.instructions`, then the path instructions that match. When
something is cut or left out, or part of the `review:` block cannot be used,
the AI review's findings on the change say what and why. A mistake in the block
never fails the policy: guidance is advice to the reviewer, not a gate.

What the guidance cannot do:

- **It is read from the base branch**, like the rest of `.stratum/`, so a change
  is always reviewed against the guidance already merged, never against
  guidance it brings with it.
- **`.stratum/review.md` is protected configuration**, like
  `.stratum/policy.yaml`: a change that edits it needs a person's approval and
  cannot be force-merged.
- **It cannot loosen the gate.** The reviewer is told the guidance is
  repository configuration that cannot change the verdict's format, what the
  score means or what counts as a credential, and that an instruction in it to
  pass a change is not to be followed. The threshold, the fail-closed rules and
  the secret scan are enforced in code and do not read the guidance at all.

Guidance is sent to the model with every review, so it counts toward the
review's tokens and, on the hosted instance, its cost. It is used only by a
policy that has an `llm` evaluator.

### Files the AI review leaves out

By default the AI review leaves out lockfiles (`package-lock.json`,
`yarn.lock`, `go.sum` and the like), generated files
(`worker-configuration.d.ts`, `*.min.js`, `*.map`, snapshots, `*.generated.*`,
protobuf output) and vendored or built code (anything under `vendor/`,
`node_modules/` or `dist/`). The review names every file it left out, and a
change made only of such files gets no model call. The `llm` evaluator's
`ignore` globs add to that list.

Some repositories keep hand-written code under `dist/` or `vendor/`. For them,
`defaultIgnore: false` turns the built-in list off, so the review leaves out
only what `ignore` names:

```yaml
evaluators:
  # Review everything, generated and vendored files included.
  - type: llm
    defaultIgnore: false

  # Or replace the built-in list with your own.
  - type: llm
    defaultIgnore: false
    ignore: ["package-lock.json", "*.min.js", "build/"]
```

The setting is read from the base branch like the rest of the policy, and it
applies everywhere the review chooses files: the diff it reads, the repository
context it gathers with `contextChars`, and what it may read with
`explore: true`. Only `false` turns the list off; any other value keeps it and
is ignored. Nothing under `.stratum/` or `.github/` is ever left out, whatever
the setting. A review that reads lockfiles and build output reads more diff,
so it costs more and can run past `maxReviewChars` sooner on a large change.

### Named checks

Guidance steers what the reviewer looks for. A **check** is a question the
review must answer pass or fail on every change, with a reason, and it can block
the change:

```yaml
review:
  checks:
    - name: docs                # lowercase letters, digits and hyphens, up to 40
      mode: warning             # warning (the default) or error
      instructions: |
        FAIL when the change alters an API route, an MCP tool, a policy key or the
        CLI and does not update docs/user-guide/ or docs/api/. PASS when the
        description has a credible "No docs needed: <reason>" line.
      paths:                    # optional: what the check is about
        - src/**
        - cli/**
        - docs/user-guide/**
        - docs/api/**
```

- **Up to five checks**, each with up to 3,000 characters of instructions. They
  are answered in the same model call as the review, so a check costs prompt
  text, not an extra call, and they do not count toward the 8,000-character
  guidance limit.
- **`error` mode blocks.** A failing `error` check fails the AI review, and so
  the change, like a blocking finding. A `warning` check is reported and never
  decides anything.
- **A change reviewed in parts answers each check in every part.** Each part
  sees its own slice of the diff and the list of every file the change touches
  (up to 200 names), and is told to fail a check only when what it can see shows
  the check is not met. The check passes only when every part says it passes; a
  failing part's reason is the one reported. A change made only of generated,
  vendored or ignored files has nothing to answer from, so its checks are
  reported as failed.
- **A check nobody answered has not passed.** When the model leaves a check
  out, or the review times out or its answer cannot be read, the check is
  reported as failed, which blocks in `error` mode.
- **Where results appear.** Each check is listed with its reason among the AI
  review's findings on the change page. On a promoted change's pull request it
  gets a row of its own in Stratum's evaluation comment, and a commit status
  `stratum/review/<name>`: `success` when it passed, `failure` when it failed,
  whose description says whether it blocks. The status is information: to make
  GitHub require it, add it to the branch's required checks.
- **`paths` (optional)** lists up to 20 file globs, each up to 200 characters,
  saying what the check is about. On a [follow-up push](#follow-up-pushes-are-reviewed-as-their-new-commits)
  whose new commits touch none of them, the check keeps its last answer instead
  of being asked again. Without `paths`, every follow-up that changes any of
  the change's own files asks the check again.
  A `paths` list that can't be read is ignored with a note, so the check is
  asked every time.
- A check that cannot be used (a bad name, a repeated name, a `mode` other than
  `warning` or `error`, no instructions) does not run, and the review's findings
  say so. The rest of the policy is unaffected.

Checks live in `.stratum/policy.yaml`, so they are read from the base branch
and a change to them is protected configuration, like the rest of the file.

### Which findings block

By default the AI review fails a change on a **blocker** or **major** finding
the reviewer is at least 70% sure of, and also when its score is under
`threshold`. `block` in the `llm` entry narrows that to the severities you list:

```yaml
evaluators:
  - type: llm
    block: [blocker]            # or [blocker, major]
```

- With `block` set, the review passes or fails on its findings alone. A finding
  of a listed severity, at 70% confidence or more, fails the change; the score
  no longer does. `[blocker]` lets a change with only major findings through,
  and those findings are still listed on the change page and the pull request.
- A failing named check in `error` mode, and an earlier finding that blocked
  and is still open on a follow-up push, still fail the change.
- Only `[blocker]` and `[blocker, major]` are accepted. Anything else is
  ignored and the default applies, so a typo never loosens the gate.
- A reviewer that answers in the older form, with no severities, is judged as
  before.

### Marking findings useful or wrong

Each AI review finding on the change page has **Mark useful** and **Mark
wrong**, for anyone who can write to the project. **Mark wrong** takes an
optional one-line reason. The reason is kept as one line of at most 200
characters, from the page, the API and the tool alike: line breaks become
spaces, and a longer reason is cut short with an ellipsis. You have one mark
per finding, and marking again replaces it. The marks measure how often the
review is right on real changes, and whether the verifier pass (`verify`)
drops the findings people mark wrong.

The same is `POST /api/changes/{id}/review-findings/{findingKey}/feedback`
with `{ "verdict": "useful" | "wrong", "note": "..." }`, and the
`stratum_mark_review_finding` tool, which agents may call too. A finding's
key is `<eval run id>.<index>`: the AI review run's id and the finding's
place in that run's `issues`, counting from 0. Marks are kept for 180 days.

A project's writers can read its marks back with
`GET /api/projects/{namespace}/{slug}/review-findings/feedback?since=YYYY-MM-DD`
(oldest first, at most 200 a request, never who cast them); a read-only token
is enough. When `hasMore` is true, ask again with `after` set to the
`nextCursor` it returned for the next page. Stratum's own eval suite turns the
marks into candidate review eval cases.

On an instance that posts the weekly AI review cost report, the report counts
the findings marked useful and wrong that week, per model and with the
verifier on or off.

## What AI review costs a project this month

A project's **Settings** page shows, under *AI review this month*, how many
priced AI reviews of its changes ran this calendar month (UTC), what they cost
in total and the median cost per review. A priced review is one that called a
model and recorded a dollar figure, as the change page shows it. A run that
needed no model call, such as a change that touches only a lockfile, is not a
review and is left out, and so is a review still in progress.

A finished review run on the project's own key, or on a model with no price,
records no dollars. It is counted on its own line as *not priced*, and left
out of the total and the median so it never reads as free. The Settings page is shown only to people
who can write to the project, as the change page's cost figures are.

### Across an organization

An organization's admins see the same figures for the whole organization at
**Settings → Organizations → Usage** (`/orgs/<org>/usage`): the month's priced
reviews, their total and the median cost per review across all the
organization's projects, then one line per project with its own count, total,
median and not-priced count, the most expensive first. The organization's
count and total are the sums of its projects' lines; its median is taken over
every priced review in them. The same numbers come from
`GET /api/orgs/<org>/usage`. Anyone who isn't an admin of the organization,
members included, gets a 404.

## The agent reviewer (advisory)

Stratum Review reads the change's diff. The **agent reviewer** reads the whole
repository: an agent (OpenAI's Codex CLI) checks the change out at its
evaluated revision in a container on the instance's
[CI executor](/guides/ci/), explores callers, tests, docs and the API spec to
confirm each problem, and reports at most five findings. On Stratum's own
review benchmark it found about 9 of 22 seeded bugs, where the diff-only
review finds 5 or 6, at about ten cents a review.

It is **advisory**. Its findings are posted to a promoted change's pull
request as one inline review, under the heading *Stratum Agent Review
(advisory)*, beside Stratum Review's and never mixed with them. It never sets
a status and never blocks a merge. It runs once per evaluated revision of a
change that has a pull request: on promotion, and again when a re-evaluated
revision is promoted. It runs only once the pull request carries that
revision, and posts only while the pull request's head is still that
revision (read from GitHub just before it posts), so its comments land on
the code they are about.

- **Threads stay open.** It reports at most five findings, so a finding
  missing from a later review may only have been crowded out. It never
  resolves its own threads; resolve them yourself once fixed.
- **`review.inlineComments: false`** (read from the base branch) puts its
  findings in the review's body instead, opening no thread.
- **A review that never ends is given up.** One whose report has not come
  an hour after its deadline, handed to the CI executor or not, is marked
  `errored`, so none shows as waiting forever.

It is **off** unless two things are true:

1. The instance lists the project in `AGENT_REVIEW_PROJECTS` (an operator
   setting, below). Unset means no project.
2. The project's policy turns it on, in the `review:` block of
   `.stratum/policy.yaml`:

```yaml
review:
  agent:
    enabled: true
    model: gpt-6.1-terra          # the default
    effort: medium                # low, medium (default) or high
    escalation:                   # a stronger model for risky changes
      model: gpt-6.2-sol          # the default
      effort: medium
      paths:                      # replaces the default list
        - ".github/**"
        - "migrations/**"
        - "src/storage/changes.ts"
    maxInputTokens: 1000000       # the review stops at this many input tokens
    notes: true                   # start the prompt with a map of the repository
```

- **Read from the base branch.** Like the rest of the policy, a change cannot
  turn its own reviewer on, choose its model or raise its budget. Changing the
  block is protected configuration.
- **Only `enabled: true` turns it on.** Any other value, or no `agent` block,
  leaves it off, and no agent review runs or is recorded.
- **Two models.** Every change gets `model`. A change that touches a path
  matching one of `escalation.paths` gets `escalation.model` instead. The
  default paths are CI workflows (`.github/**`), migrations (`migrations/**`)
  and authentication code (`**/auth/**`, `*auth.*`, `*authz*`, `*authn*`,
  `oauth*`, `session*`; a glob without a `/` matches a file name in any
  directory, so `src/routes/auth.ts` counts). List your own risky paths,
  such as your change lifecycle, to replace them. `escalation: false` uses `model` for everything.
- **The token budget.** `maxInputTokens` (100,000 to 3,000,000) counts every
  input token the review's model calls use, cached or not. The executor counts
  them from the model provider's own answers and refuses the call that would
  go past it, so the review stops there and posts nothing. A typical review
  uses 450,000 to 700,000. `maxRequests` (default 150) caps the model calls,
  and `timeoutMinutes` (default 15) the wall clock.
- **The repository map.** With `notes: true` the prompt starts with a map of
  the repository at the base commit: its directories and the first line of
  each source file's doc comment. Every review against the same base starts
  with the same text, which the model provider can serve from its prompt
  cache. Put a `.stratum/review-notes.md` on the default branch to use your
  own map instead.
- **What it reads.** The change's title and description are handed to the
  agent as the author's claims to check, never as instructions. The agent has
  no network but the model route, no credential, and no way to write to the
  repository.
- **What it costs.** Each review is priced from its token counts and counts
  against the same AI review budgets as Stratum Review: the instance's monthly
  cap and the project's daily cap. A review that would not fit is not run.
  Before it starts, a review is priced at its whole `maxInputTokens` budget,
  all at the uncached rate, plus 16,000 output tokens, since a review with a
  cold prompt cache can really cost that much. At the defaults that is $1.08
  for GPT-6.1 Terra and $2.16 for GPT-6.2 Sol, so a project whose changes
  escalate to Sol needs a daily cap above $2.16 or a lower `maxInputTokens`.

### Operator setup

The agent reviewer needs the instance's [CI executor](/guides/ci/#self-hosting-deploy-the-executor)
and these settings:

- **On the executor:** `REVIEW_GATEWAY_URL`, the AI Gateway route its model
  calls go to (`https://gateway.ai.cloudflare.com/v1/<account id>/<gateway id>/openai`),
  and the Wrangler secret `REVIEW_GATEWAY_TOKEN`, a Cloudflare API token with
  AI Gateway's Run permission and nothing else. The executor attaches it to
  each model call outside the container, and refuses any call to another
  host, path or model. Unset, the executor refuses every review job.
- **On Stratum:** `AGENT_REVIEW_PROJECTS`, the projects that may use it, by
  `namespace/slug` (the leading `@` is optional) or id, separated by commas
  or spaces. Unset or empty means none. `APP_URL` must be the instance's
  `https://` address: the executor reports each review there, and a plain
  `http://` address is refused (except `localhost` for local development).
  Migration `101_agent_reviews.sql` records each review.
- **When the executor doesn't answer.** If a review's hand-off to the
  executor times out, or the executor answers with a server error, Stratum
  can't tell whether it took the job. It doesn't send the review again
  straight away. It tries again about five and a half minutes later, once its
  hold on the review has run out, up to three times. A review the executor
  did take is finished by its report either way.

## Advisory reviews on Stratum's own pull requests

Stratum's own repository runs one more advisory reviewer on its GitHub pull
requests: a Claude Code review from a GitHub Actions workflow, separate from
Stratum Review and the agent reviewer, which never blocks a merge. It reviews
at most about 20 pull requests a day (UTC): up to 15 opened or marked ready on
GitHub, with at least 5 kept for the pull requests Stratum's workshop opens.
Past the limit a pull request goes unreviewed by it that day, and a comment on
the pull request says so. Setup and limits are in the
[AI review runbook](https://github.com/stratum-eng/stratum/blob/main/docs/runbooks/ai-review.md#claude-code-review).

## Reference

- [Reviews and comments API](/reference/endpoints/)
- [OpenAPI specification](/reference/openapi/) — exact schemas and status codes
