/**
 * Invite retention (SI-249): finished org invites go after 30 days, unused
 * sign-up invites after 90, and an accepted sign-up invite keeps its row but
 * not its email.
 */
import { describe, expect, it, vi } from "vitest";
import { mayInvite } from "../src/routes/org-invites";
import {
  ORG_INVITE_TTL_MS,
  createOrgInvite,
  listOrgInvites,
  purgeFinishedOrgInvites,
  withdrawOrgInvite,
} from "../src/storage/org-invites";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import {
  createSignupInvite,
  findSignupInvite,
  listSignupInvites,
  markSignupInviteAccepted,
  purgeFinishedSignupInvites,
} from "../src/storage/signup-invites";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

async function setup() {
  const { db, raw } = makeSqliteD1();
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run("usr_admin", "ari@acme.test", "ari", "hash-admin");
  const org = await createOrg(db, logger, "usr_admin", "Acme", "acme");
  if (!org.success) throw org.error;
  await addOrgMember(db, logger, org.data.id, "usr_admin", "admin");
  const orgInvite = (email: string, at: Date) =>
    createOrgInvite(
      db,
      { orgId: org.data.id, email, role: "member", invitedBy: "usr_admin", limit: 100 },
      at,
    );
  return { db, raw, orgId: org.data.id, orgInvite };
}

describe("finished org invites", () => {
  it("go 30 days after they were used, withdrawn or expired; open and recent ones stay", async () => {
    const { db, orgId, orgInvite } = await setup();
    const usedOld = await orgInvite("used-old@x.test", daysAgo(40));
    const usedNew = await orgInvite("used-new@x.test", daysAgo(5));
    const withdrawnOld = await orgInvite("withdrawn-old@x.test", daysAgo(40));
    const withdrawnNew = await orgInvite("withdrawn-new@x.test", daysAgo(5));
    // Expired 31 days ago, and 2 days ago.
    const expiredOld = await orgInvite("expired-old@x.test", daysAgo(14 + 31));
    const expiredNew = await orgInvite("expired-new@x.test", daysAgo(14 + 2));
    const open = await orgInvite("open@x.test", daysAgo(1));

    await db
      .prepare("UPDATE org_invites SET accepted_at = ? WHERE id = ?")
      .bind(daysAgo(35).toISOString(), usedOld.id)
      .run();
    await db
      .prepare("UPDATE org_invites SET accepted_at = ? WHERE id = ?")
      .bind(daysAgo(2).toISOString(), usedNew.id)
      .run();
    await withdrawOrgInvite(db, withdrawnOld.id, {}, daysAgo(35));
    await withdrawOrgInvite(db, withdrawnNew.id, {}, daysAgo(2));

    expect(await purgeFinishedOrgInvites(db)).toBe(3);
    const left = (await listOrgInvites(db, orgId)).map((invite) => invite.id).sort();
    expect(left).toEqual([usedNew.id, withdrawnNew.id, expiredNew.id, open.id].sort());
    expect(left).not.toContain(expiredOld.id);
  });

  it("doesn't change the cap before 30 days: a withdrawn invite still counts for its day", async () => {
    const { db, orgId } = await setup();
    const invite = await createOrgInvite(db, {
      orgId,
      email: "a@x.test",
      role: "member",
      invitedBy: "usr_admin",
      limit: 1,
    });
    await withdrawOrgInvite(db, invite.id);
    expect(await purgeFinishedOrgInvites(db)).toBe(0);
    await expect(
      createOrgInvite(db, {
        orgId,
        email: "b@x.test",
        role: "member",
        invitedBy: "usr_admin",
        limit: 1,
      }),
    ).rejects.toThrow(/limit/i);
  });

  it("keeps an expired invite for 30 days after its expiry, not its creation", async () => {
    const { db, orgId, orgInvite } = await setup();
    await orgInvite("e@x.test", new Date(Date.now() - ORG_INVITE_TTL_MS - 29 * DAY_MS));
    expect(await purgeFinishedOrgInvites(db)).toBe(0);
    expect(await listOrgInvites(db, orgId)).toHaveLength(1);
  });
});

describe("sign-up invites", () => {
  it("delete an unused invite after 90 days and keep a newer one", async () => {
    const { db } = await setup();
    const stale = await createSignupInvite(db, { email: "stale@x.test" });
    const fresh = await createSignupInvite(db, { email: "fresh@x.test" });
    await db
      .prepare("UPDATE signup_invites SET created_at = ? WHERE id = ?")
      .bind(daysAgo(91).toISOString(), stale.id)
      .run();
    const result = await purgeFinishedSignupInvites(db);
    expect(result.deleted).toBe(1);
    expect((await listSignupInvites(db)).map((invite) => invite.id)).toEqual([fresh.id]);
  });

  it("remove the email from an accepted invite but keep the row that says the account came by invite", async () => {
    const { db, raw } = await setup();
    const used = await createSignupInvite(db, { email: "ari@acme.test" });
    await markSignupInviteAccepted(db, used.id, "usr_admin");
    await db
      .prepare("UPDATE signup_invites SET created_at = ? WHERE id = ?")
      .bind(daysAgo(200).toISOString(), used.id)
      .run();

    const result = await purgeFinishedSignupInvites(db);
    expect(result).toEqual({ deleted: 0, emailsRemoved: 1 });
    const stored = raw.prepare("SELECT email FROM signup_invites WHERE id = ?").get(used.id) as {
      email: string;
    };
    expect(stored.email).not.toContain("ari@acme.test");
    const [invite] = await listSignupInvites(db);
    expect(invite).toMatchObject({ id: used.id, email: null, acceptedUserId: "usr_admin" });
    // The address no longer finds it, and a second run changes nothing.
    expect(await findSignupInvite(db, { email: "ari@acme.test" })).toBeNull();
    expect(await purgeFinishedSignupInvites(db)).toEqual({ deleted: 0, emailsRemoved: 0 });

    // The org whose owner came in by this invite may still invite teammates.
    const org = await createOrg(db, logger, "usr_admin", "Beta", "beta");
    if (!org.success) throw org.error;
    const env = { DB: db, SIGNUP_MODE: "invite-only" } as unknown as Env;
    expect(await mayInvite(env, org.data, "usr_admin", logger)).toBe(true);
  });

  it("leave an invite claimed for an account still being created alone", async () => {
    const { db } = await setup();
    const claimed = await createSignupInvite(db, { email: "new@x.test" });
    await db
      .prepare("UPDATE signup_invites SET accepted_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), claimed.id)
      .run();
    expect(await purgeFinishedSignupInvites(db)).toEqual({ deleted: 0, emailsRemoved: 0 });
    expect((await listSignupInvites(db))[0]?.email).toBe("new@x.test");
  });
});
