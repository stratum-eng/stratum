/**
 * Who could approve a change in a project today (SI-445):
 *
 *   GET /api/projects/:namespace/:slug/approvers
 *
 * The people with write access to the project or more, and whether each
 * meets the owning org's sign-in rules for the change page, where approvals
 * are given (see src/services/project-approvers.ts). The cutover preflight
 * (`npm run cutover:check -- preflight`) reads it for its "Second maintainer"
 * box, so a maintainer who can't pass the org's second-factor rule is found
 * before the day, not at step 7.
 *
 * Read-only. Project admins only (the owner, or an owner or admin of the org
 * that owns it), through `isProjectAdmin`, which applies the org's
 * second-factor policy, IP allowlist and token rules to the caller too.
 * Whether a member has a passkey is not for other members, so:
 *
 * - an agent, or a caller with no credential, gets 401 (agents carry no
 *   `userId`, and an agent can't approve anyway);
 * - a member who can see the project but doesn't administer it gets 403;
 * - anyone else, a bound token outside its binding included, gets the same
 *   404 as a missing project.
 */
import { Hono } from "hono";
import { listProjectApprovers } from "../services/project-approvers";
import { getProjectByPath } from "../storage/state";
import type { Env } from "../types";
import {
  credentialBindingFrom,
  isProjectAdmin,
  refuseProjectAccessUnlessVisible,
} from "../utils/authz";
import { internalError, notFound, ok, unauthorized } from "../utils/response";
import { routeLogger } from "./mirror";

const app = new Hono<{ Bindings: Env }>();

app.get("/:namespace/:slug/approvers", async (c) => {
  const logger = routeLogger(c);
  const userId = c.get("userId");
  if (!userId) return unauthorized("Only a signed-in person can list a project's approvers");

  const namespace = c.req.param("namespace");
  const slug = c.req.param("slug");
  const found = await getProjectByPath(c.env.STATE, namespace, slug, logger);
  if (!found.success) {
    if (found.error.code === "NOT_FOUND") return notFound("Project", `${namespace}/${slug}`);
    logger.error("Failed to get project", found.error);
    return internalError("Could not read the project");
  }
  const project = found.data;
  const binding = credentialBindingFrom(c);
  if (!(await isProjectAdmin(c.env.DB, project, binding, userId))) {
    const hidden = () => notFound("Project", `${project.namespace}/${project.slug}`);
    return refuseProjectAccessUnlessVisible(c.env.DB, project, binding, userId, hidden);
  }

  const approvers = await listProjectApprovers(c.env, logger, project, userId);
  if (approvers === null) return internalError("Could not read the project's approvers");
  return ok({ approvers });
});

export { app as projectApproversRouter };
