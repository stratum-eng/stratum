import type { Context } from "hono";
import { Hono } from "hono";
import { contextStorage } from "hono/context-storage";
import { routePath } from "hono/route";
import { newAccountTelemetryOptOut } from "./analytics/consent";
import { trackerForRequest } from "./analytics/tracker";
import { githubWebhookRouter } from "./github/webhooks";
import { analyticsMiddleware } from "./middleware/analytics";
import { authMiddleware } from "./middleware/auth";
import { configGuardMiddleware } from "./middleware/config-guard";
import { csrfMiddleware } from "./middleware/csrf";
import { htmlErrorPagesMiddleware } from "./middleware/html-errors";
import { movedProjectMiddleware } from "./middleware/moved-project";
import { orgCredentialRefusalMiddleware } from "./middleware/org-credential-refusal";
import { orgIpAllowlistMiddleware } from "./middleware/org-ip-allowlist";
import { orgSecondFactorMiddleware } from "./middleware/org-second-factor";
import { orgTokenLifetimeMiddleware } from "./middleware/org-token-lifetime";
import { rateLimitMiddleware } from "./middleware/rate-limit";
import { requestIdMiddleware } from "./middleware/request-id";
import { securityHeadersMiddleware, setHtmlSecurityHeaders } from "./middleware/security-headers";
import { sourceOfferMiddleware } from "./middleware/source-offer";
import { webAnalyticsMiddleware } from "./middleware/web-analytics";
import { handleDeployQueue } from "./queue/deploy-queue";
import { handleEvaluationQueue } from "./queue/evaluation-queue";
import { handleEventQueue } from "./queue/event-consumer";
import type { EventsQueueBody } from "./queue/events";
import { handleImportQueue } from "./queue/import-queue";
import { handleMirrorQueue } from "./queue/mirror-queue";
import { handleReviewQueue } from "./queue/review-queue";
import { adminFlagsRouter } from "./routes/admin-flags";
import { adminInvitesRouter } from "./routes/admin-invites";
import { agentReviewCallbackRouter } from "./routes/agent-reviews";
import { agentSignupRouter } from "./routes/agent-signup";
import { agentsRouter } from "./routes/agents";
import { auditRouter, orgAuditRouter } from "./routes/audit";
import { authRouter } from "./routes/auth";
import { backfillRouter } from "./routes/backfill";
import { backupRouter } from "./routes/backup";
import { bulkImportRouter } from "./routes/bulk-import";
import { changeOverlapsRouter } from "./routes/change-overlaps";
import { changesRouter } from "./routes/changes";
import { changeChecksRouter, checkCallbackRouter } from "./routes/checks";
import { cspReportRouter } from "./routes/csp-report";
import { deletionJobsRouter } from "./routes/deletion-jobs";
import {
  deployCallbackRouter,
  deploymentsRouter,
  projectDeploymentsRouter,
} from "./routes/deployments";
import { emailAuthRouter } from "./routes/email-auth";
import { flagsRouter } from "./routes/flags";
import { NEW_PROJECT_FORM_PATHS, newProjectFormFallback } from "./routes/form-pages";
import { gitHttpRouter } from "./routes/git-http";
import { githubAppRouter } from "./routes/github-app";
import { healthRouter } from "./routes/health";
import { issueImportRouter } from "./routes/issue-import";
import { issuesRouter } from "./routes/issues";
import { legalRouter } from "./routes/legal";
import { loginRouter } from "./routes/login";
import { mcpRouter } from "./routes/mcp";
import { mcpOAuthRouter } from "./routes/mcp-oauth";
import { meAwaitingRouter } from "./routes/me-awaiting";
import { meExportRouter } from "./routes/me-export";
import { meOrgInvitesRouter } from "./routes/me-org-invites";
import { mergeFreezeRouter } from "./routes/merge-freeze";
import { metricsRouter } from "./routes/metrics";
import { mirrorRouter } from "./routes/mirror";
import { notificationUnsubscribeRouter } from "./routes/notification-unsubscribe";
import { oauthSignupRouter } from "./routes/oauth-signup";
import { orgCredentialsRouter } from "./routes/org-credentials";
import { orgDefaultPolicyRouter } from "./routes/org-default-policy";
import { orgInvitesRouter } from "./routes/org-invites";
import { orgInvitesPageRouter } from "./routes/org-invites-page";
import { orgSecurityRouter } from "./routes/org-security";
import { orgSsoRouter } from "./routes/org-sso";
import { orgsRouter } from "./routes/orgs";
import { passkeysRouter } from "./routes/passkeys";
import { policyCheckRouter } from "./routes/policy-check";
import { posthogProxyRouter } from "./routes/posthog-proxy";
import { prFeedbackRouter } from "./routes/pr-feedback";
import { projectApproversRouter } from "./routes/project-approvers";
import { projectSetupRouter } from "./routes/project-setup";
import { projectsRouter } from "./routes/projects";
import { restoreRouter } from "./routes/restore";
import { resyncRouter } from "./routes/resync";
import { reviewsRouter } from "./routes/reviews";
import { scimRouter } from "./routes/scim";
import { securitySettingsRouter } from "./routes/security-settings";
import { sessionRouter } from "./routes/sessions";
import { signupRouter } from "./routes/signup";
import { signupInvitesRouter } from "./routes/signup-invites";
import { ssoRouter } from "./routes/sso";
import { syncRouter } from "./routes/sync";
import { syncManagementRouter } from "./routes/sync-management";
import { twoFactorRouter } from "./routes/two-factor";
import { uiRouter } from "./routes/ui";
import { usersRouter } from "./routes/users";
import { webhooksRouter } from "./routes/webhooks";
import { workspaceCleanupSettingsRouter } from "./routes/workspace-cleanup-settings";
import { workspacesRouter } from "./routes/workspaces";
import { runScheduledJobs } from "./scheduled";
import { mintBrowserSession } from "./services/second-factor";
import { meteredEnv } from "./storage/artifacts-op-meter";
import { setNativeReadSink } from "./storage/native-read-meter";
import { createUser, getUserByEmail } from "./storage/users";
import type {
  Env,
  ImportJobMessage,
  IssueImportJobMessage,
  MessageBatch,
  SyncJobMessage,
} from "./types";
import { fontFileBytes } from "./ui/fonts";
import { notFoundResponse, serverErrorResponse } from "./ui/pages/error";
import { CSS } from "./ui/styles";
import { CSS_VERSION } from "./ui/stylesheet";
import { createLogger } from "./utils/logger";
import {
  installFetchTiming,
  serverTimingMiddleware,
  timedEnv,
  withServerTiming,
} from "./utils/server-timing";

