import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../types";

declare module "hono" {
  interface ContextVariableMap {
    /**
     * This request's id on the workspace routes (SI-372): on every log line,
     * in the `X-Request-Id` header of every answer, and in the body of a 5xx,
     * so a caller can quote it and an operator can find the failure's log.
     */
    requestId?: string;
  }
}

/** The request's id, minted by {@link requestIdMiddleware} (or here, if it has not run). */
export function requestIdOf(c: Context<{ Bindings: Env }>): string {
  const existing = c.get("requestId");
  if (existing) return existing;
  const minted = crypto.randomUUID();
  c.set("requestId", minted);
  return minted;
}

/**
 * The body of a 5xx answer carrying this request's id, or null to leave it as
 * it is: only a JSON object is changed. A body that already names another id
 * has it replaced, so the body and the `X-Request-Id` header always match and
 * both name the id the routes logged with. The message itself is never
 * touched.
 */
async function bodyWithRequestId(res: Response, requestId: string): Promise<string | null> {
  if (res.status < 500 || res.body === null) return null;
  if (!(res.headers.get("Content-Type") ?? "").includes("application/json")) return null;
  const text = await res.clone().text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if ((parsed as { requestId?: unknown }).requestId === requestId) return null;
  return JSON.stringify({ ...parsed, requestId });
}

/**
 * Every answer carries the request id the routes logged with, and a 5xx
 * carries it in its body too (SI-372). A 500's message stays the fixed
 * "Internal error"; the id is the only thing a caller can give an operator to
 * find what went wrong, and it says nothing about the failure.
 *
 * Mounted for `/api/workspaces/*` ahead of the auth chain (src/index.ts,
 * src/mcp/dispatch.ts), so a refusal from auth, rate limiting or the
 * moved-project check carries the id too, and `authMiddleware` logs under the
 * same id. The workspace router mounts it as well, for apps that mount the
 * router alone; a second run keeps the id the first one set.
 */
export const requestIdMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const requestId = requestIdOf(c);
  await next();
  const res = c.res;
  const body = await bodyWithRequestId(res, requestId);
  if (body !== null) {
    const headers = new Headers(res.headers);
    headers.delete("Content-Length");
    // Cleared first so Hono does not copy the old answer's headers back over
    // the new one's.
    c.res = undefined;
    c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
  }
  c.header("X-Request-Id", requestId);
};
