import { type Context, Hono } from "hono";
import { cannotMintLegacyCredential } from "../middleware/auth";
import { type EventActor, emitEvent } from "../queue/events";
import {
  addComment,
  type ChangeComment,
  type ChangeReview,
  type CommentAnchor,
  getComment,
  listComments,
  listReviews,
  type ReviewVerdict,
  setCommentResolved,
  submitApproval,
  submitChangesRequested,
  submitReview,
} from "../storage/change-reviews";
import { getChange, getChangesByIds } from "../storage/changes";
import { isTargetDeleting } from "../storage/deletion";
import { listEvalRuns } from "../storage/eval-runs";
import { projectForChange } from "../storage/project-for-change";
import {
  type FindingVerdict,
  isFindingLine,
  listFindingFeedbackSince,
  normalizeFeedbackNote,
  parseFindingKey,
  readFeedbackNote,
  recordFindingFeedback,
} from "../storage/review-feedback";
import { getProject } from "../storage/state";
import type { Change, Env, ProjectEntry } from "../types";
import {
  canReadProject,
  canWriteProject,
  credentialBindingFrom,
  refuseProjectAccess,
} from "../utils/authz";
import type { Logger } from "../utils/logger";
import { createLogger } from "../utils/logger";
import { readFormWithLimit, readJsonWithLimit } from "../utils/request-body";
import {
  badRequest,
  created,
  forbidden,
  internalError,
  notFound,
  ok,
  unauthorized,
} from "../utils/response";

const app = new Hono<{ Bindings: Env }>();

const MAX_COMMENT_LENGTH = 20_000;
// Comment/review bodies are short text; cap the raw read well above
// MAX_COMMENT_LENGTH (which truncates post-parse) but far under the isolate budget.
const MAX_COMMENT_BODY_BYTES = 1024 * 1024;
const MAX_REVIEW_BODY_BYTES = 1024 * 1024;
/** A verdict and a one-line note. */
const MAX_FEEDBACK_BODY_BYTES = 16 * 1024;

/** Statuses on which a human verdict can still move the change. */
const REVIEWABLE_STATUSES: Change["status"][] = [
  "open",
  "evaluating",
  "needs_changes",
  "accepted",
  "approved",
];

async function loadChangeAndProject(
  c: { env: Env; req: { param(key: string): string } },
  logger: Logger,
): Promise<{ change: Change; project: ProjectEntry } | { response: Response }> {
  const id = c.req.param("id");

  const changeResult = await getChange(c.env.DB, logger, id);
  if (!changeResult.success) {
    if (changeResult.error.code === "NOT_FOUND") {
      return { response: notFound("Change", id) };
    }
    logger.error("Failed to get change", changeResult.error);
    return { response: internalError(changeResult.error.message) };
  }
  const change = changeResult.data;

  const projectResult = await projectForChange(c.env.STATE, change, logger);
  if (!projectResult.success) {
    if (projectResult.error.code === "NOT_FOUND") {
      return { response: notFound("Project", change.project) };
    }
    logger.error("Failed to get project", projectResult.error);
    return { response: internalError(projectResult.error.message) };
  }

  return { change, project: projectResult.data };
}

/**
 * Validate and normalize the optional line-anchor / threading fields of a
 * comment request. Rules:
 * - A line anchor requires BOTH file and line (line: integer >= 1); side
 *   ('old' | 'new') and commitSha are only allowed alongside such an anchor.
 * - A reply (parentCommentId) may not carry its own anchor fields — it
 *   inherits the thread's anchor. Replies to replies are flattened onto the
 *   thread root (single-level threads), mirroring the parent's own anchor.
 * - The parent must exist and belong to the same change.
 */
