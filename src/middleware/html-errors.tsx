import type { MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { GITHUB_APP_SETUP_PATH } from "../github/app-setup-refusal";
import type { Env } from "../types";
import {
  ErrorPage,
  type ErrorPageStatus,
  backPath,
  currentUser,
  isFormSubmission,
  wantsHtml,
} from "../ui/pages/error";
import { createLogger } from "../utils/logger";
import { setHtmlSecurityHeaders } from "./security-headers";

const PAGE_STATUSES = new Set<number>([400, 403, 404, 409, 500, 501]);

/** `application/*+json`: a JSON type with a structured-syntax suffix (RFC 6839). */
const JSON_SUFFIX_TYPE = /^application\/[a-z0-9][a-z0-9!#$&^_.+-]*\+json$/;

/**
 * Whether a `Content-Type` is JSON: `application/json`, or any
 * `application/*+json` such as `application/problem+json`. Only the media
 * type is read, parameters such as `charset` ignored.
 */
export function isJsonContentType(contentType: string | null): boolean {
  const type = (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return type === "application/json" || JSON_SUFFIX_TYPE.test(type);
}

/** The page copy for a status the error page has no copy of its own for. */
function pageStatus(status: number): ErrorPageStatus {
  if (PAGE_STATUSES.has(status)) return status as ErrorPageStatus;
  // A 401 reads as "you can't see this"; the page offers Sign in when signed out.
  if (status === 401) return 403;
  return status >= 500 ? 500 : 400;
}

/**
 * The message a person sees, taken from the JSON body's `error`. A 4xx message
 * is written for the caller and safe to show. A 5xx one can quote internals
 * (SQL, upstream errors), so only 501 — "X is not configured" — is shown, and
 * every other 5xx gets the page's generic hint.
 */
async function messageFor(res: Response, form: boolean): Promise<string | undefined> {
  if (res.status === 401) {
    return form ? "You're signed out. Sign in, then try again." : "Sign in to see this page.";
  }
  // GitHub's own refusal, relayed by the route that wrote it (promotion's
  // `GITHUB_ERROR`), is what a person pressing Promote needs to read, and it
  // carries GitHub's message, never ours. Every other 5xx stays hidden.
  const gatewayShown = form && res.status === 502;
  if (res.status >= 500 && res.status !== 501 && !gatewayShown) return undefined;
  try {
    const body: unknown = await res.clone().json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const { error, code } = body as { error: unknown; code?: unknown };
      if (gatewayShown && code !== "GITHUB_ERROR") return undefined;
      if (typeof error === "string" && error.trim()) return error;
    }
  } catch {
    // Not JSON after all: fall back to the page's own hint.
  }
  return undefined;
}

/**
 * Whether a refused form's answer points to the GitHub App's setup page
 * (SI-271): a 4xx whose body's `setupUrl` is that one fixed path. The page
 * links to the path itself, never to what the body says.
 */
async function pointsToGitHubAppSetup(res: Response, form: boolean): Promise<boolean> {
  if (!form || res.status < 400 || res.status >= 500) return false;
  try {
    const body: unknown = await res.clone().json();
    return (
      typeof body === "object" &&
      body !== null &&
      (body as { setupUrl?: unknown }).setupUrl === GITHUB_APP_SETUP_PATH
    );
  } catch {
    return false;
  }
}

/**
 * The one error path for pages (SI-23). A person who follows a link or types a
 * URL must never land on a raw JSON body, whichever route or middleware
 * produced it: a page navigation (GET or HEAD, `Accept: text/html`, outside
 * `/api/`) whose response is a JSON error is answered with the branded error
 * page instead, keeping the status. API paths and clients that do not ask for
 * HTML keep the JSON contract untouched.
 *
 * A form a person submits from a page is covered the same way, `/api/` routes
 * included, since page forms post to them (Promote, Merge and Reject on the
 * change page): a refusal shows the page with the route's reason and a way
 * back to where the form was, instead of the route's JSON.
 *
 * Registered ahead of `authMiddleware`, so the refusals of every middleware
 * after it (auth, CSRF, org policy, rate limits) are covered too, and behind
 * the analytics and source-offer middlewares, which then see the page.
 */
export const htmlErrorPagesMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  await next();
  const form = isFormSubmission(c);
  if (!form && !wantsHtml(c)) return;
  const res = c.res;
  if (res.status < 400) return;
  if (!isJsonContentType(res.headers.get("Content-Type"))) return;

  const status = pageStatus(res.status);
  const message = await messageFor(res, form);
  const back = form ? backPath(c) : undefined;
  const githubAppSetup = await pointsToGitHubAppSetup(res, form);
  // No user lookup for a 500: the failure may well be the database itself, so
  // the page does not know who is looking (undefined, not signed out).
  const user = status === 500 ? undefined : await currentUser(c);
  createLogger({ path: c.req.path, method: c.req.method }).debug("Serving a JSON error as a page", {
    status: res.status,
  });

  setHtmlSecurityHeaders(c);
  const page = await c.html(
    <ErrorPage
      status={status}
      {...(message !== undefined ? { message } : {})}
      user={user}
      back={back}
      githubAppSetup={githubAppSetup}
    />,
    res.status as ContentfulStatusCode,
  );
  page.headers.delete("Content-Length");
  c.res = undefined;
  c.res = page;
};
