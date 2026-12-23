/**
 * What of a thrown value goes into a log line (SI-423).
 *
 * Workers Logs keeps lines for days, and an error's message can carry
 * whatever its thrower put there: an email address from the mail binding, a
 * credential in a URL, a token from a parser. So a log line takes:
 *
 * - `errorKind`: the error's name and code only, never its message. For the
 *   mail path, where the message may quote the recipient.
 * - `errorLogFields`: the name and code, plus the message with email
 *   addresses, URL credentials and query strings, and secret-shaped values
 *   taken out, and cut short. For failures from anywhere, such as a
 *   scheduled job, where the message is what makes the line useful.
 */
import { redactSecretLike } from "../evaluation/secret-scanner";

/** Longest message `errorLogFields` keeps. */
const MAX_MESSAGE_CHARS = 300;

/** A name or code is kept only when it looks like one: short, no spaces, no `@`. */
const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Anything shaped like an email address. Broad on purpose: a false hit costs nothing. */
const EMAIL_ADDRESS = /[^\s@<>"'(),;:[\]]+@[^\s@<>"'(),;:[\]]+\.[^\s@<>"'(),;:[\]]+/g;

// A type, not an interface, so it passes as a logger's `Record<string, unknown>` meta.
export type ErrorKind = {
  errorName: string;
  errorCode?: string;
};

/** The name and code of a thrown value, never its message. */
export function errorKind(error: unknown): ErrorKind {
  if (!(error instanceof Error)) return { errorName: typeof error };
  const errorName = IDENTIFIER.test(error.name) ? error.name : "Error";
  const code = (error as { code?: unknown }).code;
  const text = typeof code === "string" || typeof code === "number" ? String(code) : undefined;
  return text !== undefined && IDENTIFIER.test(text)
    ? { errorName, errorCode: text }
    : { errorName };
}

/**
 * A thrown value's message fit for a log line: no email address, no
 * credential or query string in a URL, no secret-shaped value, and short.
 */
export function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = redactSecretLike(
    raw
      // URL userinfo first, so `https://user:pass@host` loses the pair
      // rather than reading as an address.
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1")
      .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#]\S*/gi, "$1")
      .replace(EMAIL_ADDRESS, "[email]"),
    "[redacted]",
  );
  return cleaned.length > MAX_MESSAGE_CHARS
    ? `${cleaned.slice(0, MAX_MESSAGE_CHARS - 1)}…`
    : cleaned;
}

/** Name, code and a scrubbed message: for failures whose message is worth keeping. */
export function errorLogFields(error: unknown): ErrorKind & { errorMessage: string } {
  return { ...errorKind(error), errorMessage: safeErrorMessage(error) };
}