async function resolveCommentAnchor(
  db: D1Database,
  logger: Logger,
  changeId: string,
  body: {
    file?: unknown;
    line?: unknown;
    side?: unknown;
    commitSha?: unknown;
    parentCommentId?: unknown;
  },
): Promise<{ anchor: CommentAnchor } | { response: Response }> {
  const hasAnchorInput =
    body.file !== undefined ||
    body.line !== undefined ||
    body.side !== undefined ||
    body.commitSha !== undefined;

  if (body.parentCommentId !== undefined) {
    if (typeof body.parentCommentId !== "string" || !body.parentCommentId.trim()) {
      return { response: badRequest("parentCommentId must be a non-empty string") };
    }
    if (hasAnchorInput) {
      return {
        response: badRequest("a reply inherits its thread's anchor; omit file/line/side/commitSha"),
      };
    }
    const parentResult = await getComment(db, logger, body.parentCommentId.trim());
    if (!parentResult.success) {
      if (parentResult.error.code === "NOT_FOUND") {
        return { response: badRequest("parentCommentId must reference a comment on this change") };
      }
      return { response: internalError(parentResult.error.message) };
    }
    const parent = parentResult.data;
    if (parent.changeId !== changeId) {
      return { response: badRequest("parentCommentId must reference a comment on this change") };
    }
    return {
      anchor: {
        // Flatten reply-to-reply onto the thread root; inherit its anchor
        // (a reply's anchor always equals its root's, by induction).
        parentCommentId: parent.parentCommentId ?? parent.id,
        ...(parent.file !== undefined ? { file: parent.file } : {}),
        ...(parent.line !== undefined ? { line: parent.line } : {}),
        ...(parent.side !== undefined ? { side: parent.side } : {}),
        ...(parent.commitSha !== undefined ? { commitSha: parent.commitSha } : {}),
      },
    };
  }

  if (!hasAnchorInput) return { anchor: {} };

  if (typeof body.file !== "string" || !body.file.trim()) {
    return { response: badRequest("a line comment requires both file and line") };
  }
  const line = typeof body.line === "string" && body.line.trim() ? Number(body.line) : body.line;
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) {
    return { response: badRequest("line must be an integer >= 1") };
  }
  let side: "old" | "new" | undefined;
  if (body.side !== undefined && body.side !== "") {
    if (body.side !== "old" && body.side !== "new") {
      return { response: badRequest("side must be 'old' or 'new'") };
    }
    side = body.side;
  }
  let commitSha: string | undefined;
  if (body.commitSha !== undefined && body.commitSha !== "") {
    if (typeof body.commitSha !== "string" || !body.commitSha.trim()) {
      return { response: badRequest("commitSha must be a non-empty string") };
    }
    commitSha = body.commitSha.trim();
  }

  return {
    anchor: {
      file: body.file.trim(),
      line,
      ...(side !== undefined ? { side } : {}),
      ...(commitSha !== undefined ? { commitSha } : {}),
    },
  };
}

// POST /api/changes/:id/comments — Add a comment
app.post("/changes/:id/comments", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentId = c.get("agentId");
  const agentOwnerId = c.get("agentOwnerId");
  if (!userId && !agentId) return unauthorized("Authentication required");

  const loaded = await loadChangeAndProject(c, logger);
  if ("response" in loaded) return loaded.response;
  const { change, project } = loaded;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return notFound("Change", change.id);
  }

  let body: {
    body?: unknown;
    file?: unknown;
    line?: unknown;
    side?: unknown;
    commitSha?: unknown;
    parentCommentId?: unknown;
  };
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const parsed = await readJsonWithLimit<typeof body>(c, MAX_COMMENT_BODY_BYTES, logger).catch(
      () => ({}),
    );
    if (parsed instanceof Response) return parsed;
    body = parsed;
  } else {
    const form = await c.req.parseBody();
    body = {
      body: form.body,
      file: form.file,
      line: form.line,
      side: form.side,
      commitSha: form.commitSha,
      parentCommentId: form.parentCommentId,
    };
  }

  if (typeof body.body !== "string" || !body.body.trim()) {
    return badRequest("body is required");
  }

  const anchorResult = await resolveCommentAnchor(c.env.DB, logger, change.id, body);
  if ("response" in anchorResult) return anchorResult.response;

  const commentResult = await addComment(c.env.DB, logger, {
    changeId: change.id,
    authorType: agentId ? "agent" : "user",
    authorId: agentId ?? userId ?? "unknown",
    body: body.body.trim().slice(0, MAX_COMMENT_LENGTH),
    ...anchorResult.anchor,
  });
  if (!commentResult.success) {
    return internalError(commentResult.error.message);
  }

  const actor: EventActor = agentId
    ? { type: "agent", id: agentId }
    : { type: "user", ...(userId !== undefined ? { id: userId } : {}) };
  await emitEvent(
    c.env.DB,
    c.env.EVENTS_QUEUE,
    { type: "change.commented", project: change.project, changeId: change.id },
    actor,
    logger,
    change.projectId ?? project.id,
  );

  if (!contentType.includes("application/json")) {
    return c.redirect(`/changes/${change.id}`, 302);
  }
  return created({ comment: commentResult.data });
});

