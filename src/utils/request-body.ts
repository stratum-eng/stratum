import { defaultLogger, type Logger } from "./logger";
import { invalidBody, payloadTooLarge } from "./response";

/** Minimal shape needed from a Hono context to read + cap a request body. */
interface BodyLimitedContext {
  req: {
    raw: Request;
    header(name: string): string | undefined;
  };
}

/** How {@link readJsonWithLimit} treats a body that is well formed but empty, or not an object. */
export interface ReadJsonOptions {
  /**
   * An empty (or whitespace-only) body reads as `{}` rather than a `400`. For
   * a route whose every field is optional, so a client may send no body at
   * all. Malformed JSON is still a `400`.
   */
  allowEmpty?: boolean;
  /**
   * A body that parses to `null`, an array, a string, a number or a boolean
   * is a `400` rather than being returned. For a route that reads fields off
   * the body, where `null.field` would otherwise throw and answer `500`.
   */
  requireObject?: boolean;
}

/**
 * Reads a JSON request body while enforcing a byte ceiling *during* the read
 * (mirrors `readCappedBody` in `src/routes/git-http.ts`), so an oversized
 * payload is aborted before it is ever fully buffered — a `Content-Length`
 * that lies (or is simply absent, e.g. chunked transfer-encoding) cannot get
 * past the cap. A declared `Content-Length` over the ceiling is still used as
 * a cheap early reject before touching the stream at all.
 *
 * Returns the parsed body on success, or a Response in the repo's standard
 * `{ error, code }` shape, ready to return directly from the route handler:
 *
 * - `413` `PAYLOAD_TOO_LARGE` for a body over `maxBytes`;
 * - `400` `INVALID_BODY` for an empty body (unless `allowEmpty`), for a body
 *   that is not valid JSON, and, with `requireObject`, for JSON that is not an
 *   object.
 *
 * ```ts
 * const body = await readJsonWithLimit<{ files?: unknown }>(c, MAX_BYTES, logger, {
 *   requireObject: true,
 * });
 * if (body instanceof Response) return body;
 * ```
 *
 * A body that is not JSON never throws (SI-414): before, `JSON.parse` threw and
 * every route that did not catch it answered `500`. The `400`'s message is
 * fixed and never quotes the body: a parser's own error text does.
 *
 * Without `requireObject` the parsed value is returned as it is, `null` and
 * arrays included, so `T` should allow for them unless the route checks.
 * With `allowEmpty`, `T`'s fields must all be optional: an empty body is `{}`.
 */
export async function readJsonWithLimit<T>(
  c: BodyLimitedContext,
  maxBytes: number,
  logger?: Logger,
  options: ReadJsonOptions = {},
): Promise<T | Response> {
  const read = await readTextWithLimit(c, maxBytes, logger);
  if (read.tooLarge) {
    return payloadTooLarge(`request body too large (max ${maxBytes} bytes)`);
  }
  if (read.text.trim() === "") {
    if (options.allowEmpty) return {} as T;
    return invalidBody("The request body is empty: send a JSON object");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return invalidBody("The request body is not valid JSON");
  }
  if (
    options.requireObject &&
    (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
  ) {
    return invalidBody("The request body must be a JSON object");
  }
  return parsed as T;
}

/**
 * Reads an `application/x-www-form-urlencoded` body (an HTML form's default)
 * under the same streaming byte ceiling as `readJsonWithLimit`, which Hono's
 * `parseBody()` doesn't have. Returns the fields, or a `413` Response for an
 * oversized body. Any other encoding, multipart included, reads as no fields.
 */
export async function readFormWithLimit(
  c: BodyLimitedContext,
  maxBytes: number,
  logger?: Logger,
): Promise<URLSearchParams | Response> {
  const contentType = c.req.header("content-type") ?? "";
  const read = await readTextWithLimit(c, maxBytes, logger);
  if (read.tooLarge) {
    return payloadTooLarge(`request body too large (max ${maxBytes} bytes)`);
  }
  if (!contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return new URLSearchParams();
  }
  return new URLSearchParams(read.text);
}

/**
 * The capped read itself, returning the raw text.
 *
 * Split out of `readJsonWithLimit` so a caller that must answer an oversized
 * body in its OWN error shape can still get the enforcement — the MCP endpoint
 * has to reply with a JSON-RPC error object, which an MCP client parses, rather
 * than with this repo's `{ error, code }`, which it cannot. Both callers share
 * one implementation of the cap so there is only ever one thing to get right.
 */
export async function readTextWithLimit(
  c: BodyLimitedContext,
  maxBytes: number,
  logger?: Logger,
): Promise<{ tooLarge: true } | { tooLarge: false; text: string }> {
  const log = logger ?? defaultLogger;

  // Cheap early reject when the client declares a length outright — saves
  // spinning up the reader for an obviously oversized request. This is a
  // fast path only: an absent or understated Content-Length falls through to
  // the streaming cap below, which is the actual enforcement.
  const declaredLength = c.req.header("content-length");
  if (declaredLength !== undefined) {
    const declared = Number(declaredLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      log.warn("request body exceeds cap (Content-Length)", { cap: maxBytes, declared });
      return { tooLarge: true };
    }
  }

  const stream = c.req.raw.body;
  if (!stream) return { tooLarge: false, text: "" };

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      log.warn("request body exceeds cap", { cap: maxBytes });
      return { tooLarge: true };
    }
    chunks.push(value);
  }

  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { tooLarge: false, text: new TextDecoder().decode(buffer) };
}
