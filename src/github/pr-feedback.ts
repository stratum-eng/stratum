/**
 * A promoted change's pull request feedback, read from GitHub (SI-238).
 *
 * In layer mode the team reviews on GitHub, and the agent answering that
 * review reaches Stratum through the connector with no GitHub credential of
 * its own. This reads the pull request's reviews, review comments and
 * conversation comments for it, through the Stratum GitHub App installation
 * that covers the repository.
 *
 * Every call mints its own token, narrowed to the one repository and to
 * `pull_requests: read` (plus `issues: read` when the installation has it, for
 * the conversation comments), and drops it when the call ends: it is never cached,
 * returned or logged. The App is the only credential accepted (a narrowed
 * token never falls back to the instance PAT), and the repository has to be
 * the one the project is linked to.
 */
import { projectPrincipal } from "../storage/github-installations";
import type { Change, ProjectEntry } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import { type GitHubAuthEnv, resolveGitHubToken } from "./app-auth";
import { GitHubClient, type GitHubPageResult } from "./client";
import { resolveGitHubRepo } from "./sync";

/** Items per page asked of GitHub. */
const PER_PAGE = 100;
/** Pages read per list before the answer says it was cut short. */
const MAX_PAGES = 10;
/** Longest body returned; GitHub allows 65,536 characters. */
export const MAX_FEEDBACK_BODY = 20_000;

export type PullRequestState = "draft" | "open" | "merged" | "closed";

export interface FeedbackAuthor {
  login: string;
  bot: boolean;
}

export interface PullRequestReview {
  id: number;
  author: FeedbackAuthor | null;
  /** As GitHub reports it: APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED. */
  state: string;
  body: string;
  bodyTruncated?: true;
  submittedAt: string | null;
  commitId: string | null;
  url: string | null;
  newSincePromotion: boolean;
}

export interface PullRequestReviewComment {
  id: number;
  author: FeedbackAuthor | null;
  path: string;
  line: number | null;
  body: string;
  bodyTruncated?: true;
  inReplyTo: number | null;
  commitId: string | null;
  /** Whether it was made on the pull request's current head commit. */
  onCurrentHead: boolean;
  createdAt: string | null;
  url: string | null;
  newSincePromotion: boolean;
}

export interface PullRequestConversationComment {
  id: number;
  author: FeedbackAuthor | null;
  body: string;
  bodyTruncated?: true;
  createdAt: string | null;
  url: string | null;
  newSincePromotion: boolean;
}

export interface PullRequestFeedback {
  changeId: string;
  pullRequest: {
    number: number;
    url: string;
    state: PullRequestState;
    headSha: string;
  };
  /** When the change was last promoted; `newSincePromotion` is measured from it. */
  lastPromotedAt: string | null;
  reviews: PullRequestReview[];
  reviewComments: PullRequestReviewComment[];
  comments: PullRequestConversationComment[];
  /** Lists that had more than {@link MAX_PAGES} pages, cut to their oldest items. */
  truncated?: ("reviews" | "reviewComments" | "comments")[];
  /**
   * Set when GitHub would not let the App read the conversation comments (an
   * installation without the Issues permission, on some repositories): the
   * reviews and review comments are still returned, and `comments` is empty.
   */
  commentsUnavailable?: string;
}

/** The message for a project GitHub will not let Stratum read for. */
export const CONNECT_GITHUB_MESSAGE =
  "Stratum's GitHub App can't read this project's repository. Install the Stratum GitHub App on the repository and link it to the project's owner (project settings, GitHub), then try again.";

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const int = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : null;

function author(value: unknown): FeedbackAuthor | null {
  if (!isObject(value)) return null;
  const login = str(value.login);
  if (login === null) return null;
  return { login, bot: value.type === "Bot" || login.endsWith("[bot]") };
}

function body(value: unknown): { body: string; bodyTruncated?: true } {
  const text = str(value) ?? "";
  return text.length > MAX_FEEDBACK_BODY
    ? { body: text.slice(0, MAX_FEEDBACK_BODY), bodyTruncated: true }
    : { body: text };
}

