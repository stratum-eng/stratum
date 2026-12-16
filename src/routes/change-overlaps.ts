/**
 * `GET /changes/:id/overlaps` (SI-59): the other open changes in the change's
 * project whose last evaluated diff touches the same files. Read-only, and
 * authorized like every other change read: someone who cannot read the
 * project gets the same 404 as for a change that does not exist. Mounted on the
 * public app and for MCP sub-requests, where `stratum_get_change` adds it to
 * the change it returns.
 */
import { Hono } from "hono";
import { findOverlappingChanges } from "../storage/change-overlap";
import { getChange } from "../storage/changes";
import { projectForChange } from "../storage/project-for-change";
import type { Env } from "../types";
import { canReadProject, credentialBindingFrom } from "../utils/authz";
import { createLogger } from "../utils/logger";
import { internalError, notFound, ok } from "../utils/response";

const changeOverlaps = new Hono<{ Bindings: Env }>();

changeOverlaps.get("/changes/:id/overlaps", async (c) => {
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
  if (
    !(await canReadProject(
      c.env.DB,
      projectResult.data,
      credentialBindingFrom(c),
      c.get("userId"),
      c.get("agentOwnerId"),
    ))
  ) {
    return notFound("Change", id);
  }

  const overlaps = await findOverlappingChanges(c.env.DB, logger, [id]);
  return ok({ changeId: id, overlaps: overlaps.get(id) ?? [] });
});

export { changeOverlaps as changeOverlapsRouter };
