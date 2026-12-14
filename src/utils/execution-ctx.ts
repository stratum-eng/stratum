import type { Context, ExecutionContext as HonoExecutionContext } from "hono";

/**
 * Hono's `c.executionCtx` getter throws (rather than returning undefined) when
 * no ExecutionContext was supplied to `fetch()` — true for most unit tests and
 * some non-Workers runtimes. Mirrors Hono's own internal pattern for reading it
 * defensively so callers can schedule work with `waitUntil` when available and
 * fall back to awaiting inline otherwise.
 */
export function getWaitUntil(c: Context): ((promise: Promise<unknown>) => void) | undefined {
  try {
    return c.executionCtx?.waitUntil?.bind(c.executionCtx);
  } catch {
    return undefined;
  }
}

/**
 * The ExecutionContext itself, or undefined when there is none.
 *
 * Same defensive read as `getWaitUntil`, for callers that must PASS the context
 * on rather than schedule against it — `dispatchApiRequest` hands it to a
 * sub-request so background writes inside the routers still reach `waitUntil`.
 * Reading `c.executionCtx` directly there would throw in every
 * `app.fetch(request, env)` test.
 *
 * Typed as Hono's own `ExecutionContext`, which is what `c.executionCtx` holds
 * and what `app.fetch` takes. The Workers type has more members since
 * workers-types 5 (`tracing`, `abort`, ...) that Hono's does not promise.
 */
export function getExecutionCtx(c: Context): HonoExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}
