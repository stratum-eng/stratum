/**
 * `GET /changes/:id/pr-feedback` (SI-238): the reviews, review comments and
 * conversation comments on a promoted change's GitHub pull request, so an
 * agent with no GitHub credential of its own can answer the review.
 *
 * Read access to the project is enough, and agent tokens may call it.
 * Authorized like every other change read: someone who cannot read the
 * project gets the same 404 as for a change that does not exist. Mounted on
 * the public app and for MCP sub-requests (`stratum_get_pr_feedback`).
 */
import { Hono } from "hono";
import { readPullRequestFeedback } from "../github/pr-feedback";
import { getChange } from "../storage/changes";
import { projectForChange } from "../storage/project-for-change";
import type { Env } from "../types";
import { canReadProject, credentialBindingFrom } from "../utils/authz";
import { createLogger } from "../utils/logger";
import { appError, internalError, notFound, ok } from "../utils/response";

const prFeedback = new Hono<{ Bindings: Env }>();

prFeedback.get("/changes/:id/pr-feedback", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });
  const { id } = c.req.param();

  const changeResult = await getChange(c.env.DB, logger, id);
  if (!changeResult.success) {
    if (changeResult.error.code === "NOT_FOUND") return notFound("Change", id);
    return internalError(changeResult.error.message);
  }
  const change = changeResult.data;

  const projectResult = await projectForChange(c.env.STATE, change, logger);
  if (!projectResult.success) {
    if (projectResult.error.code === "NOT_FOUND") return notFound("Change", id);
    return internalError(projectResult.error.message);
  }
  const project = projectResult.data;
  if (
    !(await canReadProject(
      c.env.DB,
      project,
      credentialBindingFrom(c),
      c.get("userId"),
      c.get("agentOwnerId"),
    ))
  ) {
    return notFound("Change", id);
  }

  const feedback = await readPullRequestFeedback(c.env, logger, change, project);
  if (!feedback.success) return appError(feedback.error);
  return ok(feedback.data);
});

export { prFeedback as prFeedbackRouter };
