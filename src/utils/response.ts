import type { ApiError } from "../types";
import {
  AppError,
  AuthError,
  ForbiddenError,
  NotFoundError,
  PayloadTooLargeError,
  ValidationError,
} from "./errors";
import { createLogger, type Logger } from "./logger";

const responseLogger = createLogger({ component: "Response" });

/** The body every 500 sends whose detail came from a failure, not from us. */
export const INTERNAL_ERROR_BODY = "Internal error";

export function ok<T>(data: T, status = 200): Response {
  return Response.json(data, { status });
}

export function created<T>(data: T): Response {
  return ok(data, 201);
}

export function notFound(resource: string, name: string): Response {
  return error(`${resource} '${name}' not found`, 404);
}

export function badRequest(message: string): Response {
  return error(message, 400);
}

export function unauthorized(message: string): Response {
  return error(message, 401);
}

export function forbidden(message: string): Response {
  return error(message, 403);
}

/**
 * A 500. Its body is always the fixed words "Internal error": the message is
 * logged, never sent. Call sites pass failure text here (an error's `message`,
 * storage and Artifacts output with SQL fragments, internal URLs, account
 * ids), and on a public project every read route answers anonymous callers, so
 * no message reaches the body by this route. To name something the caller
 * needs, such as the id of a change the failure left behind, use
 * {@link internalErrorFrom} with a `publicMessage`.
 */
export function internalError(message: string): Response {
  responseLogger.error("Internal error response", undefined, { detail: message });
  return error(INTERNAL_ERROR_BODY, 500);
}

/**
 * A 500 for a failure whose detail must not leave the server: the detail is
 * logged (with the route's logger when given) and the caller gets the fixed
 * body "Internal error", or `publicMessage`, which must be written here and
 * carry nothing from the failure (an id this service minted, such as a change
 * id, is fine). An `AppError`'s `code` is kept.
 */
export function internalErrorFrom(
  detail: unknown,
  logger?: Logger,
  publicMessage: string = INTERNAL_ERROR_BODY,
): Response {
  const message =
    detail instanceof Error ? detail.message : typeof detail === "string" ? detail : String(detail);
  (logger ?? responseLogger).error(
    "Internal error response",
    detail instanceof Error ? detail : undefined,
    { detail: message },
  );
  // An AppError's code is ours, written for callers to branch on: it stays.
  if (detail instanceof AppError) {
    const body: ApiError = { error: publicMessage, code: detail.code };
    return Response.json(body, { status: 500 });
  }
  return error(publicMessage, 500);
}

/**
 * Unlike its sibling helpers above, this one routes through `appError` so the
 * response carries a machine-readable `code` alongside the message. That
 * matters more here than for the others: a 413 from `readJsonWithLimit` is
 * emitted mid-read, before any route handler has run, so the client gets no
 * route-specific context to interpret it by. The code is the only stable signal
 * telling a caller to retry with a smaller payload rather than treat the
 * failure as a generic 4xx and give up (or worse, retry unchanged).
 */
export function payloadTooLarge(message: string): Response {
  return appError(new PayloadTooLargeError(message));
}

/**
 * A `400` for a request body that is empty, is not valid JSON, or is not the
 * JSON object the route reads, with the code `INVALID_BODY` so a client can
 * tell "fix how you send the body" from a field the route refused. The message
 * must be written here, never taken from the body or a parser's error, which
 * quotes it.
 */
export function invalidBody(message: string): Response {
  const body: ApiError = { error: message, code: "INVALID_BODY" };
  return Response.json(body, { status: 400 });
}

/**
 * Creates an error response from an AppError, including the error code.
 */
export function appError(error: AppError): Response {
  // A 500 is a failure, not an answer: its message is the failure's own text
  // (a query, an upstream response), so it is logged and the body keeps only
  // the code. Every other status carries a message written for the caller.
  if (error.statusCode === 500) {
    responseLogger.error("Internal error response", error, { code: error.code });
    const body: ApiError = { error: INTERNAL_ERROR_BODY, code: error.code };
    return Response.json(body, { status: 500 });
  }
  const body: ApiError = {
    error: error.message,
    code: error.code,
  };
  return Response.json(body, { status: error.statusCode });
}

/**
 * Handles a Result error and returns an appropriate response.
 * Optionally logs the error with the provided logger.
 */
export function handleError(
  error: Error,
  logger?: Logger,
  context?: Record<string, unknown>,
): Response {
  if (logger) {
    logger.error("Request error", error, context);
  }

  if (error instanceof NotFoundError) {
    return appError(error);
  }

  if (error instanceof ValidationError) {
    return appError(error);
  }

  if (error instanceof AuthError) {
    return appError(error);
  }

  if (error instanceof ForbiddenError) {
    return appError(error);
  }

  if (error instanceof AppError) {
    return appError(error);
  }

  return internalErrorFrom(error);
}

function error(message: string, status: number): Response {
  const body: ApiError = { error: message };
  return Response.json(body, { status });
}
