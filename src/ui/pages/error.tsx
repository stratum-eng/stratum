import type { Context } from "hono";
import type { FC } from "hono/jsx";
import { getUser } from "../../storage/users";
import type { Env } from "../../types";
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
}

/**
 * The page's next steps, one primary. Signed out, "/" is the welcome page, so
 * the secondary link names it as the home page rather than a dashboard the
 * visitor does not have.
 */
const ErrorActions: FC<{ user: ErrorPageProps["user"] }> = ({ user }) => {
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

export const ErrorPage: FC<ErrorPageProps> = ({ status, message, user }) => {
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
          <ErrorActions user={user} />
        </div>
      </div>
    </Layout>
  );
};

type ErrorContext = Context<{ Bindings: Env }>;

/**
 * Whether the client asked for a page: an `Accept` that names `text/html`.
 * Browsers send it on every navigation and form submission; the CLI, agents
 * and `fetch` without an Accept header do not.
 */
export function acceptsHtml(c: Pick<ErrorContext, "req">): boolean {
  return (c.req.header("Accept") ?? "").includes("text/html");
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

export async function notFoundResponse(c: ErrorContext): Promise<Response> {
  if (!wantsHtml(c)) return c.json({ error: "Not found" }, 404);
  return c.html(<ErrorPage status={404} user={await currentUser(c)} />, 404);
}

export async function serverErrorResponse(c: ErrorContext): Promise<Response> {
  // Unlike a 404, any method qualifies: a form a person submitted (a POST from
  // a UI page) that fails must land on the branded page, not a JSON body.
  if (c.req.path.startsWith("/api/") || !acceptsHtml(c)) {
    return c.json({ error: "Internal server error" }, 500);
  }
  // No user lookup here: the failure may well be the database itself.
  return c.html(<ErrorPage status={500} />, 500);
}
