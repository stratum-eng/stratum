import type { Context } from "hono";
import type { FC } from "hono/jsx";
import { GITHUB_APP_SETUP_PATH } from "../../github/app-setup-refusal";
import { isGitHttpPath } from "../../routes/git-http";
import { getUser } from "../../storage/users";
import type { Env } from "../../types";
import { acceptsMediaType, refusesMediaType } from "../../utils/accept";
import { createLogger } from "../../utils/logger";
import { Layout } from "../layout";

export type ErrorPageStatus = 400 | 403 | 404 | 409 | 500 | 501;

const STATUS_COPY: Record<ErrorPageStatus, { title: string; hint: string }> = {
  400: {
    title: "Bad request",
    hint: "The address is not a valid Stratum path. Check the URL for typos.",
  },
  403: {
    title: "Forbidden",
    hint: "You don't have permission to view this page.",
  },
  404: {
    title: "Page not found",
    hint: "This page doesn't exist, or you don't have access to it.",
  },
  409: {
    title: "Conflict",
    hint: "This request conflicts with the current state of the project. Reload and try again.",
  },
  500: {
    title: "Something went wrong",
    hint: "An unexpected error occurred on our side. Try again in a moment.",
  },
  501: {
    title: "Not set up",
    hint: "This feature is not set up on this Stratum server. Ask its administrator.",
  },
};

interface ErrorPageProps {
  status: ErrorPageStatus;
  /** Optional specific message, shown in place of the generic hint. */
  message?: string;
  /**
   * Who is looking: the user when signed in, `null` when signed out, and
   * `undefined` when the page could not tell (a 500, which never looks the
   * user up). The actions follow it: a signed-out visitor's way on is to sign
   * in, a signed-in one's is their dashboard.
   */
  user?: { id: string; email: string; username: string } | null | undefined;
  /**
   * The page the person came from, when a form they submitted there failed:
   * the way back to try again. A same-origin path, never a full URL.
   */
  back?: string | undefined;
  /**
   * The refusal is one that setting up the GitHub App fixes (SI-271): the
   * page's next step is the setup page. Only ever that one fixed path.
   */
  githubAppSetup?: boolean | undefined;
}

/**
 * The page's next steps, one primary. Signed out, "/" is the welcome page, so
 * the secondary link names it as the home page rather than a dashboard the
 * visitor does not have.
 */
const ErrorActions: FC<{
  user: ErrorPageProps["user"];
  back?: string | undefined;
  githubAppSetup?: boolean | undefined;
}> = ({ user, back, githubAppSetup }) => {
  // A promotion that the GitHub App's setup would let through: setting it up
  // is the next step, and going back to try again comes after.
  if (back !== undefined && githubAppSetup && user !== null) {
    return (
      <>
        <a class="btn btn-primary" href={GITHUB_APP_SETUP_PATH}>
          Set up the GitHub App
        </a>
        <a class="btn btn-secondary" href={back}>
          Go back
        </a>
      </>
    );
  }
  // A form that failed: going back to it is the next step, and the only
  // primary one. Signed out, signing in comes before trying again.
  if (back !== undefined) {
    return user === null ? (
      <>
        <a class="btn btn-primary" href="/auth/login">
          Sign in
        </a>
        <a class="btn btn-secondary" href={back}>
          Go back
        </a>
      </>
    ) : (
      <>
        <a class="btn btn-primary" href={back}>
          Go back
        </a>
        <a class="btn btn-secondary" href="/">
          Go to dashboard
        </a>
      </>
    );
  }
  if (user) {
    return (
      <a class="btn btn-primary" href="/">
        Go to dashboard
      </a>
    );
  }
  if (user === null) {
    return (
      <>
        <a class="btn btn-primary" href="/auth/login">
          Sign in
        </a>
        <a class="btn btn-secondary" href="/">
          Go to home page
        </a>
      </>
    );
  }
  return (
    <>
      <a class="btn btn-primary" href="/">
        Go to dashboard
      </a>
      <a class="btn btn-secondary" href="/auth/login">
        Sign in
      </a>
    </>
  );
};

export const ErrorPage: FC<ErrorPageProps> = ({ status, message, user, back, githubAppSetup }) => {
  const copy = STATUS_COPY[status];
  return (
    <Layout title={copy.title} user={user}>
      <div class="error-page">
        <p class="error-page-code" aria-hidden="true">
          {status}
        </p>
        <h1 class="error-page-title">{copy.title}</h1>
        <p class="error-page-hint">{message ?? copy.hint}</p>
        <div class="error-page-actions">
          <ErrorActions user={user} back={back} githubAppSetup={githubAppSetup} />
        </div>
      </div>
    </Layout>
  );
};

type ErrorContext = Context<{ Bindings: Env }>;

/**
 * Whether the client asked for a page: an `Accept` that accepts `text/html`
 * (named exactly, with q above 0, so `text/html;q=0` does not). Browsers send
 * it on every navigation and form submission; the CLI, agents and `fetch`
 * without an Accept header do not.
 */
export function acceptsHtml(c: Pick<ErrorContext, "req">): boolean {
  return acceptsMediaType(c.req.header("Accept"), "text/html");
}

/**
 * Browsers navigating to a bad URL should get a real page, not raw JSON —
 * but the JSON contract stays intact for API paths and any client that
 * doesn't ask for HTML (CLI, agents, fetch without an Accept header).
 */