// GET /api/changes/:id/comments — List comments
app.get("/changes/:id/comments", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");

  const loaded = await loadChangeAndProject(c, logger);
  if ("response" in loaded) return loaded.response;
  const { change, project } = loaded;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return notFound("Change", change.id);
  }

  const commentsResult = await listComments(c.env.DB, logger, change.id);
  if (!commentsResult.success) {
    return internalError(commentsResult.error.message);
  }
  // Ordered by created_at with parentCommentId included, so callers can
  // reconstruct threads (roots in order, replies grouped under their root).
  return ok({ comments: commentsResult.data });
});

// POST /api/changes/:id/comments/:commentId/resolve|unresolve — Toggle a
// thread root's resolution state. Allowed for project writers or the
// comment's author.
async function handleResolveToggle(
  c: Context<{ Bindings: Env }>,
  resolved: boolean,
): Promise<Response> {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentId = c.get("agentId");
  const agentOwnerId = c.get("agentOwnerId");
  if (!userId && !agentId) return unauthorized("Authentication required");

  const loaded = await loadChangeAndProject(c, logger);
  if ("response" in loaded) return loaded.response;
  const { change, project } = loaded;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return notFound("Change", change.id);
  }

  const commentId = c.req.param("commentId") ?? "";
  const commentResult = await getComment(c.env.DB, logger, commentId);
  if (!commentResult.success) {
    if (commentResult.error.code === "NOT_FOUND") return notFound("Comment", commentId);
    return internalError(commentResult.error.message);
  }
  const comment = commentResult.data;
  if (comment.changeId !== change.id) return notFound("Comment", commentId);
  if (comment.parentCommentId !== undefined) {
    return badRequest("Only a thread root can be resolved; resolve the root comment");
  }

  const isAuthor =
    (comment.authorType === "user" && userId !== undefined && comment.authorId === userId) ||
    (comment.authorType === "agent" && agentId !== undefined && comment.authorId === agentId);
  if (
    !isAuthor &&
    !(await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))
  ) {
    return refuseProjectAccess(credentialBindingFrom(c), project, () =>
      notFound("Change", change.id),
    );
  }

  const updateResult = await setCommentResolved(c.env.DB, logger, comment.id, resolved);
  if (!updateResult.success) {
    return internalError(updateResult.error.message);
  }

  const contentType = c.req.header("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return c.redirect(`/changes/${change.id}`, 302);
  }
  const updated: ChangeComment = { ...comment, resolved };
  return ok({ comment: updated });
}

app.post("/changes/:id/comments/:commentId/resolve", (c) => handleResolveToggle(c, true));
app.post("/changes/:id/comments/:commentId/unresolve", (c) => handleResolveToggle(c, false));

