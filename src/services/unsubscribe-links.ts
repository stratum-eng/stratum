/**
 * Signed links that turn one kind of notification email off without signing in
 * (SI-344).
 *
 * A link names one person, one kind and an expiry, and carries an HMAC-SHA256
 * over the three. It holds no secret of its own: anyone who has the email can
 * turn that one kind off for that one person, which is what the link is for,
 * and nothing else. It cannot turn anything on, reach another person or another
 * kind, or outlive its expiry, because each of those is under the signature.
 *
 * The key is derived from `DEPLOY_SECRET_KEY`, the instance's existing master
 * secret, by an HMAC over a fixed label, so a signature here is never a value
 * the deploy-secret encryption (or anything else keyed by that secret) produces
 * or accepts. No new secret to set. Rotating `DEPLOY_SECRET_KEY` voids the links
 * already sent, which costs nothing worse than a sign-in to Settings. Without
 * the secret there is no key, and the email links to Settings instead.
 */
import { constantTimeEqual } from "../utils/crypto";

/** The kinds of change notification a person can turn on (SI-344). */
export const CHANGE_NOTIFICATION_KINDS = ["review_blocking", "merged"] as const;
export type ChangeNotificationKind = (typeof CHANGE_NOTIFICATION_KINDS)[number];

export function isChangeNotificationKind(value: unknown): value is ChangeNotificationKind {
  return (
    typeof value === "string" && (CHANGE_NOTIFICATION_KINDS as readonly string[]).includes(value)
  );
}

/** How long a link in an email keeps working. */
export const UNSUBSCRIBE_LINK_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Where the link points: GET shows a confirm page, POST turns the kind off. */
export const UNSUBSCRIBE_PATH = "/notifications/unsubscribe";

/** Separates this key from every other use of `DEPLOY_SECRET_KEY`. */
const KEY_LABEL = "stratum:notification-unsubscribe:v1";

/** The fields of a link, as the query string carries them. */
export interface UnsubscribeParams {
  /** User id. */
  u: string;
  /** Kind. */
  k: string;
  /** Expiry, whole seconds since the epoch. */
  e: string;
  /** Signature, base64url. */
  s: string;
}

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(key: Uint8Array | string, message: string): Promise<Uint8Array> {
  const raw = typeof key === "string" ? encoder.encode(key) : key;
  const imported = await crypto.subtle.importKey(
    "raw",
    raw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(message)));
}

/** The signing key, or null when the instance has no secret to derive it from. */
async function signingKey(secret: string | undefined): Promise<Uint8Array | null> {
  if (secret === undefined || secret.length === 0) return null;
  return hmac(secret, KEY_LABEL);
}

/** Every field under the signature, joined so no field can bleed into the next. */
function signedMessage(userId: string, kind: ChangeNotificationKind, expires: number): string {
  return `unsubscribe\n${userId}\n${kind}\n${expires}`;
}

/**
 * The link that turns `kind` off for `userId`, or null without a signing
 * secret. `origin` is the instance's public origin.
 */
export async function buildUnsubscribeUrl(
  secret: string | undefined,
  origin: string,
  args: { userId: string; kind: ChangeNotificationKind; now?: Date },
): Promise<string | null> {
  const key = await signingKey(secret);
  if (key === null) return null;
  const expires =
    Math.floor((args.now ?? new Date()).getTime() / 1000) + UNSUBSCRIBE_LINK_TTL_SECONDS;
  const signature = base64url(await hmac(key, signedMessage(args.userId, args.kind, expires)));
  const query = new URLSearchParams({
    u: args.userId,
    k: args.kind,
    e: String(expires),
    s: signature,
  });
  return `${origin}${UNSUBSCRIBE_PATH}?${query.toString()}`;
}

export type UnsubscribeCheck =
  | { valid: true; userId: string; kind: ChangeNotificationKind }
  | { valid: false; why: "malformed" | "expired" | "bad_signature" | "unavailable" };

/** Ids are short; anything longer is not one of ours. */
const MAX_USER_ID_LENGTH = 128;

/**
 * Whether a link's fields are one this instance signed and still honours. The
 * signature is compared in constant time (both sides are 43 base64url
 * characters), and only after the fields are well formed, so a malformed link
 * costs no HMAC.
 */
export async function verifyUnsubscribe(
  secret: string | undefined,
  params: Partial<Record<keyof UnsubscribeParams, unknown>>,
  now: Date = new Date(),
): Promise<UnsubscribeCheck> {
  const { u, k, e, s } = params;
  if (
    typeof u !== "string" ||
    u.length === 0 ||
    u.length > MAX_USER_ID_LENGTH ||
    !isChangeNotificationKind(k) ||
    typeof e !== "string" ||
    !/^[0-9]{1,12}$/.test(e) ||
    typeof s !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(s)
  ) {
    return { valid: false, why: "malformed" };
  }
  const key = await signingKey(secret);
  if (key === null) return { valid: false, why: "unavailable" };
  const expires = Number(e);
  const expected = base64url(await hmac(key, signedMessage(u, k, expires)));
  // The signature is checked before the expiry, so an answer of "expired" is
  // only ever given about a link this instance really sent.
  if (!constantTimeEqual(expected, s)) return { valid: false, why: "bad_signature" };
  if (expires * 1000 <= now.getTime()) return { valid: false, why: "expired" };
  return { valid: true, userId: u, kind: k };
}