/** Whether `at` is after the last promotion. With no promotion time, all of it is new. */
function after(at: string | null, promotedAt: string | undefined): boolean {
  if (promotedAt === undefined) return true;
  if (at === null) return false;
  const time = Date.parse(at);
  const since = Date.parse(promotedAt);
  return Number.isFinite(time) && Number.isFinite(since) ? time > since : false;
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

type ListRead = Result<{ items: unknown[]; truncated: boolean }, AppError>;

/** Every page of one list, up to {@link MAX_PAGES}. */
async function readAll(fetchPage: (page: number) => Promise<GitHubPageResult>): Promise<ListRead> {
  const items: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const result = await fetchPage(page);
    if (!result.success) {
      return err(
        new AppError(
          result.rateLimited
            ? "GitHub is rate limiting Stratum right now. Try again in a few minutes."
            : "GitHub could not be read for this pull request's feedback. Try again shortly.",
          result.rateLimited ? "GITHUB_RATE_LIMITED" : "GITHUB_ERROR",
          result.rateLimited ? 503 : 502,
          { githubStatus: result.status, rateLimited: result.rateLimited },
        ),
      );
    }
    items.push(...result.items);
    if (result.items.length < PER_PAGE) return ok({ items, truncated: false });
  }
  return ok({ items, truncated: true });
}

function credentialRefusal(error: AppError): AppError {
  switch (error.code) {
    case "GITHUB_APP_NOT_CONFIGURED":
    case "GITHUB_APP_NOT_INSTALLED":
    case "GITHUB_APP_NOT_AUTHORIZED":
    case "GITHUB_REPO_NOT_CANONICAL":
    case "GITHUB_NOT_CONFIGURED":
      return new AppError(CONNECT_GITHUB_MESSAGE, "GITHUB_NOT_CONNECTED", 409);
    case "GITHUB_APP_PERMISSION_DENIED":
      return new AppError(
        "Stratum's GitHub App does not have the Pull requests permission on this repository. Grant it in the App's settings and accept the new permissions on the installation.",
        "GITHUB_APP_PERMISSION_DENIED",
        403,
      );
    default:
      return new AppError(
        "GitHub could not be reached to read this pull request. Try again shortly.",
        "GITHUB_ERROR",
        502,
      );
  }
}

/**
 * Read the feedback on a promoted change's pull request.
 *
 * Refuses, without calling GitHub, a change never promoted (404) and a pull
 * request on a repository other than the one the project is linked to (409).
 */
