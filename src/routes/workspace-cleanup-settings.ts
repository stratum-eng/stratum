/**
 * The project's "Delete finished workspaces" setting (SI-242):
 *
 *   POST /api/projects/:namespace/:slug/workspace-cleanup
 *
 * Body: JSON `{ "enabled": true | false }`, or the settings page's form, where
 * a ticked `enabled` box means on. Project admins only, signed in as
 * themselves (an agent credential has no user and is refused), like the other
 * settings-page forms. A form post goes back to the settings page; JSON gets
 * the setting back. Audited as `project.workspace_cleanup_changed`.
 */
import { Hono } from "hono";
import { recordAudit } from "../storage/audit";
import { getProjectByPath, setProject } from "../storage/state";
import type { Env } from "../types";
import { readJsonWithLimit } from "../utils/request-body";
import { badRequest, internalError, ok } from "../utils/response";
import { requireAdmin, routeLogger } from "./mirror";

const app = new Hono<{ Bindings: Env }>();

function isFormPost(c: { req: { header: (name: string) => string | undefined } }): boolean {
  const type = c.req.header("content-type") ?? "";
  return type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data");
}

app.post("/:namespace/:slug/workspace-cleanup", async (c) => {
  const logger = routeLogger(c);
  const access = await requireAdmin(c, logger, "change a project's settings");
  if ("response" in access) return access.response;
  const { project, userId } = access;

  const form = isFormPost(c);
  let enabled: boolean;
  if (form) {
    const body = await c.req.parseBody();
    enabled = body.enabled === "on" || body.enabled === "true";
  } else {
    const body = await readJsonWithLimit<{ enabled?: unknown }>(c, 1024, logger, {
      requireObject: true,
    });
    if (body instanceof Response) return body;
    if (typeof body.enabled !== "boolean") return badRequest("enabled must be true or false");
    enabled = body.enabled;
  }

  // Read again just before the write, so the write keeps every other field as
  // it is now rather than as the access check saw it.
  const current = await getProjectByPath(c.env.STATE, project.namespace, project.slug, logger);
  if (!current.success) return internalError("Could not read the project");
  const saved = await setProject(
    c.env.STATE,
    { ...current.data, deleteFinishedWorkspaces: enabled },
    logger,
  );
  if (!saved.success) return internalError("Could not save the setting");

  await recordAudit(c.env.DB, logger, {
    action: "project.workspace_cleanup_changed",
    actorType: "user",
    actorId: userId,
    subject: project.id,
    project,
    detail: { enabled },
  });

  if (form) {
    return c.redirect(
      `/${project.namespace}/${project.slug}/settings?workspaces=${enabled ? "on" : "off"}#workspaces`,
      302,
    );
  }
  return ok({ deleteFinishedWorkspaces: enabled });
});

export { app as workspaceCleanupSettingsRouter };
