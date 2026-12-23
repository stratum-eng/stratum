/**
 * Who can approve a project's change today (SI-445):
 * `GET /api/projects/:namespace/:slug/approvers`, end to end through the whole
 * Worker against a real SQLite D1.
 *
 * The cutover preflight reads it for its "Second maintainer" box: the people
 * with write access or more, and whether each meets the owning org's sign-in
 * rules for the change page (a second factor where the org requires one,
 * single sign-on where it requires that). Whether a member has a passkey is
 * their own business, so only the project's admins may read it: a writer or
 * reader gets 403, anyone who can't see the project 404, an agent 401.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { writeOrgSsoRequired } from "../src/services/org-sso-required";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { addOrgMember, createOrg, setOrgRequireSecondFactor } from "../src/storage/orgs";
import {
  setSsoConnectionEnabled,
  setSsoDomainsVerified,
  upsertSsoConnection,
} from "../src/storage/sso";
import { setProject } from "../src/storage/state";
import { addTeamMember, createTeam } from "../src/storage/teams";
import { disableUser } from "../src/storage/users";
import { insertPasskey } from "../src/storage/webauthn";
import type { BoundCredentialBinding, Env, ProjectEntry } from "../src/types";
import { encryptToken, hashToken, SSO_SECRET_SALT } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const ORIGIN = "https://stratum.test";
const SSO_SECRET = "test-sso-encryption-secret";
const PATH = "/api/projects/@acme/app/approvers";

// olive owns acme; ada is an admin on the org's SSO domain; wes writes through
// a team; rita only reads; dana writes but SCIM disabled her; out is no member.
const USERS: Array<[string, string, string]> = [
  ["usr_olive", "olive@gmail.com", "olive"],
  ["usr_ada", "ada@acme.example", "ada"],
  ["usr_wes", "wes@gmail.com", "wes"],
  ["usr_rita", "rita@gmail.com", "rita"],
  ["usr_dana", "dana@gmail.com", "dana"],
  ["usr_out", "out@gmail.com", "out"],
];

let env: Env;
let orgId = "";
let connectionId = "";
const tokens: Record<string, string> = {};

interface Person {
  username: string;
  access: string;
  self: boolean;
  kind: string;
  meetsSignInRules: boolean;
  secondFactor: string;
  singleSignOn: boolean;
  missing: string[];
}
interface Approvers {
  approvers: {
    rules: { requireSecondFactor: boolean; requireSso: boolean; ipAllowlist: boolean };
    people: Person[];
    truncated: boolean;
  };
}

async function get(path: string, bearer?: string): Promise<{ status: number; text: string }> {
  const headers = new Headers();
  if (bearer !== undefined) headers.set("Authorization", `Bearer ${bearer}`);
  const res = await app.fetch(new Request(`${ORIGIN}${path}`, { headers }), env);
  return { status: res.status, text: await res.text() };
}

async function approvers(bearer: string = tokens.olive as string): Promise<Approvers["approvers"]> {
  const res = await get(PATH, bearer);
  expect(res.status).toBe(200);
  return (JSON.parse(res.text) as Approvers).approvers;
}

function person(list: Approvers["approvers"], username: string): Person | undefined {
  return list.people.find((p) => p.username === username);
}

/** A token minted from a session that passed a passkey, so a second-factor org lets it in. */
async function mintToken(userId: string, binding?: BoundCredentialBinding): Promise<string> {
  const minted = await createApiToken(env.DB, logger, {
    userId,
    name: `t-${userId}`,
    scope: "read_write",
    mintFactors: { secondFactor: "passkey" },
    ...(binding !== undefined ? { binding } : {}),
  });
  if (!minted.success) throw minted.error;
  return minted.data.plaintext;
}

async function addPasskey(userId: string): Promise<void> {
  const saved = await insertPasskey(env.DB, logger, {
    userId,
    name: "laptop",
    credentialId: `cred-${userId}-${crypto.randomUUID()}`,
    publicKey: "pk",
    counter: 0,
    transports: [],
  });
  if (!saved.success) throw saved.error;
}

