/**
 * Who may call each org and project write route (SI-427).
 *
 * `MATRIX` below has one row per mutating route (POST, PUT, PATCH, DELETE)
 * under `/api/orgs/:slug`, `/orgs/:slug` (the org pages' forms),
 * `/api/projects`, `/api/workspaces`, `/api/changes` and `/api/agent-reviews`.
 * Each row says which callers the route lets in (`ok`) and what every other
 * caller gets back today. `allows` names the lowest kind of caller let in:
 *
 *   admin    the org's owner and its admins
 *   write    and members on a team with write on the project
 *   read     and every other member of the org
 *   invitee  only the person the org invited (here, the outsider)
 *   nobody   none of the callers below
 *   +agent   also an agent token owned by an org admin
 *
 * The callers, all against the org `acme` and its private project
 * `@acme/app`:
 *
 *   owner     the org's owner (an admin)        admin     a second admin
 *   writer    a member on a team with write      reader    a member on no team
 *   outsider  signed in, not in the org          agent     an agent owned by `admin`
 *   removed   removed from the org by an admin; the session and API token they
 *             held before are both tried and must get the same answer
 *   otherOrg  the owner's own API token, bound to another org they administer
 *   signedOut no credential
 *
 * Two more callers are checked on every row and have no column: a user
 * deactivated by SCIM gets 401 for the API token they held, sent as a bearer
 * token on every row, form routes included, and their old session cookie is
 * answered as signed out, since deactivating deletes it.
 *
 * People call the JSON routes with an API token and the form routes with a
 * browser session. Every call runs against a fresh copy of the same data. A
 * refused call must leave every D1 table and every KV entry as it was (the
 * audit rows of a refused credential aside). A call let in must not get 401 or
 * 403, nor any answer a refused caller got on that row: a 400 for an empty
 * body, a 404 for a check that does not exist, or a 500 because no repository
 * is reachable all count as let in.
 *
 * The test reads the route table from the app itself, so a new write route
 * under these paths fails until it has a row here.
 *
 * Page forms (SI-438). `FORM_MATRIX` has a row for each API route a page's
 * `<form method="post">` posts to, called the way a browser submits it (the
 * person's session, a same-origin Origin, a form body, `Accept: text/html`).
 * Its routes are read from the forms in src/, and every write route outside
 * `/api/` from the router, so a new form without a row fails. For every form
 * route, a session POST with no same-origin Origin or Referer, or a foreign
 * one, must be refused with 403 and change nothing; and each page form must
 * let in the same people as the API route that changes the same thing.
 */
import { readdirSync, readFileSync } from "node:fs";
import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Recorded as each Hono app is built, to read the root app's route table: the
// worker entry exports only its handlers (see token-binding-routes.test.ts).
const honoInstances = vi.hoisted((): Hono[] => []);
vi.mock("hono", async (importActual) => {
  const actual = await importActual<typeof import("hono")>();
  class RecordingHono extends actual.Hono {
    constructor(...args: ConstructorParameters<typeof actual.Hono>) {
      super(...args);
      honoInstances.push(this as unknown as Hono);
    }
  }
  return { ...actual, Hono: RecordingHono };
});

// Over a thousand requests are refused here on purpose; their log lines say nothing.
vi.mock("../src/utils/logger", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/logger")>();
  const silent: import("../src/utils/logger").Logger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    fatal: () => {},
    child: () => silent,
  };
  return { ...actual, createLogger: () => silent };
});

