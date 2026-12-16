/**
 * Who may create an account (SI-172).
 *
 * Two independent switches, both off by default (open sign-up, as a
 * self-hosted instance runs):
 * - SIGNUP_MODE = "invite-only": a new account is created only for an identity
 *   on the invite list (`signup_invites`, managed at
 *   `/api/admin/signup-invites`). With the beta gate also on, a valid referral
 *   code admits too.
 * - The closed-beta gate (`src/beta/gate.ts`): every new account needs a valid
 *   referral code.
 *
 * Only account creation is gated. Signing in to an existing account, its
 * sessions and its tokens are unchanged. Every path that creates an account
 * (email and agent sign-up, GitHub and Google sign-up, organization SSO and
 * SCIM) asks {@link checkSignupAdmission} first, calls
 * {@link claimSignupAdmission} right before it creates the account (and
 * {@link releaseSignupAdmission} if that fails), and calls
 * {@link recordSignupAdmission} once the account exists.
 *
 * An organization's invite to a teammate (SI-239, `org_invites`) admits its
 * email the same way an instance invite does, through either switch, and the
 * account joins that org when it is recorded. With sign-up open it admits
 * nothing new but still brings the account into the org. Its id starts
 * `oinv_`, an instance invite's `sinv_`, and the claim, release and record
 * steps below go to the matching table. An org invite to a GitHub account
 * (SI-250) admits only a GitHub sign-up whose numeric GitHub id, as GitHub
 * reported it, is the one on the invite: never by login, never by email.
 */
import { flags } from "../flags";
import { recordAudit } from "../storage/audit";
import {
  type InviteJoinOutcome,
  claimOrgInvite,
  findOpenOrgInvite,
  findOpenOrgInviteForGithub,
  getOrgInvite,
  isOrgInviteId,
  joinOrgOnInvite,
  markOrgInviteAccepted,
  releaseOrgInvite,
  releaseOrgInviteFor,
} from "../storage/org-invites";
import {
  claimSignupInvite,
  findSignupInvite,
  markSignupInviteAccepted,
  normalizeInviteValue,
  releaseSignupInvite,
} from "../storage/signup-invites";
import type { Env } from "../types";
import { type Logger, createLogger } from "../utils/logger";
import { admitAndDeliverCodes, betaGateEnabled, validateInviteCode } from "./gate";

/**
 * Whether new accounts need an invite: the `signup-mode` flag (SI-264), which
 * falls back to `SIGNUP_MODE` and fails safe to it on any provider error.
 */
export async function inviteOnlySignup(env: Env): Promise<boolean> {
  return (await flags.getString(env, "signup-mode")) === "invite-only";
}

/** Whether sign-up is gated at all, by the invite list or by referral codes. */
export async function signupGated(env: Env): Promise<boolean> {
  return (await inviteOnlySignup(env)) || (await betaGateEnabled(env));
}

export type SignupRefusal =
  /** Beta gate only: no referral code was given. */
  | "invite_required"
  /** Beta gate only: the referral code is not redeemable. */
  | "invalid_invite"
  /** Invite-only: this identity is not on the invite list and had no valid code. */
  | "not_invited"
  /** The invite list could not be read; refused rather than let anyone through. */
  | "invite_check_failed";

/**
 * Who is signing up. `email` and `githubLogin` must come from a verified
 * source (the address a magic link was sent to, what the identity provider
 * vouched for); `githubId` only from GitHub's own answer at sign-in.
 */
export interface SignupIdentity {
  email: string;
  githubLogin?: string | undefined;
  githubId?: string | undefined;
  /**
   * The identity's other provider-verified addresses, besides `email`, in the
   * provider's own order (SI-276). Only GitHub sign-up sets it, from
   * `/user/emails`, and only with addresses GitHub marks verified: an
   * unverified one must never reach here. An invite to one of them admits the
   * sign-up, and the account is then created with that address.
   */
  otherVerifiedEmails?: readonly string[] | undefined;
}

/**
 * How many verified emails a GitHub sign-up carries, its main one included
 * (SI-276). GitHub allows many; this bounds the KV record and the invite
 * lookups a single sign-up can cause.
 */
export const MAX_VERIFIED_EMAILS = 20;

/**
 * The identity's other verified addresses, normalized as invites are, in the
 * order given, without its main email or repeats, and capped.
 */
function otherInviteEmails(identity: SignupIdentity): string[] {
  const seen = new Set([normalizeInviteValue(identity.email)]);
  const others: string[] = [];
  for (const raw of identity.otherVerifiedEmails ?? []) {
    if (typeof raw !== "string") continue;
    const email = normalizeInviteValue(raw);
    if (email === "" || seen.has(email)) continue;
    seen.add(email);
    others.push(email);
    if (others.length >= MAX_VERIFIED_EMAILS - 1) break;
  }
  return others;
}