export { MagicLinkRateLimiter } from "./queue/magic-link-limiter";
export { MergeQueue } from "./queue/merge-queue";
export { RepoDO } from "./queue/repo-do";
export { UsageMeter } from "./queue/usage-meter";
export { RepoEventsWorkflow } from "./workflows/repo-events";

const app = new Hono<{ Bindings: Env }>();

/**
 * The matched route pattern for an error, or `"*"` when there is none.
 *
 * `routePath` reads the matched-route registry, which a failure raised before
 * routing (a middleware throwing) never populated. Falling back to the literal
 * `"*"` keeps the concrete path — namespaces, slugs, file paths — out of the
 * export, which is the same guarantee `analyticsMiddleware` makes.
 */
function errorRoute(c: Context<{ Bindings: Env }>): string {
  try {
    // Defaults to `c.req.routeIndex` — the responding handler. See the note in
    // `analyticsMiddleware`: the `-1` form reports the last *registered*
    // matching route, which the `/:namespace/:slug` catch-all always wins.
    return routePath(c) || "*";
  } catch {
    return "*";
  }
}

// Server-Timing (SI-453): GitHub and Artifacts git fetches are timed on the
// request they run for; outside a request the wrapper calls straight through.
installFetchTiming();
// First, so it times every `c.html` render and records the route pattern after
// every other middleware has answered.
app.use("*", serverTimingMiddleware);
// Request-scoped context for code with no handle on it — read by the org
// second-factor check in src/utils/authz.ts (#256).
app.use("*", contextStorage());
app.use("*", securityHeadersMiddleware);
// Registered early so its post-`next()` work sees the final response, after
// every other middleware has had its say. It reads `userId`/`telemetryOptOut`,
// which `authMiddleware` below publishes before this runs. Outermost of the two
// response rewriters, so it builds its replacement `Response` from headers
// `sourceOfferMiddleware` has already set rather than racing it.
app.use("*", webAnalyticsMiddleware);
app.use("*", sourceOfferMiddleware);
app.use("*", configGuardMiddleware);
app.use("*", analyticsMiddleware);
// The workspace routes' request id (SI-372), ahead of auth so a refusal from
// auth, rate limiting or the moved-project check carries it too, and ahead of
// the error pages so the header lands on the page a navigation gets.
// `authMiddleware` logs under the same id.
app.use("/api/workspaces/*", requestIdMiddleware);
// A page navigation that ends on a JSON error gets the branded error page
// instead (SI-23). Ahead of auth so the refusals of every middleware below it
// are covered; behind analytics, which records the status either way.
app.use("*", htmlErrorPagesMiddleware);
app.use("*", authMiddleware);
app.use("*", csrfMiddleware);
// After auth: scopes each org's "require a second factor" policy to that org's
// own resources (#256). Context storage (registered first, below) is how the
// authz helpers read the request without a parameter at every call site.
app.use("*", orgSecondFactorMiddleware);
// After auth, same shape: an org's IP allowlist (#399) binds only that org's
// resources — `/api/orgs/:slug/*` here, org projects through authz.
app.use("*", orgIpAllowlistMiddleware);
// After auth, same shape again: an org's maximum API token lifetime (SI-403).
app.use("*", orgTokenLifetimeMiddleware);
// After auth, same shape again: a credential an org admin refused on the org (SI-439).
app.use("*", orgCredentialRefusalMiddleware);
app.use("*", rateLimitMiddleware());
// After auth: a 404 at the path a project moved away from forwards to its new
// path, for callers who may read it (SI-254).
app.use("*", movedProjectMiddleware);