import app from "../src/index";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { addComment } from "../src/storage/change-reviews";
import { createChange } from "../src/storage/changes";
import { createIssue } from "../src/storage/issues";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { putSecret } from "../src/storage/project-secrets";
import { createSession } from "../src/storage/sessions";
import {
  deprovisionUser,
  setSsoConnectionEnabled,
  setSsoDomainsVerified,
  upsertSsoConnection,
} from "../src/storage/sso";
import { setProject, setWorkspace } from "../src/storage/state";
import { addTeamMember, createTeam } from "../src/storage/teams";
import { createWebhook } from "../src/storage/webhooks";
import type { BoundCredentialBinding, Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const ok = "ok";
type Cell = typeof ok | 303 | 401 | 403 | 404 | 410;
type Allows =
  "admin" | "admin+agent" | "write" | "write+agent" | "read" | "read+agent" | "invitee" | "nobody";

interface RowOptions {
  /** People call with their browser session instead of an API token. */
  session?: true;
  /** The JSON body to send, where `{}` would be refused before the access check. */
  body?: unknown;
  /** The form fields to send to a page's form, where none would be refused. */
  fields?: Record<string, string>;
  /** A query string to add to the path. */
  query?: string;
  /** The removed member's old session, where it is answered unlike their token. */
  removedSession?: Cell;
}

type Row = [
  route: string,
  allows: Allows,
  owner: Cell,
  admin: Cell,
  writer: Cell,
  reader: Cell,
  outsider: Cell,
  removed: Cell,
  agent: Cell,
  otherOrg: Cell,
  signedOut: Cell,
  options?: RowOptions,
];

const COLUMNS = [
  "owner",
  "admin",
  "writer",
  "reader",
  "outsider",
  "removed",
  "agent",
  "otherOrg",
  "signedOut",
] as const;
type Column = (typeof COLUMNS)[number];

const PROJECT_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const INVITE_ID = `oinv_${"a".repeat(32)}`;
const CONFLICT_ID = "conflict-1";
const COMMIT_BODY = { projectId: PROJECT_ID, message: "m", files: { "a.txt": "a" } };
const PART_BODY = {
  projectId: PROJECT_ID,
  kind: "diff",
  part: 1,
  data: "x",
  sha256: "0".repeat(64),
};

// biome-ignore format: one row per route, a column per caller
const MATRIX: Row[] = [
  // route                                                                  allows         owner admin writer reader outsider removed agent otherOrg signedOut
  // Org members and teams.
  ["POST /api/orgs/:slug/members",                                          "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["PATCH /api/orgs/:slug/members/:uid",                                    "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["DELETE /api/orgs/:slug/members/:uid",                                   "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["DELETE /api/orgs/:slug/members/by-username/:username",                  "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["POST /api/orgs/:slug/teams",                                            "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["DELETE /api/orgs/:slug/teams/:id",                                      "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["POST /api/orgs/:slug/teams/:id/members",                                "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["DELETE /api/orgs/:slug/teams/:id/members/:uid",                         "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  // Org invites.
  ["POST /api/orgs/:slug/invites",                                          "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["POST /api/orgs/:slug/invites/:id/resend",                               "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["POST /api/orgs/:slug/invites/:id/renew",                                "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["DELETE /api/orgs/:slug/invites/:id",                                    "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["POST /api/orgs/:slug/invites/accept",                                   "invitee",     404,  404,  404,   404,   ok,      404,    401,  403,     401],
  // Org security, default policy and SSO.
  ["PUT /api/orgs/:slug/security",                                          "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  // Revoking a credential that reaches the org (SI-439): the fixture's is a member's account-wide token.
  ["DELETE /api/orgs/:slug/credentials/:kind/:id",                          "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  // Revoking the credentials the org's verified SSO domains cover (SI-440).
  ["POST /api/orgs/:slug/security/sso-credentials/revoke",                  "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["PUT /api/orgs/:slug/default-policy",                                    "admin",       ok,   ok,   403,   403,   404,     404,    403,  403,     401],
  ["DELETE /api/orgs/:slug/default-policy",                                 "admin",       ok,   ok,   403,   403,   404,     404,    403,  403,     401],
  ["PUT /api/orgs/:slug/sso",                                               "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["DELETE /api/orgs/:slug/sso",                                            "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["POST /api/orgs/:slug/sso/verify-domains",                               "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["POST /api/orgs/:slug/sso/enable",                                       "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["POST /api/orgs/:slug/sso/disable",                                      "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  ["POST /api/orgs/:slug/sso/scim-token",                                   "admin",       ok,   ok,   403,   403,   404,     404,    401,  403,     401],
  // The org pages' forms: a browser session of an org admin; anyone else gets the 404 page.
  ["POST /orgs/:slug/members/add",                                          "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/members/:uid/role",                                    "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/teams",                                                "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/teams/:id/delete",                                     "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/teams/:id/members",                                    "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404, { fields: { userId: "usr_writer" } }],
  ["POST /orgs/:slug/teams/:id/members/:uid/remove",                        "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/invites",                                              "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/invites/:id/resend",                                   "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/invites/:id/renew",                                    "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/invites/:id/withdraw",                                 "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/settings/default-policy",                              "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/settings/sso-required",                                "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/settings/token-lifetime",                              "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/settings/credentials/:kind/:id/revoke",                "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  ["POST /orgs/:slug/settings/sso-credentials/revoke",                      "admin",       ok,   ok,   404,   404,   404,     404,    404,  403,     404],
  // Anyone else signed in is sent back to the dashboard with "invite gone" (303).
  ["POST /orgs/:slug/invites/:id/join",                                     "invitee",     303,  303,  303,   303,   ok,      303,    404,  403,     404],
  ["POST /orgs/:slug/invites/:id/decline",                                  "invitee",     303,  303,  303,   303,   ok,      303,    404,  403,     404],
  // Project settings an admin keeps: a writer is told so, anyone else gets 404.
  ["PUT /api/projects/:namespace/:slug/mirror",                             "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/mirror",                            "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["DELETE /api/projects/:namespace/:slug/mirror",                          "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/mirror/delete",                     "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/mirror/resume",                     "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/merge-freeze",                      "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["PUT /api/projects/:namespace/:slug/merge-freeze",                       "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/resync",                            "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/workspace-cleanup",                 "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  // The project page's setup card (SI-449): admins, people only.
  ["POST /api/projects/:namespace/:slug/setup/dismiss",                     "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/sync/settings",                     "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/issues/import/github",              "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  // Deploy secrets: admins, never agents. A member who isn't one is told so; anyone else gets 404.
  ["PUT /api/projects/:namespace/:slug/secrets/:name",                      "admin",       ok,   ok,   403,   403,   404,     404,    403,  404,     401],
  ["POST /api/projects/:namespace/:slug/secrets",                           "admin",       ok,   ok,   403,   403,   404,     404,    403,  404,     401],
  ["DELETE /api/projects/:namespace/:slug/secrets/:name",                   "admin",       ok,   ok,   403,   403,   404,     404,    403,  404,     401],
  ["POST /api/projects/:namespace/:slug/secrets/:name/delete",              "admin",       ok,   ok,   403,   403,   404,     404,    403,  404,     401],
  // Deleting is for the project's admins, never agents (403 for any agent): a
  // writer is told so, anyone else gets 404. Both answer an empty body 400.
  ["DELETE /api/projects/:namespace/:slug",                                 "admin",       ok,   ok,   403,   404,   404,     404,    403,  404,     404],
  ["POST /api/projects/:namespace/:slug/delete",                            "admin",       ok,   ok,   403,   404,   404,     404,    403,  404,     404],
  // Moving is for a personal project's direct owner; an org's project has none.
  ["POST /api/projects/:namespace/:slug/move",                              "nobody",      404,  404,  404,   404,   404,     404,    401,  404,     401],
  // Webhooks: writers, not agents. A member who can't write is told so; anyone else gets 404.
  ["POST /api/projects/:namespace/:slug/webhooks",                          "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401],
  ["POST /api/projects/:namespace/:slug/webhooks/:id/toggle",               "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401],
  ["POST /api/projects/:namespace/:slug/webhooks/:id/resume",               "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401],
  ["POST /api/projects/:namespace/:slug/webhooks/:id/regenerate-secret",    "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401],
  ["DELETE /api/projects/:namespace/:slug/webhooks/:id",                    "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401],
  ["POST /api/projects/:namespace/:slug/webhooks/:id/delete",               "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401],
  // Imports and syncs: write in the org that owns the namespace.
  ["POST /api/projects/:namespace/:slug/import",                            "write",       ok,   ok,   ok,    403,   403,     403,    401,  403,     401],
  ["POST /api/projects/:namespace/:slug/import/retry",                      "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/import/delete",                     "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/import/cancel",                     "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/sync",                              "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/projects/conflicts/:id/resolve",                              "write",       ok,   ok,   ok,    404,   404,     404,    401,  404,     401, { body: { strategy: "accept-project" } }],
  // Branches.
  ["POST /api/projects/:namespace/:slug/branches",                          "write+agent", ok,   ok,   ok,    404,   404,     404,    ok,   404,     404],
  ["DELETE /api/projects/:namespace/:slug/branches/*",                      "write+agent", ok,   ok,   ok,    404,   404,     404,    ok,   404,     404],
  // Issues: any member may open one and comment; editing and closing take write.
  ["POST /api/projects/:namespace/:slug/issues",                            "read+agent",  ok,   ok,   ok,    ok,    404,     404,    ok,   404,     401],
  ["POST /api/projects/:namespace/:slug/issues/:number/comments",           "read+agent",  ok,   ok,   ok,    ok,    404,     404,    ok,   404,     401],
  ["PATCH /api/projects/:namespace/:slug/issues/:number",                   "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/issues/:number/close",              "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  // Checks a policy file and writes nothing.
  ["POST /api/projects/:namespace/:slug/policy/check",                      "read+agent",  ok,   ok,   ok,    ok,    404,     404,    ok,   404,     404],
  // Workspaces: a project writer, on their own workspace or as an admin on anyone's.
  // The fixture's workspace is the writer's: the admin's agent gets the same 404
  // as any non-creator, since the admin override is for a person only.
  ["POST /api/workspaces/:namespace/:slug/workspaces",                      "write+agent", ok,   ok,   ok,    403,   403,     403,    ok,   404,     401],
  ["POST /api/workspaces/:namespace/:slug/workspaces/:name/update",         "write",       ok,   ok,   ok,    404,   404,     404,    404,  404,     401],
  // A browser session is refused before anything else (403 TOKEN_REQUIRED).
  ["POST /api/workspaces/:namespace/:slug/workspaces/:name/remote-credential", "write",    ok,   ok,   ok,    404,   404,     404,    404,  404,     401, { removedSession: 403 }],
  ["DELETE /api/workspaces/:namespace/:slug/workspaces/:name",              "write",       ok,   ok,   ok,    404,   404,     404,    404,  404,     401],
  ["POST /api/workspaces/:name/commit",                                     "write",       ok,   ok,   ok,    403,   404,     404,    404,  404,     401, { body: COMMIT_BODY }],
  ["POST /api/workspaces/:name/commit-parts",                               "write",       ok,   ok,   ok,    403,   404,     404,    404,  404,     401, { body: PART_BODY }],
  ["DELETE /api/workspaces/:name",                                          "write",       ok,   ok,   ok,    404,   404,     404,    404,  404,     401, { query: `?projectId=${PROJECT_ID}` }],
  // Retired: 410 to every caller.
  ["POST /api/workspaces/:name/merge",                                      "nobody",      410,  410,  410,   410,   410,     410,    410,  410,     410],
  // Changes.
  ["POST /api/projects/:namespace/:slug/changes",                           "write+agent", ok,   ok,   ok,    403,   403,     403,    ok,   404,     401],
  ["POST /api/projects/:name/changes",                                      "write+agent", ok,   ok,   ok,    403,   403,     403,    ok,   404,     401],
  ["POST /api/projects/:name/changes/merge-batch",                          "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["PATCH /api/changes/:id",                                                "write+agent", ok,   ok,   ok,    403,   403,     403,    ok,   404,     401],
  ["POST /api/changes/:id/merge",                                           "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/changes/:id/reject",                                          "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/changes/:id/import",                                          "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/changes/:id/evaluate",                                        "write",       ok,   ok,   ok,    403,   403,     403,    403,  404,     401],
  ["POST /api/changes/:id/github-pr",                                       "write+agent", ok,   ok,   ok,    403,   403,     403,    ok,   404,     401],
  // A person's browser session only: an API token gets 403 READY_NEEDS_PERSON.
  ["POST /api/changes/:id/github-pr/ready",                                 "write",       ok,   ok,   ok,    403,   403,     403,    401,  403,     401, { session: true }],
  ["POST /api/changes/:id/checks/:checkId/rerun",                           "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/changes/:id/reviews",                                         "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/changes/:id/comments",                                        "read+agent",  ok,   ok,   ok,    ok,    404,     404,    ok,   404,     401],
  // Write, or the comment's author (the fixture's comment is someone else's).
  ["POST /api/changes/:id/comments/:commentId/resolve",                     "write+agent", ok,   ok,   ok,    403,   404,     404,    ok,   404,     401],
  ["POST /api/changes/:id/comments/:commentId/unresolve",                   "write+agent", ok,   ok,   ok,    403,   404,     404,    ok,   404,     401],
  ["POST /api/changes/:id/review-findings/:findingKey/feedback",            "write+agent", ok,   ok,   ok,    403,   404,     404,    ok,   404,     401],
  // The CI executor's signed report: no Stratum credential is accepted.
  ["POST /api/agent-reviews/:id",                                           "nobody",      401,  401,  401,   401,   401,     401,    401,  403,     401],
];

/** Routes in scope left out of the matrix, each with its reason. */
const EXCLUDED: Record<string, string> = {
  // Creates a project, so the org it acts on comes from the body, not the path.
  "POST /api/projects":
    "Its org comes from the body; checked by the test after the matrix in this file",
};

/**
 * Cells that say what a route should answer where today's code answers
 * otherwise, keyed `"<route> <caller>"` with a line on the follow-up. The
 * caller is skipped until it lands. None today.
 */
const KNOWN_GAPS: Record<string, string> = {};

// ---------------------------------------------------------------------------
// Page forms (SI-438)
// ---------------------------------------------------------------------------

/**
 * The API write routes a page's `<form method="post">` posts to: the project
 * settings page (mirror, merge freeze, workspace cleanup, resync, GitHub issue
 * import, deploy secrets, move, delete), the webhooks, sync and issues pages,
 * the import progress card and the change page. Each is called the way a
 * browser submits the form: the person's session cookie, a same-origin
 * `Origin`, a form-encoded body and `Accept: text/html`, so a refusal comes
 * back as the error page with the route's status. The token callers (agent,
 * otherOrg, and the deactivated user's token) send their token as on the API
 * rows. Same table format as `MATRIX`; the form routes under `/orgs/:slug` are
 * rows of `MATRIX` itself.
 */
// biome-ignore format: one row per route, a column per caller
const FORM_MATRIX: Row[] = [
  // route                                                                  allows         owner admin writer reader outsider removed agent otherOrg signedOut
  // The project settings page.
  ["POST /api/projects/:namespace/:slug/mirror",                            "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/mirror/delete",                     "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/mirror/resume",                     "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/merge-freeze",                      "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401, { fields: { frozen: "true" } }],
  ["POST /api/projects/:namespace/:slug/resync",                            "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/workspace-cleanup",                 "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  // The project page's setup card (SI-449): admins, people only.
  ["POST /api/projects/:namespace/:slug/setup/dismiss",                     "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/issues/import/github",              "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/secrets",                           "admin",       ok,   ok,   403,   403,   404,     404,    403,  404,     401, { fields: { name: "BAR", value: "baz" } }],
  ["POST /api/projects/:namespace/:slug/secrets/:name/delete",              "admin",       ok,   ok,   403,   403,   404,     404,    403,  404,     401],
  ["POST /api/projects/:namespace/:slug/delete",                            "admin",       ok,   ok,   403,   404,   404,     404,    403,  404,     404],
  ["POST /api/projects/:namespace/:slug/move",                              "nobody",      404,  404,  404,   404,   404,     404,    401,  404,     401],
  // The sync page and the repository page's sync button.
  ["POST /api/projects/:namespace/:slug/sync",                              "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/sync/settings",                     "admin",       ok,   ok,   403,   404,   404,     404,    401,  404,     401],
  // The webhooks page.
  ["POST /api/projects/:namespace/:slug/webhooks",                          "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401, { fields: { url: "https://hooks.example.com/other" } }],
  ["POST /api/projects/:namespace/:slug/webhooks/:id/toggle",               "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401],
  ["POST /api/projects/:namespace/:slug/webhooks/:id/resume",               "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401],
  ["POST /api/projects/:namespace/:slug/webhooks/:id/regenerate-secret",    "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401],
  ["POST /api/projects/:namespace/:slug/webhooks/:id/delete",               "write",       ok,   ok,   ok,    403,   404,     404,    403,  404,     401],
  // The import progress card.
  ["POST /api/projects/:namespace/:slug/import/retry",                      "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/import/delete",                     "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/projects/:namespace/:slug/import/cancel",                     "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  // The issues page.
  ["POST /api/projects/:namespace/:slug/issues",                            "read+agent",  ok,   ok,   ok,    ok,    404,     404,    ok,   404,     401, { fields: { title: "From the page" } }],
  ["POST /api/projects/:namespace/:slug/issues/:number/comments",           "read+agent",  ok,   ok,   ok,    ok,    404,     404,    ok,   404,     401, { fields: { body: "From the page" } }],
  ["POST /api/projects/:namespace/:slug/issues/:number/close",              "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  // The change page.
  ["POST /api/changes/:id/merge",                                           "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/changes/:id/reject",                                          "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/changes/:id/import",                                          "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/changes/:id/evaluate",                                        "write",       ok,   ok,   ok,    403,   403,     403,    403,  404,     401],
  ["POST /api/changes/:id/github-pr",                                       "write+agent", ok,   ok,   ok,    403,   403,     403,    ok,   404,     401],
  ["POST /api/changes/:id/github-pr/ready",                                 "write",       ok,   ok,   ok,    403,   403,     403,    401,  403,     401],
  ["POST /api/changes/:id/checks/:checkId/rerun",                           "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401],
  ["POST /api/changes/:id/reviews",                                         "write",       ok,   ok,   ok,    403,   403,     403,    401,  404,     401, { fields: { verdict: "approve" } }],
  ["POST /api/changes/:id/comments",                                        "read+agent",  ok,   ok,   ok,    ok,    404,     404,    ok,   404,     401, { fields: { body: "From the page" } }],
  ["POST /api/changes/:id/comments/:commentId/resolve",                     "write+agent", ok,   ok,   ok,    403,   404,     404,    ok,   404,     401],
  ["POST /api/changes/:id/comments/:commentId/unresolve",                   "write+agent", ok,   ok,   ok,    403,   404,     404,    ok,   404,     401],
  ["POST /api/changes/:id/review-findings/:findingKey/feedback",            "write+agent", ok,   ok,   ok,    403,   404,     404,    ok,   404,     401, { fields: { verdict: "useful" } }],
];

/** Cells of `FORM_MATRIX` that wait on a fix, keyed as `KNOWN_GAPS`. None today. */
const FORM_KNOWN_GAPS: Record<string, string> = {};

/**
 * Write routes outside `/api/` with no row, each with its reason. Every other
 * one is a page form under `/orgs/:slug` and has a row in `MATRIX`.
 */
const PAGE_EXCLUDED: Record<string, string> = {
  "POST /auth/logout": "Signing in and out: no org or project",
  "POST /auth/email/send-signup": "Signing in and out: no org or project",
  "POST /auth/email/send-login": "Signing in and out: no org or project",
  "POST /auth/email/send": "Signing in and out: no org or project",
  "POST /auth/email/verify": "Signing in and out: no org or project",
  "POST /auth/signup/complete": "Signing in and out: no org or project",
  "POST /auth/sessions/refresh": "The caller's own sessions",
  "DELETE /auth/sessions/all": "The caller's own sessions",
  "DELETE /auth/sessions/:id": "The caller's own sessions",
  "POST /auth/2fa/options": "Signing in and out: no org or project",
  "POST /auth/2fa/verify": "Signing in and out: no org or project",
  "POST /auth/2fa/recovery": "Signing in and out: no org or project",
  "POST /scim/v2/Users": "SCIM: the org's SCIM token only, tested in its own suite",
  "PUT /scim/v2/Users/:id": "SCIM: the org's SCIM token only, tested in its own suite",
  "PATCH /scim/v2/Users/:id": "SCIM: the org's SCIM token only, tested in its own suite",
  "DELETE /scim/v2/Users/:id": "SCIM: the org's SCIM token only, tested in its own suite",
  "POST /github/app/authorize": "The caller's own GitHub connection",
  "POST /github/app/connect": "The caller's own GitHub connection",
  "POST /github/app/disconnect": "The caller's own GitHub connection",
  "POST /oauth/register": "The MCP OAuth server: the caller's own grants",
  "POST /oauth/authorize": "The MCP OAuth server: the caller's own grants",
  "POST /oauth/token": "The MCP OAuth server: the caller's own grants",
  "POST /oauth/revoke": "The MCP OAuth server: the caller's own grants",
  "POST /mcp": "The MCP endpoint: its tools call the API routes in MATRIX",
  "DELETE /mcp": "The MCP endpoint: its tools call the API routes in MATRIX",
  "POST /csp-report": "Writes a log line only",
  "POST /:namespace/:slug/git-upload-pack": "Git over HTTP: token auth, tested in its own suite",
  "POST /:namespace/:slug/git-receive-pack": "Git over HTTP: token auth, tested in its own suite",
  "POST /:namespace/:slug/workspaces/:workspace/git-upload-pack":
    "Git over HTTP: token auth, tested in its own suite",
  "POST /:namespace/:slug/workspaces/:workspace/git-receive-pack":
    "Git over HTTP: token auth, tested in its own suite",
  "POST /admin/invites": "The instance admin's pages: no org or project",
  "POST /admin/invites/:id/withdraw": "The instance admin's pages: no org or project",
  "POST /admin/invites/:id/resend": "The instance admin's pages: no org or project",
  "POST /admin/flags/:name": "The instance admin's pages: no org or project",
  "POST /settings/security/passkeys/:id/rename": "The caller's own account settings",
  "POST /settings/security/passkeys/:id/delete": "The caller's own account settings",
  "POST /settings/security/recovery-codes": "The caller's own account settings",
  "POST /settings/terms/accept": "The caller's own account settings",
  "POST /notifications/unsubscribe": "A signed link for one person's email",
  "POST /settings/account": "The caller's own account settings",
  "POST /settings/username": "The caller's own account settings",
  "POST /settings/tokens": "The caller's own account settings",
  "POST /settings/tokens/:id/revoke": "The caller's own account settings",
  "POST /settings/connections/:id/revoke": "The caller's own account settings",
  "POST /settings/legacy-token/disable": "The caller's own account settings",
  "POST /settings/telemetry": "The caller's own account settings",
  "POST /settings/notifications": "The caller's own account settings",
  "POST /settings/rotate-token": "The caller's own account settings",
  "POST /settings/agents": "The caller's own account settings",
  "POST /settings/agents/:id/delete": "The caller's own account settings",
};

/** API routes a page form posts to that have no row in `FORM_MATRIX`, each with its reason. */
const FORM_EXCLUDED: Record<string, string> = {
  "POST /api/projects":
    "Its org comes from the body; checked by the test after the matrix in this file",
  "POST /api/orgs": "Creates an org, so there is no org yet to hold a role in",
  "POST /api/users/me/delete": "The caller's own account",
  "POST /api/github/installations/:id/link": "The caller's own GitHub App installations",
  "POST /api/github/installations/:id/unlink": "The caller's own GitHub App installations",
  "POST /api/deployments/:id/approve":
    "Outside the API matrix's paths (SI-427); routes-deployments.test.ts covers who may",
  "POST /api/deployments/:id/retry":
    "Outside the API matrix's paths (SI-427); routes-deployments.test.ts covers who may",
  "POST /api/deployments/:id/rollback":
    "Outside the API matrix's paths (SI-427); routes-deployments.test.ts covers who may",
};

/**
 * The API route each org page form changes the same thing as. The page must
 * let in the same people as that route.
 */
const PAGE_TO_API: Record<string, string> = {
  "POST /orgs/:slug/members/add": "POST /api/orgs/:slug/members",
  "POST /orgs/:slug/members/:uid/role": "PATCH /api/orgs/:slug/members/:uid",
  "POST /orgs/:slug/teams": "POST /api/orgs/:slug/teams",
  "POST /orgs/:slug/teams/:id/delete": "DELETE /api/orgs/:slug/teams/:id",
  "POST /orgs/:slug/teams/:id/members": "POST /api/orgs/:slug/teams/:id/members",
  "POST /orgs/:slug/teams/:id/members/:uid/remove": "DELETE /api/orgs/:slug/teams/:id/members/:uid",
  "POST /orgs/:slug/invites": "POST /api/orgs/:slug/invites",
  "POST /orgs/:slug/invites/:id/resend": "POST /api/orgs/:slug/invites/:id/resend",
  "POST /orgs/:slug/invites/:id/renew": "POST /api/orgs/:slug/invites/:id/renew",
  "POST /orgs/:slug/invites/:id/withdraw": "DELETE /api/orgs/:slug/invites/:id",
  "POST /orgs/:slug/invites/:id/join": "POST /api/orgs/:slug/invites/accept",
  // The API has no decline; the invitee alone may answer an invite either way.
  "POST /orgs/:slug/invites/:id/decline": "POST /api/orgs/:slug/invites/accept",
  "POST /orgs/:slug/settings/default-policy": "PUT /api/orgs/:slug/default-policy",
  "POST /orgs/:slug/settings/sso-required": "PUT /api/orgs/:slug/security",
  "POST /orgs/:slug/settings/token-lifetime": "PUT /api/orgs/:slug/security",
  "POST /orgs/:slug/settings/credentials/:kind/:id/revoke":
    "DELETE /api/orgs/:slug/credentials/:kind/:id",
  "POST /orgs/:slug/settings/sso-credentials/revoke":
    "POST /api/orgs/:slug/security/sso-credentials/revoke",
};

/** The people columns: who submits a form with a browser session, or nothing. */
const PEOPLE: Column[] = ["owner", "admin", "writer", "reader", "outsider", "removed", "signedOut"];

// ---------------------------------------------------------------------------
// Fixture: built once, then copied back before every call.
// ---------------------------------------------------------------------------

const logger = createLogger({ component: "role-matrix" });
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const { db, raw } = makeSqliteD1();
let kv = makeFakeKV();
const KEYS = {
  DEPLOY_SECRET_KEY: fakeCredential("role-matrix-deploy-", "0123456789abcdef"),
  SSO_ENCRYPTION_SECRET: fakeCredential("role-matrix-sso-", "0123456789abcdef"),
};
const env = (): Env => ({ DB: db, STATE: kv, ARTIFACTS: {}, ...KEYS }) as unknown as Env;

interface Credential {
  token?: string;
  cookie?: string;
}
const creds: Record<string, Credential> = {};
const ids = { org: "", otherOrg: "", spareTeam: "", change: "", webhook: "", targetToken: "" };

let golden: { tables: [string, string[], unknown[][]][]; kv: [string, string][] } | undefined;
let triggers: { name: string; sql: string }[] = [];

function tableNames(): string[] {
  return (
    raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
}

function capture(): NonNullable<typeof golden> {
  const tables: [string, string[], unknown[][]][] = [];
  for (const table of [...tableNames(), "sqlite_sequence"]) {
    const rows = raw.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
    const columns = rows[0] === undefined ? [] : Object.keys(rows[0]);
    tables.push([table, columns, rows.map((row) => columns.map((column) => row[column]))]);
  }
  return { tables, kv: [...kv.store.entries()] };
}

/** Put every table and KV entry back as the fixture left them. */
function reset(): void {
  if (golden === undefined) throw new Error("fixture not built");
  // audit_log is append-only by trigger; the copy is put back with them off.
  for (const trigger of triggers) raw.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
  raw.exec("PRAGMA foreign_keys = OFF");
  for (const [table, columns, rows] of golden.tables) {
    raw.exec(`DELETE FROM "${table}"`);
    if (rows.length === 0) continue;
    const insert = raw.prepare(
      `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    );
    for (const row of rows) insert.run(...(row as never[]));
  }
  raw.exec("PRAGMA foreign_keys = ON");
  for (const trigger of triggers) raw.exec(trigger.sql);
  kv = makeFakeKV();
  for (const [key, value] of golden.kv) kv.store.set(key, value);
}

/**
 * Everything a route could write, as one string: every D1 table and every KV
 * entry. Left out: the audit row a refused credential leaves (`auth.failed`),
 * the sampled record of a request an org's IP allowlist refused
 * (`org.ip_access_denied` and its `ip-deny-audit:` marker), a token's
 * last-used time, and the rate limiter's counters.
 */
const REFUSAL_AUDITS = ["auth.failed", "org.ip_access_denied"];

function snapshot(): string {
  const parts: string[] = [];
  for (const table of tableNames()) {
    let rows = raw.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
    if (table === "audit_log")
      rows = rows.filter((row) => !REFUSAL_AUDITS.includes(String(row.action)));
    if (table === "api_tokens") rows = rows.map(({ last_used_at: _lastUsed, ...row }) => row);
    parts.push(`${table} ${JSON.stringify(rows)}`);
  }
  const entries = [...kv.store.entries()]
    .filter(([key]) => !key.startsWith("ratelimit:") && !key.startsWith("ip-deny-audit:"))
    .sort();
  parts.push(`kv ${JSON.stringify(entries)}`);
  return parts.join("\n");
}

function changedTables(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  return b.filter((line, i) => line !== a[i]).map((line) => line.split(" ", 1)[0] ?? "");
}

const project: ProjectEntry = {
  id: PROJECT_ID,
  name: "app",
  slug: "app",
  namespace: "@acme",
  ownerId: "",
  ownerType: "org",
  remote: `https://acct.artifacts.cloudflare.net/git/x/${PROJECT_ID}.git`,
  sourceUrl: "https://github.com/example/repo",
  sourceDefaultBranch: "main",
  createdAt: "2026-12-01T00:00:00.000Z",
  visibility: "private",
};

function must<T>(result: { success: true; data: T } | { success: false; error: Error }): T {
  if (!result.success) throw result.error;
  return result.data;
}

async function buildFixture(): Promise<void> {
  const people = [
    "owner",
    "admin",
    "writer",
    "reader",
    "outsider",
    "removed",
    "disabled",
    "target",
  ];
  for (const who of people) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(`usr_${who}`, `${who}@example.com`, who, await hashToken(`legacy-${who}`));
  }

  ids.org = must(await createOrg(db, logger, "usr_owner", "Acme", "acme")).id;
  ids.otherOrg = must(await createOrg(db, logger, "usr_owner", "Globex", "globex")).id;
  await addOrgMember(db, logger, ids.otherOrg, "usr_owner", "admin");
  for (const [who, role] of [
    ["owner", "admin"],
    ["admin", "admin"],
    ["writer", "member"],
    ["reader", "member"],
    ["removed", "member"],
    ["disabled", "member"],
    ["target", "member"],
  ] as const) {
    await addOrgMember(db, logger, ids.org, `usr_${who}`, role);
  }
  const writers = must(await createTeam(db, logger, ids.org, "Writers", "writers", "write"));
  for (const who of ["writer", "removed", "disabled"]) {
    await addTeamMember(db, logger, writers.id, `usr_${who}`);
  }
  // The team and member the team routes act on.
  ids.spareTeam = must(await createTeam(db, logger, ids.org, "Spare", "spare", "read")).id;
  await addTeamMember(db, logger, ids.spareTeam, "usr_target");

  const mint = async (userId: string, binding?: BoundCredentialBinding) =>
    must(
      await createApiToken(db, logger, {
        userId,
        name: `t-${crypto.randomUUID()}`,
        scope: "read_write",
        ...(binding !== undefined ? { binding } : {}),
      }),
    ).plaintext;
  for (const who of ["owner", "admin", "writer", "reader", "outsider", "removed", "disabled"]) {
    const session = must(await createSession(db, `usr_${who}`, logger));
    creds[who] = { token: await mint(`usr_${who}`), cookie: `stratum_session=${session.id}` };
  }
  creds.agent = {
    token: must(await createAgent(db, "usr_admin", "admin-agent", logger)).plaintext,
  };
  creds.otherOrg = { token: await mint("usr_owner", { kind: "org", orgId: ids.otherOrg }) };
  // The credential the revoke routes act on (SI-439): a member's account-wide token.
  ids.targetToken = must(
    await createApiToken(db, logger, { userId: "usr_target", name: "target", scope: "read" }),
  ).token.id;

  project.ownerId = ids.org;
  must(await setProject(kv, project, logger));
  must(
    await setWorkspace(
      kv,
      PROJECT_ID,
      {
        name: "ws-writer",
        remote: `https://acct.artifacts.cloudflare.net/git/x/${PROJECT_ID}-ws-writer.git`,
        parent: PROJECT_ID,
        createdAt: "2026-12-01T00:00:00.000Z",
        createdByUserId: "usr_writer",
      },
      logger,
    ),
  );
  ids.change = must(
    await createChange(db, logger, {
      project: "@acme/app",
      projectId: PROJECT_ID,
      workspace: "ws-writer",
      title: "A change",
      createdByUserId: "usr_writer",
    }),
  ).id;
  // A comment by a member who is not a caller, so resolving it takes write.
  must(
    await addComment(db, logger, {
      changeId: ids.change,
      authorType: "user",
      authorId: "usr_target",
      body: "A comment",
    }),
  );
  must(
    await createIssue(db, logger, {
      project: "app",
      projectId: PROJECT_ID,
      title: "An issue",
      authorType: "user",
      authorId: "usr_target",
    }),
  );
  ids.webhook = must(
    await createWebhook(db, logger, {
      project: "app",
      projectId: PROJECT_ID,
      url: "https://hooks.example.com/stratum",
      createdBy: "usr_owner",
    }),
  ).id;
  must(
    await putSecret(db, logger, KEYS, {
      projectId: PROJECT_ID,
      name: "FOO",
      value: "bar",
      actorId: "usr_owner",
    }),
  );
  // An open invite for the outsider, sent by the second admin.
  raw
    .prepare(
      `INSERT INTO org_invites (id, org_id, email, role, invited_by, created_at, expires_at)
       VALUES (?, ?, 'outsider@example.com', 'member', 'usr_admin', '2026-12-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z')`,
    )
    .run(INVITE_ID, ids.org);
  // A merge conflict waiting on the project, as a sync leaves one.
  await kv.put(
    `conflict:${CONFLICT_ID}`,
    JSON.stringify({
      conflictId: CONFLICT_ID,
      namespace: "@acme",
      slug: "app",
      workspaceName: "ws-writer",
      conflictingFiles: ["a.txt"],
      detectedAt: "2026-12-01T00:00:00.000Z",
      changeId: ids.change,
    }),
  );

  const sso = must(
    await upsertSsoConnection(db, logger, {
      orgId: ids.org,
      issuer: "https://idp.acme.example",
      clientId: "client",
      clientSecretCiphertext: "ciphertext",
      authorizationEndpoint: "https://idp.acme.example/authorize",
      tokenEndpoint: "https://idp.acme.example/token",
      jwksUri: "https://idp.acme.example/jwks",
      emailDomains: ["acme.example"],
    }),
  ).connection;
  must(await setSsoDomainsVerified(db, logger, sso.id, ["acme.example"]));
  must(await setSsoConnectionEnabled(db, logger, sso.id, true));

  // The removed member is removed the way an admin does it; the deactivated
  // user the way SCIM does it.
  const removal = await call("admin", "DELETE", "/api/orgs/acme/members/usr_removed", {});
  if (removal.status !== 200) throw new Error(`removing a member: ${removal.status}`);
  must(await deprovisionUser(db, logger, sso.id, "usr_disabled"));

  triggers = raw.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as {
    name: string;
    sql: string;
  }[];
  golden = capture();
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

type Who = Column | "removedSession" | "disabledToken" | "disabledSession";

async function call(
  who: Who,
  method: string,
  path: string,
  options: RowOptions & { page?: boolean; origin?: string | null },
): Promise<Response> {
  // A browser sends its own origin on a form post; `origin: null` sends none
  // (and no Referer), as a forged or stripped request would.
  const headers: Record<string, string> = {};
  if (options.origin !== null) headers.Origin = options.origin ?? "http://localhost";
  const person = who === "removedSession" ? "removed" : who.replace(/Token$|Session$/, "");
  const credential = creds[person];
  const bySession =
    who === "removedSession" ||
    who === "disabledSession" ||
    (who !== "disabledToken" &&
      (options.session === true || options.page === true) &&
      credential?.cookie !== undefined);
  if (who !== "signedOut" && credential !== undefined) {
    if (bySession) headers.Cookie = credential.cookie ?? "";
    else headers.Authorization = `Bearer ${credential.token}`;
  }
  let body: string | undefined;
  if (options.page) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    headers.Accept = "text/html";
    body = new URLSearchParams(options.fields ?? {}).toString();
  } else {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body ?? {});
  }
  return app.fetch(
    new Request(`http://localhost${path}${options.query ?? ""}`, {
      method,
      headers,
      body,
      redirect: "manual",
    }),
    env(),
    ctx,
  );
}

/** A route pattern with this fixture's ids in place of its parameters. */
function concrete(route: string): string {
  return route
    .replace(/^\/(api\/)?orgs\/:slug/, (prefix) => prefix.replace(":slug", "acme"))
    .replace("/invites/:id", `/invites/${INVITE_ID}`)
    .replace("/teams/:id", `/teams/${ids.spareTeam}`)
    .replace("/members/:uid", "/members/usr_target")
    .replace("/credentials/:kind/:id", `/credentials/api_token/${ids.targetToken}`)
    .replace("/by-username/:username", "/by-username/target")
    .replace(":namespace/:slug", "@acme/app")
    .replace(/^\/api\/projects\/:name\//, "/api/projects/app/")
    .replace("/conflicts/:id", `/conflicts/${CONFLICT_ID}`)
    .replace("/webhooks/:id", `/webhooks/${ids.webhook}`)
    .replace("/changes/:id", `/changes/${ids.change}`)
    .replace("/comments/:commentId", "/comments/COMMENT")
    .replace("/checks/:checkId", "/checks/chk_missing")
    .replace("/review-findings/:findingKey", "/review-findings/missing")
    .replace(/\/workspaces\/:name/, "/workspaces/ws-writer")
    .replace("/issues/:number", "/issues/1")
    .replace("/secrets/:name", "/secrets/FOO")
    .replace("/branches/*", "/branches/feature")
    .replace("/agent-reviews/:id", "/agent-reviews/rev_missing");
}

function commentId(): string {
  const row = raw.prepare("SELECT id FROM change_comments LIMIT 1").get() as { id: string };
  return row.id;
}

/** What a refusal looks like, to tell an allowed caller's answer apart from one. */
async function fingerprint(res: Response): Promise<string> {
  const text = await res.text();
  let error = res.headers.get("location") ?? "";
  try {
    const body = JSON.parse(text) as { error?: unknown; code?: unknown };
    error = `${String(body.code ?? "")} ${String(body.error ?? "")}`;
  } catch {
    // The error page a form's refusal lands on: its message, not the page's
    // head, which every error page shares.
    const hint = /<p class="error-page-hint">([\s\S]*?)<\/p>/.exec(text)?.[1];
    if (error === "") error = hint !== undefined ? `page: ${hint}` : text.slice(0, 200);
  }
  return `${res.status} ${error}`;
}

// ---------------------------------------------------------------------------
// The test
// ---------------------------------------------------------------------------

function rootRoutes(): string[] {
  const root = honoInstances.find(
    (instance) =>
      instance.routes.some((route) => route.path === "/health") &&
      instance.routes.some((route) => route.path === "/api/projects/:namespace/:slug"),
  );
  if (root === undefined) throw new Error("could not find the root Hono app");
  return [
    ...new Set(
      root.routes
        .filter((route) => ["POST", "PUT", "PATCH", "DELETE"].includes(route.method))
        .map((route) => `${route.method} ${route.path}`),
    ),
  ];
}

const IN_SCOPE =
  /^\S+ \/(api\/orgs\/:slug(\/|$)|orgs\/:slug(\/|$)|api\/projects(\/|$)|api\/workspaces(\/|$)|api\/changes(\/|$)|api\/agent-reviews(\/|$))/;

const LETS_IN: Record<string, Column[]> = {
  admin: ["owner", "admin"],
  write: ["owner", "admin", "writer"],
  read: ["owner", "admin", "writer", "reader"],
  invitee: ["outsider"],
  nobody: [],
};

/** Run one row: every refused caller, then every caller let in. Returns the failures. */
async function checkRow(row: Row, page: boolean, gaps: Record<string, string>): Promise<string[]> {
  const [route, allows, ...rest] = row;
  const cells = rest.slice(0, COLUMNS.length) as Cell[];
  const options = (rest[COLUMNS.length] ?? {}) as RowOptions;
  const expected = new Map<Column, Cell>(COLUMNS.map((column, i) => [column, cells[i] as Cell]));

  // The `allows` column agrees with the cells.
  expect(COLUMNS.filter((column) => expected.get(column) === ok)).toEqual(letInBy(allows));

  const [method, pattern] = route.split(" ") as [string, string];
  const callOptions = { ...options, page };
  const path = () => concrete(pattern).replace("COMMENT", commentId());

  // Refused callers first: each must get its answer and change nothing.
  const refused: [Who, Cell][] = [];
  for (const column of COLUMNS) {
    if (expected.get(column) !== ok) refused.push([column, expected.get(column) as Cell]);
  }
  refused.push(["removedSession", options.removedSession ?? (expected.get("removed") as Cell)]);
  refused.push(["disabledToken", 401]);
  refused.push(["disabledSession", expected.get("signedOut") as Cell]);

  const refusals = new Set<string>();
  const failures: string[] = [];
  for (const [who, status] of refused) {
    if (gaps[`${route} ${who}`] !== undefined) continue;
    reset();
    const before = snapshot();
    const res = await call(who, method, path(), callOptions);
    const print = await fingerprint(res);
    refusals.add(print);
    if (res.status !== status) failures.push(`${who}: expected ${status}, got ${print}`);
    const after = snapshot();
    if (after !== before)
      failures.push(`${who}: refused, but changed ${changedTables(before, after)}`);
  }

  // Then each caller let in, on a fresh copy, must not be refused.
  for (const who of COLUMNS.filter((column) => expected.get(column) === ok)) {
    if (gaps[`${route} ${who}`] !== undefined) continue;
    reset();
    const res = await call(who, method, path(), callOptions);
    const print = await fingerprint(res);
    if (res.status === 401 || res.status === 403 || refusals.has(print)) {
      failures.push(`${who}: expected to be let in, got ${print}`);
    }
  }
  return failures;
}

/** The callers an `allows` value lets in, in column order. */
function letInBy(allows: Allows): Column[] {
  const [level, agent] = allows.split("+") as [string, string | undefined];
  const letIn = [...(LETS_IN[level] ?? []), ...(agent === "agent" ? ["agent" as const] : [])];
  return COLUMNS.filter((column) => letIn.includes(column));
}

const SRC = new URL("../src/", import.meta.url);

/** Source with comments removed, so prose that mentions a form doesn't count. */
function code(rel: string): string {
  return readFileSync(new URL(rel, SRC), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** The value of `const NAME = "..."` or `` const NAME = `...` `` last set before `at`, in any file. */
function constantValue(files: Map<string, string>, file: string, name: string, at: number): string {
  const definition = new RegExp(`const ${name}\\s*=\\s*(\`[^\`]*\`|"[^"]*")`, "g");
  const own = files.get(file) ?? "";
  let found: string | undefined;
  for (const match of own.matchAll(definition)) {
    if ((match.index ?? 0) < at) found = match[1];
  }
  if (found === undefined) {
    for (const text of files.values()) {
      const exported = new RegExp(`export const ${name}\\s*=\\s*(\`[^\`]*\`|"[^"]*")`).exec(text);
      if (exported) found = exported[1];
    }
  }
  if (found === undefined) throw new Error(`${file}: cannot resolve the form action ${name}`);
  return found.slice(1, -1);
}

/**
 * Where every page's `<form method="post">` posts, read from the source under
 * src/: the `action` with each `${...}` part as `:p`, and a constant
 * (`action={base}`, `` `${base}/x` ``) replaced by its value.
 */
function pageFormTargets(): { file: string; action: string }[] {
  const files = new Map<string, string>();
  for (const rel of readdirSync(SRC, { recursive: true }) as string[]) {
    const path = rel.split("\\").join("/");
    if (/\.tsx?$/.test(path) && !path.endsWith(".d.ts")) files.set(path, code(path));
  }
  const targets: { file: string; action: string }[] = [];
  for (const [file, text] of files) {
    for (const tag of text.matchAll(/<form\b([^>]*)>/g)) {
      const attributes = tag[1] ?? "";
      if (!/\bmethod=["']post["']/i.test(attributes)) continue;
      const at = tag.index ?? 0;
      const raw =
        /\baction=\{`([^`]*)`\}/.exec(attributes)?.[1] ??
        /\baction="([^"]*)"/.exec(attributes)?.[1] ??
        /\baction=\{([A-Za-z_$][\w$]*)\}/.exec(attributes)?.[1];
      if (raw === undefined) throw new Error(`${file}: a post form with no action this test reads`);
      let action = /^[A-Za-z_$][\w$]*$/.test(raw) ? constantValue(files, file, raw, at) : raw;
      // A leading `${base}` names a constant too.
      action = action.replace(/^\$\{([A-Za-z_$][\w$]*)\}/, (_, name: string) =>
        constantValue(files, file, name, at),
      );
      action = action
        .replace(/\$\{[^}]*\}/g, ":p")
        .replace(/[?#].*$/, "")
        .replace(/\/+$/, "");
      targets.push({ file, action });
    }
  }
  return targets;
}

/**
 * The router's POST routes a form action can reach. A `:p` in the action
 * stands for a route parameter; only when no route matches that way (an
 * action whose last segment is computed, like resolve or unresolve) does it
 * stand for any one segment, and then every route it could be counts.
 */
function routesFor(action: string, routes: string[]): string[] {
  const parts = action.split("/");
  const reach = (loose: boolean) =>
    routes.filter((route) => {
      const [method, pattern] = route.split(" ") as [string, string];
      if (method !== "POST") return false;
      const segments = pattern.split("/");
      const fits = (segment: string, i: number) => {
        const part = parts[i] ?? "";
        if (segment.startsWith(":")) return true;
        return segment === part || (loose && part === ":p");
      };
      if (segments.at(-1) === "*") {
        const head = segments.slice(0, -1);
        return parts.length > head.length && head.every(fits);
      }
      return segments.length === parts.length && segments.every(fits);
    });
  const strict = reach(false);
  return strict.length > 0 ? strict : reach(true);
}

/** Every route a page form submits to, with a browser session. */
function formRoutes(): string[] {
  return [
    ...MATRIX.map((row) => row[0]).filter((route) => route.split(" ")[1]?.startsWith("/orgs/")),
    ...FORM_MATRIX.map((row) => row[0]),
  ];
}

let originalFetch: typeof fetch;
beforeAll(async () => {
  // Nothing here should leave the process; a route that tries gets an error.
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async () => new Response("unexpected", { status: 599 })) as never;
  await buildFixture();
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("the role matrix", () => {
  it("has a row for every write route under the org and project paths", () => {
    const routes = rootRoutes().filter((route) => IN_SCOPE.test(route));
    const covered = [...MATRIX.map((row) => row[0]), ...Object.keys(EXCLUDED)];
    expect(routes.filter((route) => !covered.includes(route)).sort()).toEqual([]);
    expect(covered.filter((route) => !routes.includes(route)).sort()).toEqual([]);
    expect(new Set(covered).size).toBe(covered.length);
  });

  it.each(MATRIX.map((row) => [row[0], row] as const))("%s", async (_route, row) => {
    const page = row[0].split(" ")[1]?.startsWith("/orgs/") === true;
    expect(await checkRow(row, page, KNOWN_GAPS)).toEqual([]);
  });
  // POST /api/projects has no row because its org comes from the body; these
  // are the same checks with the org named there.
  it("POST /api/projects with the org in the body", async () => {
    const body = { name: "made-here", org: "acme" };
    const refused: [Who, number][] = [
      ["outsider", 403],
      ["reader", 403],
      ["removed", 403],
      ["removedSession", 403],
      ["otherOrg", 403],
      ["agent", 401],
      ["disabledToken", 401],
      ["signedOut", 401],
    ];
    const failures: string[] = [];
    for (const [who, status] of refused) {
      reset();
      const before = snapshot();
      const res = await call(who, "POST", "/api/projects", { body });
      if (res.status !== status)
        failures.push(`${who}: expected ${status}, got ${await fingerprint(res)}`);
      const after = snapshot();
      if (after !== before)
        failures.push(`${who}: refused, but changed ${changedTables(before, after)}`);
    }
    // Let in means not refused, as on the matrix rows: with no repository
    // storage in this fixture, creating the repository then fails with a 500.
    for (const who of ["owner", "admin", "writer"] as const) {
      reset();
      const res = await call(who, "POST", "/api/projects", { body });
      if (res.status === 401 || res.status === 403)
        failures.push(`${who}: expected to be let in, got ${await fingerprint(res)}`);
    }
    expect(failures).toEqual([]);
  });
});

// Page forms (SI-438): the same callers submitting each page's form the way a
// browser does, the missing same-origin case, and the page against its API.
describe("the role matrix for page forms", () => {
  it("has a row or a reason for every write route outside /api", () => {
    const routes = rootRoutes().filter((route) => !route.split(" ")[1]?.startsWith("/api/"));
    const covered = [
      ...MATRIX.map((row) => row[0]).filter((route) => !route.split(" ")[1]?.startsWith("/api/")),
      ...Object.keys(PAGE_EXCLUDED),
    ];
    expect(routes.filter((route) => !covered.includes(route)).sort()).toEqual([]);
    expect(covered.filter((route) => !routes.includes(route)).sort()).toEqual([]);
    expect(new Set(covered).size).toBe(covered.length);
  });

  it("has a row or a reason for every route a page's form posts to", () => {
    const routes = rootRoutes();
    const pageRows = new Set(MATRIX.map((row) => row[0]).filter((r) => !r.includes(" /api/")));
    const formRows = new Set(FORM_MATRIX.map((row) => row[0]));
    const posted = new Set<string>();
    const failures: string[] = [];
    for (const { file, action } of pageFormTargets()) {
      const reached = routesFor(action, routes);
      if (reached.length === 0) failures.push(`${file}: posts to ${action}, which no route takes`);
      for (const route of reached) {
        posted.add(route);
        if (route.includes(" /api/")) {
          if (!formRows.has(route) && FORM_EXCLUDED[route] === undefined)
            failures.push(`${file}: posts to ${route}, which has no row in FORM_MATRIX`);
        } else if (!pageRows.has(route) && PAGE_EXCLUDED[route] === undefined) {
          failures.push(`${file}: posts to ${route}, which has no row in MATRIX`);
        }
      }
    }
    // And no row or reason for a route no form posts to.
    for (const route of [...formRows, ...Object.keys(FORM_EXCLUDED)]) {
      if (!posted.has(route)) failures.push(`${route}: no page form posts here`);
    }
    for (const route of pageRows) {
      if (!posted.has(route)) failures.push(`${route}: no page form posts here`);
    }
    expect(new Set(formRows).size).toBe(FORM_MATRIX.length);
    expect(failures.sort()).toEqual([]);
  });

  it.each(FORM_MATRIX.map((row) => [row[0], row] as const))("%s", async (_route, row) => {
    expect(await checkRow(row, true, FORM_KNOWN_GAPS)).toEqual([]);
  });

  // The same people on the page as on the API: anything else is a gap, fixed
  // so both follow the API's rule.
  it("lets in the same people on each page form as on its API route", () => {
    const rows = new Map(MATRIX.map((row) => [row[0], row]));
    const people = (row: Row): Column[] =>
      PEOPLE.filter((column) => row[2 + COLUMNS.indexOf(column)] === ok);
    const failures: string[] = [];
    const pairs: [Row, string][] = [
      ...MATRIX.filter((row) => row[0].includes(" /orgs/")).map((row): [Row, string] => [
        row,
        PAGE_TO_API[row[0]] ?? "",
      ]),
      ...FORM_MATRIX.map((row): [Row, string] => [row, row[0]]),
    ];
    for (const [pageRow, apiRoute] of pairs) {
      const apiRow = rows.get(apiRoute);
      if (apiRow === undefined) {
        failures.push(`${pageRow[0]}: no API row named ${JSON.stringify(apiRoute)}`);
        continue;
      }
      const onPage = people(pageRow).join(",");
      const onApi = people(apiRow).join(",");
      if (onPage !== onApi)
        failures.push(`${pageRow[0]}: lets in ${onPage}; ${apiRoute}: ${onApi}`);
    }
    expect(failures).toEqual([]);
  });

  // With no same-origin Origin or Referer, or a foreign Origin, the session
  // POST is refused before the route runs, and nothing is written.
  it.each(formRoutes().map((route) => [route] as const))(
    "%s refuses a post with no same-origin header",
    async (route) => {
      const row = [...MATRIX, ...FORM_MATRIX].find((r) => r[0] === route) as Row;
      const options = (row[2 + COLUMNS.length] ?? {}) as RowOptions;
      const allowed = letInBy(row[1]).filter((column) => column !== "agent");
      const who: Column = allowed[0] ?? "owner";
      const [method, pattern] = route.split(" ") as [string, string];
      const failures: string[] = [];
      for (const origin of [null, "https://elsewhere.example"]) {
        reset();
        const before = snapshot();
        const res = await call(who, method, concrete(pattern).replace("COMMENT", commentId()), {
          ...options,
          page: true,
          origin,
        });
        const print = await fingerprint(res);
        if (res.status !== 403)
          failures.push(`${who}, Origin ${origin}: expected 403, got ${print}`);
        const after = snapshot();
        if (after !== before)
          failures.push(
            `${who}, Origin ${origin}: refused, but changed ${changedTables(before, after)}`,
          );
      }
      expect(failures).toEqual([]);
    },
  );
});

// An org's "require a second factor" policy and its IP allowlist refuse an
// admin who doesn't meet them on /api/orgs/:slug/*. The org's pages, and the
// forms on them, change the same things, so they are refused too, and nothing
// is written.
describe("an org policy the caller doesn't meet, on the org's pages", () => {
  const policies = {
    "require a second factor": "UPDATE orgs SET require_second_factor = 1 WHERE slug = 'acme'",
    "an IP allowlist": `UPDATE orgs SET ip_allowlist = '["10.0.0.0/8"]' WHERE slug = 'acme'`,
  };
  const adminForms = MATRIX.filter((row) => row[0].includes(" /orgs/") && row[1] === "admin");

  it.each(
    Object.entries(policies).flatMap(([policy, sql]) =>
      adminForms.map((row) => [row[0], policy, sql, row] as const),
    ),
  )("%s with %s", async (route, _policy, sql, row) => {
    const options = (row[2 + COLUMNS.length] ?? {}) as RowOptions;
    const apiRoute = PAGE_TO_API[route] ?? "";
    const apiRow = MATRIX.find((r) => r[0] === apiRoute);
    const failures: string[] = [];
    for (const who of ["owner", "admin"] as const) {
      for (const [target, page, rowOptions] of [
        [route, true, options],
        [apiRoute, false, (apiRow?.[2 + COLUMNS.length] ?? {}) as RowOptions],
      ] as const) {
        const [method, pattern] = target.split(" ") as [string, string];
        reset();
        raw.prepare(sql).run();
        const before = snapshot();
        const res = await call(who, method, concrete(pattern), { ...rowOptions, page });
        const print = await fingerprint(res);
        if (res.status !== 403) failures.push(`${who} ${target}: expected 403, got ${print}`);
        const after = snapshot();
        if (after !== before)
          failures.push(`${who} ${target}: refused, but changed ${changedTables(before, after)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  // The pages themselves, read with a browser session.
  it.each(Object.entries(policies))(
    "every org page refuses the owner under %s",
    async (_policy, sql) => {
      const failures: string[] = [];
      for (const pattern of orgPagePaths()) {
        reset();
        raw.prepare(sql).run();
        const res = await app.fetch(
          new Request(`http://localhost${concrete(pattern)}`, {
            headers: { Cookie: creds.owner?.cookie ?? "", Accept: "text/html" },
            redirect: "manual",
          }),
          env(),
          ctx,
        );
        if (res.status !== 403) failures.push(`GET ${pattern}: expected 403, got ${res.status}`);
      }
      expect(failures).toEqual([]);
    },
  );
});

/** Every page under `/orgs/:slug/` a browser can GET, from the router. */
function orgPagePaths(): string[] {
  const root = honoInstances.find((instance) =>
    instance.routes.some((route) => route.path === "/api/projects/:namespace/:slug"),
  );
  return [
    ...new Set(
      (root?.routes ?? [])
        .filter((route) => route.method === "GET" && route.path.startsWith("/orgs/:slug/"))
        .map((route) => route.path),
    ),
  ];
}
