import type { FC } from "hono/jsx";
import type { UsageBannerNotice } from "../../billing/usage-banner";
import { promotionWaitReasonText } from "../../email/templates";
import {
  type ReviewOutcome,
  reviewOutcome,
  type StoredReviewOutcome,
} from "../../evaluation/advisory";
import { POLICY_DOCS_URL } from "../../evaluation/policy-notice";
import { POLICY_SOURCE_LABELS, type PolicySource } from "../../evaluation/policy-source";
import type { ExternalPullRequestView } from "../../github/mirror-pulls";
import type { AppAuthorReason } from "../../services/github-pr-author";
import { type ActorNames, NO_ACTOR_NAMES } from "../../storage/actor-names";
import type { ChangeOverlap } from "../../storage/change-overlap";
import type { ChangeComment, ChangeReview } from "../../storage/change-reviews";
import type { CheckRunView, CheckStatus } from "../../storage/checks";
import type { CostSummaryEntry } from "../../storage/costs";
import type { MergeFreezeView } from "../../storage/merge-freezes";
import { type FindingVerdict, findingKey, isFindingLine } from "../../storage/review-feedback";
import type { PromotionWaitReason } from "../../types";
import { evalRunForViewer } from "../../utils/reader-views";
import { changeStatusLabel, type StatusFacts, toneBadgeClass } from "../change-status";
import { ActorName } from "../components/actor-name";
import { CommentBlock, type DiffFile, DiffView, LineCommentThreads } from "../components/diff-view";
import { INLINE_ACTIONS_SCRIPT } from "../components/inline-actions";
import { ProjectHeader } from "../components/project-header";
import { Timestamp } from "../components/timestamp";
import { checkStatusLabel, describeReviewCost, evaluatorLabel, formatReviewUsd } from "../format";
import { Layout } from "../layout";
import { renderMarkdown } from "../markdown";
import { pullRequestOpenerText } from "../status-labels";

/** The change page's "waiting on a person to promote" state (SI-54). */
export type ChangeDetailPromotionWaiting = NonNullable<
  ChangeDetailProps["change"]["promotionWaiting"]
>;

interface ChangeDetailProps {
  change: {
    id: string;
    project: string;
    workspace: string;
    /** What the change is, in its opener's words. */
    title?: string;
    description?: string;
    status: string;
    evalScore?: number;
    evalPassed?: boolean;
    evalReason?: string;
    /** The last evaluation found no policy file on the base branch (SI-228). */
    policyAbsent?: boolean;
    /** Which policy the last evaluation ran (SI-388). */
    policySource?: PolicySource;
    createdAt: string;
    mergedAt?: string;
    githubPrUrl?: string;
    githubPrNumber?: number;
    /** `"open"` while the pull request can still be acted on. */
    githubPrState?: string;
    /** Whether the pull request is a draft; absent when not known. */
    githubPrDraft?: boolean;
    /** Who the pull request was opened as on GitHub, and why the app (SI-50). */
    githubPrOpenedAs?: "user" | "app";
    githubPrAuthor?: string;
    githubPrOpenedAsAppBecause?: AppAuthorReason;
    /** The workspace commit the verdict is for. */
    evaluatedSha?: string;
    /** Username of the person the change belongs to. */
    openedBy?: string;
    agentId?: string;
    agentModel?: string;
    /**
     * An agent was refused promoting this evaluated revision because only a
     * person may (SI-54). Passed only while the change is accepted at it.
     */
    promotionWaiting?: {
      since: string;
      reason: PromotionWaitReason;
      /** Who was emailed, by username, once a mail has gone out. */
      notifiedUsername?: string;
      notifiedAt?: string;
      remindedAt?: string;
    };
  };
  /**
   * What the diff was taken from, when the diff could be loaded: the commits
   * the workspace adds and how far it is behind the project.
   */
  diffContext?: {
    commits: Array<{ oid: string; subject: string; authorName: string; authoredAt: string }>;
    behindBy: number;
    /** The commit the workspace forked from; the diff starts here. */
    forkPoint: string;
    branch: string;
    /**
     * Why this diff, read from the cache, may be out of date: it was computed at
     * an older project tip, with a refresh started (`refreshing`) or not
     * (`behind`), or the project's tip could not be read (`unverified`). The
     * counts, and even the fork point, can be out of date.
     */
    stale?: "refreshing" | "behind" | "unverified";
  } | null;
  evalRuns: EvalRunView[];
  provenance: {
    commitSha: string;
    workspace: string;
    agentId?: string;
    evalScore?: number;
    mergedAt: string;
  } | null;
  /**
   * The newest run of each check on the evaluated revision (#414) — the same
   * set the merge gate reads. Empty for a project that declares no checks.
   */
  checks?: CheckRunView[];
  comments?: ChangeComment[];
  reviews?: ChangeReview[];
  /**
   * Names for every user and agent the page mentions (the change's agent,
   * reviewers, comment authors), resolved in one batch by the route. Anyone
   * missing here reads "unknown user" or "unknown agent", never an id.
   */
  actors?: ActorNames;
  costs?: CostSummaryEntry[];
  /** Parsed diff between workspace and project; null when unavailable. */
  diff?: DiffFile[] | null;
  /**
   * Other open changes in the project whose last evaluated diff touches some
   * of the same files (SI-59). Empty when none do, or for a change that is not
   * open.
   */
  overlaps?: ChangeOverlap[];
  /**
   * The pull request this change came from, when it came from the project's
   * GitHub mirror (#420). Its title and author are a stranger's text: rendered
   * as text, like everything else here, and never as markup or a link target.
   */
  externalPullRequest?: ExternalPullRequestView | null;
  /** Whether importing needs the contributor agreement confirmed. */
  requireContributorAgreement?: boolean;
  /** Outcome of the last import attempt, already resolved to a fixed message. */
  importNotice?: string;
  /**
   * Whether the project is linked to GitHub, so an accepted change is "Ready
   * to promote" rather than "Ready to merge" (the Changes list says the same).
   */
  layerMode?: boolean;
  /**
   * Whether the project is linked to GitHub and mirrors to it (forge mode,
   * SI-317): changes merge here, Promote is not offered, and the page says so.
   */
  mergesInStratum?: boolean;
  /** Whether the current user may submit review verdicts. */
  canReview?: boolean;
  /**
   * The project's merge freeze (SI-293), passed to writers while it is on.
   * The page then says who froze merges and when, in place of Merge.
   */
  mergeFreeze?: MergeFreezeView;
  /**
   * Whether the viewer opened this change, themselves or through their agent.
   * Their approval never counts toward required approvals (SI-86).
   */
  viewerIsAuthor?: boolean;
  /**
   * Per-request CSP nonce. With it, the page's actions run in place instead of
   * leaving the page (SI-87); without it they are plain form posts.
   */
  nonce?: string;
  /** Namespaced project ref for the header; legacy changes may lack one. */
  projectRef?: { name: string; namespace: string; slug: string; visibility?: string } | null;
  user?: { id: string; email: string; username: string } | null;
  /** The 80% warning, when this account has one. See `Layout`. */
  usageNotice?: UsageBannerNotice | null;
  /**
   * While the change is evaluating with its blocking AI review running as a
   * job (SI-33): when that review began, or was queued.
   */
  reviewInProgressSince?: string;
  /**
   * With `reviewInProgressSince`: the longest that review may take, in whole
   * minutes, from the budget its job's deadline is built from
   * (`ASYNC_REVIEW_TIMEOUT_MS`, SI-273). Told to signed-in viewers, whose page
   * does not refresh itself.
   */
  reviewBudgetMinutes?: number;
  /**
   * The viewer's own Useful or Wrong marks on AI review findings (SI-263), by
   * finding key. Passed only to a viewer who may mark findings (a writer);
   * absent, the findings show no buttons.
   */
  findingMarks?: Record<string, FindingVerdict>;
}