app.get("/health", (c) => c.json({ status: "ok", service: "stratum" }));

// DEV ONLY: Quick login for local development
app.get("/dev-login", async (c) => {
  const logger = createLogger({ path: c.req.path, method: c.req.method });

  try {
    // Gated on an explicit opt-in flag AND a localhost request host, in a single
    // condition so neither gate can be bypassed independently. The route is inert
    // in staging/production (where DEV_LOGIN_ENABLED is unset) even if a request
    // somehow presents a localhost authority.
    const host = new URL(c.req.url).hostname;
    if (c.env.DEV_LOGIN_ENABLED !== "true" || (host !== "localhost" && host !== "127.0.0.1")) {
      return c.json({ error: "Dev login is not available" }, 403);
    }

    const email = c.req.query("email") || "dev@example.com";

    // Get or create user
    const userResult = await getUserByEmail(c.env.DB, email, logger);
    let userId: string;

    if (!userResult.success) {
      // Nobody is asked anything here, so an instance that asks at signup gets
      // the same opted-out account every other unasked path creates.
      const createResult = await createUser(c.env.DB, email, logger, undefined, {
        telemetryOptOut: newAccountTelemetryOptOut(c.env, false),
      });
      if (!createResult.success) {
        logger.error("Failed to create user", undefined, { email });
        return c.json({ error: "Failed to create user" }, 500);
      }
      userId = createResult.data.user.id;
      logger.info("Dev login: Created new user", { userId });
    } else {
      // Parity with the real login flows: no session mint for a disabled or
      // deleting account, even behind the localhost dev gate.
      if (userResult.data.disabledAt || userResult.data.deletingAt) {
        logger.warn("Dev login refused — account disabled", { userId: userResult.data.id });
        return c.json({ error: "Account is disabled" }, 403);
      }
      userId = userResult.data.id;
      logger.info("Dev login: Using existing user", { userId });
    }

    // Minted like every other browser session, so an org's "Require SSO for
    // verified domains" (SI-411) applies here too: a refused sign-in is sent
    // to the org's SSO page and gets no cookie.
    const redirectTo = c.req.query("redirect") || "/";
    const minted = await mintBrowserSession(c, logger, {
      userId,
      method: "dev-login",
      rememberMe: true,
      redirectTo,
    });
    if (!minted.success) {
      logger.error("Failed to create session", minted.error, { userId });
      return c.json({ error: "Failed to create session" }, 500);
    }
    return c.redirect(minted.data);
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    logger.error("Dev login error", error);
    return c.json({ error: "Dev login failed", details: error.message }, 500);
  }
});

