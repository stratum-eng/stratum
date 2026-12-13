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
 */
import {
  claimSignupInvite,
  findSignupInvite,
  markSignupInviteAccepted,
  releaseSignupInvite,
} from "../storage/signup-invites";
import type { Env } from "../types";
import type { Logger } from "../utils/logger";
import { admitAndDeliverCodes, betaGateEnabled, validateInviteCode } from "./gate";

/** Whether new accounts need an invite. */
export function inviteOnlySignup(env: Env): boolean {
  return env.SIGNUP_MODE === "invite-only";
}

/** Whether sign-up is gated at all, by the invite list or by referral codes. */
export function signupGated(env: Env): boolean {
  return inviteOnlySignup(env) || betaGateEnabled(env);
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

export type SignupAdmission =
  | { allowed: true; inviteId?: string; usedCode: boolean }
  | { allowed: false; reason: SignupRefusal };

/**
 * Whether a new account may be created for this identity. `email` and
 * `githubLogin` must come from a verified source: the address a magic link
 * was sent to, or what the identity provider vouched for. Fails closed.
 */
export async function checkSignupAdmission(
  env: Env,
  identity: { email: string; githubLogin?: string | undefined },
  inviteCode: string | undefined,
  logger: Logger,
): Promise<SignupAdmission> {
  if (inviteOnlySignup(env)) {
    let inviteId: string | undefined;
    try {
      inviteId = (await findSignupInvite(env.DB, identity))?.id;
    } catch (error) {
      logger.error(
        "Could not read the sign-up invite list",
        error instanceof Error ? error : undefined,
      );
      return { allowed: false, reason: "invite_check_failed" };
    }
    if (inviteId !== undefined) return { allowed: true, inviteId, usedCode: false };
    if (betaGateEnabled(env) && inviteCode) {
      const check = await validateInviteCode(env, inviteCode, logger);
      if (check.valid) return { allowed: true, usedCode: true };
    }
    return { allowed: false, reason: "not_invited" };
  }
  if (betaGateEnabled(env)) {
    if (!inviteCode) return { allowed: false, reason: "invite_required" };
    const check = await validateInviteCode(env, inviteCode, logger);
    if (!check.valid) return { allowed: false, reason: "invalid_invite" };
    return { allowed: true, usedCode: true };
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
  admission: { inviteId?: string },
  logger: Logger,
): Promise<{ claimed: true } | { claimed: false; reason: SignupRefusal }> {
  if (admission.inviteId === undefined) return { claimed: true };
  try {
    if (await claimSignupInvite(env.DB, admission.inviteId)) return { claimed: true };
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
    await releaseSignupInvite(env.DB, admission.inviteId);
  } catch {
    // Best effort: a claim left behind only means an admin re-invites.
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
  account: { userId: string; email: string; inviteCode: string; source: string },
  logger: Logger,
): Promise<void> {
  if (admission.inviteId !== undefined) {
    await markSignupInviteAccepted(env.DB, admission.inviteId, account.userId);
  }
  if (admission.usedCode) {
    await admitAndDeliverCodes(env, account, logger);
  }
}
