/**
 * Pages that a form's POST handler re-renders itself when it refuses the
 * submission, shared with the GET routes that render them fresh.
 *
 * A refusal used to redirect back with what the user typed in the query
 * string. That let anyone build a link that opened the form already holding
 * values of their choosing — a webhook pointed at their endpoint with every
 * event checked, an import of their repository — one click from being saved by
 * a project admin. So a refused submission is re-rendered directly from the
 * POST, with the user's own values and a 4xx status, the way the settings
 * forms already work; the query string may select an error message by code,
 * but never supplies a value.
 */
import type { Context, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ImportSizeCheck } from "../services/import-size-check";
import { listOrgsForUser } from "../storage/orgs";
import { getUser } from "../storage/users";
import { readWebhookHealth } from "../storage/webhook-health";
import { listDeliveries, listWebhooks } from "../storage/webhooks";
import type { Env, ProjectEntry } from "../types";
import { acceptsHtml } from "../ui/pages/error";
import {
  type NewProjectError,
  type NewProjectFormValues,
  NewProjectPage,
  type ProjectOwnerChoice,
} from "../ui/pages/new-project";
import { type WebhookFormError, type WebhookFormValues, WebhooksPage } from "../ui/pages/webhooks";
import { effectiveOrgAccessLevel } from "../utils/authz";
import { createLogger } from "../utils/logger";

type Logger = ReturnType<typeof createLogger>;

/** The signed-in user as the page chrome shows them, or `null`. */
export async function getCurrentUser(
  c: { get: (key: "userId") => string | undefined; env: { DB: D1Database } },
  logger: Logger,
): Promise<{ id: string; email: string; username: string; displayName?: string } | null> {
  const userId = c.get("userId");
  if (!userId) return null;
  const result = await getUser(c.env.DB, userId, logger);
  if (!result.success) return null;

  const user = result.data;
  // Username is always present - enforced by database schema and validation.
  // The display name rides along so the header shows it on every page, not
  // only on Settings.
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    ...(user.displayName !== undefined ? { displayName: user.displayName } : {}),
  };
}

type FormStatus = ContentfulStatusCode;

/**
 * The organizations the person can create a project in, for the new-project
 * form's Owner select (SI-252): those where they are an owner or admin, or on
 * a team with write. Each is checked with the same rule project creation and
 * import apply (`effectiveOrgAccessLevel`, so an org's second-factor and IP
 * rules count), without recording a refusal: listing is not an attempt. The
 * POST checks again, so this only decides what is offered.
 */