interface EvalRunView {
  id: string;
  evaluatorType: string;
  score: number;
  passed: boolean;
  reason: string;
  issues?: string[];
  ranAt: string;
  /** Runs recorded by one evaluation share a round. Absent on old rows. */
  roundId?: string;
  /** What the run spent on a model (SI-38). Absent when unknown. */
  llmTokens?: number;
  llmTokensEstimated?: boolean;
  usdMicros?: number;
  /** What an AI review came to (SI-114), when stored. */
  outcome?: StoredReviewOutcome;
}

/**
 * Split runs into the latest evaluation and the ones before it. A change that
 * was evaluated twice has two sets of rows, and listing them together reads as
 * one evaluation that both failed and passed.
 *
 * The merge gate does not take the latest evaluation whole: for each evaluator
 * it takes that evaluator's newest result (src/merge/protection.ts). When the
 * latest evaluation did not run an evaluator an earlier one did, the earlier
 * result still decides the merge. Those are `stillCounted`, and a page that
 * folded them away as replaced would hide the thing blocking the change.
 */
export function splitEvalRounds(runs: EvalRunView[]): {
  latest: EvalRunView[];
  stillCounted: EvalRunView[];
  earlier: EvalRunView[][];
} {
  const rounds = new Map<string, EvalRunView[]>();
  for (const run of runs) {
    const key = run.roundId ?? run.ranAt;
    rounds.set(key, [...(rounds.get(key) ?? []), run]);
  }
  // By the key the merge gate compares, so the page and the gate agree on
  // which evaluation is the latest. Two rounds can share a `ranAt`; a
  // `roundId` starts with it and still tells them apart.
  const newestFirst = [...rounds.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([, round]) => round);
  const latest = newestFirst[0] ?? [];
  const earlier = newestFirst.slice(1);

  const decided = new Set(latest.map((run) => run.evaluatorType));
  const stillCounted: EvalRunView[] = [];
  for (const round of earlier) {
    const carried = round.filter((run) => !decided.has(run.evaluatorType));
    stillCounted.push(...carried);
    // Only after the whole round: every run of a type within one round counts.
    for (const run of carried) decided.add(run.evaluatorType);
  }
  return { latest, stillCounted, earlier };
}

/**
 * What to head the page with: the change's own title, else the subject of its
 * first commit (the nearest thing to a title its author wrote), else the
 * workspace it came from. `commits` is newest first.
 */
