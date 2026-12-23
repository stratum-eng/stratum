/**
 * GitHub App installations and their Stratum link (SI-430): every function of
 * src/storage/github-installations.ts against a real SQLite D1.
 *
 * The rule under test is the one `resolveGitHubToken` relies on: a project may
 * use an installation's token only when the installation is linked to the
 * project's own owner (an agent through the user who owns it) and GitHub has
 * not suspended it. Joining or leaving an org changes which installations a
 * person may SEE on the setup page (org admins see the org's), never which
 * projects may USE one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteInstallation,
  type GitHubPrincipal,
  getInstallation,
  isAccountLinkedTo,
  isInstallationLinkedTo,
  linkInstallation,
  listInstallationsVisibleTo,
  projectPrincipal,
  setInstallationSuspended,
  unlinkInstallation,
  upsertInstallation,
} from "../src/storage/github-installations";
import { addOrgMember, createOrg, removeOrgMember } from "../src/storage/orgs";
import type { Logger } from "../src/utils/logger";
import { makeThrowingD1 } from "./helpers/failing-d1";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

const ALICE = "usr_alice";
const BOB = "usr_bob";
const CAROL = "usr_carol";
const ALICE_AGENT = "agt_alice";
const BOB_AGENT = "agt_bob";

const INSTALL_ALICE = 101;
const INSTALL_ACME = 202;
const INSTALL_GLOBEX = 303;

let db: D1Database;
let raw: Raw;
let acmeId: string;
let globexId: string;

const userPrincipal = (id: string): GitHubPrincipal => ({ type: "user", id });
const orgPrincipal = (id: string): GitHubPrincipal => ({ type: "org", id });
const agentPrincipal = (id: string): GitHubPrincipal => ({ type: "agent", id });

async function linked(installationId: number, principal: GitHubPrincipal): Promise<boolean> {
  const result = await isInstallationLinkedTo(db, installationId, principal, logger);
  if (!result.success) throw result.error;
  return result.data;
}

async function accountLinked(login: string, principal: GitHubPrincipal): Promise<boolean> {
  const result = await isAccountLinkedTo(db, login, principal, logger);
  if (!result.success) throw result.error;
  return result.data;
}

async function visibleTo(userId: string, sessionHash?: string): Promise<number[]> {
  const result = await listInstallationsVisibleTo(db, { id: userId }, sessionHash, logger);
  if (!result.success) throw result.error;
  return result.data.map((installation) => installation.installationId);
}

async function install(
  installationId: number,
  accountLogin: string,
  accountType: "User" | "Organization",
  installerGithubId?: string,
): Promise<void> {
  const result = await upsertInstallation(
    db,
    {
      installationId,
      accountLogin,
      accountId: `gh-${installationId}`,
      accountType,
      ...(installerGithubId !== undefined ? { installerGithubId } : {}),
    },
    logger,
  );
  expect(result.success).toBe(true);
}

async function leaveOrg(orgId: string, userId: string): Promise<void> {
  const removed = await removeOrgMember(db, logger, orgId, userId, {
    actorType: "user",
    actorId: userId,
    detail: {},
  });
  expect(removed.success && removed.data.outcome).toBe("removed");
}

beforeEach(async () => {
  ({ db, raw } = makeSqliteD1());
  for (const id of [ALICE, BOB, CAROL]) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(id, `${id.slice(4)}@example.com`, id.slice(4), `hash-${id}`);
  }
  raw
    .prepare("INSERT INTO agents (id, name, owner_id, token_hash) VALUES (?, ?, ?, ?)")
    .run(ALICE_AGENT, "alice-bot", ALICE, "hash-agent-alice");
  raw
    .prepare("INSERT INTO agents (id, name, owner_id, token_hash) VALUES (?, ?, ?, ?)")
    .run(BOB_AGENT, "bob-bot", BOB, "hash-agent-bob");
  const acme = await createOrg(db, logger, BOB, "Acme", "acme");
  const globex = await createOrg(db, logger, CAROL, "Globex", "globex");
  if (!acme.success || !globex.success) throw new Error("org setup failed");
  acmeId = acme.data.id;
  globexId = globex.data.id;
  // The org routes add the creator as its first admin; createOrg alone does not.
  expect((await addOrgMember(db, logger, acmeId, BOB, "admin")).success).toBe(true);
  expect((await addOrgMember(db, logger, globexId, CAROL, "admin")).success).toBe(true);

  await install(INSTALL_ALICE, "alice-gh", "User", "9001");
  await install(INSTALL_ACME, "Acme-GH", "Organization", "9002");
  await install(INSTALL_GLOBEX, "globex-gh", "Organization");
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("projectPrincipal", () => {
  it("is the project's owner, whatever kind it is", () => {
    expect(projectPrincipal({ ownerType: "org", ownerId: "org_1" })).toEqual({
      type: "org",
      id: "org_1",
    });
    expect(projectPrincipal({ ownerType: "agent", ownerId: "agt_1" })).toEqual({
      type: "agent",
      id: "agt_1",
    });
  });
});

describe("recording installations as GitHub reports them", () => {
  it("records a new installation, unlinked, with its installer as an audit fact", async () => {
    const got = await getInstallation(db, INSTALL_ALICE, logger);
    expect(got.success && got.data).toEqual({
      installationId: INSTALL_ALICE,
      accountLogin: "alice-gh",
      accountId: `gh-${INSTALL_ALICE}`,
      accountType: "User",
      installerGithubId: "9001",
    });
  });

  it("answers null for an installation it never heard of", async () => {
    const got = await getInstallation(db, 999, logger);
    expect(got).toEqual({ success: true, data: null });
  });

  it("updates the account on a later event but keeps the first installer and the link", async () => {
    expect(
      (await linkInstallation(db, INSTALL_ALICE, userPrincipalRef(ALICE), ALICE, logger)).success,
    ).toBe(true);
    // A later event's sender is whoever changed the repo selection.
    await upsertInstallation(
      db,
      {
        installationId: INSTALL_ALICE,
        accountLogin: "alice-renamed",
        accountId: `gh-${INSTALL_ALICE}`,
        accountType: "User",
        installerGithubId: "7777",
      },
      logger,
    );
    const got = await getInstallation(db, INSTALL_ALICE, logger);
    if (!got.success || !got.data) throw new Error("missing installation");
    expect(got.data.accountLogin).toBe("alice-renamed");
    expect(got.data.installerGithubId).toBe("9001");
    expect(got.data.owner).toEqual({ type: "user", id: ALICE });
    expect(got.data.linkedByUserId).toBe(ALICE);
    expect(got.data.linkedAt).toEqual(expect.any(String));
  });

  it("fills in an installer it did not know before", async () => {
    const before = await getInstallation(db, INSTALL_GLOBEX, logger);
    expect(before.success && before.data?.installerGithubId).toBeUndefined();
    await install(INSTALL_GLOBEX, "globex-gh", "Organization", "4040");
    const after = await getInstallation(db, INSTALL_GLOBEX, logger);
    expect(after.success && after.data?.installerGithubId).toBe("4040");
  });

  it("does not make the installer someone who may see or use the installation", async () => {
    // users.github_id 9001 is Alice's GitHub account, and she installed it.
    raw.prepare("UPDATE users SET github_id = '9001' WHERE id = ?").run(ALICE);
    expect(await visibleTo(ALICE)).toEqual([]);
    expect(await linked(INSTALL_ALICE, userPrincipal(ALICE))).toBe(false);
  });
});

function userPrincipalRef(id: string): { type: "user"; id: string } {
  return { type: "user", id };
}

describe("an installation linked to a person", () => {
  beforeEach(async () => {
    expect(
      (await linkInstallation(db, INSTALL_ALICE, userPrincipalRef(ALICE), ALICE, logger)).success,
    ).toBe(true);
  });

  it("serves the person's own projects and agents, and nobody else's", async () => {
    expect(await linked(INSTALL_ALICE, userPrincipal(ALICE))).toBe(true);
    expect(await linked(INSTALL_ALICE, agentPrincipal(ALICE_AGENT))).toBe(true);
    expect(await linked(INSTALL_ALICE, userPrincipal(BOB))).toBe(false);
    expect(await linked(INSTALL_ALICE, agentPrincipal(BOB_AGENT))).toBe(false);
    expect(await linked(INSTALL_ALICE, agentPrincipal("agt_unknown"))).toBe(false);
    // An org id that happens to equal the user id is still not the user.
    expect(await linked(INSTALL_ALICE, orgPrincipal(ALICE))).toBe(false);
  });

  it("does not reach an org's projects when the person joins the org, and stays theirs when they leave", async () => {
    // Before: Alice is in no org. Her own projects may use it; Acme's may not.
    expect(await linked(INSTALL_ALICE, orgPrincipal(acmeId))).toBe(false);
    expect(await visibleTo(ALICE)).toEqual([INSTALL_ALICE]);

    // Joins Acme as an admin.
    expect((await addOrgMember(db, logger, acmeId, ALICE, "admin")).success).toBe(true);
    expect(await linked(INSTALL_ALICE, orgPrincipal(acmeId))).toBe(false);
    expect(await linked(INSTALL_ALICE, userPrincipal(ALICE))).toBe(true);
    expect(await accountLinked("alice-gh", orgPrincipal(acmeId))).toBe(false);

    // Leaves Acme.
    await leaveOrg(acmeId, ALICE);
    expect(await linked(INSTALL_ALICE, userPrincipal(ALICE))).toBe(true);
    expect(await linked(INSTALL_ALICE, agentPrincipal(ALICE_AGENT))).toBe(true);
    expect(await linked(INSTALL_ALICE, orgPrincipal(acmeId))).toBe(false);
    expect(await visibleTo(ALICE)).toEqual([INSTALL_ALICE]);
  });

  it("stops serving the person's projects once unlinked", async () => {
    expect((await unlinkInstallation(db, INSTALL_ALICE, logger)).success).toBe(true);
    expect(await linked(INSTALL_ALICE, userPrincipal(ALICE))).toBe(false);
    expect(await linked(INSTALL_ALICE, agentPrincipal(ALICE_AGENT))).toBe(false);
    expect(await visibleTo(ALICE)).toEqual([]);
    const got = await getInstallation(db, INSTALL_ALICE, logger);
    if (!got.success || !got.data) throw new Error("missing installation");
    expect(got.data.owner).toBeUndefined();
    expect(got.data.linkedByUserId).toBeUndefined();
    expect(got.data.linkedAt).toBeUndefined();
  });

  it("moves to a new owner when linked again, and the old one loses it", async () => {
    expect(
      (await linkInstallation(db, INSTALL_ALICE, userPrincipalRef(BOB), BOB, logger)).success,
    ).toBe(true);
    expect(await linked(INSTALL_ALICE, userPrincipal(ALICE))).toBe(false);
    expect(await linked(INSTALL_ALICE, userPrincipal(BOB))).toBe(true);
    expect(await linked(INSTALL_ALICE, agentPrincipal(BOB_AGENT))).toBe(true);
  });
});

describe("an installation linked to an org", () => {
  beforeEach(async () => {
    expect(
      (await linkInstallation(db, INSTALL_ACME, { type: "org", id: acmeId }, BOB, logger)).success,
    ).toBe(true);
    expect((await addOrgMember(db, logger, acmeId, ALICE, "member")).success).toBe(true);
  });

  it("serves the org's projects only", async () => {
    expect(await linked(INSTALL_ACME, orgPrincipal(acmeId))).toBe(true);
    expect(await accountLinked("acme-gh", orgPrincipal(acmeId))).toBe(true);
  });

  it("is refused to a project in another org", async () => {
    expect(await linked(INSTALL_ACME, orgPrincipal(globexId))).toBe(false);
    expect(await accountLinked("acme-gh", orgPrincipal(globexId))).toBe(false);
  });

  it("is refused to a personal project, even one of the org's own admin or member", async () => {
    expect(await linked(INSTALL_ACME, userPrincipal(BOB))).toBe(false);
    expect(await linked(INSTALL_ACME, userPrincipal(ALICE))).toBe(false);
    expect(await linked(INSTALL_ACME, agentPrincipal(BOB_AGENT))).toBe(false);
    expect(await accountLinked("acme-gh", userPrincipal(BOB))).toBe(false);
    expect(await accountLinked("acme-gh", agentPrincipal(BOB_AGENT))).toBe(false);
  });

  it("is shown on the setup page to the org's admins, not its members or outsiders", async () => {
    expect(await visibleTo(BOB)).toEqual([INSTALL_ACME]);
    expect(await visibleTo(ALICE)).toEqual([]);
    expect(await visibleTo(CAROL)).toEqual([]);
  });

  it("is shown to a member promoted to admin, and no longer once they leave", async () => {
    await leaveOrg(acmeId, ALICE);
    expect((await addOrgMember(db, logger, acmeId, ALICE, "admin")).success).toBe(true);
    expect(await visibleTo(ALICE)).toEqual([INSTALL_ACME]);
    await leaveOrg(acmeId, ALICE);
    expect(await visibleTo(ALICE)).toEqual([]);
    // Leaving never touched the org's own use of it.
    expect(await linked(INSTALL_ACME, orgPrincipal(acmeId))).toBe(true);
  });
});

describe("an installation GitHub reports suspended or deleted", () => {
  beforeEach(async () => {
    await linkInstallation(db, INSTALL_ACME, { type: "org", id: acmeId }, BOB, logger);
    await linkInstallation(db, INSTALL_ALICE, userPrincipalRef(ALICE), ALICE, logger);
  });

  it("serves no project while suspended, and serves its owner again once unsuspended", async () => {
    expect((await setInstallationSuspended(db, INSTALL_ACME, true, logger)).success).toBe(true);
    const suspended = await getInstallation(db, INSTALL_ACME, logger);
    expect(suspended.success && suspended.data?.suspendedAt).toEqual(expect.any(String));
    expect(await linked(INSTALL_ACME, orgPrincipal(acmeId))).toBe(false);
    expect(await accountLinked("acme-gh", orgPrincipal(acmeId))).toBe(false);
    // Still listed: the owner needs to see why it stopped working.
    expect(await visibleTo(BOB)).toEqual([INSTALL_ACME]);

    expect((await setInstallationSuspended(db, INSTALL_ACME, false, logger)).success).toBe(true);
    const restored = await getInstallation(db, INSTALL_ACME, logger);
    expect(restored.success && restored.data?.suspendedAt).toBeUndefined();
    expect(await linked(INSTALL_ACME, orgPrincipal(acmeId))).toBe(true);
  });

  it("suspends an agent's use through its owner too", async () => {
    await setInstallationSuspended(db, INSTALL_ALICE, true, logger);
    expect(await linked(INSTALL_ALICE, agentPrincipal(ALICE_AGENT))).toBe(false);
    expect(await accountLinked("alice-gh", agentPrincipal(ALICE_AGENT))).toBe(false);
  });

  it("forgets a deleted installation, link included", async () => {
    expect((await deleteInstallation(db, INSTALL_ACME, logger)).success).toBe(true);
    expect(await getInstallation(db, INSTALL_ACME, logger)).toEqual({ success: true, data: null });
    expect(await linked(INSTALL_ACME, orgPrincipal(acmeId))).toBe(false);
    expect(await accountLinked("acme-gh", orgPrincipal(acmeId))).toBe(false);
    expect(await visibleTo(BOB)).toEqual([]);
    // Reinstalled with the same id, it comes back unlinked.
    await install(INSTALL_ACME, "acme-gh", "Organization");
    expect(await linked(INSTALL_ACME, orgPrincipal(acmeId))).toBe(false);
  });

  it("refuses to link an installation that is gone", async () => {
    await deleteInstallation(db, INSTALL_ACME, logger);
    const result = await linkInstallation(
      db,
      INSTALL_ACME,
      { type: "org", id: acmeId },
      BOB,
      logger,
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("NOT_FOUND");
    expect(result.error.statusCode).toBe(404);
  });
});

describe("matching by GitHub account", () => {
  beforeEach(async () => {
    await linkInstallation(db, INSTALL_ACME, { type: "org", id: acmeId }, BOB, logger);
    await linkInstallation(db, INSTALL_ALICE, userPrincipalRef(ALICE), ALICE, logger);
  });

  it("ignores case in the login", async () => {
    expect(await accountLinked("ACME-gh", orgPrincipal(acmeId))).toBe(true);
    expect(await accountLinked("Alice-GH", userPrincipal(ALICE))).toBe(true);
    expect(await accountLinked("Alice-GH", agentPrincipal(ALICE_AGENT))).toBe(true);
  });

  it("answers no for an account with no linked installation", async () => {
    expect(await accountLinked("globex-gh", orgPrincipal(globexId))).toBe(false);
    expect(await accountLinked("nobody", userPrincipal(ALICE))).toBe(false);
  });

  it("answers yes when any one live installation on the account is linked", async () => {
    // A second installation on the same account, unlinked and suspended.
    await install(404, "acme-gh", "Organization");
    await setInstallationSuspended(db, 404, true, logger);
    expect(await accountLinked("acme-gh", orgPrincipal(acmeId))).toBe(true);
  });
});

describe("the setup page's session snapshot", () => {
  const SESSION = "session-hash-1";

  beforeEach(() => {
    const now = Math.floor(Date.now() / 1000);
    raw
      .prepare(
        "INSERT INTO github_app_access_snapshots (session_hash, installation_id, expires_at) VALUES (?, ?, ?)",
      )
      .run(SESSION, INSTALL_GLOBEX, now + 600);
    raw
      .prepare(
        "INSERT INTO github_app_access_snapshots (session_hash, installation_id, expires_at) VALUES (?, ?, ?)",
      )
      .run(SESSION, INSTALL_ACME, now - 1);
  });

  it("shows what GitHub said this session could link, until it expires", async () => {
    expect(await visibleTo(CAROL, SESSION)).toEqual([INSTALL_GLOBEX]);
  });

  it("shows nothing from the snapshot to another session or a bearer credential", async () => {
    expect(await visibleTo(CAROL, "another-session")).toEqual([]);
    expect(await visibleTo(CAROL)).toEqual([]);
  });

  it("lists by account login, mixing linked and snapshot entries", async () => {
    await linkInstallation(db, INSTALL_ALICE, userPrincipalRef(CAROL), CAROL, logger);
    expect(await visibleTo(CAROL, SESSION)).toEqual([INSTALL_ALICE, INSTALL_GLOBEX]);
  });

  it("never makes a snapshot entry usable", async () => {
    expect(await linked(INSTALL_GLOBEX, userPrincipal(CAROL))).toBe(false);
    expect(await linked(INSTALL_GLOBEX, orgPrincipal(globexId))).toBe(false);
  });
});

describe("when D1 fails", () => {
  const facts = {
    installationId: 1,
    accountLogin: "x",
    accountId: "1",
    accountType: "User",
  };

  for (const thrown of [new Error("D1 down"), "plain string failure"]) {
    const label = thrown instanceof Error ? "an Error" : "a non-Error";

    it(`returns a storage error, never a yes, for ${label}`, async () => {
      const failing = makeThrowingD1(thrown);
      const text = thrown instanceof Error ? thrown.message : thrown;
      const results = [
        await upsertInstallation(failing, facts, logger),
        await deleteInstallation(failing, 1, logger),
        await setInstallationSuspended(failing, 1, true, logger),
        await setInstallationSuspended(failing, 1, false, logger),
        await getInstallation(failing, 1, logger),
        await listInstallationsVisibleTo(failing, { id: ALICE }, "s", logger),
        await linkInstallation(failing, 1, userPrincipalRef(ALICE), ALICE, logger),
        await unlinkInstallation(failing, 1, logger),
        await isInstallationLinkedTo(failing, 1, userPrincipal(ALICE), logger),
        await isInstallationLinkedTo(failing, 1, agentPrincipal(ALICE_AGENT), logger),
        await isAccountLinkedTo(failing, "x", userPrincipal(ALICE), logger),
        await isAccountLinkedTo(failing, "x", agentPrincipal(ALICE_AGENT), logger),
      ];
      for (const result of results) {
        expect(result.success).toBe(false);
        if (result.success) continue;
        expect(result.error.code).toBe("STORAGE_ERROR");
        expect(result.error.statusCode).toBe(500);
        expect(result.error.message).toContain(text);
      }
      expect(logger.error).toHaveBeenCalledTimes(results.length);
    });
  }
});
