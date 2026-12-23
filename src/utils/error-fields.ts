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
const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,48}$/;

/**
 * Real names and codes (`ENOTFOUND`, `ERR_INVALID_URL`, `SQLITE_BUSY`,
 * `ArtifactsRepoNotFoundError`) are words; a hash, key or token is a long run
 * that mixes in digits, or a very long run of any kind.
 */
function looksLikeSecretRun(text: string): boolean {
  return (text.match(/[A-Za-z0-9]{20,}/g) ?? []).some((run) => run.length >= 32 || /\d/.test(run));
}

/** Anything shaped like an email address. Broad on purpose: a false hit costs nothing. */
const EMAIL_ADDRESS = /[^\s@<>"'(),;:[\]]+@[^\s@<>"'(),;:[\]]+\.[^\s@<>"'(),;:[\]]+/g;

// A type, not an interface, so it passes as a logger's `Record<string, unknown>` meta.
export type ErrorKind = {
  errorName: string;
  errorCode?: string;
};

/**
 * Whether a name or code may go into a log line as it is: identifier-shaped,
 * and nothing in it that the secret scanner would redact (a long hex string,
 * an access key), since a thrower can put anything in `code`.
 */
function loggableIdentifier(text: string): boolean {
  return IDENTIFIER.test(text) && !looksLikeSecretRun(text) && redactSecretLike(text, "") === text;
}

/** The name and code of a thrown value, never its message. */
export function errorKind(error: unknown): ErrorKind {
  try {
    // Inside the try too: `instanceof` reads the prototype, which throws for
    // a revoked proxy or one with a throwing `getPrototypeOf` trap.
    if (!(error instanceof Error)) return { errorName: typeof error };
    const name = error.name;
    const errorName = typeof name === "string" && loggableIdentifier(name) ? name : "Error";
    const code = (error as { code?: unknown }).code;
    const text = typeof code === "string" || typeof code === "number" ? String(code) : undefined;
    return text !== undefined && loggableIdentifier(text)
      ? { errorName, errorCode: text }
      : { errorName };
  } catch {
    // A getter on `name` or `code`, or a proxy trap, threw: logging the
    // failure must not fail.
    return { errorName: "Error" };
  }
}

/**
 * The text of a thrown value. Reading it can itself throw (a getter on
 * `message`, or a value whose `toString` throws), and logging a failure must
 * not fail again, so that case gives a fixed placeholder.
 */
function messageOf(error: unknown): string {
  try {
    const text = error instanceof Error ? error.message : String(error);
    return typeof text === "string" ? text : "(no message)";
  } catch {
    return "(message could not be read)";
  }
}

/**
 * A thrown value's message fit for a log line: no email address, no
 * credential or query string in a URL, no secret-shaped value, and short.
 */
export function safeErrorMessage(error: unknown): string {
  // Cut before the patterns run, so a huge message costs nothing to scrub.
  const raw = messageOf(error).slice(0, 4000);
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
