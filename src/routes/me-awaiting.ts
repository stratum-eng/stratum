/**
 * What waits on the signed-in person (SI-299).
 *
 *   GET /api/me/awaiting   every change across their projects that only a
 *                          person can promote, longest waiting first
 *
 * The same rows as the `/awaiting` page, so an agent connected as the person
 * can tell them what is waiting. User credentials only: an agent, or an OAuth
 * grant acting as one, gets 401, as on `/api/me/org-invites`. It could not
 * promote these changes, and the list is about the person's own access, not
 * the agent's. A project- or org-bound token never reaches this path
 * (`boundTokenMayReach`).
 */
import { Hono } from "hono";
import { awaitingForViewer } from "../services/awaiting-you";
import { changePageUrl } from "../services/promotion-waiting";
import { getUser } from "../storage/users";
import type { Env } from "../types";
import { credentialBindingFrom } from "../utils/authz";
import { createLogger } from "../utils/logger";
import { internalError, ok } from "../utils/response";

const app = new Hono<{ Bindings: Env }>();

app.get("/", async (c) => {
  const userId = c.get("userId");
  if (!userId || c.get("agentId") !== undefined || c.get("agentOwnerId") !== undefined) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const logger = createLogger({ path: c.req.path, method: c.req.method, userId });
  const user = await getUser(c.env.DB, userId, logger);
  if (!user.success) return c.json({ error: "Unauthorized" }, 401);
  const result = await awaitingForViewer(
    c.env,
    logger,
    { userId, agentId: undefined, agentOwnerId: undefined, binding: credentialBindingFrom(c) },
    user.data,
  );
  if (!result.success) return internalError("Could not list the changes waiting on you");
  return ok({
    changes: result.data.changes.map((change) => ({
      id: change.id,
      title: change.title,
      project: `${change.project.namespace}/${change.project.slug}`,
      reason: change.reason,
      reasonText: change.reasonText,
      waitingSince: change.waitingSince,
      url: changePageUrl(c.env, c.req.url, change.id),
    })),
    count: result.data.changes.length,
    hasMore: result.data.hasMore,
  });
});

export { app as meAwaitingRouter };
