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
import { hashToken } from "../utils/crypto";
import { createLogger } from "../utils/logger";

const app = new Hono<{ Bindings: Env }>();

/** At most this many media ranges of an `Accept` header are read. */
const MAX_ACCEPT_RANGES = 64;

/** A quality value as RFC 9110 writes it: 0 to 1, at most three decimals. */
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/**
 * An `Accept` header's media ranges, each as its `;`-separated parts, split
 * only outside quoted strings: a parameter value may quote a `,` or `;`, and
 * splitting inside it would invent a range. At most {@link MAX_ACCEPT_RANGES}.
 */
function mediaRanges(accept: string): string[][] {
  const ranges: string[][] = [];
  let parts: string[] = [];
  let part = "";
  let quoted = false;
  for (let i = 0; i < accept.length; i++) {
    const ch = accept.charAt(i);
    if (quoted) {
      if (ch === "\\") {
        part += ch + accept.charAt(i + 1);
        i++;
        continue;
      }
      if (ch === '"') quoted = false;
      part += ch;
    } else if (ch === '"') {
      quoted = true;
      part += ch;
    } else if (ch === ";") {
      parts.push(part);
      part = "";
    } else if (ch === ",") {
      parts.push(part);
      ranges.push(parts);
      if (ranges.length >= MAX_ACCEPT_RANGES) return ranges;
      parts = [];
      part = "";
    } else {
      part += ch;
    }
  }
  parts.push(part);
  ranges.push(parts);
  return ranges;
}

/**
 * The quality an `Accept` header gives `mediaType`, and where it first names
 * it at that quality. Only an exact `type/subtype` match counts, as before
 * (a wildcard does not ask for a page). `q` defaults to 1 and `q=0` means not
 * acceptable; only a range's first `q` counts, and a range whose `q` is
 * malformed is ignored rather than guessed at.
 */
function acceptQuality(accept: string, mediaType: string): { q: number; index: number } {
  let best = { q: 0, index: -1 };
  for (const [index, [type = "", ...params]] of mediaRanges(accept).entries()) {
    if (type.trim().toLowerCase() !== mediaType) continue;
    let q = 1;
    let valid = true;
    for (const param of params) {
      const eq = param.indexOf("=");
      const name = (eq === -1 ? param : param.slice(0, eq)).trim().toLowerCase();
      if (name !== "q") continue;
      // The first `q` is the weight; a later one cannot override it. A bare
      // `q` with no value is malformed like any other bad value.
      const value = eq === -1 ? "" : param.slice(eq + 1).trim();
      valid = QVALUE.test(value);
      if (valid) q = Number(value);
      break;
    }
    if (valid && q > best.q) best = { q, index };
  }
  return best;
}

/**
 * Whether an `Accept` header asks for a page rather than JSON: it accepts
 * `text/html` (q above 0), at a higher quality than `application/json`, or at
 * the same quality and named first. Browsers send `text/html` first on a
 * navigation; `fetch` sends a wildcard.
 */
export function prefersHtml(accept: string | undefined): boolean {
  const value = accept ?? "";
  const html = acceptQuality(value, "text/html");
  if (html.q === 0) return false;
  const json = acceptQuality(value, "application/json");
  if (html.q !== json.q) return html.q > json.q;
  return html.index < json.index;
}

// Apply auth middleware to all routes
app.use("*", authMiddleware);

/**
 * POST /auth/session/refresh
 * Refresh the current session, extending its expiration.
 * Query param: rememberMe=true/false (default: true for 30 days)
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

  const result = await refreshSession(c.env.DB, sessionId, rememberMe, logger);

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
 * DELETE /auth/session/all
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
