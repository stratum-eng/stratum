/**
 * Organization default policy API (SI-388), mounted under `/api/orgs`:
 *
 *   GET    /api/orgs/:slug/default-policy   the default's YAML, who set it and when
 *   PUT    /api/orgs/:slug/default-policy   set or change it: `{ "content": "<yaml>" }`
 *   DELETE /api/orgs/:slug/default-policy   remove it
 *
 * Org admins only, as people: an agent credential (an agent token, or an
 * OAuth connection bound to an agent) is refused before anything is looked
 * up, because a default policy decides the gates on every project of the org
 * that has no policy file of its own. Reading is admin-only too: a policy can
 * hold a webhook's literal signing key. A non-member gets the missing-org 404
 * and a plain member a 403. The MCP tool `stratum_set_org_default_policy`
 * calls these same routes.
 */
import { type Context, Hono } from "hono";
import {
  ORG_DEFAULT_POLICY_MAX_BYTES,
  writeOrgDefaultPolicy,
} from "../services/org-default-policy";
import { getOrgDefaultPolicy, type OrgDefaultPolicy } from "../storage/org-default-policy";
import { getOrgBySlug, isOrgAdmin, isOrgMember, type Org } from "../storage/orgs";
import type { Env } from "../types";
import { createLogger, type Logger } from "../utils/logger";
import { readJsonWithLimit } from "../utils/request-body";
import { badRequest, internalError, notFound, ok, payloadTooLarge } from "../utils/response";

type Variables = { userId?: string; agentId?: string; agentOwnerId?: string };
type AppContext = Context<{ Bindings: Env; Variables: Variables }>;

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

/** JSON escaping can more than double the text, so the body may be larger. */
const MAX_BODY_BYTES = ORG_DEFAULT_POLICY_MAX_BYTES * 2 + 1024;

/** The org in the path, for a signed-in admin of it who is a person. */
async function adminOf(
  c: AppContext,
): Promise<{ org: Org; userId: string; logger: Logger } | { response: Response }> {
  if (c.get("agentId") !== undefined || c.get("agentOwnerId") !== undefined) {
    return {
      response: c.json(
        {
          error:
            "An organization's default policy is set by an org admin, not an agent. Ask a person who is an admin of the organization.",
          code: "AGENT_CANNOT_SET_POLICY",
        },
        403,
      ),
    };
  }
  const userId = c.get("userId");
  if (!userId) return { response: c.json({ error: "Unauthorized" }, 401) };
  const slug = c.req.param("slug") ?? "";
  const logger = createLogger({ path: c.req.path, method: c.req.method, userId, slug });

  const org = await getOrgBySlug(c.env.DB, logger, slug);
  if (!org.success) return { response: notFound("Org", slug) };
  const admin = await isOrgAdmin(c.env.DB, logger, org.data.id, userId);
  if ((admin.success && admin.data) || org.data.ownerId === userId) {
    return { org: org.data, userId, logger };
  }
  const member = await isOrgMember(c.env.DB, logger, org.data.id, userId);
  // A non-member, or a failed lookup, gets the missing-org 404: no existence leak.
  if (!member.success || !member.data) return { response: notFound("Org", slug) };
  return {
    response: c.json(
      {
        error: "Only an org admin can read or change the organization's default policy",
        code: "NOT_ORG_ADMIN",
      },
      403,
    ),
  };
}

function view(policy: OrgDefaultPolicy | null) {
  return { defaultPolicy: policy };
}

app.get("/:slug/default-policy", async (c) => {
  const access = await adminOf(c);
  if ("response" in access) return access.response;
  const stored = await getOrgDefaultPolicy(c.env.STATE, access.org.id, access.logger);
  if (!stored.success) return internalError("Could not read the default policy");
  return ok(view(stored.data));
});

app.put("/:slug/default-policy", async (c) => {
  const access = await adminOf(c);
  if ("response" in access) return access.response;
  const { org, userId, logger } = access;

  let body: unknown;
  try {
    body = await readJsonWithLimit<unknown>(c, MAX_BODY_BYTES, logger);
  } catch {
    return badRequest('Send JSON: { "content": "<the default policy\'s YAML>" }');
  }
  if (body instanceof Response) return body;
  const content =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as { content?: unknown }).content
      : undefined;
  if (typeof content !== "string") {
    return badRequest("'content' must be the default policy's YAML text");
  }
  // Refused before any parsing, so a large body costs nothing but its read.
  if (new TextEncoder().encode(content).byteLength > ORG_DEFAULT_POLICY_MAX_BYTES) {
    return payloadTooLarge(`A default policy can be at most ${ORG_DEFAULT_POLICY_MAX_BYTES} bytes`);
  }

  const written = await writeOrgDefaultPolicy(c.env, logger, {
    org,
    actorId: userId,
    content,
    via: "api",
  });
  switch (written.outcome) {
    case "invalid":
      return c.json({ error: written.message, code: "POLICY_INVALID" }, 400);
    case "failed":
      return internalError(written.message);
    case "removed":
      return ok({ ...view(null), changed: true });
    case "unchanged":
      return ok({ ...view(written.policy), changed: false });
    default:
      return ok({ ...view(written.policy), changed: true });
  }
});

app.delete("/:slug/default-policy", async (c) => {
  const access = await adminOf(c);
  if ("response" in access) return access.response;
  const written = await writeOrgDefaultPolicy(c.env, access.logger, {
    org: access.org,
    actorId: access.userId,
    content: null,
    via: "api",
  });
  if (written.outcome === "failed") return internalError(written.message);
  return ok({ ...view(null), changed: written.outcome === "removed" });
});

export { app as orgDefaultPolicyRouter };
