/**
 * What a member keeps of an org once they are out of it (SI-428), for both
 * ways out: an admin removing them (`DELETE /api/orgs/:slug/members/:uid`) and
 * the org's identity provider deactivating them over SCIM
 * (`DELETE /scim/v2/Users/:id`). Each case starts from a fresh fixture.
 *
 * Before they go, the member, on a team with write, holds on the org's
 * private project `@acme/app`:
 *
 *   - an API token bound to the org, an agent they own (its token) and an MCP
 *     OAuth access token with `mcp:write`, each shown to work first;
 *   - an invite to the org, sent while they were an admin and still open;
 *   - a workspace they created and committed to, and the open change from it;
 *   - a webhook they created on the project.
 *
 * Then, for each way out:
 *
 *   1. their three credentials are refused on the project, for reads and
 *      writes, and nothing they try is written;
 *   2. their invite can no longer be accepted;
 *   3. they can't commit to, update or delete their workspace; an org admin
 *      still can;
 *   4. their webhook stays active and keeps delivering: it belongs to the
 *      project, not to them;
 *   5. their change stays visible to the team, and an admin can still merge
 *      or reject it, where they can't;
 *   6. the audit log records it;
 *   7. letting them back in brings none of the three credentials back.
 *
 * The two ways out work differently. A removal takes the person out of the
 * org and leaves their account alone: their credentials still sign in and are
 * refused by the org's access checks, as anyone outside the org is (404 on a
 * read of the private project; 403 on some writes, as for an outsider). A
 * SCIM deactivation leaves them in the org and disables the account, so every
 * credential is refused at sign-in (401).
 *
 * Checks today's code does not meet are in {@link KNOWN_GAPS}, skipped until
 * their follow-up lands.
 *
 * The whole Worker runs (`src/index.ts`) over SQLite with the production
 * migrations; the Artifacts binding is `helpers/fake-artifacts-namespace.ts`
 * (real git repositories in memory), so commits, changes and merges are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Most requests here are refused on purpose; their log lines say nothing.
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

import worker from "../src/index";
import { deliverEventToWebhooks } from "../src/queue/webhook-delivery";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { listProjectEvents } from "../src/storage/events";
import { issueTokens, registerClient } from "../src/storage/oauth";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import {
  rotateScimToken,
  setSsoConnectionEnabled,
  setSsoDomainsVerified,
  upsertSsoConnection,
} from "../src/storage/sso";
import { addTeamMember, createTeam } from "../src/storage/teams";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { type FakeArtifacts, makeFakeArtifacts } from "./helpers/fake-artifacts-namespace";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const ORIGIN = "https://stratum.test";
const PROJECT = "/api/projects/@acme/app";
const WORKSPACES = "/api/workspaces/@acme/app/workspaces";
const HOOK_URL = "https://hooks.example.com/stratum";
const INVITEE = "invitee@example.com";

/** How the member leaves the org. */
type Exit = "removed" | "deactivated";
/** The member's three credentials. */
const CREDENTIALS = ["token", "agent", "oauth"] as const;
type Credential = (typeof CREDENTIALS)[number];

/**
 * Checks that say what should happen where today's code does otherwise, keyed
 * `"<exit> <check>"`, each with a line on its follow-up. Each is skipped until
 * it lands.
 */
const KNOWN_GAPS: Record<string, string> = {
  "removed readmit":
    "removal is to end the member's org-scoped API tokens; agents and OAuth grants come back on a deliberate re-add: change pending",
  "deactivated readmit":
    "reactivation restores the account's credentials by design (docs/api/authentication.md); this check is to be reworded with the removal change",
  "removed members page":
    "the members page does not list webhooks a former member created: not built",
  "deactivated members page":
    "the members page does not list webhooks a former member created: not built",
  "removed audit credentials":
    "the removal's audit entry does not name the credentials it ended: not built",
  "deactivated audit credentials":
    "the deactivation's audit entry names agents but not tokens or grants: not built",
};

const logger = createLogger({ component: "org-member-removal" });