function headlineFor(
  title: string | undefined,
  commits: Array<{ subject: string }> | undefined,
  workspace: string,
): string {
  const firstCommit = commits?.[commits.length - 1]?.subject.trim();
  return title ?? (firstCommit || `Change from workspace ${workspace}`);
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** What a run spent on its model, under its reason; nothing when unknown (SI-38). */
const ReviewCostLine: FC<{ run: EvalRunView }> = ({ run }) => {
  const cost = describeReviewCost(run);
  return cost === null ? null : <p class="eval-cost">{cost}</p>;
};

/**
 * The AI reviews this change has paid for, every round included: each was a
 * real charge, whichever verdict now stands. Null when none carries a price.
 */
function reviewSpendSummary(runs: EvalRunView[]): string | null {
  const priced = runs.filter((run) => run.usdMicros !== undefined);
  if (priced.length === 0) return null;
  const total = priced.reduce((sum, run) => sum + (run.usdMicros ?? 0), 0);
  const amount = `${formatReviewUsd(total)} for AI review`;
  return priced.length === 1 ? amount : `${amount} across ${priced.length} reviews`;
}

/** What a finding's buttons need: the change, and the viewer's marks by finding key. */
interface FindingFeedbackView {
  changeId: string;
  marks: Record<string, FindingVerdict>;
}

/**
 * Mark useful / Mark wrong beside one AI review finding (SI-263), for a writer.
 * Plain form posts that come back to the finding; Wrong takes an optional
 * one-line reason behind a disclosure, so a list of findings stays readable.
 */
const FindingFeedback: FC<{ feedback: FindingFeedbackView; findingKey: string }> = ({
  feedback,
  findingKey: key,
}) => {
  const action = `/api/changes/${feedback.changeId}/review-findings/${key}/feedback`;
  const mark = feedback.marks[key];
  const noteId = `finding-note-${key}`;
  return (
    <div class="finding-feedback">
      <form method="post" action={action}>
        <input type="hidden" name="verdict" value="useful" />
        <button type="submit" class="btn btn-small" disabled={mark === "useful"}>
          Mark useful
        </button>
      </form>
      <details class="finding-wrong">
        <summary class="btn btn-small">Mark wrong</summary>
        <form method="post" action={action} class="finding-wrong-form">
          <input type="hidden" name="verdict" value="wrong" />
          <label for={noteId}>Why it's wrong (optional)</label>
          <input id={noteId} name="note" type="text" maxlength={200} />
          <button type="submit" class="btn btn-small">
            Mark wrong
          </button>
        </form>
      </details>
      {mark !== undefined && (
        <span class="finding-feedback-state">
          {mark === "useful" ? "You marked this useful" : "You marked this wrong"}
        </span>
      )}
    </div>
  );
};

const EvalRunTable: FC<{ runs: EvalRunView[]; feedback?: FindingFeedbackView }> = ({
  runs,
  feedback,
}) => (
  <div class="table-scroll">
    <table class="table table-stack evidence-table">
      <thead>
        <tr>
          <th scope="col">Evaluator</th>
          <th scope="col">Status</th>
          <th scope="col">Score</th>
          <th scope="col">Reason</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => {
          const outcome = reviewOutcome(run);
          const badge = outcome !== null ? reviewBadge(outcome) : null;
          return (
            <tr key={run.id}>
              <td class="cell-primary">{evaluatorLabel(run.evaluatorType)}</td>
              <td>
                {badge !== null ? (
                  <span class={`badge ${badge.className}`}>{badge.label}</span>
                ) : run.passed ? (
                  <span class="badge badge-approved">passed</span>
                ) : (
                  <span class="badge badge-rejected">failed</span>
                )}
              </td>
              <td class="cell-num" data-label="Score">
                {outcome?.kind === "incomplete" ? (
                  <span title="No score: the review did not finish">—</span>
                ) : outcome?.kind === "pending" ? (
                  <span title="No score yet: the review is still running">—</span>
                ) : (
                  `${Math.round(run.score * 100)}%`
                )}
              </td>
              <td class="cell-block">
                {outcome !== null ? outcome.detail : run.reason}
                <UnreviewedFiles outcome={outcome} />
                {issuesToShow(run, outcome).length > 0 && (
                  <ul
                    class={
                      findingsBlock(run, outcome) ? "issue-list" : "issue-list issue-list-note"
                    }
                  >
                    {issuesToShow(run, outcome).map(({ text, index }) => {
                      const key = findingKey(run.id, index);
                      const markable = feedback !== undefined && isFindingLine(text);
                      return (
                        <li key={key} {...(markable ? { id: `finding-${key}` } : {})}>
                          {text}
                          {markable && <FindingFeedback feedback={feedback} findingKey={key} />}
                        </li>
                      );
                    })}
                  </ul>
                )}
                <ReviewCostLine run={run} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  </div>
);

/** Files listed under a review that didn't finish before the rest fold away. */
const UNREVIEWED_SHOWN = 8;

/**
 * The files a review that didn't finish left unreviewed (SI-114), from the
 * stored outcome: the first few, the rest behind a disclosure. Nothing when
 * none are recorded.
 */
const UnreviewedFiles: FC<{ outcome: ReviewOutcome | null }> = ({ outcome }) => {
  const files = outcome?.kind === "incomplete" ? (outcome.unreviewed ?? []) : [];
  if (files.length === 0) return null;
  const shown = files.slice(0, UNREVIEWED_SHOWN);
  const rest = files.slice(UNREVIEWED_SHOWN);
  return (
    <div class="unreviewed-files">
      <p>Not reviewed ({plural(files.length, "file")}):</p>
      <ul class="unreviewed-list">
        {shown.map((file) => (
          <li key={file} class="mono">
            {file}
          </li>
        ))}
      </ul>
      {rest.length > 0 && (
        <details>
          <summary>{rest.length} more</summary>
          <ul class="unreviewed-list">
            {rest.map((file) => (
              <li key={file} class="mono">
                {file}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
};

/**
 * Whether a run's listed issues are what failed or would block it, and so are
 * shown in the error tone. On a run that passed they are notes (a diff cut for
 * review, a minor finding) and are shown muted (SI-15).
 */
function findingsBlock(run: EvalRunView, outcome: ReviewOutcome | null): boolean {
  if (outcome !== null) return outcome.kind === "failed" || outcome.kind === "would_block";
  return !run.passed;
}

/**
 * A run's issue lines, less the evaluator's own "Not reviewed (no verdict …)"
 * groups when the stored outcome already lists those files above them.
 */
function issuesToShow(
  run: EvalRunView,
  outcome: ReviewOutcome | null,
): Array<{ text: string; index: number }> {
  // Each keeps its place in the stored list: a finding's key is that place.
  const issues = (run.issues ?? []).map((text, index) => ({ text, index }));
  if (outcome?.kind !== "incomplete" || !outcome.unreviewed?.length) return issues;
  return issues.filter(({ text }) => !text.startsWith("Not reviewed (no verdict"));
}

/**
 * The badge for an AI review's outcome (SI-103). An advisory review never
 * reads as a plain "passed": it says what it would have decided, and one that
 * produced no verdict says so in grey, or in red when a blocking review's
 * missing verdict is what fails the change. One still running as a reviewer
 * job (SI-33) is in progress, in the info tone DESIGN.md gives evaluating.
 */
export function reviewBadge(outcome: ReviewOutcome): { className: string; label: string } {
  switch (outcome.kind) {
    case "passed":
      return { className: "badge-approved", label: "passed" };
    case "failed":
      return { className: "badge-rejected", label: "failed" };
    case "would_pass":
      return { className: "badge-approved", label: "advisory · would pass" };
    case "would_block":
      return { className: "badge-warning", label: "advisory · would block" };
    case "pending":
      return { className: "badge-info", label: "In progress" };
    case "incomplete":
      return outcome.advisory
        ? { className: "badge-incomplete", label: "didn't finish" }
        : { className: "badge-rejected", label: "didn't finish" };
  }
}

/** The badge class for a check's status, so each state reads at a glance. */
function checkBadgeClass(status: CheckStatus): string {
  switch (status) {
    case "queued":
      return "badge badge-queued";
    case "running":
      return "badge badge-running";
    case "passed":
      return "badge badge-approved";
    case "failed":
      return "badge badge-rejected";
    default:
      return "badge badge-error";
  }
}

/** "1 minute", "10 minutes". */
function minutesPhrase(minutes: number): string {
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** What the page says once evaluations have been started from it. */
const EVALUATING_DONE = "The gates are running. Refresh the page to see the verdict.";

const REVIEWABLE_STATUSES = ["open", "evaluating", "needs_changes", "accepted", "approved"];

/** Mirrors MERGEABLE_STATUSES in routes/changes.ts — the API rejects other statuses. */
const MERGEABLE_STATUSES = ["approved", "accepted", "promoted"];

/** No further actions apply: merged changes can't be rejected (API enforces it), and
 * rejecting an already rejected/reverted change is meaningless. */
const TERMINAL_STATUSES = ["merged", "rejected", "reverted"];

function describeCost(entry: CostSummaryEntry): string {
  const prefix = entry.estimated ? "~" : "";
  switch (entry.kind) {
    case "llm_tokens":
      return `${prefix}${Math.round(entry.total).toLocaleString()} LLM tokens`;
    case "sandbox_ms":
      return `${prefix}${(entry.total / 1000).toFixed(1)}s sandbox time`;
    case "git_ops":
      return `${prefix}${Math.round(entry.total)} git operations`;
    default:
      return `${prefix}${entry.total} ${entry.kind}`;
  }
}

/**
 * The pull request an external change stands for, and the one control that
 * turns it into an ordinary change (#420).
 *
 * The import control is a plain form: it works with JavaScript off, and the
 * contributor-agreement checkbox is `required`, so a browser will not submit
 * without it — the server refuses without it regardless. The hidden `headSha`
 * pins the import to the commits this page showed.
 */
const ExternalPullRequestCard: FC<{
  changeId: string;
  status: string;
  pullRequest: ExternalPullRequestView;
  requireContributorAgreement: boolean;
  canImport: boolean;
  notice?: string;
}> = ({ changeId, status, pullRequest, requireContributorAgreement, canImport, notice }) => {
  const waiting = status === "external";
  const reimport = pullRequest.importedHeadSha !== null;
  return (
    <div class="card" id="pull-request">
      <h2>Pull request from the GitHub mirror</h2>
      <p class="text-muted">
        Opened on GitHub by someone outside this project. Its commits are untrusted until a
        maintainer imports them: nothing is evaluated, no CI runs and nothing can merge before that.
      </p>
      {notice !== undefined && <p class="settings-help">{notice}</p>}
      <dl class="detail-list">
        <dt>Pull request</dt>
        <dd>
          <a href={pullRequest.url} target="_blank" rel="noopener noreferrer">
            {pullRequest.repo}#{pullRequest.number}
          </a>{" "}
          <span class="badge">{pullRequest.state}</span>
        </dd>
        <dt>Title</dt>
        <dd>{pullRequest.title}</dd>
        <dt>Author</dt>
        <dd>{pullRequest.author} (GitHub)</dd>
        <dt>Head commit</dt>
        <dd>
          <code>{pullRequest.headSha.slice(0, 12)}</code>
          {pullRequest.commits !== null && ` · ${pullRequest.commits} commits`}
          {pullRequest.changedFiles !== null && ` · ${pullRequest.changedFiles} files changed`}
        </dd>
        {pullRequest.importedAt !== null && pullRequest.importedHeadSha !== null && (
          <>
            <dt>Imported</dt>
            <dd>
              <code>{pullRequest.importedHeadSha.slice(0, 12)}</code> at{" "}
              <Timestamp iso={pullRequest.importedAt} />
            </dd>
          </>
        )}
        {pullRequest.agreementConfirmedAt !== null && (
          <>
            <dt>Contributor agreement</dt>
            <dd>
              Confirmed by a maintainer at <Timestamp iso={pullRequest.agreementConfirmedAt} />
            </dd>
          </>
        )}
        {pullRequest.closure.state === "failed" && (
          <>
            <dt>Closing on GitHub</dt>
            <dd class="settings-help-error">
              The pull request could not be commented on or closed:{" "}
              {pullRequest.closure.error ?? "unknown error"}
            </dd>
          </>
        )}
      </dl>
      {waiting && reimport && (
        <p class="text-muted">
          The pull request has commits newer than the ones that were imported. The earlier verdict,
          checks and approvals no longer apply; import again to evaluate the new commits.
        </p>
      )}
      {waiting && pullRequest.refusal !== null && (
        <p class="settings-help-error">
          This pull request cannot be imported as it stands: {pullRequest.refusal.reason}. (
          <code>{pullRequest.refusal.code}</code>)
        </p>
      )}
      {waiting && pullRequest.refusal === null && pullRequest.state === "open" && canImport && (
        <form method="post" action={`/api/changes/${changeId}/import`} class="comment-form">
          <input type="hidden" name="headSha" value={pullRequest.headSha} />
          {requireContributorAgreement && (
            <label>
              <input type="checkbox" name="agreementConfirmed" required /> I confirm that{" "}
              {pullRequest.author} has agreed to this project's contributor agreement. This is
              recorded in the audit log under my name.
            </label>
          )}
          <button type="submit" class="btn btn-primary">
            {reimport ? "Import new commits" : "Import pull request"}
          </button>
        </form>
      )}
    </div>
  );
};

export const ChangeDetailPage: FC<ChangeDetailProps> = ({
  change,
  evalRuns: allEvalRuns,
  provenance,
  checks = [],
  comments = [],
  reviews = [],
  actors = NO_ACTOR_NAMES,
  costs = [],
  diff = null,
  overlaps = [],
  externalPullRequest = null,
  requireContributorAgreement = false,
  importNotice,
  layerMode = false,
  mergesInStratum = false,
  diffContext = null,
  canReview = false,
  mergeFreeze,
  viewerIsAuthor = false,
  projectRef = null,
  user,
  usageNotice,
  nonce,
  reviewInProgressSince,
  reviewBudgetMinutes,
  findingMarks,
}) => {
  // Line-anchored comments (and their replies) render as threads beneath the
  // diff; anchorless comments stay in the change-level discussion below.
  const lineComments = comments.filter((comment) => comment.file !== undefined);
  const discussionComments = comments.filter((comment) => comment.file === undefined);

  const headline = headlineFor(change.title, diffContext?.commits, change.workspace);
  const statusBadge = changeStatusLabel(
    {
      status: change.status as StatusFacts["status"],
      githubPrState: change.githubPrState,
      githubPrDraft: change.githubPrDraft,
    },
    layerMode,
  );
  // A run's tokens, dollars and model are for writers: a reader of a public
  // project sees the verdicts without what they cost.
  const evalRuns = canReview
    ? allEvalRuns
    : allEvalRuns.map((run) => evalRunForViewer(run, false) as EvalRunView);
  const rounds = splitEvalRounds(evalRuns);
  // Only a writer marks findings (SI-263); the route passes marks to no one else.
  const findingFeedback: FindingFeedbackView | undefined =
    canReview && findingMarks !== undefined
      ? { changeId: change.id, marks: findingMarks }
      : undefined;
  const reviewSpend = reviewSpendSummary(evalRuns);
  const latestRanAt = rounds.latest[0]?.ranAt;
  const additions = (diff ?? []).reduce((sum, file) => sum + file.additions, 0);
  const deletions = (diff ?? []).reduce((sum, file) => sum + file.deletions, 0);

  const hasGithubPr = change.githubPrUrl !== undefined;
  // A change that started as a pull request on GitHub (issue 420) was imported
  // from it, not promoted to it.
  const fromGithub = change.status === "external" || externalPullRequest !== null;
  const githubPrNumber = change.githubPrNumber ?? externalPullRequest?.number;
  // Who the promoted pull request went out as (SI-50); nothing when unrecorded.
  const prOpener = pullRequestOpenerText(change);
  // Offered while the pull request is a draft, and also when that is not known
  // (promoted before the flag was recorded): the action finds nothing to do on
  // one that is already ready.
  const canMarkReady =
    hasGithubPr &&
    canReview &&
    change.status === "promoted" &&
    change.githubPrState !== "closed" &&
    change.githubPrDraft !== false;
  // Promotion pushes only the evaluated revision: a workspace whose tip has
  // moved on is refused with STALE_WORKSPACE. So the page says which case this
  // is before offering the push. `commits` is newest first; with no diff, or
  // unrelated histories (no commits listed), the tip is not known, and that is
  // said rather than read as "up to date".
  const newestCommit = diffContext?.commits[0]?.oid;
  const workspaceFreshness: "current" | "ahead" | "unknown" =
    change.evaluatedSha === undefined || newestCommit === undefined
      ? "unknown"
      : newestCommit === change.evaluatedSha
        ? "current"
        : "ahead";
  const workspaceAheadOfEvaluation = workspaceFreshness === "ahead";
  // Follow-up commits (Stratum issue #2): an accepted revision is pushed to
  // the pull request the change already has.
  // Mirrors the promote route: an approved change whose gates passed promotes
  // like an accepted one (SI-86), so approving never takes Promote away.
  const promotable =
    change.status === "accepted" ||
    change.status === "promoted" ||
    (change.status === "approved" && change.evalPassed === true);
  // Every action here is for project writers: the routes refuse anyone else, so
  // a reader of a public project is not offered buttons that can only fail.
  // Only a project in layer mode promotes: in forge mode every promote is
  // refused with PUSH_MIRROR_ENABLED, and an unlinked project has nowhere to
  // promote to, so the button could only fail (SI-317).
  const canPromote = !hasGithubPr && canReview && promotable && layerMode;
  const canPush =
    hasGithubPr &&
    canReview &&
    (change.status === "accepted" ||
      (change.status === "approved" && change.evalPassed === true)) &&
    change.evaluatedSha !== undefined &&
    !workspaceAheadOfEvaluation;
  const canMerge = !hasGithubPr && canReview && MERGEABLE_STATUSES.includes(change.status);
  // The API refuses every merge while the project is frozen (SI-293), so the
  // page says why in place of a button that can only fail.
  const mergeFrozen = canMerge && mergeFreeze?.frozen === true ? mergeFreeze : undefined;
  const canReject = canReview && !TERMINAL_STATUSES.includes(change.status);
  const hasActions = hasGithubPr || canMerge || canReject;
  // The API refuses an approval while a run is pending (#412) — nothing pins
  // the revision being looked at — so the button is not offered then.
  const isEvaluating = change.status === "evaluating";
  // A pending change refreshes itself only for a viewer with nothing to type
  // into: a meta refresh reloads the page, and with it any comment or review
  // draft in progress. Signed-in viewers get a link to reload when they choose.
  const isPending = change.status === "open" || isEvaluating;
  const autoRefresh = isPending && !user;
  // Mirrors the API: a re-run is refused while a run is being evaluated (its
  // checks are about to be dispatched anyway) and once the change is closed.
  const canRerunChecks = canReview && !isEvaluating && !TERMINAL_STATUSES.includes(change.status);
  // Relative links in the description and review comments open the project's files,
  // not a path under /changes/ (SI-13).
  const repoPath = projectRef ? `/${projectRef.namespace}/${projectRef.slug}` : undefined;
  const markdownOptions = {
    headingOffset: 2,
    ...(repoPath !== undefined ? { links: { repo: repoPath } } : {}),
  };

  // Merging into Stratum is the next step only where the project's main lives
  // here; in layer mode Promote is, and Merge follows it unstyled (SI-86).
  const mergeForm =
    canMerge && mergeFrozen === undefined ? (
      <form
        method="post"
        action={`/api/changes/${change.id}/merge`}
        data-inline-action
        data-done-title="Merged"
        data-done="This change is on the project's default branch now."
      >
        <button type="submit" class={layerMode ? "btn" : "btn btn-primary"} data-pending="Merging…">
          Merge change
        </button>
      </form>
    ) : null;

  return (
    <Layout
      title={`${headline} · ${projectRef ? `${projectRef.namespace}/${projectRef.slug}` : change.project}`}
      user={user}
      usageNotice={usageNotice}
      {...(autoRefresh ? { refreshSeconds: 10 } : {})}
    >
      {projectRef && (
        <ProjectHeader hasPageTitle project={projectRef} active="changes" canWrite={canReview} />
      )}
      <div class="page-header" data-change-region="header">
        <h1>
          {headline} <span class={toneBadgeClass(statusBadge.tone)}>{statusBadge.label}</span>
        </h1>
        <p class="text-muted change-meta">
          <span class="mono">{change.id}</span>
          {change.openedBy !== undefined && <span> · opened by @{change.openedBy}</span>}
          {change.agentId !== undefined && (
            <span>
              {" "}
              · written by <ActorName type="agent" id={change.agentId} names={actors} />
              {change.agentModel !== undefined && <> ({change.agentModel})</>}
            </span>
          )}
        </p>
        {isPending && !autoRefresh && (
          <p class="text-muted pending-refresh">
            {isEvaluating ? "Evaluation is in progress." : "Waiting for evaluation."}{" "}
            <a href={`/changes/${change.id}`}>Refresh</a> to see the verdict.
          </p>
        )}
        {!projectRef && (
          <a class="btn" href={`/p/${change.project}/changes`}>
            Back to changes
          </a>
        )}
      </div>

      {overlaps.length > 0 && <OverlapCallout overlaps={overlaps} />}

      {change.description !== undefined && (
        <div class="card">
          <h2>Description</h2>
          {/* renderMarkdown() runs marked then sanitize-html — safe to inject */}
          <div
            class="readme-content markdown-body"
            dangerouslySetInnerHTML={{
              __html: renderMarkdown(change.description, markdownOptions),
            }}
          />
        </div>
      )}

      {externalPullRequest && (
        <ExternalPullRequestCard
          changeId={change.id}
          status={change.status}
          pullRequest={externalPullRequest}
          requireContributorAgreement={requireContributorAgreement}
          canImport={canReview}
          {...(importNotice !== undefined ? { notice: importNotice } : {})}
        />
      )}

      <div data-change-region="actions">
        {hasActions && (
          <div class="card">
            <h2>Actions</h2>
            {hasGithubPr && fromGithub && (
              <p class="text-muted">
                Imported from{" "}
                <a href={change.githubPrUrl} target="_blank" rel="noreferrer" data-pr-link>
                  pull request
                  {githubPrNumber !== undefined && <> #{githubPrNumber}</>}
                </a>{" "}
                on GitHub.
              </p>
            )}
            {!hasGithubPr && mergesInStratum && !TERMINAL_STATUSES.includes(change.status) && (
              <p class="text-muted" data-merges-in-stratum>
                This project mirrors to GitHub, so this change merges here in Stratum, not as a
                GitHub pull request. The mirror then pushes the merge to GitHub.
              </p>
            )}
            {hasGithubPr && !fromGithub && (
              <p class="text-muted">
                This change was promoted to GitHub as{" "}
                <a href={change.githubPrUrl} target="_blank" rel="noreferrer" data-pr-link>
                  pull request
                  {change.githubPrNumber !== undefined && <> #{change.githubPrNumber}</>}
                </a>
                {change.githubPrDraft === true && ", still as a draft"}. Review and merging happen
                there, and Stratum reports this evaluation on the pull request.
              </p>
            )}
            {hasGithubPr && !fromGithub && prOpener !== undefined && (
              <p class="change-pr-opener" data-pr-opener>
                {prOpener}
              </p>
            )}
            {hasGithubPr &&
              canReview &&
              change.status === "accepted" &&
              workspaceAheadOfEvaluation && (
                <p class="text-muted">
                  The workspace has commits newer than the evaluated revision. Run evaluations again
                  before pushing them to the pull request: only an evaluated revision is pushed.
                </p>
              )}
            {hasGithubPr &&
              canReview &&
              change.status === "accepted" &&
              change.evaluatedSha === undefined && (
                <p class="text-muted">
                  No evaluated revision is recorded for this change, so there is nothing to push
                  yet: only an evaluated revision is pushed. Run evaluations again to record one.
                </p>
              )}
            {hasGithubPr &&
              canReview &&
              change.status === "accepted" &&
              change.evaluatedSha !== undefined &&
              workspaceFreshness === "unknown" && (
                <p class="text-muted">
                  Stratum could not read the workspace just now, so it cannot say whether it has
                  commits newer than the evaluated revision. Pushing sends only the evaluated
                  revision, and is refused if the workspace has moved on: run evaluations again
                  first if it has.
                </p>
              )}
            {change.status === "accepted" && change.promotionWaiting !== undefined && (
              <PromotionWaitingCallout waiting={change.promotionWaiting} />
            )}
            {mergeFrozen !== undefined && (
              <MergeFrozenCallout
                freeze={mergeFrozen}
                {...(projectRef
                  ? {
                      settingsHref: `/${projectRef.namespace}/${projectRef.slug}/settings#merge-freeze`,
                    }
                  : {})}
              />
            )}
            <div class="action-row">
              {hasGithubPr ? (
                <>
                  {/* Follow-up commits (Stratum issue #2): evaluate the
                    workspace's new tip, then push the accepted revision to the
                    same pull request. */}
                  {canPush && (
                    <form
                      method="post"
                      action={`/api/changes/${change.id}/github-pr`}
                      data-inline-action
                      data-done-title="Pushed to the pull request"
                      data-done="The evaluated revision is on the pull request now."
                      data-done-link
                    >
                      <button type="submit" class="btn btn-primary" data-pending="Pushing…">
                        Push to the pull request
                      </button>
                    </form>
                  )}
                  {/* One button, for the next thing to do with the pull request:
                    take it out of draft while it is one, and open it after
                    that. The sentence above links to it either way. */}
                  {canMarkReady ? (
                    <form
                      method="post"
                      action={`/api/changes/${change.id}/github-pr/ready`}
                      data-inline-action
                      data-done-title="Marked ready for review"
                      data-done="GitHub shows the pull request as ready for review."
                      data-done-link
                    >
                      <button type="submit" class="btn btn-primary" data-pending="Marking ready…">
                        Mark ready for review
                      </button>
                    </form>
                  ) : (
                    <a
                      class={change.status === "accepted" && canReview ? "btn" : "btn btn-primary"}
                      href={change.githubPrUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open GitHub PR
                    </a>
                  )}
                  {canReview &&
                    (change.status === "promoted" ||
                      change.status === "accepted" ||
                      change.status === "needs_changes" ||
                      change.status === "open") && (
                      <form
                        method="post"
                        action={`/api/changes/${change.id}/evaluate`}
                        data-inline-action
                        data-done-title="Evaluations started"
                        data-done={EVALUATING_DONE}
                      >
                        <button
                          type="submit"
                          class={
                            change.status === "accepted" && workspaceAheadOfEvaluation
                              ? "btn btn-primary"
                              : "btn"
                          }
                          data-pending="Starting evaluations…"
                        >
                          Run evaluations again
                        </button>
                      </form>
                    )}
                </>
              ) : (
                <>
                  {!layerMode && mergeForm}
                  {canPromote && (
                    <form
                      method="post"
                      action={`/api/changes/${change.id}/github-pr`}
                      data-inline-action
                      data-done-title="Promoted to GitHub"
                      data-done="This change is now under In review on GitHub in the Changes list."
                      data-done-link
                    >
                      <button
                        type="submit"
                        class={layerMode ? "btn btn-primary" : "btn"}
                        data-pending="Promoting…"
                      >
                        Promote to GitHub
                      </button>
                    </form>
                  )}
                  {/* In layer mode Promote is the next step (SI-86): merging here comes
                    after it, and is not styled as the next step. */}
                  {layerMode && mergeForm}
                  {canReview &&
                    (change.status === "open" ||
                      change.status === "evaluating" ||
                      change.status === "needs_changes") && (
                      <form
                        method="post"
                        action={`/api/changes/${change.id}/evaluate`}
                        data-inline-action
                        data-done-title="Evaluations started"
                        data-done={EVALUATING_DONE}
                      >
                        <button type="submit" class="btn" data-pending="Starting evaluations…">
                          Run evaluations again
                        </button>
                      </form>
                    )}
                </>
              )}
            </div>
            {/* The destructive action sits apart from the next step, after a
              divider (DESIGN.md, Buttons). */}
            {canReject && (
              <div class="action-row action-row-apart">
                <form
                  method="post"
                  action={`/api/changes/${change.id}/reject`}
                  data-inline-action
                  data-done-title="Rejected"
                  data-done="This change is closed."
                >
                  <button type="submit" class="btn btn-danger" data-pending="Rejecting…">
                    Reject change
                  </button>
                </form>
              </div>
            )}
          </div>
        )}
      </div>

      {/* What an action can change besides the header and the Actions card:
          merged date, verdict, evidence, checks, provenance (SI-87). */}
      <div data-change-region="summary">
        <div class="card">
          <dl class="detail-list">
            <dt>Project</dt>
            <dd>
              <a href={repoPath ?? `/p/${change.project}`}>{change.project}</a>
            </dd>
            <dt>Workspace</dt>
            <dd>{change.workspace}</dd>
            <dt>Created</dt>
            <dd>
              <Timestamp iso={change.createdAt} />
            </dd>
            {change.mergedAt !== undefined && (
              <>
                <dt>Merged</dt>
                <dd>
                  <Timestamp iso={change.mergedAt} />
                </dd>
              </>
            )}
          </dl>
        </div>

        <div class="card">
          <h2>Eval result</h2>
          {change.status === "evaluating" && (
            <p class="text-muted">
              {reviewInProgressSince !== undefined ? (
                <>
                  The other gates have run; the AI review has been in progress since{" "}
                  <Timestamp iso={reviewInProgressSince} />.
                </>
              ) : (
                "Evaluation in progress."
              )}{" "}
              {autoRefresh ? (
                "This page refreshes every 10 seconds; the change cannot be merged until the result is recorded."
              ) : (
                <>
                  {reviewInProgressSince !== undefined && reviewBudgetMinutes !== undefined
                    ? `The AI review can take up to about ${minutesPhrase(reviewBudgetMinutes)}, and the change cannot be merged until the result is recorded.`
                    : "The change cannot be merged until the result is recorded."}{" "}
                  <a href={`/changes/${change.id}`}>Refresh</a> to check again.
                </>
              )}
            </p>
          )}
          <dl class="detail-list">
            <dt>Score</dt>
            <dd>
              {change.evalScore !== undefined ? `${Math.round(change.evalScore * 100)}%` : "—"}
            </dd>
            <dt>Verdict</dt>
            <dd>
              {change.evalPassed !== undefined ? (
                change.evalPassed ? (
                  <span class="badge badge-approved">passed</span>
                ) : (
                  <span class="badge badge-rejected">failed</span>
                )
              ) : (
                "—"
              )}
            </dd>
            {change.evalReason !== undefined && (
              <>
                <dt>Reason</dt>
                <dd>{change.evalReason}</dd>
              </>
            )}
            {change.policySource !== undefined && (
              <>
                <dt>Policy</dt>
                <dd class="change-policy-source">{POLICY_SOURCE_LABELS[change.policySource]}</dd>
              </>
            )}
          </dl>
          {change.policyAbsent === true && (
            <p class="change-no-policy">
              No <code>.stratum/policy.yaml</code> on the default branch when this change was
              evaluated, so its only evaluators were the secret scan and the default size limits.{" "}
              <a href={POLICY_DOCS_URL} target="_blank" rel="noopener noreferrer">
                Add a policy
              </a>
            </p>
          )}
        </div>

        <div class="card">
          <h2>Evaluator evidence</h2>
          {evalRuns.length === 0 ? (
            <div class="empty-state">
              <p>No evaluator evidence recorded.</p>
            </div>
          ) : (
            <>
              <p class="text-muted">
                The latest evaluation
                {latestRanAt !== undefined && (
                  <>
                    , run <Timestamp iso={latestRanAt} />
                  </>
                )}
                {change.evaluatedSha !== undefined && (
                  <>
                    , of revision <span class="mono">{change.evaluatedSha.slice(0, 12)}</span>
                  </>
                )}
                . The result above is this one.
              </p>
              <EvalRunTable runs={rounds.latest} feedback={findingFeedback} />
              {rounds.stillCounted.length > 0 && (
                <>
                  <p class="text-muted">
                    Still counted from an earlier evaluation. The latest one did not run{" "}
                    {rounds.stillCounted.length === 1 ? "this evaluator" : "these evaluators"}, so
                    merging is decided on{" "}
                    {rounds.stillCounted.length === 1 ? "this result" : "these results"} as well.
                  </p>
                  <EvalRunTable runs={rounds.stillCounted} feedback={findingFeedback} />
                </>
              )}
              {rounds.earlier.length > 0 && (
                <details class="earlier-runs">
                  <summary>
                    {plural(rounds.earlier.length, "earlier evaluation")}
                    {rounds.stillCounted.length === 0
                      ? ", replaced by the one above"
                      : ", replaced except for the results shown above"}
                  </summary>
                  {rounds.earlier.map((round) => (
                    <div key={round[0]?.id}>
                      <p class="text-muted">
                        Run {round[0] ? <Timestamp iso={round[0].ranAt} /> : ""}
                      </p>
                      <EvalRunTable runs={round} />
                    </div>
                  ))}
                </details>
              )}
            </>
          )}
        </div>

        {checks.length > 0 && (
          <div class="card">
            <h2>Checks</h2>
            <p class="text-muted">
              Reported by the project's runner for revision{" "}
              <span class="mono">{checks[0]?.revision.slice(0, 12)}</span>. A required check blocks
              the merge until it has passed.
            </p>
            <div class="table-scroll">
              <table class="table table-stack">
                <thead>
                  <tr>
                    <th scope="col">Check</th>
                    <th scope="col">Status</th>
                    <th scope="col">Summary</th>
                    {canRerunChecks && <th scope="col">Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {checks.map((check) => (
                    <tr key={check.id}>
                      <td class="cell-primary">
                        {check.name}
                        {check.attempt > 1 && (
                          <span class="text-muted"> (attempt {check.attempt})</span>
                        )}
                      </td>
                      <td>
                        <span class={checkBadgeClass(check.status)}>
                          {checkStatusLabel(check.status)}
                        </span>
                      </td>
                      <td class="cell-block">
                        {check.summary ?? "—"}
                        {check.detailsUrl !== undefined && (
                          <>
                            {" "}
                            <a href={check.detailsUrl} target="_blank" rel="noreferrer noopener">
                              Details
                            </a>
                          </>
                        )}
                      </td>
                      {canRerunChecks && (
                        <td class="cell-actions">
                          <form
                            method="post"
                            action={`/api/changes/${change.id}/checks/${check.id}/rerun`}
                            data-inline-action
                            data-done-title="Re-run requested"
                            data-done={`The table shows ${check.name}'s new attempt and its status.`}
                          >
                            <button type="submit" class="btn" data-pending="Queuing…">
                              Re-run
                            </button>
                          </form>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {provenance !== null && (
          <div class="card">
            <h2>Provenance</h2>
            <dl class="detail-list">
              <dt>Commit</dt>
              <dd class="mono">{provenance.commitSha}</dd>
              <dt>Workspace</dt>
              <dd>{provenance.workspace}</dd>
              {provenance.agentId !== undefined && (
                <>
                  <dt>Agent</dt>
                  <dd>
                    <ActorName type="agent" id={provenance.agentId} names={actors} />
                  </dd>
                </>
              )}
              <dt>Merged</dt>
              <dd>
                <Timestamp iso={provenance.mergedAt} />
              </dd>
            </dl>
          </div>
        )}
      </div>

      {/* The diff and its line threads: replaced too, so a page that moved to a
          newer revision never shows the old code beside the new verdict. */}
      <div data-change-region="files">
        {diff === null && change.status === "evaluating" && (
          <div class="card">
            <h2>Files changed</h2>
            <p class="text-muted">
              The diff appears here once the evaluation finishes. Reload the page then.
            </p>
          </div>
        )}
        {diff !== null && (
          <div class="card">
            <h2>Files changed</h2>
            <p class="text-muted">
              {plural(diff.length, "file")} changed, +{additions} −{deletions}
              {diffContext !== null && diffContext.commits.length > 0 && (
                <>, in {plural(diffContext.commits.length, "commit")}</>
              )}
              .
              {diffContext !== null && diffContext.behindBy > 0 && (
                <>
                  {" "}
                  The workspace is {plural(diffContext.behindBy, "commit")} behind{" "}
                  {diffContext.branch}. This is what the workspace changed since it forked at{" "}
                  <span class="mono">{diffContext.forkPoint.slice(0, 12)}</span>; the newer commits
                  on {diffContext.branch} are not part of it.
                </>
              )}
              {diffContext?.stale === "refreshing" && (
                <>
                  {" "}
                  {diffContext.branch} has moved since this diff was computed, so it may be out of
                  date; Stratum is refreshing it. Reload in a minute for the current one.
                </>
              )}
              {diffContext?.stale === "behind" && (
                <>
                  {" "}
                  {diffContext.branch} has moved since this diff was computed, so it may be out of
                  date.
                </>
              )}
              {diffContext?.stale === "unverified" && (
                <>
                  {" "}
                  Stratum could not check whether {diffContext.branch} has moved since this diff was
                  computed, so it may be out of date.
                </>
              )}
            </p>
            {diffContext !== null && diffContext.commits.length > 0 && (
              <ul class="commit-list">
                {diffContext.commits.map((commit) => (
                  <li key={commit.oid}>
                    <span class="mono">{commit.oid.slice(0, 12)}</span> {commit.subject}{" "}
                    <span class="text-muted">({commit.authorName})</span>
                  </li>
                ))}
              </ul>
            )}
            <DiffView files={diff} />
          </div>
        )}

        {lineComments.length > 0 && (
          <div class="card">
            <h2>Line comments</h2>
            <LineCommentThreads
              changeId={change.id}
              comments={lineComments}
              files={diff ?? []}
              canComment={!!user}
              canResolveAny={canReview}
              authors={actors}
              {...(user ? { viewerId: user.id } : {})}
            />
          </div>
        )}
      </div>

      {/* What a change cost is for the people who run the project, not the
        readers of a public one (the API leaves it out for them too). */}
      {canReview && (costs.length > 0 || reviewSpend !== null) && (
        <div class="card">
          <h2>Resource usage</h2>
          <ul class="cost-list">
            {costs.map((entry) => (
              <li key={entry.kind}>{describeCost(entry)}</li>
            ))}
            {reviewSpend !== null && <li>{reviewSpend}</li>}
          </ul>
        </div>
      )}

      <div class="card" data-change-region="reviews">
        <h2>Reviews</h2>
        {reviews.length === 0 ? (
          <p class="review-empty">No reviews yet.</p>
        ) : (
          <ul class="review-list">
            {reviews.map((review) => (
              <li key={review.id} class="review-item">
                <div class="comment-meta">
                  {review.verdict === "approve" ? (
                    <span class="badge badge-approved">approved</span>
                  ) : review.verdict === "comment" ? (
                    <span class="badge">commented</span>
                  ) : (
                    <span class="badge badge-rejected">changes requested</span>
                  )}
                  <span class="review-reviewer">
                    <ActorName type="user" id={review.reviewerId} names={actors} />
                  </span>
                  <Timestamp iso={review.createdAt} class="review-time" />
                </div>
                {review.comment && (
                  // renderMarkdown() runs marked then sanitize-html — safe to inject
                  <div
                    class="readme-content markdown-body review-comment"
                    dangerouslySetInnerHTML={{
                      __html: renderMarkdown(review.comment, markdownOptions),
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {canReview && REVIEWABLE_STATUSES.includes(change.status) && (
          <>
            {/* In layer mode Approve records a Stratum review and nothing
                else; Promote is the next step, so Approve is not styled as
                one (SI-86). */}
            {layerMode && !isEvaluating && (
              <p class="text-muted review-help">
                Approve records your review here, and nothing more. Promote opens the GitHub pull
                request, and it is reviewed and approved on GitHub.
              </p>
            )}
            {viewerIsAuthor && !isEvaluating && (
              <p class="text-muted review-help">
                You opened this change, or your agent did, so your approval doesn't count toward
                required approvals.
              </p>
            )}
            <div class="review-actions">
              {isEvaluating ? (
                <p class="text-muted">Approval opens once evaluation has finished.</p>
              ) : (
                <form
                  method="post"
                  action={`/api/changes/${change.id}/reviews`}
                  data-inline-action
                  data-done-title="Approved"
                  data-done={
                    layerMode
                      ? "Your review is recorded here. It doesn't open the pull request on GitHub."
                      : "Your review is recorded."
                  }
                >
                  <input type="hidden" name="verdict" value="approve" />
                  <button
                    type="submit"
                    class={layerMode ? "btn" : "btn btn-primary"}
                    data-pending="Approving…"
                  >
                    Approve
                  </button>
                </form>
              )}
              <form
                method="post"
                action={`/api/changes/${change.id}/reviews`}
                data-inline-action
                data-done-title="Changes requested"
                data-done="Your review is recorded. It blocks promoting and merging this change."
              >
                <input type="hidden" name="verdict" value="request_changes" />
                <button type="submit" class="btn btn-danger" data-pending="Requesting changes…">
                  Request changes
                </button>
              </form>
              <form
                method="post"
                action={`/api/changes/${change.id}/reviews`}
                class="comment-form review-comment-form"
                data-inline-action
                data-done-title="Comment posted"
              >
                <input type="hidden" name="verdict" value="comment" />
                <textarea
                  name="comment"
                  rows={2}
                  placeholder="Comment without a verdict…"
                  aria-label="Review comment without a verdict"
                  required
                />
                <button type="submit" class="btn" data-pending="Posting…">
                  Comment
                </button>
              </form>
            </div>
          </>
        )}
      </div>

      <div class="card" data-change-region="comments">
        <h2>Comments</h2>
        {discussionComments.length === 0 ? (
          <p class="review-empty">No comments yet.</p>
        ) : (
          <ul class="comment-list">
            {discussionComments.map((comment) => (
              <li key={comment.id}>
                <CommentBlock comment={comment} authors={actors} />
              </li>
            ))}
          </ul>
        )}
        {user && (
          <form method="post" action={`/api/changes/${change.id}/comments`} class="comment-form">
            <label class="field-label" for="change-comment-body">
              Add a comment
            </label>
            <textarea id="change-comment-body" name="body" rows={3} required />
            <button type="submit" class="btn">
              Comment
            </button>
          </form>
        )}
      </div>
      {/* After every form it enhances, so all of them are in the page. */}
      {nonce !== undefined && nonce !== "" && (
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: INLINE_ACTIONS_SCRIPT }} />
      )}
    </Layout>
  );
};

/**
 * The open changes that edit some of the same files (SI-59). Whichever merges
 * second may conflict, so the authors can coordinate before either does.
 * Titles are other people's text: rendered as text, never as markup.
 */
const OverlapCallout: FC<{ overlaps: ChangeOverlap[] }> = ({ overlaps }) => (
  <section class="callout callout-warning" aria-labelledby="overlap-title">
    <h3 class="callout-title" id="overlap-title">
      Also edited by{" "}
      {overlaps.length === 1 ? "another open change" : `${overlaps.length} other open changes`}
    </h3>
    <p>
      They touch some of the same files as this change. Whichever merges second may conflict, so it
      is worth agreeing which goes first.
    </p>
    <ul class="callout-list">
      {overlaps.map((overlap) => (
        <li key={overlap.changeId}>
          <a href={`/changes/${encodeURIComponent(overlap.changeId)}`}>{overlap.title}</a>:{" "}
          <span class="mono">{overlap.paths.join(", ")}</span>
          {overlap.sharedPathCount > overlap.paths.length &&
            ` and ${overlap.sharedPathCount - overlap.paths.length} more`}
        </li>
      ))}
    </ul>
  </section>
);

/**
 * Merges are frozen on the project (SI-293). The reason is the admin's own
 * words, rendered as text.
 */
const MergeFrozenCallout: FC<{ freeze: MergeFreezeView; settingsHref?: string }> = ({
  freeze,
  settingsHref,
}) => (
  <section class="callout callout-warning" aria-labelledby="merge-frozen-title" data-merge-frozen>
    <h3 class="callout-title" id="merge-frozen-title">
      Merges are frozen on this project
    </h3>
    <p>
      {freeze.frozenBy !== null ? `@${freeze.frozenBy}` : "A project admin"} froze merges
      {freeze.frozenAt !== null && (
        <>
          {" "}
          <Timestamp iso={freeze.frozenAt} />
        </>
      )}
      . Nothing merges into this project until the freeze is lifted.
    </p>
    {freeze.reason !== null && <p>Reason: {freeze.reason}</p>}
    <p>
      A project admin can lift it
      {settingsHref !== undefined ? (
        <>
          {" "}
          in the project's <a href={settingsHref}>settings</a>
        </>
      ) : null}
      .
    </p>
  </section>
);

/**
 * "Waiting on a person to promote" (SI-54): an agent asked and was refused,
 * so the change goes nowhere until a person promotes it from this page.
 */
const PromotionWaitingCallout: FC<{
  waiting: ChangeDetailPromotionWaiting;
}> = ({ waiting }) => (
  <section class="callout callout-warning" aria-labelledby="promotion-waiting-title">
    <h3 class="callout-title" id="promotion-waiting-title">
      Waiting on a person to promote
    </h3>
    <p>
      An agent or API connection tried to promote this change <Timestamp iso={waiting.since} /> and
      was refused. {promotionWaitReasonText(waiting.reason)}
    </p>
    <p>
      {waiting.notifiedAt !== undefined ? (
        <>
          {waiting.notifiedUsername !== undefined
            ? `@${waiting.notifiedUsername}`
            : "The person it acts for"}{" "}
          was emailed <Timestamp iso={waiting.notifiedAt} />
          {waiting.remindedAt !== undefined && (
            <>
              {" "}
              and reminded <Timestamp iso={waiting.remindedAt} />
            </>
          )}
          .
        </>
      ) : (
        "No email has gone out about it."
      )}
    </p>
  </section>
);