export async function projectOwnerChoices(
  db: D1Database,
  logger: Logger,
  userId: string,
): Promise<ProjectOwnerChoice[]> {
  const orgs = await listOrgsForUser(db, logger, userId);
  if (!orgs.success) return [];
  const levels = await Promise.all(
    orgs.data.map((org) => effectiveOrgAccessLevel(db, org.id, userId, false)),
  );
  return orgs.data
    .filter((_, index) => levels[index] === "write" || levels[index] === "admin")
    .map((org) => ({ slug: org.slug, name: org.name }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * The new-project form, optionally with a refusal and the values the user
 * submitted. `values` must come from the request body being refused, never
 * from the query string (see the module comment).
 */
export async function renderNewProjectPage(
  c: Context<{ Bindings: Env }>,
  logger: Logger,
  form: {
    error?: NewProjectError | undefined;
    values?: NewProjectFormValues;
    /** The import size check that stopped this submission (SI-48). */
    sizeCheck?: ImportSizeCheck;
  } = {},
  status: FormStatus = 200,
): Promise<Response> {
  const user = await getCurrentUser(c, logger);
  const owners = user ? await projectOwnerChoices(c.env.DB, logger, user.id) : [];
  return c.html(
    <NewProjectPage
      user={user}
      owners={owners}
      nonce={c.get("cspNonce") ?? ""}
      error={form.error}
      {...(form.values !== undefined ? { values: form.values } : {})}
      {...(form.sizeCheck !== undefined ? { sizeCheck: form.sizeCheck } : {})}
    />,
    status,
  );
}

/**
 * The webhook management page, optionally with a refused "Add webhook"
 * submission. Callers have already checked the caller may manage the
 * project's webhooks. `values` must come from the refused request body.
 */
export async function renderWebhooksPage(
  c: Context<{ Bindings: Env }>,
  logger: Logger,
  project: ProjectEntry,
  subscribableEvents: string[],
  form: { error?: WebhookFormError | undefined; values?: WebhookFormValues | undefined } = {},
  status: FormStatus = 200,
): Promise<Response | { error: "list-failed" }> {
  const [user, webhooksResult] = await Promise.all([
    getCurrentUser(c, logger),
    listWebhooks(c.env.DB, logger, project.id),
  ]);
  if (!webhooksResult.success) {
    logger.error("Failed to list webhooks", webhooksResult.error);
    return { error: "list-failed" };
  }

  const webhooks = await Promise.all(
    // Strip the signing secret before it reaches the HTML — it is shown once on
    // creation via the JSON API and must never render in the management page.
    webhooksResult.data.map(async ({ secret: _secret, ...webhook }) => {
      const [deliveriesResult, health] = await Promise.all([
        listDeliveries(c.env.DB, logger, webhook.id, 5),
        // Only an inactive webhook can be paused (SI-384); an active one costs no read.
        webhook.active ? null : readWebhookHealth(c.env.STATE, webhook.id),
      ]);
      return {
        webhook,
        deliveries: deliveriesResult.success ? deliveriesResult.data : [],
        ...(health?.pausedAt !== undefined ? { pausedAt: health.pausedAt } : {}),
      };
    }),
  );

  return c.html(
    <WebhooksPage
      project={{
        name: project.name,
        namespace: project.namespace,
        slug: project.slug,
        ...(project.visibility !== undefined ? { visibility: project.visibility } : {}),
      }}
      webhooks={webhooks}
      subscribableEvents={subscribableEvents}
      formError={form.error}
      formValues={form.values}
      user={user}
      nonce={c.get("cspNonce") ?? ""}
    />,
    status,
  );
}

/**
 * What the new-project form shows for a refusal that came back as JSON: the
 * route's own message for a 4xx, which is written for the caller, and fixed
 * copy for a 5xx, whose message can quote internals.
 */
async function newProjectRefusal(
  res: Response,
  importing: boolean,
): Promise<NewProjectError | undefined> {
  if (res.status < 500) {
    try {
      const body: unknown = await res.clone().json();
      if (typeof body === "object" && body !== null && "error" in body) {
        const { error } = body as { error: unknown };
        if (typeof error === "string" && error.trim()) return { message: error };
      }
    } catch {
      // Not JSON after all: use the fixed copy below.
    }
  }
  return {
    message: importing
      ? "The repository could not be imported because of a problem on our side. Try again in a moment."
      : "The project could not be created because of a problem on our side. Try again in a moment.",
  };
}

/** The submitted form's own values, to refill it; never the query string. */
async function submittedValues(c: Context<{ Bindings: Env }>): Promise<NewProjectFormValues> {
  let form: Record<string, unknown> = {};
  try {
    // Hono caches the parsed body, so this reads what the route already read.
    form = await c.req.parseBody();
  } catch {
    // An unreadable body refills nothing.
  }
  const mode = form.mode === "import" || c.req.path.endsWith("/import") ? "import" : "blank";
  const name = typeof form.name === "string" ? form.name : c.req.param("slug");
  return {
    mode,
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof form.url === "string" ? { url: form.url } : {}),
    ...(typeof form.org === "string" && form.org !== "" ? { org: form.org } : {}),
  };
}

/**
 * The routes the new-project form posts to: blank mode, and import mode (its
 * script points the form at the import route). Like the issue forms, the
 * form posts to the API route itself, which redirects a form on success.
 */
export const NEW_PROJECT_FORM_PATHS = [
  "/api/projects",
  "/api/projects/:namespace/:slug/import",
] as const;

/**
 * Wraps the routes the new-project form posts to (SI-23), registered on
 * `NEW_PROJECT_FORM_PATHS` ahead of their routers. The routes already
 * re-render the form for the refusals a person can fix by editing a field;
 * this catches every other way they can end, so a browser never lands on a
 * JSON body: any JSON error (from the route or a middleware after this one)
 * and any thrown error become the form, refilled, with the reason above it.
 * 401 sends the person to sign in. A success, a redirect and an HTML answer
 * pass through untouched, and an API caller (a JSON body, or no
 * `Accept: text/html`) keeps the JSON contract.
 */
export const newProjectFormFallback: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  await next();
  if (c.req.method !== "POST") return;
  const isForm = !(c.req.header("content-type") ?? "").includes("application/json");
  if (!isForm || !acceptsHtml(c)) return;

  const res = c.res;
  const threw = c.error !== undefined;
  const jsonError =
    res.status >= 400 && (res.headers.get("Content-Type") ?? "").includes("application/json");
  if (!threw && !jsonError) return;

  if (res.status === 401) {
    c.res = undefined;
    c.res = new Response(null, { status: 303, headers: { Location: "/auth/login" } });
    return;
  }

  const logger = createLogger({ path: c.req.path, method: c.req.method, userId: c.get("userId") });
  const values = await submittedValues(c);
  const error = await newProjectRefusal(
    threw ? new Response(null, { status: 500 }) : res,
    values.mode === "import",
  );
  logger.info("New-project form refused", { status: res.status, threw });
  const page = await renderNewProjectPage(
    c,
    logger,
    { error, values },
    (threw ? 500 : res.status) as ContentfulStatusCode,
  );
  c.res = undefined;
  c.res = page;
};