// Mounted before uiRouter, whose `/:namespace/:slug` catch-all is registered
// last and would otherwise swallow these paths.
app.route("/_ph", posthogProxyRouter);

app.get("/ui.css", (c) => {
  // Pages link `?v=<content hash>`, so that URL's content can never change and
  // is cached for a year without revalidation. Any other request (an old page,
  // a hand-typed URL) gets a short TTL instead: it may be about to change.
  const versioned = c.req.query("v") === CSS_VERSION;
  return c.text(CSS, 200, {
    "Content-Type": "text/css; charset=UTF-8",
    "Cache-Control": versioned ? "public, max-age=31536000, immutable" : "public, max-age=300",
  });
});

// JetBrains Mono, self-hosted (SI-191). Each file name carries the font's
// release, so its content never changes and is cached for a year.
app.get("/fonts/:file", (c) => {
  const bytes = fontFileBytes(c.req.param("file"));
  if (!bytes) return c.text("Not found", 404);
  return c.body(bytes, 200, {
    "Content-Type": "font/woff2",
    "Cache-Control": "public, max-age=31536000, immutable",
  });
});

// Browsers request /favicon.ico on pages with no <link rel="icon"> (raw JSON
// responses, redirects); serve the same S-mark the layout inlines.
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0d0d0d"/><text x="16" y="23" font-family="monospace" font-size="20" font-weight="700" fill="#7ca9f7" text-anchor="middle">S</text></svg>`;
app.get("/favicon.ico", (c) =>
  c.body(FAVICON_SVG, 200, {
    "Content-Type": "image/svg+xml",
    "Cache-Control": "public, max-age=86400",
  }),
);

// Health check endpoint
app.route("/api/health", healthRouter);

// Admin metrics endpoint
app.route("/api/admin/metrics", metricsRouter);

// Admin audit trail endpoint
app.route("/api/admin/audit", auditRouter);
app.route("/api/admin/backup", backupRouter);
app.route("/api/admin/restore", restoreRouter);
app.route("/api/admin/deletion-jobs", deletionJobsRouter);
app.route("/api/admin/backfill-project-id", backfillRouter);
app.route("/api/admin/signup-invites", signupInvitesRouter);
// Runtime feature flags (SI-264): the instance admin's browser session only.
app.route("/api/admin/flags", flagsRouter);

// Redirects from old /ui/* URLs to new paths (backward compatibility)
app.get("/ui", (c) => c.redirect("/", 301));
app.get("/ui/projects", (c) => c.redirect("/", 301));
app.get("/ui/projects/:name", (c) => {
  const name = c.req.param("name");
  return c.redirect(`/p/${name}`, 301);
});
app.get("/ui/projects/:name/changes", (c) => {
  const name = c.req.param("name");
  return c.redirect(`/p/${name}/changes`, 301);
});
app.get("/ui/projects/:name/workspaces", (c) => {
  const name = c.req.param("name");
  return c.redirect(`/p/${name}/workspaces`, 301);
});
app.get("/ui/changes/:id", (c) => {
  const id = c.req.param("id");
  return c.redirect(`/changes/${id}`, 301);
});

