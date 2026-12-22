/**
 * A copy of the signed-in person's data, as one JSON file (SI-343).
 *
 *   GET /api/me/export   the file, served as an attachment
 *
 * Settings → Privacy links here. A browser session only, as on every Settings
 * page: an API token, an agent token or an OAuth grant gets 403, because a
 * credential that leaked must not be able to read the whole account out in one
 * request. A project- or org-bound token never reaches this path
 * (`boundTokenMayReach`).
 *
 * It is a GET, so `csrfMiddleware` (which guards state-changing methods) does
 * not see it, yet it spends the hour's export. A page on another site could
 * otherwise spend it with a link or an image, so a request that the browser
 * says came from another site is refused here, the same rule Settings' forms
 * are held to.
 *
 * One export per account per hour, kept in KV. The file is not cached
 * anywhere (`Cache-Control: no-store`).
 */

import type { Context } from "hono";
import { Hono } from "hono";
import {
  accountExportStream,
  EXPORT_INTERVAL_SECONDS,
  exportRateLimitKey,
  readExportAccount,
} from "../storage/account-export";
import { recordAudit } from "../storage/audit";
import type { Env } from "../types";
import { createLogger, type Logger } from "../utils/logger";
import { internalError } from "../utils/response";

const app = new Hono<{ Bindings: Env }>();

/** `Sec-Fetch-Site` values a browser sends for a request this site started or a typed address. */
const SAME_SITE_FETCHES = new Set(["same-origin", "none"]);

/**
 * Refuse a request the browser marks as coming from another site. `Origin`,
 * when a browser sends one on a GET, must name this host; `Sec-Fetch-Site`
 * must say same-origin or none (a typed address or a bookmark). A client that
 * sends neither, such as curl with a session cookie, is let through, as
 * `enforceSameOrigin` lets through a request whose Origin matches.
 */
function refuseCrossSite(c: Context<{ Bindings: Env }>, logger: Logger): Response | null {
  const origin = c.req.header("Origin");
  if (origin !== undefined) {
    // The whole origin, scheme included: `enforceSameOrigin` compares hosts
    // only, so `http://` on this host would pass it.
    let sameOrigin = false;
    try {
      sameOrigin = new URL(origin).origin === new URL(c.req.url).origin;
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin) {
      logger.warn("Account export rejected - Origin mismatch", {});
      return c.json({ error: "Cross-site request rejected", code: "CSRF" }, 403);
    }
  }
  const site = c.req.header("Sec-Fetch-Site");
  if (site !== undefined && !SAME_SITE_FETCHES.has(site.toLowerCase())) {
    logger.warn("Account export rejected - cross-site request", { site });
    return c.json({ error: "Cross-site request rejected", code: "CSRF" }, 403);
  }
  return null;
}

/** `HH:MM UTC` for a time an hour from `since`, for the refusal's wording. */
function nextExportTime(since: string): string | null {
  const at = Date.parse(since);
  if (Number.isNaN(at)) return null;
  return `${new Date(at + EXPORT_INTERVAL_SECONDS * 1000).toISOString().slice(11, 16)} UTC`;
}

/** `stratum-data-<username>-<YYYY-MM-DD>.json`; the username is `[a-z0-9-]` already. */
function exportFileName(username: string, now: Date): string {
  const safe = username.replace(/[^a-z0-9-]/gi, "") || "account";
  return `stratum-data-${safe}-${now.toISOString().slice(0, 10)}.json`;
}

app.get("/", async (c) => {
  const userId = c.get("userId");
  const isAgent = c.get("agentId") !== undefined || c.get("agentOwnerId") !== undefined;
  if (!userId && !isAgent) return c.json({ error: "Unauthorized" }, 401);
  const logger = createLogger({ path: c.req.path, method: c.req.method, userId });

  if (!userId || isAgent || c.get("authVia") !== "session") {
    logger.warn("Account export rejected - not a session caller", {});
    return c.json(
      {
        error:
          "Downloading your data needs a signed-in browser session. Open Settings and choose Download your data.",
        code: "SESSION_REQUIRED",
      },
      403,
    );
  }

  const crossSite = refuseCrossSite(c, logger);
  if (crossSite) return crossSite;

  let account: Awaited<ReturnType<typeof readExportAccount>>;
  try {
    account = await readExportAccount(c.env.DB, userId);
  } catch (error) {
    logger.error(
      "Account export could not read the account",
      error instanceof Error ? error : undefined,
    );
    return internalError("Your data could not be read. Try again shortly.");
  }
  if (!account) return c.json({ error: "Unauthorized" }, 401);

  // One export an hour. KV is eventually consistent, so two requests in the
  // same second may both pass; that costs a second file, never anyone else's.
  const key = exportRateLimitKey(userId);
  const last = await c.env.STATE.get(key);
  if (last !== null) {
    const after = nextExportTime(last);
    return c.json(
      {
        error: `You can download your data once an hour.${after ? ` Try again after ${after}.` : " Try again later."}`,
        code: "EXPORT_RATE_LIMITED",
      },
      429,
      { "Retry-After": String(EXPORT_INTERVAL_SECONDS) },
    );
  }
  const now = new Date();
  await c.env.STATE.put(key, now.toISOString(), { expirationTtl: EXPORT_INTERVAL_SECONDS });

  await recordAudit(c.env.DB, logger, {
    action: "user.data_exported",
    actorType: "user",
    actorId: userId,
  });

  // A file that fails partway gives the hour back, so the person can try
  // again at once rather than wait for a download they never got.
  const releaseHour = async () => {
    try {
      await c.env.STATE.delete(key);
    } catch {
      // Then the hour runs out on its own.
    }
  };
  return new Response(accountExportStream(c.env, account, logger, { now, onError: releaseHour }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${exportFileName(account.username, now)}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

export { app as meExportRouter };
