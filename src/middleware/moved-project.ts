import type { MiddlewareHandler } from "hono";
import { getProjectAlias } from "../storage/project-alias";
import { getProjectById, getProjectByPath } from "../storage/state";
import type { Env } from "../types";
import { canReadProject, credentialBindingFrom } from "../utils/authz";
import { createLogger } from "../utils/logger";

const logger = createLogger({ component: "MovedProject" });

/** Where a project path sits in a request path, and the pieces around it. */
interface ProjectPathMatch {
  prefix: string;
  namespace: string;
  slug: string;
  /** `.git` when the slug carried it, as a clone URL does. */
  gitSuffix: string;
  rest: string;
}

/**
 * The project a request path addresses: `/api/projects/<ns>/<slug>…` for the
 * API, or `/<@ns>/<slug>…` for pages and git. A page or git namespace always
 * starts with `@`, which keeps `/settings/security` and the like out.
 */
export function matchProjectPath(path: string): ProjectPathMatch | null {
  const api = path.match(/^(\/api\/projects\/)([^/]+)\/([^/]+)(.*)$/);
  const page = api ? null : path.match(/^(\/)(@[^/]+)\/([^/]+)(.*)$/);
  const match = api ?? page;
  if (!match) return null;
  const [, prefix = "", rawNamespace = "", rawSlug = "", rest = ""] = match;
  let namespace: string;
  let slug: string;
  try {
    namespace = decodeURIComponent(rawNamespace);
    slug = decodeURIComponent(rawSlug);
  } catch {
    return null;
  }
  if (!namespace.startsWith("@")) namespace = `@${namespace}`;
  const gitSuffix = slug.endsWith(".git") ? ".git" : "";
  if (gitSuffix) slug = slug.slice(0, -gitSuffix.length);
  if (namespace.length < 2 || slug === "") return null;
  return { prefix, namespace, slug, gitSuffix, rest };
}

/**
 * Old paths of a moved project forward to its new one (SI-254). When a request
 * to `@ada/api…` finds nothing (404) and `@ada/api` is the path a project moved
 * away from, the answer becomes a redirect to the same request at the
 * project's current path: 302 for a page or a read, 307 for anything else, so
 * an API write or a git push is sent again, body and all, to the new path.
 * Temporary codes, not 301/308: browsers keep a permanent redirect, and a
 * project created at the old path later must not stay hidden behind it.
 *
 * It looks only after a 404, so a request that found what it asked for costs
 * nothing extra. The redirect is given only to someone who may read the
 * project now; anyone else keeps the 404, so a private project's new home is
 * never shown to a stranger. A project created at the old path since always
 * wins: there is then no 404 to act on, and the check below sees it anyway.
 */
export const movedProjectMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  await next();
  if (c.res.status !== 404) return;
  const match = matchProjectPath(c.req.path);
  if (!match) return;

  const alias = await getProjectAlias(c.env.STATE, match.namespace, match.slug, logger);
  if (!alias) return;
  const atPath = await getProjectByPath(c.env.STATE, match.namespace, match.slug, logger);
  if (atPath.success || atPath.error.code !== "NOT_FOUND") return;
  const moved = await getProjectById(c.env.STATE, alias.projectId, logger);
  if (!moved.success) return;
  const project = moved.data;
  if (project.namespace === match.namespace && project.slug === match.slug) return;

  const readable = await canReadProject(
    c.env.DB,
    project,
    credentialBindingFrom(c),
    c.get("userId"),
    c.get("agentOwnerId"),
  );
  if (!readable) return;

  const url = new URL(c.req.url);
  const namespace =
    match.prefix === "/" ? project.namespace : encodeURIComponent(project.namespace);
  url.pathname = `${match.prefix}${namespace}/${encodeURIComponent(project.slug)}${match.gitSuffix}${match.rest}`;
  const read = c.req.method === "GET" || c.req.method === "HEAD";
  c.res = new Response(null, {
    status: read ? 302 : 307,
    headers: { Location: url.toString(), "Cache-Control": "no-store" },
  });
};