export async function readPullRequestFeedback(
  env: GitHubAuthEnv,
  logger: Logger,
  change: Change,
  project: ProjectEntry,
): Promise<Result<PullRequestFeedback, AppError>> {
  const pullNumber = change.githubPrNumber;
  if (!pullNumber) {
    return err(
      new AppError(
        "This change has not been promoted to a pull request yet, so there is no review feedback to read. Promote it with stratum_promote_change once it is accepted.",
        "NOT_PROMOTED",
        404,
      ),
    );
  }
  const linked = resolveGitHubRepo(project);
  if (!linked) {
    return err(new AppError(CONNECT_GITHUB_MESSAGE, "GITHUB_NOT_CONNECTED", 409));
  }
  const owner = change.githubOwner ?? linked.owner;
  const repo = change.githubRepo ?? linked.repo;
  if (!sameName(owner, linked.owner) || !sameName(repo, linked.repo)) {
    // Promoted before the project was moved to another repository: that pull
    // request is not on the repository this project may read.
    logger.info("Pull request feedback refused: the PR is not on the project's repository", {
      changeId: change.id,
    });
    return err(
      new AppError(
        "This change's pull request is on a repository this project is no longer linked to. Promote the change again to open one on the linked repository.",
        "PR_NOT_ON_LINKED_REPO",
        409,
      ),
    );
  }

  const token = await resolveGitHubToken(
    env,
    {
      owner,
      repo,
      principal: projectPrincipal(project),
      project,
      // Conversation comments come from the Issues API, which takes either
      // permission; `issues` is asked for only when the installation has it.
      repoScope: {
        permissions: { pull_requests: "read" },
        optionalPermissions: { issues: "read" },
      },
    },
    logger,
  );
  if (!token.success) {
    logger.info("Pull request feedback: no GitHub credential", {
      changeId: change.id,
      code: token.error.code,
    });
    return err(credentialRefusal(token.error));
  }
  const client = new GitHubClient(token.data.token, logger);

  const pr = await client.getPR(owner, repo, pullNumber);
  if (!pr.success) {
    if (pr.status === 404) {
      return err(
        new AppError(
          "GitHub has no such pull request for this change any more. It may have been deleted; promote the change again.",
          "PR_NOT_FOUND",
          404,
        ),
      );
    }
    return err(
      new AppError(
        "GitHub could not be read for this pull request. Try again shortly.",
        "GITHUB_ERROR",
        502,
        pr.status !== undefined ? { githubStatus: pr.status } : undefined,
      ),
    );
  }
  const headSha = pr.pr.head.sha;
  const state: PullRequestState = pr.pr.merged_at
    ? "merged"
    : pr.pr.state === "closed"
      ? "closed"
      : pr.pr.draft
        ? "draft"
        : "open";

  const [reviews, reviewComments, comments] = await Promise.all([
    readAll((page) => client.listPullRequestReviewsPage(owner, repo, pullNumber, page, PER_PAGE)),
    readAll((page) =>
      client.listPullRequestReviewCommentsPage(owner, repo, pullNumber, page, PER_PAGE),
    ),
    readAll((page) => client.listIssueCommentsPage(owner, repo, pullNumber, page, PER_PAGE)),
  ]);
  if (!reviews.success) return reviews;
  if (!reviewComments.success) return reviewComments;
  // The reviews are what an agent most needs: a refusal on the conversation
  // comments alone (403 or 404 from GitHub) leaves them out and says so.
  let commentsUnavailable: string | undefined;
  let commentItems: unknown[] = [];
  if (comments.success) {
    commentItems = comments.data.items;
  } else if (commentsRefused(comments.error)) {
    commentsUnavailable =
      "GitHub would not let Stratum's App read this pull request's conversation comments. Granting the App the Issues (read) permission on the repository lets it.";
  } else {
    return comments;
  }

  const promotedAt = change.promotedAt;
  const truncated: NonNullable<PullRequestFeedback["truncated"]> = [];
  if (reviews.data.truncated) truncated.push("reviews");
  if (reviewComments.data.truncated) truncated.push("reviewComments");
  if (comments.success && comments.data.truncated) truncated.push("comments");

  return ok({
    changeId: change.id,
    pullRequest: { number: pullNumber, url: pr.pr.html_url, state, headSha },
    lastPromotedAt: promotedAt ?? null,
    reviews: reviews.data.items.flatMap((item): PullRequestReview[] => {
      const id = isObject(item) ? int(item.id) : null;
      if (!isObject(item) || id === null) return [];
      const reviewState = str(item.state) ?? "UNKNOWN";
      // A pending review is a draft only its author can see.
      if (reviewState === "PENDING") return [];
      const submittedAt = str(item.submitted_at);
      return [
        {
          id,
          author: author(item.user),
          state: reviewState,
          ...body(item.body),
          submittedAt,
          commitId: str(item.commit_id),
          url: str(item.html_url),
          newSincePromotion: after(submittedAt, promotedAt),
        },
      ];
    }),
    reviewComments: reviewComments.data.items.flatMap((item): PullRequestReviewComment[] => {
      const id = isObject(item) ? int(item.id) : null;
      if (!isObject(item) || id === null) return [];
      const createdAt = str(item.created_at);
      const commitId = str(item.commit_id);
      return [
        {
          id,
          author: author(item.user),
          path: str(item.path) ?? "",
          line: int(item.line) ?? int(item.original_line),
          ...body(item.body),
          inReplyTo: int(item.in_reply_to_id),
          commitId,
          onCurrentHead: commitId === headSha,
          createdAt,
          url: str(item.html_url),
          newSincePromotion: after(createdAt, promotedAt),
        },
      ];
    }),
    comments: commentItems.flatMap((item): PullRequestConversationComment[] => {
      const id = isObject(item) ? int(item.id) : null;
      if (!isObject(item) || id === null) return [];
      const createdAt = str(item.created_at);
      return [
        {
          id,
          author: author(item.user),
          ...body(item.body),
          createdAt,
          url: str(item.html_url),
          newSincePromotion: after(createdAt, promotedAt),
        },
      ];
    }),
    ...(truncated.length > 0 ? { truncated } : {}),
    ...(commentsUnavailable !== undefined ? { commentsUnavailable } : {}),
  });
}

/** Whether a list read failed because GitHub refused it, not because it was down or busy. */
function commentsRefused(error: AppError): boolean {
  const status = error.context?.githubStatus;
  return error.context?.rateLimited !== true && (status === 403 || status === 404);
}