function project(overrides: Partial<ProjectEntry>): ProjectEntry {
  return {
    id: "prj_app",
    name: "app",
    slug: "app",
    namespace: "@acme",
    ownerId: orgId,
    ownerType: "org",
    remote: "https://acct.artifacts.cloudflare.net/git/x/prj-app.git",
    createdAt: "2026-01-01T00:00:00.000Z",
    visibility: "private",
    ...overrides,
  };
}

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    SSO_ENCRYPTION_SECRET: SSO_SECRET,
    APP_URL: ORIGIN,
  } as unknown as Env;
  for (const [id, email, username] of USERS) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, email, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const org = await createOrg(env.DB, logger, "usr_olive", "Acme", "acme");
  if (!org.success) throw org.error;
  orgId = org.data.id;
  await addOrgMember(env.DB, logger, orgId, "usr_ada", "admin");
  for (const id of ["usr_wes", "usr_rita", "usr_dana"]) {
    await addOrgMember(env.DB, logger, orgId, id, "member");
  }
  const team = await createTeam(env.DB, logger, orgId, "Builders", "builders", "write");
  if (!team.success) throw team.error;
  await addTeamMember(env.DB, logger, team.data.id, "usr_wes");
  await addTeamMember(env.DB, logger, team.data.id, "usr_dana");
  await disableUser(env.DB, "usr_dana", logger);

  const stored = await setProject(env.STATE, project({}), logger);
  if (!stored.success) throw stored.error;

  const connection = await upsertSsoConnection(env.DB, logger, {
    orgId,
    issuer: "https://idp.acme.example",
    clientId: "stratum-client",
    clientSecretCiphertext: await encryptToken("secret", SSO_SECRET, SSO_SECRET_SALT),
    authorizationEndpoint: "https://idp.acme.example/authorize",
    tokenEndpoint: "https://idp.acme.example/token",
    jwksUri: "https://idp.acme.example/jwks",
    emailDomains: ["acme.example"],
  });
  if (!connection.success) throw connection.error;
  connectionId = connection.data.connection.id;
  await setSsoDomainsVerified(env.DB, logger, connectionId, ["acme.example"]);
  await setSsoConnectionEnabled(env.DB, logger, connectionId, true);

  for (const [id, , username] of USERS) tokens[username] = await mintToken(id);
});

