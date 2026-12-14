/**
 * Outbound webhook signing secrets, encrypted at rest (SI-189).
 *
 * The Worker must sign every delivery with the secret, so it can't be hashed;
 * with `WEBHOOK_SECRET_KEY` set it is stored as AES-256-GCM ciphertext instead
 * of plaintext, and decrypted only to sign. The stored form is
 * `enc:v1:<keyId>:<base64 iv||ciphertext||tag>`, where `keyId` names the key
 * that sealed it, so a key can rotate: set the old one as
 * `WEBHOOK_SECRET_KEY_PREVIOUS` and the daily `webhook-secret-seal` job
 * re-seals rows under the new one. The webhook id is bound as additional
 * authenticated data, so a ciphertext copied to another row doesn't open.
 *
 * The key is a high-entropy random value (`openssl rand -base64 32`), so it
 * is stretched with HKDF rather than PBKDF2: deliveries open the secret on
 * every attempt and run under a CPU limit. A key shorter than 32 characters is
 * refused rather than used.
 *
 * Without `WEBHOOK_SECRET_KEY`, new secrets are stored in plaintext as before,
 * and plaintext rows keep working whether or not a key is set.
 */
import type { Env } from "../types";
import { AppError } from "./errors";

export const SEALED_PREFIX = "enc:v1:";
const MIN_KEY_LENGTH = 32;
const IV_LENGTH = 12;
const HKDF_SALT = "stratum-webhook-secret-salt";
const HKDF_INFO = "stratum webhook signing secret v1";

export type WebhookKeyEnv = Pick<Env, "WEBHOOK_SECRET_KEY" | "WEBHOOK_SECRET_KEY_PREVIOUS">;

interface WebhookKey {
  id: string;
  key: CryptoKey;
}

const derived = new Map<string, Promise<WebhookKey>>();

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Decodes base64, or null when the input isn't valid base64 (never throws). */
function fromBase64(encoded: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function deriveKey(secret: string): Promise<WebhookKey> {
  const encoder = new TextEncoder();
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(`stratum-webhook-key-id\u0000${secret}`)),
  );
  const id = Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
  const base = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode(HKDF_SALT),
      info: encoder.encode(HKDF_INFO),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  return { id, key };
}

function keyFor(secret: string): Promise<WebhookKey> {
  if (secret.length < MIN_KEY_LENGTH) {
    return Promise.reject(
      new AppError(
        `WEBHOOK_SECRET_KEY must be at least ${MIN_KEY_LENGTH} characters (use openssl rand -base64 32)`,
        "CONFIGURATION_ERROR",
        500,
      ),
    );
  }
  let entry = derived.get(secret);
  if (!entry) {
    entry = deriveKey(secret);
    derived.set(secret, entry);
  }
  return entry;
}

/** The key new secrets are sealed under, or null when none is set. */
async function currentKey(env: WebhookKeyEnv): Promise<WebhookKey | null> {
  const secret = env.WEBHOOK_SECRET_KEY?.trim();
  return secret ? keyFor(secret) : null;
}

/**
 * The prefix every value sealed under the current `WEBHOOK_SECRET_KEY` starts
 * with (`enc:v1:<keyId>:`), or null when no key is set. Lets a query skip rows
 * that are already current without reading them.
 */
export async function currentSealedPrefix(env: WebhookKeyEnv): Promise<string | null> {
  const current = await currentKey(env);
  return current ? `${SEALED_PREFIX}${current.id}:` : null;
}

/**
 * The prefix of values sealed under `WEBHOOK_SECRET_KEY_PREVIOUS`, or null when
 * it is unset, too short to open anything, or the same key as the current one.
 * With {@link currentSealedPrefix} it lets the sealing job pick out, in SQL,
 * the rows it can still open and re-seal during a rotation (SI-200).
 */
export async function previousSealedPrefix(env: WebhookKeyEnv): Promise<string | null> {
  const secret = env.WEBHOOK_SECRET_KEY_PREVIOUS?.trim();
  if (!secret || secret.length < MIN_KEY_LENGTH) return null;
  const previous = await keyFor(secret);
  const current = await currentKey(env);
  if (current && current.id === previous.id) return null;
  return `${SEALED_PREFIX}${previous.id}:`;
}

/**
 * Whether a stored value is sealed (as opposed to legacy plaintext). Anything
 * starting `enc:` counts, so a corrupted or future-format value fails closed
 * rather than being signed with as if it were plaintext; generated secrets
 * start `stm_whsec`.
 */
export function isSealed(stored: string): boolean {
  return stored.startsWith("enc:");
}

/** The id of the key a sealed value names, or null for plaintext or a malformed value. */
export function sealedKeyId(stored: string): string | null {
  if (!stored.startsWith(SEALED_PREFIX)) return null;
  const rest = stored.slice(SEALED_PREFIX.length);
  const colon = rest.indexOf(":");
  return colon > 0 ? rest.slice(0, colon) : null;
}

/**
 * The form to store a new signing secret in: sealed under `WEBHOOK_SECRET_KEY`
 * when it is set, else the plaintext. Throws when the key is set but too short.
 */
export async function sealWebhookSecret(
  plaintext: string,
  webhookId: string,
  env: WebhookKeyEnv,
): Promise<string> {
  const current = await currentKey(env);
  if (!current) return plaintext;
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(webhookId) },
      current.key,
      new TextEncoder().encode(plaintext),
    ),
  );
  const combined = new Uint8Array(iv.length + sealed.length);
  combined.set(iv);
  combined.set(sealed, iv.length);
  return `${SEALED_PREFIX}${current.id}:${toBase64(combined)}`;
}

/**
 * The plaintext signing secret from its stored form. Plaintext rows come back
 * as they are. A sealed row opens with whichever of `WEBHOOK_SECRET_KEY` and
 * `WEBHOOK_SECRET_KEY_PREVIOUS` it names; null when neither does, or when it
 * fails to authenticate (wrong row, tampered, malformed).
 */
export async function openWebhookSecret(
  stored: string,
  webhookId: string,
  env: WebhookKeyEnv,
): Promise<string | null> {
  if (!isSealed(stored)) return stored;
  const keyId = sealedKeyId(stored);
  if (keyId === null) return null;
  const combined = fromBase64(stored.slice(SEALED_PREFIX.length + keyId.length + 1));
  if (combined === null || combined.length <= IV_LENGTH) return null;
  // Every configured key whose id matches gets a try, so two keys that share
  // an id (vanishingly unlikely at 64 bits) still open their own rows.
  for (const secret of [env.WEBHOOK_SECRET_KEY, env.WEBHOOK_SECRET_KEY_PREVIOUS]) {
    const trimmed = secret?.trim();
    if (!trimmed || trimmed.length < MIN_KEY_LENGTH) continue;
    const candidate = await keyFor(trimmed);
    if (candidate.id !== keyId) continue;
    try {
      const opened = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: combined.slice(0, IV_LENGTH),
          additionalData: new TextEncoder().encode(webhookId),
        },
        candidate.key,
        combined.slice(IV_LENGTH),
      );
      return new TextDecoder().decode(opened);
    } catch {
      // Not this key (or tampered): try the next matching one.
    }
  }
  return null;
}

/**
 * Whether a stored value should be (re)sealed under the current key: it is
 * plaintext, or sealed under another key. False when no key is set.
 */
export async function needsSealing(stored: string, env: WebhookKeyEnv): Promise<boolean> {
  const current = await currentKey(env);
  if (!current) return false;
  return sealedKeyId(stored) !== current.id;
}
