/**
 * The signed-in person's own org invites (SI-246).
 *
 *   GET /api/me/org-invites   the open invites addressed to this account's email
 *
 * Joining is `POST /api/orgs/:slug/invites/accept`; the dashboard also offers
 * Join and Decline buttons. The list is matched on the account's own email,
 * never a value from the request, so it can't show another person's invites.
 * User credentials only: an agent acting for the account gets 401, as with
 * accepting, because joining an org is the person's own decision.
 */
import { Hono } from "hono";
import { getUser } from "../storage/users";
import type { Env } from "../types";
import { createLogger } from "../utils/logger";
import { internalError, ok } from "../utils/response";
import { myOrgInvites } from "./org-invites";

const app = new Hono<{ Bindings: Env }>();

app.get("/", async (c) => {
  const userId = c.get("userId");
  if (!userId || c.get("agentOwnerId") !== undefined) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const logger = createLogger({ path: c.req.path, method: c.req.method, userId });
  const user = await getUser(c.env.DB, userId, logger);
  if (!user.success) return c.json({ error: "Unauthorized" }, 401);
  try {
    return ok({
      invites: await myOrgInvites(c.env.DB, logger, {
        email: user.data.email,
        githubId: user.data.githubId,
      }),
    });
  } catch (error) {
    logger.error(
      "Could not list the account's org invites",
      error instanceof Error ? error : undefined,
    );
    return internalError("Could not list your invites");
  }
});

export { app as meOrgInvitesRouter };