app.route("/auth", authRouter);
// OIDC SSO login flow (picker, /:slug/start, /callback) — same global
// middleware chain as the other auth routes.
app.route("/auth/sso", ssoRouter);
app.route("/auth/email", emailAuthRouter);
app.route("/auth/login", loginRouter);
app.route("/auth/signup", signupRouter);
app.route("/auth/signup/complete", oauthSignupRouter);
app.route("/auth/sessions", sessionRouter);
// Second step of browser sign-in: passkey assertion or recovery code (#256).
app.route("/auth/2fa", twoFactorRouter);
// The new-project form posts to these API routes; a refusal must come back as
// the form, never as JSON (SI-23). Ahead of the routers so it wraps them.
for (const path of NEW_PROJECT_FORM_PATHS) app.use(path, newProjectFormFallback);
app.route("/api/projects", webhooksRouter);
// Before issuesRouter: its `/issues/:number` routes would otherwise see "import".
app.route("/api/projects", issueImportRouter);
app.route("/api/projects", issuesRouter);
// Policy check (SI-229): reads nothing from the project, writes nothing.
app.route("/api/projects", policyCheckRouter);
// Ahead of projectsRouter: both claim /api/projects, and Hono matches in mount
// order, so the narrower :namespace/:slug/{secrets,deployments} paths have to be
// offered first or the broader project routes shadow them.
app.route("/api/projects", projectDeploymentsRouter);
// Push mirror (#417): :namespace/:slug/mirror, ahead of projectsRouter like the above.
app.route("/api/projects", mirrorRouter);
// Break-glass resync (#418): :namespace/:slug/resync, ahead of projectsRouter
// for the same reason. Deliberately NOT mounted in the MCP dispatcher.
app.route("/api/projects", resyncRouter);
// The "Delete finished workspaces" setting (SI-242), ahead of projectsRouter too.
app.route("/api/projects", workspaceCleanupSettingsRouter);
// A project's merge freeze (SI-293), ahead of projectsRouter too. Deliberately
// NOT mounted in the MCP dispatcher: lifting it is a person's act.
app.route("/api/projects", mergeFreezeRouter);
// Who could approve a change today (SI-445): admins only.
app.route("/api/projects", projectApproversRouter);
app.route("/api/projects", projectSetupRouter);
app.route("/api/projects", projectsRouter);
// The CI executor's signed report on a pipeline deployment (#416). Its own
// prefix, like /api/checks: it is outside the surfaces a project- or org-bound
// token may reach, so one is refused before routing.
app.route("/api/deploy-reports", deployCallbackRouter);
// The CI executor's signed report on an agent review (SI-105). Its own prefix
// for the same reason.
app.route("/api/agent-reviews", agentReviewCallbackRouter);
app.route("/api/deployments", deploymentsRouter);
app.route("/api/workspaces", workspacesRouter);
// Ahead of usersRouter, which also claims /api/users (#256).
app.route("/api/users/me/passkeys", passkeysRouter);
app.route("/api/users", usersRouter);
app.route("/api/agent-signup", agentSignupRouter);
app.route("/api/agents", agentsRouter);
app.route("/api", changesRouter);
// Check runs (#414): the authenticated list/re-run routes under /api/changes,
// and the runner's signature-authenticated callback at /api/checks/:id.
app.route("/api", changeChecksRouter);
// Other open changes that edit the same files (SI-59).
app.route("/api", changeOverlapsRouter);
// A promoted change's pull request reviews and comments (SI-238).
app.route("/api", prFeedbackRouter);
app.route("/api/checks", checkCallbackRouter);
app.route("/api", reviewsRouter);
app.route("/api/orgs", orgsRouter);
// An org admin's invites to teammates (SI-239).
app.route("/api/orgs", orgInvitesRouter);
// The signed-in person's own org invites, to join or decline (SI-246).
app.route("/api/me/org-invites", meOrgInvitesRouter);
// What waits on the signed-in person to promote, across their projects (SI-299).
app.route("/api/me/awaiting", meAwaitingRouter);
// A copy of the signed-in person's data as one file (SI-343). Session only.
app.route("/api/me/export", meExportRouter);
// Org SSO admin API (/api/orgs/:slug/sso) — same authMiddleware chain as /api/orgs.
app.route("/api/orgs", orgSsoRouter);
// Org security policy (/api/orgs/:slug/security) — require a second factor (#256).
app.route("/api/orgs", orgSecurityRouter);
// The credentials that reach an org's projects, and revoking one (SI-439) — org admins only.
app.route("/api/orgs", orgCredentialsRouter);
// Org audit log read + NDJSON export (/api/orgs/:slug/audit) — org admins only (#255).
app.route("/api/orgs", orgAuditRouter);
// Org default policy (/api/orgs/:slug/default-policy) — org admins, never agents (SI-388).
app.route("/api/orgs", orgDefaultPolicyRouter);
app.route("/api", syncRouter);
app.route("/api", syncManagementRouter);
app.route("/api/bulk-import", bulkImportRouter);
// SCIM 2.0 Users (#253) — stratum_scim_* bearer only; every handler fails
// closed unless authMiddleware resolved a SCIM connection.
app.route("/scim/v2", scimRouter);
app.route("/api/webhooks/github", githubWebhookRouter);
app.route("/", githubAppRouter);