// POST /api/changes/:id/reviews — Submit a human review verdict
app.post("/changes/:id/reviews", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  // Reviews are a human gate by design: agent tokens cannot approve work.
  const userId = c.get("userId");
  if (!userId) return unauthorized("Only authenticated users can review changes");

  const loaded = await loadChangeAndProject(c, logger);
  if ("response" in loaded) return loaded.response;
  const { change, project } = loaded;

  if (!(await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId)))
    return refuseProjectAccess(credentialBindingFrom(c), project, () =>
      notFound("Change", change.id),
    );

  // Refuse a review verdict while the project is being deleted (it resurrects
  // change_reviews rows and wedges the cascade). Best-effort; verifier re-run backs it.
  if (await isTargetDeleting(c.env, project, logger)) {
    return c.json({ error: "Project is being deleted", code: "TARGET_DELETING" }, 409);
  }

  if (!REVIEWABLE_STATUSES.includes(change.status)) {
    return badRequest(`Cannot review a ${change.status} change`);
  }

  let body: { verdict?: unknown; comment?: unknown };
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const parsed = await readJsonWithLimit<typeof body>(c, MAX_REVIEW_BODY_BYTES, logger).catch(
      () => ({}),
    );
    if (parsed instanceof Response) return parsed;
    body = parsed;
  } else {
    const form = await c.req.parseBody();
    body = { verdict: form.verdict, comment: form.comment };
  }

  if (
    body.verdict !== "approve" &&
    body.verdict !== "request_changes" &&
    body.verdict !== "comment"
  ) {
    return badRequest("verdict must be 'approve', 'request_changes', or 'comment'");
  }
  const verdict: ReviewVerdict = body.verdict;

  // No approvals while a run is pending (#412). Nothing pins the revision the
  // reviewer is looking at until the run records `evaluatedSha` — on a first
  // run there is no pin at all — so an approval given now could be counted
  // toward requiredApprovals for a later workspace tip the run evaluated and
  // the reviewer never saw. Blocking verdicts and comments stay allowed: they
  // can only stop a merge.
  if (verdict === "approve" && change.status === "evaluating") {
    return c.json(
      {
        error: "Evaluation is still pending; approve once it has finished",
        code: "EVALUATION_PENDING",
      },
      409,
    );
  }

  // An approval is the human half of the merge gate (`merge.requiredApprovals`),
  // so it must be made by the human, not by software acting for them. Scoped
  // API tokens and OAuth grants (MCP clients, `stratum login`) are exactly the
  // credentials agents are handed: an agent holding one would otherwise approve
  // the change it just wrote. They may still request changes or comment, which
  // can only block. Same rule, same helper, as minting agent tokens (#376).
  if (verdict === "approve" && cannotMintLegacyCredential(c)) {
    logger.warn("Approval refused - delegated credential", {
      changeId: change.id,
      via: c.get("oauthGrantId") !== undefined ? "oauth_grant" : "api_token",
    });
    return c.json(
      {
        error:
          "Approving a change requires a signed-in browser session: approve in the browser. " +
          "API tokens and OAuth grants (MCP clients, the CLI) can request changes or comment, but not approve.",
        code: "SESSION_REQUIRED",
        approveUrl: `/changes/${change.id}`,
      },
      403,
    );
  }
  const comment =
    typeof body.comment === "string" && body.comment.trim()
      ? body.comment.trim().slice(0, MAX_COMMENT_LENGTH)
      : undefined;
  if (verdict === "comment" && comment === undefined) {
    return badRequest("a comment-only review requires a comment");
  }

  // A comment-only review's body lands in the append-only discussion (not in
  // the verdict row) so it survives even when the reviewer already has an
  // approve/request_changes verdict, which submitReview leaves untouched.
  if (verdict === "comment" && comment !== undefined) {
    const commentResult = await addComment(c.env.DB, logger, {
      changeId: change.id,
      authorType: "user",
      authorId: userId,
      body: comment,
    });
    if (!commentResult.success) {
      return internalError(commentResult.error.message);
    }
    // The row is an ordinary discussion comment, so it has to announce itself
    // the same way POST /changes/:id/comments does — activity feeds and webhook
    // subscribers key on change.commented and would otherwise never see it.
    await emitEvent(
      c.env.DB,
      c.env.EVENTS_QUEUE,
      { type: "change.commented", project: change.project, changeId: change.id },
      { type: "user", id: userId },
      logger,
      change.projectId ?? project.id,
    );
  }

  // Each verdict is written together with its effect on the change, in one
  // transaction keyed on the row as it is then — not on the status read above,
  // which a run starting or finishing meanwhile can make stale (#412).
  const reviewComment = verdict !== "comment" && comment !== undefined ? { comment } : {};
  let review: ChangeReview;
  let newStatus: Change["status"] = change.status;
  if (verdict === "approve") {
    const approved = await submitApproval(c.env.DB, logger, {
      changeId: change.id,
      reviewerId: userId,
      ...reviewComment,
      seen: {
        status: change.status,
        ...(change.evalRunId !== undefined ? { evalRunId: change.evalRunId } : {}),
        ...(change.evaluatedSha !== undefined ? { evaluatedSha: change.evaluatedSha } : {}),
        ...(change.baseSha !== undefined ? { baseSha: change.baseSha } : {}),
      },
    });
    if (!approved.success) return internalError(approved.error.message);
    if (!approved.data.applied) {
      // The change moved between the read and the write: an evaluation began
      // or finished, or its state changed. Approving what is there now would
      // approve something this reviewer did not look at.
      const current = await getChange(c.env.DB, logger, change.id);
      const evaluating = current.success && current.data.status === "evaluating";
      return c.json(
        evaluating
          ? {
              error: "Evaluation is still pending; approve once it has finished",
              code: "EVALUATION_PENDING",
            }
          : {
              error: "The change was updated while you were reviewing it; reload and review again",
              code: "REVIEW_STALE",
            },
        409,
      );
    }
    review = approved.data.review;
    newStatus = "approved";
  } else if (verdict === "request_changes") {
    const requested = await submitChangesRequested(c.env.DB, logger, {
      changeId: change.id,
      reviewerId: userId,
      ...reviewComment,
    });
    if (!requested.success) return internalError(requested.error.message);
    if (!requested.data.applied) {
      return badRequest("This change can no longer be reviewed");
    }
    review = requested.data.review;
    // `evaluating` when a run is pending: the run lands on needs_changes.
    newStatus = requested.data.status ?? "needs_changes";
  } else {
    const reviewResult = await submitReview(c.env.DB, logger, {
      changeId: change.id,
      reviewerId: userId,
      verdict,
    });
    if (!reviewResult.success) {
      return internalError(reviewResult.error.message);
    }
    review = reviewResult.data;
  }

  await emitEvent(
    c.env.DB,
    c.env.EVENTS_QUEUE,
    { type: "change.reviewed", project: change.project, changeId: change.id, verdict },
    { type: "user", id: userId },
    logger,
    change.projectId ?? project.id,
  );

  if (!contentType.includes("application/json")) {
    return c.redirect(`/changes/${change.id}`, 302);
  }
  return created({ review, changeStatus: newStatus });
});

