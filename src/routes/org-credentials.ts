/**
 * The credentials that reach an org's projects (SI-439), mounted under
 * `/api/orgs`:
 *
 *   GET    /api/orgs/:slug/credentials             list them
 *   DELETE /api/orgs/:slug/credentials/:kind/:id   revoke one
 *
 * `kind` is `api_token`, `agent` or `oauth_grant`. Org admins and the owner
 * only, as people, through `requireOrgAdmin`: a non-member gets the
 * missing-org 404, a member who is not an admin a 403, and an agent
 * credential (an agent token, or an OAuth connection bound to an agent) a 401.
 * The MCP tools `stratum_list_org_credentials` and
 * `stratum_revoke_org_credential` call these same routes.
 *
 * No answer carries a token value, hash or prefix. What revoking does is in
 * src/services/org-credentials.ts.
 */
import { Hono } from "hono";
import {
  credentialBody,
  credentialsBody,
  listOrgCredentialsFor,
  revokeOrgCredential,
} from "../services/org-credentials";
import { asOrgCredentialKind, ORG_CREDENTIAL_KINDS } from "../storage/org-credential-refusals";
import type { Env } from "../types";
import { badRequest, internalError, notFound, ok } from "../utils/response";
import { requireOrgAdmin } from "./org-admin-access";

const app = new Hono<{ Bindings: Env }>();

/** A credential id as the tables write them: a prefix and random characters. */
const CREDENTIAL_ID = /^[A-Za-z0-9_-]{1,128}$/;

app.get("/:slug/credentials", async (c) => {
  const ctx = await requireOrgAdmin(c, "Only an org admin can see the org's credentials");
  if (ctx instanceof Response) return ctx;
  const view = await listOrgCredentialsFor(c.env, ctx.org, ctx.logger);
  if (view === undefined) return internalError("Could not list the org's credentials");
  return ok({ org: ctx.org.slug, ...credentialsBody(view) });
});

app.delete("/:slug/credentials/:kind/:id", async (c) => {
  const ctx = await requireOrgAdmin(c, "Only an org admin can revoke the org's credentials");
  if (ctx instanceof Response) return ctx;
  const kind = asOrgCredentialKind(c.req.param("kind"));
  if (kind === null) {
    return badRequest(`kind must be one of ${ORG_CREDENTIAL_KINDS.join(", ")}`);
  }
  const id = c.req.param("id");
  if (!CREDENTIAL_ID.test(id)) return notFound("Credential", "unknown");
  const result = await revokeOrgCredential(c, ctx.logger, {
    org: ctx.org,
    actorId: ctx.userId,
    credential: { kind, id },
    via: "api",
  });
  switch (result.outcome) {
    case "not_found":
      return notFound("Credential", id);
    case "failed":
      return internalError(result.message);
    default:
      return ok({
        outcome: result.outcome,
        changed: result.outcome !== "unchanged",
        credential: credentialBody(
          result.outcome === "revoked"
            ? result.credential
            : { ...result.credential, refusedForOrgAt: "" },
        ),
      });
  }
});

export { app as orgCredentialsRouter };