// The remote MCP endpoint and the OAuth 2.1 authorization server that fronts it
// (#349). Both own absolute paths (/mcp, /oauth/*, /.well-known/oauth-*), so
// they mount at the root — before the UI catch-all, whose /:namespace/:slug
// route would otherwise swallow /.well-known/oauth-protected-resource.
app.route("/", mcpOAuthRouter);
app.route("/", mcpRouter);

// Browsers POST CSP violation reports here; every page's policy names it.
app.route("/", cspReportRouter);

// Git smart-HTTP proxy (clone/fetch). Mount before the UI catch-all so its
// /@ns/slug/{info/refs,git-upload-pack,git-receive-pack} paths resolve here.
app.route("/", gitHttpRouter);

// The sign-up invites page for the instance admin (SI-221), ahead of uiRouter
// and its /:namespace/:slug catch-all.
app.route("/admin/invites", adminInvitesRouter);
// The feature flags page for the instance admin (SI-264), ahead of uiRouter too.
app.route("/admin/flags", adminFlagsRouter);

// An org admin's invites page (SI-244), ahead of uiRouter too.
app.route("/orgs", orgInvitesPageRouter);

// Passkey settings page (#256), ahead of uiRouter and its catch-alls.
app.route("/settings/security", securitySettingsRouter);

// Terms and Privacy (SI-261): 404 until LEGAL_PAGES_ENABLED is "true".
app.route("/", legalRouter);

// The signed link in an opt-in change email (SI-344), ahead of uiRouter's
// /:namespace/:slug catch-all.
app.route("/", notificationUnsubscribeRouter);

// Mount the UI router last: its /:namespace/:slug catch-all would otherwise
// shadow two-segment API paths like GET /api/projects.
app.route("/", uiRouter);