export function wantsHtml(c: Pick<ErrorContext, "req">): boolean {
  if (c.req.path.startsWith("/api/")) return false;
  if (c.req.method !== "GET" && c.req.method !== "HEAD") return false;
  return acceptsHtml(c);
}

/**
 * A form a person submitted from a page: a POST with a form body from a
 * browser that asks for HTML. Many page forms post straight to `/api/` routes
 * (Promote, Reject, Merge on the change page), so unlike {@link wantsHtml}
 * this covers `/api/` too: a refusal there must land on a page, not on the
 * route's JSON. A JSON body, or a client that does not ask for HTML, keeps the
 * JSON contract.
 */
export function isFormSubmission(c: Pick<ErrorContext, "req">): boolean {
  if (c.req.method !== "POST") return false;
  const type = c.req.header("Content-Type") ?? "";
  if (!type.includes("application/x-www-form-urlencoded") && !type.includes("multipart/form-data"))
    return false;
  return acceptsHtml(c);
}

/** Paths whose clients are programs, never a person's browser. */
function isMachinePath(path: string): boolean {
  return (
    path === "/api" ||
    path.startsWith("/api/") ||
    path === "/mcp" ||
    path.startsWith("/mcp/") ||
    path.startsWith("/.well-known/") ||
    path.startsWith("/oauth/") ||
    path.startsWith("/scim/") ||
    isGitHttpPath(path)
  );
}

/**
 * Whether an address that matches no route gets the not-found page. Beyond
 * {@link wantsHtml}: a page address opened by a client that accepts anything
 * (`Accept: *\/*`, as some in-app browsers and link openers send) is a person
 * following a link, so it gets the page too. Program paths, and clients that
 * ask for JSON, refuse HTML (`text/html;q=0`) or send no Accept at all, keep
 * `{"error":"Not found"}`.
 */
export function wantsNotFoundPage(c: Pick<ErrorContext, "req">): boolean {
  if (wantsHtml(c) || isFormSubmission(c)) return true;
  if (c.req.method !== "GET" && c.req.method !== "HEAD") return false;
  if (isMachinePath(c.req.path)) return false;
  const accept = c.req.header("Accept") ?? "";
  if (refusesMediaType(accept, "text/html")) return false;
  return acceptsMediaType(accept, "*/*") && !accept.includes("application/json");
}

/**
 * The same-origin page a form was submitted from, for the error page's way
 * back. Only a path on this host, and never an `/api/` one: the Referer is
 * the browser's, but a path is all the page needs and all it will link to.
 */
export function backPath(c: Pick<ErrorContext, "req">): string | undefined {
  const referer = c.req.header("Referer");
  if (!referer) return undefined;
  try {
    const from = new URL(referer);
    if (from.host !== new URL(c.req.url).host) return undefined;
    if (isMachinePath(from.pathname)) return undefined;
    // `//host/...` or `/\host/...` as an href leaves the site (protocol-relative).
    if (from.pathname.startsWith("//") || from.pathname.startsWith("/\\")) return undefined;
    return `${from.pathname}${from.search}`;
  } catch {
    return undefined;
  }
}

/**
 * Best-effort current user for the error page; never fails the response.
 * `null` means signed out. A session whose user cannot be loaded is
 * `undefined` instead: signed in as far as we know, so the page does not tell
 * them to sign in again.
 */
export async function currentUser(
  c: ErrorContext,
): Promise<{ id: string; email: string; username: string } | null | undefined> {
  const userId = c.get("userId");
  if (!userId) return null;
  const logger = createLogger({ path: c.req.path, userId });
  try {
    const result = await getUser(c.env.DB, userId, logger);
    return result.success ? result.data : undefined;
  } catch (err) {
    logger.warn("Could not load the user for an error page", { error: err });
    return undefined;
  }
}

/**
 * Addresses people naturally type or guess, and where they live. Only for a
 * GET or HEAD that no route answered, so a real route always wins.
 */
const ADDRESS_ALIASES: Record<string, string> = {
  "/dashboard": "/",
  "/home": "/",
  "/projects": "/",
  "/login": "/auth/login",
  "/signin": "/auth/login",
  "/sign-in": "/auth/login",
  "/signup": "/auth/signup",
  "/sign-up": "/auth/signup",
  "/register": "/auth/signup",
};

export async function notFoundResponse(c: ErrorContext): Promise<Response> {
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    const alias = ADDRESS_ALIASES[c.req.path.replace(/\/+$/, "").toLowerCase()];
    if (alias !== undefined) return c.redirect(alias, 302);
  }
  if (!wantsNotFoundPage(c)) return c.json({ error: "Not found" }, 404);
  const back = isFormSubmission(c) ? backPath(c) : undefined;
  return c.html(<ErrorPage status={404} user={await currentUser(c)} back={back} />, 404);
}

export async function serverErrorResponse(c: ErrorContext): Promise<Response> {
  // Unlike a 404, any method qualifies: a form a person submitted (a POST from
  // a UI page) that fails must land on the branded page, not a JSON body.
  if (!isFormSubmission(c) && (c.req.path.startsWith("/api/") || !acceptsHtml(c))) {
    return c.json({ error: "Internal server error" }, 500);
  }
  // No user lookup here: the failure may well be the database itself. A form
  // still gets its way back, as the middleware's 500 does.
  const back = isFormSubmission(c) ? backPath(c) : undefined;
  return c.html(<ErrorPage status={500} back={back} />, 500);
}
