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
 * One KV key per change, `pr-review:<changeId>`, written by the
 * pull_request_review webhook. The newest review wins, by GitHub's
 * `submitted_at`, so a delivery that arrives late can't undo a newer one. A
 * dismissed review clears it, back to awaiting review. Keys expire after
 * {@link PR_REVIEW_TTL_SECONDS}; a pull request still open by then reads as
 * awaiting review again.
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

const key = (changeId: string) => `pr-review:${changeId}`;

function parseStored(raw: string | null): StoredPrReview | undefined {
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<StoredPrReview>;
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
      };
    }
  } catch {
    // A value this module didn't write reads as none.
  }
  return undefined;
}

/**
 * Records a review unless a newer one is already stored. Returns whether it
 * was written.
 */
export async function recordPrReview(
  kv: KVNamespace,
  changeId: string,
  review: StoredPrReview,
  logger: Logger,
): Promise<boolean> {
  const current = parseStored(await kv.get(key(changeId)));
  if (current !== undefined && Date.parse(current.submittedAt) > Date.parse(review.submittedAt)) {
    logger.debug("A newer GitHub review is already recorded", { changeId });
    return false;
  }
  await kv.put(key(changeId), JSON.stringify(review), { expirationTtl: PR_REVIEW_TTL_SECONDS });
  return true;
}

/** Forgets the recorded review, as when GitHub dismisses it. */
export async function forgetPrReview(kv: KVNamespace, changeId: string): Promise<void> {
  await kv.delete(key(changeId));
}

/**
 * The recorded reviews for some changes, read in parallel. A key that can't be
 * read is left out, so the change reads as awaiting review rather than failing
 * the page.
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
        const stored = parseStored(await kv.get(key(changeId)));
        if (stored !== undefined) out.set(changeId, stored);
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
