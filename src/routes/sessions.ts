import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { authMiddleware } from "../middleware/auth";
import {
  deleteAllUserSessions,
  deleteSessionByStoredId,
  getUserSessions,
  refreshSession,
} from "../storage/sessions";
import type { Env } from "../types";
import { prefersHtml } from "../utils/accept";
import { hashToken } from "../utils/crypto";
import { createLogger } from "../utils/logger";

const app = new Hono<{ Bindings: Env }>();

export { prefersHtml };

// Apply auth middleware to all routes
app.use("*", authMiddleware);

/**
 * POST /auth/sessions/refresh
 * Refresh the current session, extending its expiration. The session named by
 * the cookie must belong to the authenticated caller; any other answers as a
 * missing session (SI-375).
 * Query param: rememberMe=true/false (default: true for 30 days)
 *
 * An org owner's break-glass session (SI-411) is never extended, with or
 * without rememberMe: 403 `SESSION_NOT_EXTENDABLE`, and the session and its
 * cookie are left as they are, to end at their 12-hour expiry.
 */
app.post("/refresh", async (c) => {
  const userId = c.get("userId");

  if (!userId) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId,
  });

  const sessionId = getCookie(c, "stratum_session");
  if (!sessionId) {
    return c.json({ error: "No active session" }, 401);
  }

  // Check remember me preference (default to true for backward compatibility)
  const rememberMe = c.req.query("rememberMe") !== "false";

  logger.debug("Refreshing session", { rememberMe });

  const result = await refreshSession(c.env.DB, sessionId, userId, rememberMe, logger, c.env.STATE);

  if (!result.success) {
    if (result.error.name === "NotFoundError") {
      // Session not found - clear cookie
      deleteCookie(c, "stratum_session", { path: "/" });
      return c.json({ error: "Session not found" }, 401);
    }

    if (result.error.code === "SESSION_EXPIRED") {
      // Session expired - clear cookie
      deleteCookie(c, "stratum_session", { path: "/" });
      return c.json({ error: "Session expired" }, 401);
    }

    if (result.error.code === "SESSION_NOT_EXTENDABLE") {
      // A break-glass session (SI-411): refused, and kept until it expires.
      return c.json(
        {
          error: "This session can't be extended. Sign in again when it ends.",
          code: "SESSION_NOT_EXTENDABLE",
        },
        403,
      );
    }

    if (result.error.code === "SESSION_CHECK_UNAVAILABLE") {
      return c.json(
        {
          error: "The session could not be checked. Try again.",
          code: "SESSION_CHECK_UNAVAILABLE",
        },
        503,
      );
    }

    return c.json({ error: "Failed to refresh session" }, 500);
  }

  // Update cookie with new expiration
  const maxAge = rememberMe ? 2592000 : 86400; // 30 days or 1 day
  setCookie(c, "stratum_session", result.data.id, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    maxAge,
    path: "/",
  });

  logger.info("Session refreshed successfully", { rememberMe });

  return c.json({
    success: true,
    expiresAt: result.data.expiresAt,
    rememberMe,
  });
});

/**
 * DELETE /auth/sessions/all
 * Logout from all devices by deleting all sessions for the user.
 */
app.delete("/all", async (c) => {
  const userId = c.get("userId");

  if (!userId) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId,
  });

  logger.info("Logging out from all devices");

  const result = await deleteAllUserSessions(c.env.DB, userId, logger);

  if (!result.success) {
    logger.error("Failed to logout from all devices");
    return c.json({ error: "Failed to logout from all devices" }, 500);
  }

  // Clear current session cookie
  deleteCookie(c, "stratum_session", { path: "/" });

  logger.info("Logged out from all devices", { deletedCount: result.data });

  return c.json({
    success: true,
    message: `Logged out from ${result.data} device(s)`,
    deletedCount: result.data,
  });
});

/**
 * GET /auth/sessions
 * List all active sessions for the current user.
 */
app.get("/", async (c) => {
  // A person who opens this URL gets the page that lists their sessions; the
  // JSON below is for API clients (SI-23).
  if (prefersHtml(c.req.header("Accept"))) {
    return c.redirect("/settings/security#sessions", 302);
  }

  const userId = c.get("userId");

  if (!userId) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId,
  });

  const result = await getUserSessions(c.env.DB, userId, logger);

  if (!result.success) {
    logger.error("Failed to fetch sessions");
    return c.json({ error: "Failed to fetch sessions" }, 500);
  }

  const currentSessionId = getCookie(c, "stratum_session");
  // session.id is the stored hash; the cookie is raw, so compare against its hash.
  const currentHashed = currentSessionId ? await hashToken(currentSessionId) : undefined;

  // Mark current session and filter out expired ones
  const now = new Date();
  const sessions = result.data
    .filter((session) => new Date(session.expiresAt) > now)
    .map((session) => ({
      id: session.id,
      expiresAt: session.expiresAt,
      isCurrent: session.id === currentHashed,
    }));

  return c.json({
    sessions,
    count: sessions.length,
  });
});

/**
 * DELETE /auth/sessions/:id
 * Delete a specific session (logout from a specific device).
 */
app.delete("/:id", async (c) => {
  const userId = c.get("userId");

  if (!userId) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const sessionIdToDelete = c.req.param("id");
  const currentSessionId = getCookie(c, "stratum_session");

  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
    userId,
  });

  logger.debug("Deleting specific session");

  // The :id comes from the list endpoint, which exposes the STORED (hashed) id —
  // delete by it directly (do not re-hash).
  const result = await deleteSessionByStoredId(c.env.DB, sessionIdToDelete, userId, logger);

  if (!result.success) {
    return c.json({ error: "Failed to delete session" }, 500);
  }

  if (!result.data) {
    // No rows deleted - session not found or doesn't belong to user
    return c.json({ error: "Session not found" }, 404);
  }

  // If deleting the current session, clear the cookie. The listed id is the hash,
  // so compare against the hashed cookie.
  const currentHashed = currentSessionId ? await hashToken(currentSessionId) : undefined;
  if (sessionIdToDelete === currentHashed) {
    deleteCookie(c, "stratum_session", { path: "/" });
    logger.info("Current session deleted, user logged out");
  }

  return c.json({
    success: true,
    message: "Session deleted",
  });
});

export { app as sessionRouter };
