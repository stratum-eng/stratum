/**
 * The latest GitHub review on a promoted change's pull request (SI-243), kept
 * so the changes list can say "Approved" or "Changes requested" without
 * asking GitHub while it renders.
 *
 * Display only. A GitHub reviewer is a GitHub identity with no mapping to a
 * Stratum user, so nothing here may move a change toward merge: the merge gate
 * and the change's status never read it. The status keeps following only the
 * restrictive changes-requested signal, as `handlePullRequestReview` decides.
 *
 * Every review is its own KV key, `pr-review:<changeId>:<review>`, with the
 * verdict in the key's metadata, and a dismissal is a second key beside it,
 * `pr-review:<changeId>:<review>:dismissed`. Nothing is ever read and then
 * overwritten, so deliveries that arrive together or out of order can't undo
 * each other: the reader lists a change's keys, drops dismissed reviews, and
 * takes the newest that remains, by GitHub's `submitted_at` and then its
 * review id. Keys expire after {@link PR_REVIEW_TTL_SECONDS}; a pull request
 * still open by then reads as awaiting review again.
 */
import type { Logger } from "../utils/logger";

export type GitHubReviewVerdict = "approved" | "changes_requested";

export interface StoredPrReview {
  state: GitHubReviewVerdict;
  /** The reviewer's GitHub login, as GitHub sent it. */
  reviewer: string;
  /** GitHub's `submitted_at`, ISO 8601. */
  submittedAt: string;
  /** The pull request commit the review was on, when GitHub sent it. */
  commitSha?: string;
  /** GitHub's review id, when it sent one, to match a later dismissal. */
  reviewId?: number;
}

/** What the changes list says about a promoted change's pull request. */
export type PrReviewState =
  | "draft"
  | "awaiting_review"
  | "approved"
  | "changes_requested"
  | "merged"
  | "closed";

/** Half a year: longer than any pull request should wait for a review. */
export const PR_REVIEW_TTL_SECONDS = 180 * 24 * 60 * 60;

const DISMISSED_SUFFIX = ":dismissed";

const changePrefix = (changeId: string) => `pr-review:${changeId}:`;

/**
 * Names one review within its change: GitHub's id, or its submission time
 * when GitHub sent no id, so the same review always lands on the same key.
 */
function reviewKey(review: { submittedAt: string; reviewId?: number | undefined }): string {
  return review.reviewId !== undefined
    ? `r${review.reviewId}`
    : `t${Date.parse(review.submittedAt) || 0}`;
}

function parseReview(metadata: unknown): StoredPrReview | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const value = metadata as Partial<StoredPrReview>;
  if (
    (value.state === "approved" || value.state === "changes_requested") &&
    typeof value.reviewer === "string" &&
    typeof value.submittedAt === "string"
  ) {
    return {
      state: value.state,
      reviewer: value.reviewer,
      submittedAt: value.submittedAt,
      ...(typeof value.commitSha === "string" ? { commitSha: value.commitSha } : {}),
      ...(typeof value.reviewId === "number" && Number.isSafeInteger(value.reviewId)
        ? { reviewId: value.reviewId }
        : {}),
    };
  }
  return undefined;
}

/** Records a review. Writing the same review twice changes nothing. */
export async function recordPrReview(
  kv: KVNamespace,
  changeId: string,
  review: StoredPrReview,
): Promise<void> {
  await kv.put(`${changePrefix(changeId)}${reviewKey(review)}`, "", {
    expirationTtl: PR_REVIEW_TTL_SECONDS,
    metadata: review,
  });
}

/** Records that GitHub dismissed a review, so it no longer counts. */
export async function dismissPrReview(
  kv: KVNamespace,
  changeId: string,
  dismissed: { submittedAt: string; reviewId?: number },
): Promise<void> {
  await kv.put(`${changePrefix(changeId)}${reviewKey(dismissed)}${DISMISSED_SUFFIX}`, "", {
    expirationTtl: PR_REVIEW_TTL_SECONDS,
  });
}

/** Whether `a` was submitted after `b`: by time, then by GitHub's growing id. */
function isNewer(a: StoredPrReview, b: StoredPrReview): boolean {
  const aAt = Date.parse(a.submittedAt);
  const bAt = Date.parse(b.submittedAt);
  if (aAt !== bAt) return aAt > bAt;
  return (a.reviewId ?? 0) > (b.reviewId ?? 0);
}

/** The newest review on one change that hasn't been dismissed. */
async function newestReview(
  kv: KVNamespace,
  changeId: string,
): Promise<StoredPrReview | undefined> {
  const prefix = changePrefix(changeId);
  const reviews = new Map<string, StoredPrReview>();
  const dismissed = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const entry of page.keys) {
      const name = entry.name.slice(prefix.length);
      if (name.endsWith(DISMISSED_SUFFIX)) {
        dismissed.add(name.slice(0, -DISMISSED_SUFFIX.length));
        continue;
      }
      const review = parseReview(entry.metadata);
      if (review !== undefined) reviews.set(name, review);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);

  let newest: StoredPrReview | undefined;
  for (const [name, review] of reviews) {
    if (dismissed.has(name)) continue;
    if (newest === undefined || isNewer(review, newest)) newest = review;
  }
  return newest;
}

/**
 * The newest standing review for some changes, read in parallel. A change
 * whose reviews can't be read is left out, so it reads as awaiting review
 * rather than failing the page.
 */
export async function readPrReviews(
  kv: KVNamespace,
  changeIds: readonly string[],
  logger: Logger,
): Promise<Map<string, StoredPrReview>> {
  const out = new Map<string, StoredPrReview>();
  await Promise.all(
    changeIds.map(async (changeId) => {
      try {
        const newest = await newestReview(kv, changeId);
        if (newest !== undefined) out.set(changeId, newest);
      } catch (error) {
        logger.warn("Could not read a change's GitHub review", {
          changeId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );
  return out;
}

/**
 * The review state of a change's pull request, or undefined when it has none.
 * Merged and closed come from the pull request itself. A requested change is
 * shown even on a draft, since GitHub still shows it; an approval on a draft is
 * not, since a draft isn't up for review.
 */
export function prReviewState(
  change: {
    githubPrNumber?: number | undefined;
    githubPrState?: string | undefined;
    githubPrDraft?: boolean | undefined;
  },
  stored: StoredPrReview | undefined,
): PrReviewState | undefined {
  if (change.githubPrNumber === undefined) return undefined;
  if (change.githubPrState === "merged") return "merged";
  if (change.githubPrState === "closed") return "closed";
  if (stored?.state === "changes_requested") return "changes_requested";
  if (change.githubPrDraft === true) return "draft";
  if (stored?.state === "approved") return "approved";
  return "awaiting_review";
}