// GET /api/changes/:id/reviews — List reviews
app.get("/changes/:id/reviews", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");

  const loaded = await loadChangeAndProject(c, logger);
  if ("response" in loaded) return loaded.response;
  const { change, project } = loaded;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return notFound("Change", change.id);
  }

  const reviewsResult = await listReviews(c.env.DB, logger, change.id);
  if (!reviewsResult.success) {
    return internalError(reviewsResult.error.message);
  }
  return ok({ reviews: reviewsResult.data });
});

// POST /api/changes/:id/review-findings/:findingKey/feedback — Mark one AI
// review finding Useful or Wrong (SI-263). One vote per person or agent per
// finding; a second vote replaces the first. Needs write access: the votes
// measure review precision, and only people who could act on a finding judge
// it. The key is `<eval run id>.<index in that run's issues>`.
app.post("/changes/:id/review-findings/:findingKey/feedback", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentId = c.get("agentId");
  const agentOwnerId = c.get("agentOwnerId");
  if (!userId && !agentId) return unauthorized("Authentication required");

  const loaded = await loadChangeAndProject(c, logger);
  if ("response" in loaded) return loaded.response;
  const { change, project } = loaded;

  const binding = credentialBindingFrom(c);
  if (!(await canReadProject(c.env.DB, project, binding, userId, agentOwnerId))) {
    return notFound("Change", change.id);
  }
  if (!(await canWriteProject(c.env.DB, project, binding, userId, agentOwnerId))) {
    return forbidden("Marking a review finding needs write access to the project");
  }

  const key = c.req.param("findingKey");
  const parsedKey = parseFindingKey(key);
  if (parsedKey === null) return notFound("Review finding", key);

  let body: { verdict?: unknown; note?: unknown };
  const contentType = c.req.header("content-type") ?? "";
  const isJson = contentType.includes("application/json");
  if (isJson) {
    const parsed = await readJsonWithLimit<unknown>(c, MAX_FEEDBACK_BODY_BYTES, logger).catch(
      () => ({}),
    );
    if (parsed instanceof Response) return parsed;
    // `null`, an array or a bare value is not a request: read it as no fields.
    body =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as typeof body)
        : {};
  } else {
    // The page's forms, under the same size cap as JSON.
    const form = await readFormWithLimit(c, MAX_FEEDBACK_BODY_BYTES, logger);
    if (form instanceof Response) return form;
    body = { verdict: form.get("verdict") ?? undefined, note: form.get("note") ?? undefined };
  }

  if (body.verdict !== "useful" && body.verdict !== "wrong") {
    return badRequest("verdict must be 'useful' or 'wrong'");
  }
  const verdict: FindingVerdict = body.verdict;
  if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
    return badRequest("note must be a string");
  }
  const note = typeof body.note === "string" ? normalizeFeedbackNote(body.note) : undefined;
  if (note !== undefined && verdict !== "wrong") {
    return badRequest("a note goes with a 'wrong' verdict only");
  }

  const runsResult = await listEvalRuns(c.env.DB, logger, change.id);
  if (!runsResult.success) return internalError(runsResult.error.message);
  // Only an AI review's findings take a mark: other evaluators' lines would
  // skew the precision the marks measure.
  const run = runsResult.data.find(
    (candidate) => candidate.id === parsedKey.runId && candidate.evaluatorType === "llm",
  );
  const issue = run?.issues?.[parsedKey.index];
  if (run === undefined || issue === undefined || !isFindingLine(issue)) {
    return notFound("Review finding", key);
  }

  const vote = await recordFindingFeedback(c.env.STATE, {
    changeId: change.id,
    findingKey: key,
    voter: agentId ? { type: "agent", id: agentId } : { type: "user", id: userId ?? "unknown" },
    verdict,
    ...(note !== undefined ? { note } : {}),
    model: run.llmModel ?? run.review?.model ?? null,
    verify: run.review?.verified === true,
  });
  // The key was parsed above and the voter is signed in, so both are set; a
  // vote the storage refuses is answered like a key that names no finding.
  if (vote === null) return notFound("Review finding", key);
  logger.info("Review finding marked", {
    event: "review_finding_feedback",
    changeId: change.id,
    findingKey: key,
    verdict,
  });

  if (!isJson) {
    return c.redirect(`/changes/${change.id}#finding-${key}`, 302);
  }
  return ok({ feedback: { ...vote, finding: issue } });
});