/** An org's open invite to this identity: by its email, else by its GitHub account. */
async function findOrgInviteFor(db: D1Database, identity: SignupIdentity) {
  const byEmail = await findOpenOrgInvite(db, identity.email);
  if (byEmail !== null) return byEmail;
  if (identity.githubId === undefined || identity.githubId === "") return null;
  return findOpenOrgInviteForGithub(db, identity.githubId);
}

/**
 * The invite that admits this identity, if any: an instance sign-up invite
 * (only when `signupInvites`, i.e. invite-only) or an org's open invite.
 *
 * The choice is deterministic (SI-276). The main identity is tried first, as
 * before: its email (GitHub's primary verified one), GitHub login and GitHub
 * id. Only when none of those is invited are the other verified emails tried,
 * one at a time in GitHub's order, and the first invited one wins. `email` is
 * set only then: the address the account must be created with. Throws on a
 * failed read.
 */
async function findAdmittingInvite(
  db: D1Database,
  identity: SignupIdentity,
  signupInvites: boolean,
): Promise<{ id: string; email?: string } | null> {
  const main =
    (signupInvites ? await findSignupInvite(db, identity) : null) ??
    (await findOrgInviteFor(db, identity));
  if (main !== null) return { id: main.id };
  for (const email of otherInviteEmails(identity)) {
    // By address only: the login and the GitHub id were checked above.
    const invite =
      (signupInvites ? await findSignupInvite(db, { email }) : null) ??
      (await findOpenOrgInvite(db, email));
    if (invite !== null) return { id: invite.id, email };
  }
  return null;
}

export type SignupAdmission =
  | {
      allowed: true;
      inviteId?: string;
      usedCode: boolean;
      /**
       * Set only when the invite matched one of the identity's other verified
       * emails (SI-276): the account is created with this address instead of
       * the identity's main email. Normalized as invites are.
       */
      email?: string;
    }
  | { allowed: false; reason: SignupRefusal };

/** An admission for a found invite, carrying the address it matched when that was another email. */
function admittedBy(invite: { id: string; email?: string }): SignupAdmission {
  return {
    allowed: true,
    inviteId: invite.id,
    usedCode: false,
    ...(invite.email !== undefined ? { email: invite.email } : {}),
  };
}

/**
 * Whether a new account may be created for this identity. `email` and
 * `githubLogin` must come from a verified source: the address a magic link
 * was sent to, or what the identity provider vouched for. Fails closed.
 */