// Browsers get a real 404 page; API paths and non-HTML clients keep the JSON contract.
app.notFound((c) => notFoundResponse(c));
app.onError((err, c) => {
  const logger = c.get("logger") || createLogger({ path: c.req.path, method: c.req.method });
  logger.error(`Unhandled error: ${err.message}`, err instanceof Error ? err : undefined, {
    path: c.req.path,
    method: c.req.method,
  });
  // An unhandled exception never reaches `analyticsMiddleware`'s post-`next()`
  // body — the rejection propagates straight past it to here — so a 500 born
  // this way is invisible in `api_request` entirely. That is the gap this
  // fills, and why it is a distinct event rather than a status code.
  //
  // The message is deliberately absent: exception messages quote their input,
  // which on this codebase means SQL fragments, tokens, and file paths. The
  // constructor name is the bounded part, and the message stays in the log
  // line above where an operator can read it and a third party cannot.
  trackerForRequest(c).capture("error_occurred", {
    route: errorRoute(c),
    method: c.req.method,
    error_type: err instanceof Error ? err.constructor.name : "unknown",
  });
  // Belt-and-suspenders: the middleware registers headers before next(), but the
  // error boundary builds a fresh response, so re-assert the full set here via the
  // shared helper (keeps the 500's CSP identical to the middleware's).
  setHtmlSecurityHeaders(c);
  return serverErrorResponse(c);
});

export default {
  fetch(...args: Parameters<typeof app.fetch>) {
    // Native repository reads are counted on this deployment's own dataset (SI-257).
    const env = args[1] as Partial<Env> | undefined;
    setNativeReadSink(env?.ANALYTICS, env?.STRATUM_ENVIRONMENT);
    // And so are its Artifacts operations, by kind (SI-357).
    const [request, , ctx] = args;
    // Each request times its own D1, Artifacts, GitHub and render work and
    // answers with a Server-Timing header (SI-453).
    return withServerTiming(request, (timing) =>
      app.fetch(request, timedEnv(meteredEnv(env), timing) as Parameters<typeof app.fetch>[1], ctx),
    );
  },
  async scheduled(event: ScheduledEvent, rawEnv: Env, ctx: ExecutionContext) {
    setNativeReadSink(rawEnv.ANALYTICS, rawEnv.STRATUM_ENVIRONMENT);
    const env = meteredEnv(rawEnv);
    const logger = createLogger({ component: "scheduled" });
    runScheduledJobs(event.cron, env, logger, (promise) => ctx.waitUntil(promise));
  },
  async queue(batch: MessageBatch<unknown>, rawEnv: Env, ctx?: ExecutionContext): Promise<void> {
    setNativeReadSink(rawEnv.ANALYTICS, rawEnv.STRATUM_ENVIRONMENT);
    const env = meteredEnv(rawEnv);
    const logger = createLogger({ component: "queue" });

    // Route by queue-name prefix: Cloudflare queues are account-level, so each
    // environment gets its own instance ("stratum-events", "stratum-events-staging")
    // while this one codebase consumes them all.
    const queueName = batch.queue;

    if (queueName.startsWith("stratum-imports")) {
      logger.info("Processing import queue batch", {
        queue: queueName,
        messageCount: batch.messages.length,
      });
      await handleImportQueue(
        batch as MessageBatch<ImportJobMessage | SyncJobMessage | IssueImportJobMessage>,
        env,
      );
    } else if (queueName.startsWith("stratum-events")) {
      await handleEventQueue(batch as MessageBatch<EventsQueueBody>, env);
    } else if (queueName.startsWith("stratum-deploys")) {
      await handleDeployQueue(batch, env);
    } else if (queueName.startsWith("stratum-mirrors")) {
      await handleMirrorQueue(batch, env);
    } else if (queueName.startsWith("stratum-evaluations")) {
      await handleEvaluationQueue(
        batch,
        env,
        ctx ? (promise: Promise<unknown>) => ctx.waitUntil(promise) : undefined,
      );
    } else if (queueName.startsWith("stratum-reviews")) {
      // Optional (SI-33): reviewer jobs, when REVIEW_QUEUE is bound.
      await handleReviewQueue(
        batch,
        env,
        ctx ? (promise: Promise<unknown>) => ctx.waitUntil(promise) : undefined,
      );
    } else {
      // Unknown queue - ack all messages to prevent retries
      logger.warn("Unknown queue", { queue: queueName });
      batch.ackAll();
    }
  },
};