/** Marks one listing returns by default, and at most (each Wrong mark is one KV read for its note). */
const DEFAULT_FEEDBACK_LIST_LIMIT = 100;
const MAX_FEEDBACK_LIST_LIMIT = 200;
/** Change ids per D1 query when narrowing marks to the project (D1 binds at most 100). */
const CHANGE_ID_CHUNK = 50;

/** A calendar date, `YYYY-MM-DD`, that exists. */
function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Where a page of marks ended: the last mark's place in the listing's order. */
interface FeedbackCursor {
  at: string;
  changeId: string;
  findingKey: string;
}

/** The longest cursor taken back: three short fields, base64url. */
const MAX_FEEDBACK_CURSOR_CHARS = 1024;

/** Plain code-unit order, the same on every runtime (unlike localeCompare). */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The listing's order: when the mark was cast, then its change, then its finding. */
function compareMarks(a: FeedbackCursor, b: FeedbackCursor): number {
  return (
    compareText(a.at, b.at) ||
    compareText(a.changeId, b.changeId) ||
    compareText(a.findingKey, b.findingKey)
  );
}

/** A cursor as the route hands it out: base64url of the JSON of the last mark's place. */
function encodeFeedbackCursor(mark: FeedbackCursor): string {
  const json = JSON.stringify({
    at: mark.at,
    changeId: mark.changeId,
    findingKey: mark.findingKey,
  });
  let binary = "";
  for (const byte of new TextEncoder().encode(json)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * A cursor this route handed out, or null for anything else. It only says
 * where in the project's own, already narrowed listing to start, so a forged
 * one can skip marks but never reach another project's.
 */
function decodeFeedbackCursor(raw: string): FeedbackCursor | null {
  if (raw.length > MAX_FEEDBACK_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  let parsed: unknown;
  try {
    const base64 = raw.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const fields = parsed as Record<string, unknown>;
  if (Object.keys(fields).sort().join(",") !== "at,changeId,findingKey") return null;
  const { at, changeId, findingKey } = fields;
  if (typeof at !== "string" || typeof changeId !== "string" || typeof findingKey !== "string") {
    return null;
  }
  if (at.length > 64 || Number.isNaN(Date.parse(at))) return null;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(changeId)) return null;
  if (parseFindingKey(findingKey) === null) return null;
  return { at, changeId, findingKey };
}

/** Whether a change is the project's, by its id or either legacy form of its name. */
function changeInProject(change: Change, project: ProjectEntry): boolean {
  if (change.projectId !== undefined) return change.projectId === project.id;
  return change.project === project.id || change.project === project.name;
}

// GET /api/projects/:namespace/:slug/review-findings/feedback — The Useful and
// Wrong marks on the project's AI review findings (SI-320), oldest first, for
// turning into review eval candidates. Only the project's writers see marks,
// as on the change page, so it needs write access to the project; a read-only
// token of a writer is enough, since this is a GET. Voter ids are never
// returned. `since` (YYYY-MM-DD) keeps marks cast on or after that day.
// `after` is the `nextCursor` of the page before, so a caller pages through
// every mark however many share a day or a second.
app.get("/projects/:namespace/:slug/review-findings/feedback", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  const agentId = c.get("agentId");
  const agentOwnerId = c.get("agentOwnerId");
  if (!userId && !agentId) return unauthorized("Authentication required");

  const namespace = c.req.param("namespace");
  const ref = `${namespace.startsWith("@") ? namespace : `@${namespace}`}/${c.req.param("slug")}`;
  const projectResult = await getProject(c.env.STATE, ref, logger);
  if (!projectResult.success) {
    if (projectResult.error.code === "NOT_FOUND") return notFound("Project", ref);
    logger.error("Failed to get project", projectResult.error);
    return internalError(projectResult.error.message);
  }
  const project = projectResult.data;
  const binding = credentialBindingFrom(c);
  if (!(await canReadProject(c.env.DB, project, binding, userId, agentOwnerId))) {
    return notFound("Project", ref);
  }
  if (!(await canWriteProject(c.env.DB, project, binding, userId, agentOwnerId))) {
    return forbidden("Reading review finding marks needs write access to the project");
  }

  const since = c.req.query("since");
  if (since !== undefined && !isIsoDate(since)) {
    return badRequest("since must be a date, YYYY-MM-DD");
  }
  const rawLimit = c.req.query("limit");
  const limit = rawLimit === undefined ? DEFAULT_FEEDBACK_LIST_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FEEDBACK_LIST_LIMIT) {
    return badRequest(`limit must be a whole number from 1 to ${MAX_FEEDBACK_LIST_LIMIT}`);
  }
  const rawAfter = c.req.query("after");
  const after = rawAfter === undefined ? undefined : decodeFeedbackCursor(rawAfter);
  if (after === null) return badRequest("after must be a cursor this route returned");

  const { votes, complete } = await listFindingFeedbackSince(c.env.STATE, since ?? "");
  const changeIds = [...new Set(votes.map((vote) => vote.changeId))];
  const inProject = new Set<string>();
  for (let i = 0; i < changeIds.length; i += CHANGE_ID_CHUNK) {
    const result = await getChangesByIds(c.env.DB, logger, changeIds.slice(i, i + CHANGE_ID_CHUNK));
    if (!result.success) return internalError(result.error.message);
    for (const change of result.data) {
      if (changeInProject(change, project)) inProject.add(change.id);
    }
  }
  const ours = votes
    .filter(
      (vote) =>
        inProject.has(vote.changeId) && (after === undefined || compareMarks(vote, after) > 0),
    )
    .sort(compareMarks);
  // Votes from different people on one finding can share a place in the order;
  // a page never ends between them, so starting strictly after the cursor skips
  // none. Such a run is a handful of votes, so the page stays near `limit`.
  let end = Math.min(limit, ours.length);
  while (
    end < ours.length &&
    compareMarks(ours[end - 1] as FeedbackCursor, ours[end] as FeedbackCursor) === 0
  ) {
    end++;
  }
  const page = ours.slice(0, end);
  const hasMore = ours.length > end;
  const last = page.at(-1);
  const marks = await Promise.all(
    page.map(async (vote) => {
      const note = vote.verdict === "wrong" ? await readFeedbackNote(c.env.STATE, vote) : undefined;
      return {
        changeId: vote.changeId,
        findingKey: vote.findingKey,
        verdict: vote.verdict,
        at: vote.at,
        voterType: vote.voter.type,
        ...(note !== undefined ? { note } : {}),
      };
    }),
  );
  logger.info("Review finding marks listed", { projectId: project.id, count: marks.length });
  return ok({
    project: `${project.namespace}/${project.slug}`,
    projectId: project.id,
    since: since ?? null,
    marks,
    hasMore,
    nextCursor: hasMore && last !== undefined ? encodeFeedbackCursor(last) : null,
    complete,
  });
});

export { app as reviewsRouter };