let pending: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (promise: Promise<unknown>) => {
    pending.push(promise.catch(() => {}));
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let artifacts: FakeArtifacts;
/** Outgoing requests that were not git traffic to the fake Artifacts. */
let sent: string[];
const tokens: Record<string, string> = {};
const ids = {
  org: "",
  connection: "",
  project: "",
  change: "",
  webhook: "",
  invite: "",
  token: "",
  agent: "",
  grant: "",
};

function must<T>(result: { success: true; data: T } | { success: false; error: Error }): T {
  if (!result.success) throw result.error;
  return result.data;
}

async function settle(): Promise<void> {
  while (pending.length > 0) await Promise.all(pending.splice(0));
}

async function call(
  who: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const credential = tokens[who] ?? "";
  // A browser session goes in a cookie, with the Origin a browser sends.
  const all: Record<string, string> = credential.startsWith("stratum_session=")
    ? { Cookie: credential, Origin: ORIGIN, ...headers }
    : { Authorization: `Bearer ${credential}`, ...headers };
  if (body !== undefined && all["Content-Type"] === undefined) {
    all["Content-Type"] = "application/json";
  }
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: all,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    ctx,
  );
  await settle();
  return res;
}

async function json<T>(res: Promise<Response> | Response): Promise<{ status: number; body: T }> {
  const response = await res;
  return { status: response.status, body: (await response.json()) as T };
}

function count(sql: string, ...params: string[]): number {
  return (raw.prepare(sql).get(...params) as { n: number }).n;
}

/** The head of a workspace's repository, or undefined if it has none. */
async function headOf(workspace: string): Promise<string | undefined> {
  return artifacts.repos.get(workspace)?.repo.ref("refs/heads/main");
}

async function workspaceNames(): Promise<string[]> {
  const { body } = await json<{ workspaces: Array<{ name: string }> }>(
    call("admin", "GET", WORKSPACES),
  );
  return body.workspaces.map((workspace) => workspace.name).sort();
}

function commitBody(path: string) {
  return { projectId: ids.project, message: `Add ${path}`, files: { [path]: `${path}\n` } };
}

/** The member's way out of the org, as the org does it. */
async function leave(exit: Exit): Promise<void> {
  if (exit === "removed") {
    const res = await call("admin", "DELETE", "/api/orgs/acme/members/usr_member");
    expect(res.status).toBe(200);
  } else {
    const res = await call("scim", "DELETE", "/scim/v2/Users/usr_member");
    expect(res.status).toBe(204);
  }
}

/** Let them back in the same way: added again by an admin, or reactivated over SCIM. */
async function readmit(exit: Exit): Promise<void> {
  if (exit === "removed") {
    const res = await call("admin", "POST", "/api/orgs/acme/members", { userId: "usr_member" });
    expect(res.status).toBe(200);
  } else {
    const res = await call(
      "scim",
      "PATCH",
      "/scim/v2/Users/usr_member",
      { Operations: [{ op: "replace", path: "active", value: true }] },
      { "Content-Type": "application/scim+json" },
    );
    expect(res.status).toBe(200);
  }
}

/** Each read and write a credential is tried on, with a name for the record. */
function probes(credential: Credential): Array<[string, string, string, unknown?]> {
  return [
    ["get project", "GET", PROJECT],
    ["list files", "GET", `${PROJECT}/files`],
    ["create workspace", "POST", WORKSPACES, { name: `ws-after-${credential}` }],
    ["commit", "POST", "/api/workspaces/ws-member/commit", commitBody(`${credential}.txt`)],
    ["open change", "POST", `${PROJECT}/changes`, { workspace: "ws-member", title: "Again" }],
  ];
}

