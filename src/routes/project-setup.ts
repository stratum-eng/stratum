/**
 * Dismissing the project page's "Set up this project" card (SI-449):
 *
 *   POST /api/projects/:namespace/:slug/setup/dismiss
 *
 * For the project's admins, people only: the owner of a personal project, or
 * an owner or admin of the org that owns it, through the same check as the
 * mirror and merge-freeze routes, which applies the org's second-factor policy
 * and IP allowlist. Agents carry no `userId` and are refused; a writer who is
 * not an admin is told they lack the role; anyone else gets the same 404 as a
 * missing project. A browser's form post needs a same-origin `Origin`, as every
 * session write does (`src/middleware/csrf.ts`).
 *
 * The dismissal is stored in KV for the project and hides the card for every
 * admin, for good. The page's form is sent back to the project page with a
 * fixed notice code; a JSON caller gets `{ "dismissed": true }`.
 */
import { Hono } from "hono";
import { closeProjectSetup } from "../services/project-setup";
import type { Env } from "../types";
import { internalError, ok } from "../utils/response";
import { requireAdmin, routeLogger, wantsJson } from "./mirror";

const app = new Hono<{ Bindings: Env }>();

app.post("/:namespace/:slug/setup/dismiss", async (c) => {
  const logger = routeLogger(c);
  const access = await requireAdmin(c, logger, "dismiss the project's setup card");
  if ("response" in access) return access.response;
  const { project } = access;
  const back = (code: "dismissed" | "failed") =>
    c.redirect(`/${project.namespace}/${project.slug}?setup=${code}`, 302);
  const json = wantsJson(c);

  try {
    await closeProjectSetup(c.env.STATE, project.id, "dismissed");
  } catch (error) {
    logger.error(
      "Could not dismiss the project setup card",
      error instanceof Error ? error : undefined,
      { projectId: project.id },
    );
    return json ? internalError("Could not dismiss the setup card") : back("failed");
  }
  logger.info("Project setup card dismissed", { projectId: project.id });
  return json ? ok({ dismissed: true }) : back("dismissed");
});

export { app as projectSetupRouter };
