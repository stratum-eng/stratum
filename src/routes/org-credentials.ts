/**
 * The credentials that reach an org's projects (SI-439), mounted under
 * `/api/orgs`:
 *
 *   GET    /api/orgs/:slug/credentials             list them
 *   DELETE /api/orgs/:slug/credentials/:kind/:id   revoke one
 *
 * `kind` is `api_token`, `agent`, `oauth_grant` or `legacy_key`. Org admins
 * and the owner only, as people, through `requireOrgAdmin`: a non-member gets
 * the missing-org 404, a member who is not an admin a 403, and an agent
 * credential (an agent token, or an OAuth connection bound to an agent) a 401.
 * The owner's own credentials are the owner's alone to revoke (SI-443): an
 * admin who is not the owner gets a 403 `OWNER_CREDENTIAL` for them.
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
  OWNER_CREDENTIAL_MESSAGE,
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
  const view = await listOrgCredentialsFor(c.env, ctx.org, ctx.logger, ctx.userId);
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
    case "owner_only":
      return c.json({ error: OWNER_CREDENTIAL_MESSAGE, code: "OWNER_CREDENTIAL" }, 403);
    default:
      return ok({
        outcome: result.outcome,
        changed: result.outcome !== "unchanged",
        credential: credentialBody(
          result.outcome === "revoked"
            ? { ...result.credential, revocable: true }
            : { ...result.credential, refusedForOrgAt: "", revocable: true },
        ),
      });
  }
});

export { app as orgCredentialsRouter };