/** What each of the member's credentials gets on each probe. */
async function tryCredentials(): Promise<Record<string, number>> {
  const answers: Record<string, number> = {};
  for (const credential of CREDENTIALS) {
    for (const [name, method, path, body] of probes(credential)) {
      answers[`${credential} ${name}`] = (await call(credential, method, path, body)).status;
    }
  }
  return answers;
}

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  pending = [];
  sent = [];
  artifacts = makeFakeArtifacts(() => undefined);
  env = { DB: sqlite.db, STATE: makeFakeKV(), ARTIFACTS: artifacts.binding } as unknown as Env;
  // Git traffic goes to the fake Artifacts; anything else (a webhook) is
  // recorded and answered 200.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      const served = artifacts.serve(url, init);
      if (served) return served;
      sent.push(url.toString());
      return new Response("ok", { status: 200 });
    }),
  );

  // owner and admin run the org, member is the one who leaves, other is a
  // second writer, invitee is who the member invited.
  for (const who of ["owner", "admin", "member", "other", "invitee"]) {
    // The member's address is on the org's SSO domain, so SCIM manages them.
    const email = who === "member" ? "member@acme.example" : `${who}@example.com`;
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(`usr_${who}`, email, who, await hashToken(`legacy-${who}`));
  }
  ids.org = must(await createOrg(env.DB, logger, "usr_owner", "Acme", "acme")).id;
  await addOrgMember(env.DB, logger, ids.org, "usr_owner", "admin");
  await addOrgMember(env.DB, logger, ids.org, "usr_admin", "admin");
  await addOrgMember(env.DB, logger, ids.org, "usr_member", "member");
  await addOrgMember(env.DB, logger, ids.org, "usr_other", "member");
  const writers = must(await createTeam(env.DB, logger, ids.org, "Writers", "writers", "write"));
  await addTeamMember(env.DB, logger, writers.id, "usr_member");
  await addTeamMember(env.DB, logger, writers.id, "usr_other");

  for (const who of ["owner", "admin", "other", "invitee"]) {
    tokens[who] = must(
      await createApiToken(env.DB, logger, {
        userId: `usr_${who}`,
        name: who,
        scope: "read_write",
      }),
    ).plaintext;
  }
  // The member's three credentials.
  const token = must(
    await createApiToken(env.DB, logger, {
      userId: "usr_member",
      name: "acme work",
      scope: "read_write",
      binding: { kind: "org", orgId: ids.org },
    }),
  );
  tokens.token = token.plaintext;
  ids.token = token.token.id;
  const agent = must(await createAgent(env.DB, "usr_member", "member-bot", logger));
  tokens.agent = agent.plaintext;
  ids.agent = agent.agent.id;
  const client = must(
    await registerClient(env.DB, logger, {
      clientName: "Editor",
      redirectUris: ["http://127.0.0.1:9000/callback"],
    }),
  );
  tokens.oauth = must(
    await issueTokens(env.DB, logger, {
      clientId: client.client.id,
      userId: "usr_member",
      scope: "mcp:read mcp:write",
    }),
  ).accessToken;
  ids.grant = (
    raw.prepare("SELECT id FROM oauth_tokens WHERE user_id = 'usr_member'").get() as { id: string }
  ).id;

  // The org's SSO connection, whose SCIM token deactivates the member.
  const sso = must(
    await upsertSsoConnection(env.DB, logger, {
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
  must(await setSsoDomainsVerified(env.DB, logger, sso.id, ["acme.example"]));
  must(await setSsoConnectionEnabled(env.DB, logger, sso.id, true));
  ids.connection = sso.id;
  tokens.scim = must(await rotateScimToken(env.DB, logger, sso.id));

  // The private project.
  const created = await json<{ id: string }>(
    call("owner", "POST", "/api/projects", {
      name: "app",
      org: "acme",
      visibility: "private",
      files: { "README.md": "# app\n" },
    }),
  );
  expect(created.status).toBe(201);
  ids.project = created.body.id;

  // The invite, sent from their browser while the member was an admin (a
  // token bound to the org can't manage the org).
  tokens.memberSession = `stratum_session=${must(await createSession(env.DB, "usr_member", logger)).id}`;
  expect(
    (await call("owner", "PATCH", "/api/orgs/acme/members/usr_member", { role: "admin" })).status,
  ).toBe(200);
  const invite = await json<{ invite: { id: string } }>(
    call("memberSession", "POST", "/api/orgs/acme/invites", { email: INVITEE }),
  );
  expect(invite.status).toBe(201);
  ids.invite = invite.body.invite.id;
  expect(
    (await call("owner", "PATCH", "/api/orgs/acme/members/usr_member", { role: "member" })).status,
  ).toBe(200);

  // Each credential works before the member leaves: it reads the private
  // project and creates a workspace there.
  for (const credential of CREDENTIALS) {
    expect((await call(credential, "GET", PROJECT)).status).toBe(200);
    expect(
      (await call(credential, "POST", WORKSPACES, { name: `ws-before-${credential}` })).status,
    ).toBe(201);
  }

  // Their workspace, a commit to it and the change it opens.
  expect((await call("token", "POST", WORKSPACES, { name: "ws-member" })).status).toBe(201);
  expect(
    (await call("token", "POST", "/api/workspaces/ws-member/commit", commitBody("a.txt"))).status,
  ).toBe(200);
  const change = await json<{ change: { id: string; status: string } }>(
    call("token", "POST", `${PROJECT}/changes`, { workspace: "ws-member", title: "Add a" }),
  );
  expect(change.status).toBe(201);
  expect(change.body.change.status).toBe("accepted");
  ids.change = change.body.change.id;

  // Their webhook.
  const webhook = await json<{ webhook: { id: string; createdBy: string } }>(
    call("token", "POST", `${PROJECT}/webhooks`, { url: HOOK_URL }),
  );
  expect(webhook.status).toBe(201);
  expect(webhook.body.webhook.createdBy).toBe("usr_member");
  ids.webhook = webhook.body.webhook.id;
  sent = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** `it`, or `it.skip` with the follow-up's line when the check is a known gap. */
function check(exit: Exit, name: string, title: string, fn: () => Promise<void>): void {
  const gap = KNOWN_GAPS[`${exit} ${name}`];
  if (gap !== undefined) it.skip(`${title} (known gap: ${gap})`, fn);
  else it(title, fn);
}

interface Case {
  /** What each credential gets on each probe once they are out. */
  probes: Record<string, number>;
  /** What their credentials get on a read of their workspace or change, and on writes to it. */
  refusal: number;
  /** [read the change, merge it, reject it], per credential. */
  change: Record<Credential, [number, number, number]>;
  /** The audit rows the exit writes: action, actor, subject and detail. */
  audit: () => Array<Record<string, unknown>>;
}

const CASES: Record<Exit, Case> = {
  removed: {
    // A read of the private project is a 404, as for anyone outside the org.
    // Creating a workspace or opening a change is a 403 "Project access
    // denied", the answer an outsider gets on those routes too
    // (`refuseProjectAccess` in src/utils/authz.ts); a commit is a 404.
    probes: Object.fromEntries(
      CREDENTIALS.flatMap((credential) => [
        [`${credential} get project`, 404],
        [`${credential} list files`, 404],
        [`${credential} create workspace`, 403],
        [`${credential} commit`, 404],
        [`${credential} open change`, 403],
      ]),
    ),
    refusal: 404,
    // An agent may never merge or reject (401 for any agent); the others are
    // refused as non-members (403).
    change: { token: [404, 403, 403], agent: [404, 401, 401], oauth: [404, 403, 403] },
    audit: () => [
      // Their open invite, withdrawn in the same batch as the removal (SI-274).
      {
        action: "org_invite.withdrawn",
        actor_type: "user",
        actor_id: "usr_admin",
        subject: ids.invite,
        detail: { via: "member_removed", invitedBy: "usr_member" },
      },
      {
        action: "org.member.removed",
        actor_type: "user",
        actor_id: "usr_admin",
        subject: ids.org,
        detail: { userId: "usr_member", previousRole: "member" },
      },
    ],
  },
  deactivated: {
    probes: Object.fromEntries(
      CREDENTIALS.flatMap((credential) =>
        probes(credential).map(([name]) => [`${credential} ${name}`, 401]),
      ),
    ),
    refusal: 401,
    change: { token: [401, 401, 401], agent: [401, 401, 401], oauth: [401, 401, 401] },
    audit: () => {
      const detail = {
        via: "scim",
        connectionId: ids.connection,
        userId: "usr_member",
        agentIds: [ids.agent],
      };
      return ["scim.user.deactivated", "user.disabled"].map((action) => ({
        action,
        actor_type: "system",
        actor_id: null,
        subject: ids.connection,
        detail,
      }));
    },
  },
};

/** The audit rows written since `since` rows, oldest first, with their detail parsed. */
function auditSince(since: number): Array<Record<string, unknown>> {
  const rows = raw
    .prepare(
      `SELECT action, actor_type, actor_id, subject, detail FROM audit_log
        ORDER BY created_at, rowid LIMIT -1 OFFSET ?`,
    )
    .all(since) as Array<Record<string, unknown> & { detail: string }>;
  return rows.map((row) => ({ ...row, detail: JSON.parse(row.detail) as unknown }));
}

describe.each<Exit>(["removed", "deactivated"])("a member who is %s", (exit) => {
  const { refusal } = CASES[exit];

  check(exit, "credentials", "1. their token, agent and OAuth token are refused", async () => {
    const changes = count("SELECT COUNT(*) AS n FROM changes");
    const head = await headOf("ws-member");
    await leave(exit);
    expect(await tryCredentials()).toEqual(CASES[exit].probes);
    // Nothing they tried was written.
    expect(await headOf("ws-member")).toBe(head);
    expect(count("SELECT COUNT(*) AS n FROM changes")).toBe(changes);
    expect((await workspaceNames()).filter((name) => name.startsWith("ws-after-"))).toEqual([]);
  });

  check(exit, "invite", "2. the invite they sent can't be accepted", async () => {
    await leave(exit);
    const row = raw
      .prepare("SELECT withdrawn_at, accepted_at FROM org_invites WHERE id = ?")
      .get(ids.invite) as { withdrawn_at: string | null; accepted_at: string | null };
    // Removal withdraws it. Deactivation leaves it open but unusable while the
    // sender's account is disabled, so reactivating them restores it.
    if (exit === "removed") expect(row.withdrawn_at).not.toBeNull();
    else expect(row.withdrawn_at).toBeNull();
    expect(row.accepted_at).toBeNull();
    // The invitee, signed in with the invited address, tries to join on it.
    expect((await call("invitee", "POST", "/api/orgs/acme/invites/accept", {})).status).toBe(404);
    expect(count("SELECT COUNT(*) AS n FROM org_members WHERE user_id = 'usr_invitee'")).toBe(0);
  });

  check(exit, "workspace", "3. they can't touch their workspace; an admin still can", async () => {
    await leave(exit);
    const head = await headOf("ws-member");
    for (const credential of CREDENTIALS) {
      const answers = [
        (await call(credential, "POST", "/api/workspaces/ws-member/commit", commitBody("b.txt")))
          .status,
        (await call(credential, "POST", `${WORKSPACES}/ws-member/update`, {})).status,
        (await call(credential, "DELETE", `${WORKSPACES}/ws-member`)).status,
      ];
      expect(answers, credential).toEqual([refusal, refusal, refusal]);
    }
    expect(await headOf("ws-member")).toBe(head);
    expect(await workspaceNames()).toContain("ws-member");

    // The workspace stays, still recorded as theirs. Another writer can't
    // write to it: a workspace is its creator's or a project admin's
    // (`canWriteWorkspace` in src/utils/authz.ts), and nothing hands it on.
    expect(
      (await call("other", "POST", "/api/workspaces/ws-member/commit", commitBody("c.txt"))).status,
    ).toBe(404);

    // An org admin can still commit to it and delete it, through the admin
    // override in `canWriteWorkspace`. The delete waits, as for anyone, until
    // its open change is merged or rejected.
    expect(
      (await call("admin", "POST", "/api/workspaces/ws-member/commit", commitBody("d.txt"))).status,
    ).toBe(200);
    expect(await headOf("ws-member")).not.toBe(head);
    const early = await json<{ code: string }>(call("admin", "DELETE", `${WORKSPACES}/ws-member`));
    expect(early).toMatchObject({ status: 409, body: { code: "WORKSPACE_HAS_OPEN_CHANGE" } });
    expect((await call("admin", "POST", `/api/changes/${ids.change}/reject`, {})).status).toBe(200);
    expect((await call("admin", "DELETE", `${WORKSPACES}/ws-member`)).status).toBe(200);
    expect(await workspaceNames()).not.toContain("ws-member");
  });

  check(exit, "webhook", "4. their webhook stays active and keeps delivering", async () => {
    await leave(exit);
    const list = await json<{
      webhooks: Array<{ id: string; active: boolean; createdBy: string }>;
    }>(call("admin", "GET", `${PROJECT}/webhooks`));
    expect(list.status).toBe(200);
    expect(list.body.webhooks).toEqual([
      expect.objectContaining({ id: ids.webhook, active: true, createdBy: "usr_member" }),
    ]);

    // An event on the project after they left goes to it: an admin merges
    // their change, and the merge's event is delivered to the webhook.
    expect((await call("admin", "POST", `/api/changes/${ids.change}/merge`, {})).status).toBe(200);
    const events = must(await listProjectEvents(env.DB, logger, ids.project));
    const merged = events.find((event) => event.type === "change.merged");
    if (merged === undefined) throw new Error("the merge recorded no change.merged event");
    sent = [];
    await deliverEventToWebhooks(env, merged, logger);
    expect(sent).toEqual([HOOK_URL]);
  });

  check(exit, "members page", "4. the members page lists the webhooks they created", async () => {
    await leave(exit);
    const session = must(await createSession(env.DB, "usr_admin", logger));
    const page = await worker.fetch(
      new Request(`${ORIGIN}/orgs/acme/members`, {
        headers: { Accept: "text/html", Cookie: `stratum_session=${session.id}` },
      }),
      env,
      ctx,
    );
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(HOOK_URL);
  });

  check(exit, "change", "5. their change stays visible, and an admin can merge it", async () => {
    await leave(exit);
    const seen = await json<{ change: { id: string; createdByUserId: string; status: string } }>(
      call("other", "GET", `/api/changes/${ids.change}`),
    );
    expect(seen).toMatchObject({
      status: 200,
      body: { change: { id: ids.change, createdByUserId: "usr_member", status: "accepted" } },
    });
    for (const credential of CREDENTIALS) {
      const answers = [
        (await call(credential, "GET", `/api/changes/${ids.change}`)).status,
        (await call(credential, "POST", `/api/changes/${ids.change}/merge`, {})).status,
        (await call(credential, "POST", `/api/changes/${ids.change}/reject`, {})).status,
      ];
      expect(answers, credential).toEqual(CASES[exit].change[credential]);
    }
    const merge = await json<{ merged: boolean }>(
      call("admin", "POST", `/api/changes/${ids.change}/merge`, {}),
    );
    expect(merge).toMatchObject({ status: 200, body: { merged: true } });
  });

  check(exit, "change", "5. an admin can reject their change instead", async () => {
    await leave(exit);
    expect((await call("admin", "POST", `/api/changes/${ids.change}/reject`, {})).status).toBe(200);
    const after = await json<{ change: { status: string } }>(
      call("other", "GET", `/api/changes/${ids.change}`),
    );
    expect(after.body.change.status).toBe("rejected");
  });

  check(exit, "audit", "6. the audit log records it", async () => {
    const since = count("SELECT COUNT(*) AS n FROM audit_log");
    await leave(exit);
    expect(auditSince(since)).toEqual(CASES[exit].audit());
  });

  check(
    exit,
    "audit credentials",
    "6. the audit entry names the credentials it ended",
    async () => {
      const since = count("SELECT COUNT(*) AS n FROM audit_log");
      await leave(exit);
      const written = JSON.stringify(auditSince(since));
      for (const id of [ids.token, ids.agent, ids.grant]) expect(written).toContain(id);
    },
  );

  check(
    exit,
    "readmit",
    "7. letting them back in brings none of their credentials back",
    async () => {
      await leave(exit);
      await readmit(exit);
      for (const credential of CREDENTIALS) {
        expect((await call(credential, "GET", PROJECT)).status, credential).toBe(401);
        expect(
          (await call(credential, "POST", WORKSPACES, { name: `ws-back-${credential}` })).status,
          credential,
        ).toBe(401);
      }
    },
  );
});