export async function checkSignupAdmission(
  env: Env,
  identity: SignupIdentity,
  inviteCode: string | undefined,
  logger: Logger,
): Promise<SignupAdmission> {
  if (await inviteOnlySignup(env)) {
    let invite: { id: string; email?: string } | null;
    try {
      invite = await findAdmittingInvite(env.DB, identity, true);
    } catch (error) {
      logger.error(
        "Could not read the sign-up invite list",
        error instanceof Error ? error : undefined,
      );
      return { allowed: false, reason: "invite_check_failed" };
    }
    if (invite !== null) return admittedBy(invite);
    if ((await betaGateEnabled(env)) && inviteCode) {
      const check = await validateInviteCode(env, inviteCode, logger);
      if (check.valid) return { allowed: true, usedCode: true };
    }
    return { allowed: false, reason: "not_invited" };
  }
  if (await betaGateEnabled(env)) {
    // An org's invite to this email admits it without a referral code. A
    // failed read only means a code is needed, as for anyone else.
    let orgInvite: { id: string; email?: string } | null = null;
    try {
      orgInvite = await findAdmittingInvite(env.DB, identity, false);
    } catch (error) {
      logger.warn("Could not read org invites; a referral code is needed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (orgInvite !== null) return admittedBy(orgInvite);
    if (!inviteCode) return { allowed: false, reason: "invite_required" };
    const check = await validateInviteCode(env, inviteCode, logger);
    if (!check.valid) return { allowed: false, reason: "invalid_invite" };
    return { allowed: true, usedCode: true };
  }
  // Open sign-up: nothing to admit, but an org's open invite still brings the
  // new account into that org. A failed read only costs the join.
  try {
    const orgInvite = await findAdmittingInvite(env.DB, identity, false);
    if (orgInvite !== null) return admittedBy(orgInvite);
  } catch (error) {
    logger.warn("Could not read org invites; signing up without one", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { allowed: true, usedCode: false };
}

/**
 * Take the invite for this account, right before it is created, so an invite
 * admits one account even when two sign-ups race (SI-172). Answers false when
 * another sign-up took it first or the claim could not be written: refuse
 * then, with `not_invited` or `invite_check_failed`. An admission without an
 * invite (open sign-up, a referral code) needs no claim.
 */
export async function claimSignupAdmission(
  env: Env,
  admission: { inviteId?: string | undefined },
  logger: Logger,
): Promise<{ claimed: true } | { claimed: false; reason: SignupRefusal }> {
  if (admission.inviteId === undefined) return { claimed: true };
  try {
    const orgInvite = isOrgInviteId(admission.inviteId);
    const claimed = orgInvite
      ? await claimOrgInvite(env.DB, admission.inviteId)
      : await claimSignupInvite(env.DB, admission.inviteId);
    if (claimed) return { claimed: true };
    if (orgInvite && !(await signupGated(env))) {
      // Open sign-up needed no invite: only the org join is lost (another
      // sign-up took it, or it was withdrawn or expired just now). Drop it so
      // nothing records this account against an invite it didn't take.
      admission.inviteId = undefined;
      return { claimed: true };
    }
    logger.warn("Sign-up invite already used", { inviteId: admission.inviteId });
    return { claimed: false, reason: "not_invited" };
  } catch (error) {
    logger.error("Could not claim a sign-up invite", error instanceof Error ? error : undefined);
    return { claimed: false, reason: "invite_check_failed" };
  }
}

/** Give a claimed invite back when its account could not be created. Never throws. */
export async function releaseSignupAdmission(
  env: Env,
  admission: { inviteId?: string },
): Promise<void> {
  if (admission.inviteId === undefined) return;
  try {
    if (isOrgInviteId(admission.inviteId)) await releaseOrgInvite(env.DB, admission.inviteId);
    else await releaseSignupInvite(env.DB, admission.inviteId);
  } catch (error) {
    // The invite stays claimed and admits no one: say so, so an admin can
    // send a new one.
    createLogger({}).error(
      "Could not give back a sign-up invite; it stays used",
      error instanceof Error ? error : undefined,
      { inviteId: admission.inviteId },
    );
  }
}

/**
 * Once the account exists: record it on the invite, and for a referral code,
 * record the redemption and mint the new user's codes. Best effort and never
 * throws; the returned promise can be handed to `waitUntil`.
 */
export async function recordSignupAdmission(
  env: Env,
  admission: { inviteId?: string; usedCode: boolean },
  account: {
    userId: string;
    email: string;
    inviteCode: string;
    source: string;
    /** GitHub's numeric id from the sign-in, so a GitHub org invite is taken up too. */
    githubId?: string;
  },
  logger: Logger,
): Promise<void> {
  if (admission.inviteId !== undefined && isOrgInviteId(admission.inviteId)) {
    await joinInvitingOrg(env, admission.inviteId, account.userId, logger);
  } else if (admission.inviteId !== undefined) {
    await markSignupInviteAccepted(env.DB, admission.inviteId, account.userId);
    // An org may have invited the same address or GitHub account too: the
    // account still joins.
    await joinOpenOrgInvite(
      env,
      { email: account.email, githubId: account.githubId },
      account.userId,
      logger,
    );
  }
  if (admission.usedCode) {
    await admitAndDeliverCodes(env, account, logger);
  }
}

/**
 * Take up an org's open invite to this email, or to this GitHub account, if
 * any, for a new account. Never throws.
 */
async function joinOpenOrgInvite(
  env: Env,
  identity: SignupIdentity,
  userId: string,
  logger: Logger,
): Promise<void> {
  try {
    const invite = await findOrgInviteFor(env.DB, identity);
    if (invite === null || !(await claimOrgInvite(env.DB, invite.id))) return;
    await joinInvitingOrg(env, invite.id, userId, logger);
  } catch (error) {
    logger.error("Could not take up an org invite", error instanceof Error ? error : undefined);
  }
}

/**
 * Record an org invite against the account it admitted, add the account to
 * the org with the invite's role and audit it. Never throws: the account
 * exists either way, and an org admin can add a missed member by hand.
 */
async function joinInvitingOrg(
  env: Env,
  inviteId: string,
  userId: string,
  logger: Logger,
): Promise<void> {
  try {
    if (!(await markOrgInviteAccepted(env.DB, inviteId, userId))) return;
    const invite = await getOrgInvite(env.DB, inviteId);
    if (invite === null) return;
    // One write adds the account only while the invite's sender is still in
    // the org (SI-280).
    let joined: InviteJoinOutcome;
    try {
      joined = await joinOrgOnInvite(env.DB, inviteId, userId);
    } catch (error) {
      // Not added: give the record back, so the new account can still accept
      // the invite from its dashboard.
      logger.error(
        "Could not add an invited account to its org",
        error instanceof Error ? error : undefined,
        { orgId: invite.orgId, inviteId },
      );
      await releaseOrgInviteFor(env.DB, inviteId, userId);
      return;
    }
    if (joined === "refused") {
      // The sender left the org after the claim: give the record back, so
      // the invite doesn't read as used by an account it never admitted.
      await releaseOrgInviteFor(env.DB, inviteId, userId);
      logger.info("Org invite not taken up: its sender left the org", {
        orgId: invite.orgId,
        inviteId,
      });
      return;
    }
    await recordAudit(env.DB, logger, {
      action: "org_invite.accepted",
      actorType: "user",
      actorId: userId,
      subject: inviteId,
      orgId: invite.orgId,
      detail: { userId, role: invite.role, via: "signup" },
    });
  } catch (error) {
    logger.error("Could not record an org invite", error instanceof Error ? error : undefined, {
      inviteId,
    });
  }
}