describe("GET /api/projects/:namespace/:slug/approvers (SI-445)", () => {
  it("lists the people with write access or more, the caller marked, and the org's rules", async () => {
    const list = await approvers();
    expect(list.rules).toEqual({
      requireSecondFactor: false,
      requireSso: false,
      ipAllowlist: false,
    });
    expect(list.people.map((p) => p.username).sort()).toEqual(["ada", "olive", "wes"]);
    expect(person(list, "olive")).toMatchObject({ access: "admin", self: true, kind: "person" });
    expect(person(list, "ada")).toMatchObject({ access: "admin", self: false });
    expect(person(list, "wes")).toMatchObject({ access: "write", self: false });
    // No rule to meet: everyone does.
    for (const p of list.people) expect(p).toMatchObject({ meetsSignInRules: true, missing: [] });
    // Never an address.
    for (const [, email] of USERS) expect(JSON.stringify(list)).not.toContain(email);
  });

  it("holds each person to the org's second-factor rule: a passkey or the org's SSO", async () => {
    await setOrgRequireSecondFactor(env.DB, logger, orgId, true);
    let list = await approvers();
    expect(list.rules.requireSecondFactor).toBe(true);
    expect(person(list, "wes")).toMatchObject({
      meetsSignInRules: false,
      secondFactor: "none",
      missing: ["a passkey (the org requires a second factor)"],
    });
    // Ada's address is on the org's verified domain: its IdP's sign-in counts.
    expect(person(list, "ada")).toMatchObject({
      meetsSignInRules: true,
      secondFactor: "single sign-on",
      singleSignOn: true,
    });
    await addPasskey("usr_wes");
    list = await approvers();
    expect(person(list, "wes")).toMatchObject({
      meetsSignInRules: true,
      secondFactor: "passkey",
      missing: [],
    });
  });

  it("does not count SSO once the org's connection is off", async () => {
    await setOrgRequireSecondFactor(env.DB, logger, orgId, true);
    await setSsoConnectionEnabled(env.DB, logger, connectionId, false);
    const list = await approvers();
    expect(person(list, "ada")).toMatchObject({
      meetsSignInRules: false,
      singleSignOn: false,
      secondFactor: "none",
    });
  });

  it("reports the single sign-on requirement in force", async () => {
    await addPasskey("usr_olive");
    const written = await writeOrgSsoRequired(env, logger, {
      org: { id: orgId, slug: "acme" },
      actorId: "usr_olive",
      required: true,
      via: "api",
    });
    expect(written.outcome).toBe("changed");
    const list = await approvers();
    expect(list.rules.requireSso).toBe(true);
    expect(person(list, "ada")).toMatchObject({ singleSignOn: true, meetsSignInRules: true });
    expect(person(list, "wes")).toMatchObject({ singleSignOn: false, meetsSignInRules: true });
  });

  /** `count` org members named `<prefix>NNN`, each on the write team when `write`. */
  async function addMembers(prefix: string, count: number, write: boolean): Promise<void> {
    const team = write ? await createTeam(env.DB, logger, orgId, "Many", "many", "write") : null;
    if (team && !team.success) throw team.error;
    for (let i = 0; i < count; i++) {
      const id = `usr_${prefix}${String(i).padStart(3, "0")}`;
      const username = `${prefix}${String(i).padStart(3, "0")}`;
      await env.DB.prepare(
        "INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)",
      )
        .bind(id, `${username}@gmail.com`, username, `hash-${id}`)
        .run();
      await addOrgMember(env.DB, logger, orgId, id, "member");
      if (team?.success) await addTeamMember(env.DB, logger, team.data.id, id);
    }
  }

  it("never lets readers crowd a writer out of the list", async () => {
    // 501 readers who sort before every writer by username.
    await addMembers("aaa", 501, false);
    const list = await approvers();
    expect(list.people.map((p) => p.username).sort()).toEqual(["ada", "olive", "wes"]);
    expect(list.truncated).toBe(false);
  });

  it("says when more people can approve than it lists", async () => {
    await addMembers("bbb", 501, true);
    const list = await approvers();
    expect(list.people).toHaveLength(500);
    expect(list.truncated).toBe(true);
  });

  it("lists only the owner of a personal project", async () => {
    await setProject(
      env.STATE,
      project({
        id: "prj_mine",
        namespace: "@olive",
        slug: "mine",
        ownerType: "user",
        ownerId: "usr_olive",
      }),
      logger,
    );
    const res = await get("/api/projects/@olive/mine/approvers", tokens.olive);
    expect(res.status).toBe(200);
    const list = (JSON.parse(res.text) as Approvers).approvers;
    expect(list.people).toEqual([
      expect.objectContaining({ username: "olive", access: "admin", self: true }),
    ]);
    expect((await get("/api/projects/@olive/mine/approvers", tokens.wes)).status).toBe(404);
  });

  describe("who may read it", () => {
    it("lets in the org's admins", async () => {
      expect((await get(PATH, tokens.ada)).status).toBe(200);
      const list = await approvers(tokens.ada);
      expect(person(list, "ada")?.self).toBe(true);
      expect(person(list, "olive")?.self).toBe(false);
    });

    it("refuses a writer and a reader with 403, naming no one", async () => {
      for (const who of ["wes", "rita"]) {
        const res = await get(PATH, tokens[who]);
        expect(res.status).toBe(403);
        for (const name of ["olive", "ada", "passkey"]) expect(res.text).not.toContain(name);
      }
    });

    it("answers 404 to someone outside the org, and for a missing project", async () => {
      expect((await get(PATH, tokens.out)).status).toBe(404);
      expect((await get("/api/projects/@acme/nope/approvers", tokens.olive)).status).toBe(404);
    });

    it("refuses an agent, even an admin's, and a caller with no credential, with 401", async () => {
      const agent = await createAgent(env.DB, "usr_olive", "helper", logger);
      if (!agent.success) throw agent.error;
      expect((await get(PATH, agent.data.plaintext)).status).toBe(401);
      expect((await get(PATH)).status).toBe(401);
    });

    it("refuses a disabled member's old token", async () => {
      expect((await get(PATH, tokens.dana)).status).toBe(401);
    });

    it("answers 404 to an admin's token bound to another project", async () => {
      const bound = await mintToken("usr_olive", { kind: "project", projectId: "prj_other" });
      expect((await get(PATH, bound)).status).toBe(404);
    });

    it("refuses an admin whose token falls short of the org's second-factor rule", async () => {
      await setOrgRequireSecondFactor(env.DB, logger, orgId, true);
      const minted = await createApiToken(env.DB, logger, {
        userId: "usr_ada",
        name: "no-factor",
        scope: "read_write",
      });
      if (!minted.success) throw minted.error;
      const res = await get(PATH, minted.data.plaintext);
      expect([403, 404]).toContain(res.status);
      expect(res.text).not.toContain("wes");
    });
  });
});
