/**
 * The feature flags page for the instance administrator (SI-264).
 *
 *   GET  /admin/flags          every flag's value, source and overrides, and a form per flag
 *   POST /admin/flags/:name    change one flag (value, scope, and the typed name for guarded flags)
 *
 * Shown only to the `ADMIN_EMAIL` account signed in with a browser session:
 * everyone else, signed in or not, an agent or a token, gets the ordinary
 * 404, as on `/admin/invites`. Forms are guarded by the app-wide same-origin
 * check (csrfMiddleware). The reads and writes are the API's
 * (`src/routes/flags.ts`), so the two never disagree about a flag.
 */
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { flagDefinition, flagProviderKind, isFlagName } from "../flags";
import type { Env } from "../types";
import { type AdminFlagsNotice, AdminFlagsPage } from "../ui/pages/admin-flags";
import { notFoundResponse, serverErrorResponse } from "../ui/pages/error";
import { type Logger, createLogger } from "../utils/logger";
import {
  type FlagAdminUser,
  type FlagWriteInput,
  applyFlagWrite,
  describeFlags,
  flagAdminSession,
  flagWriteMode,
  parseFlagWrite,
} from "./flags";

type AppContext = Context<{ Bindings: Env }>;

const app = new Hono<{ Bindings: Env }>();

function loggerFor(c: AppContext): Logger {
  return createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });
}

async function renderPage(
  c: AppContext,
  logger: Logger,
  user: FlagAdminUser,
  notice?: AdminFlagsNotice,
  status: 200 | 400 | 409 | 502 = 200,
): Promise<Response> {
  try {
    const flags = await describeFlags(c.env);
    return c.html(
      <AdminFlagsPage
        user={user}
        provider={flagProviderKind(c.env)}
        mode={flagWriteMode(c.env)}
        flags={flags}
        {...(notice !== undefined ? { notice } : {})}
      />,
      status,
    );
  } catch (error) {
    logger.error("Could not describe flags", error instanceof Error ? error : undefined);
    return serverErrorResponse(c);
  }
}

app.get("/", async (c) => {
  const logger = loggerFor(c);
  const user = await flagAdminSession(c, logger);
  if (user === null) return notFoundResponse(c);
  const changed = c.req.query("changed");
  const scope = c.req.query("scope");
  // Echo only a registry name and a scope label rebuilt from it, never free text.
  const notice: AdminFlagsNotice | undefined =
    changed !== undefined && isFlagName(changed)
      ? { kind: "changed", flag: changed, scope: scopeFromQuery(scope) }
      : undefined;
  return renderPage(c, logger, user, notice);
});

function scopeFromQuery(scope: string | undefined): string {
  if (scope === undefined || scope === "everyone") return "everyone";
  const [kind, target] = scope.split(":", 2);
  if (
    (kind === "org" || kind === "project") &&
    target !== undefined &&
    /^[a-z0-9/_-]{1,130}$/.test(target)
  ) {
    return `${kind} ${target}`;
  }
  return "everyone";
}

/** The form as the API's input: typed value, one scope, the confirmation. */
function formInput(name: string, body: Record<string, unknown>): FlagWriteInput {
  const raw = typeof body.value === "string" ? body.value : "";
  const def = isFlagName(name) ? flagDefinition(name) : undefined;
  let value: unknown;
  if (
    body.unset === "on" ||
    (raw === "" && def !== undefined && (def.type === "boolean" || def.values !== undefined))
  ) {
    value = null;
  } else if (def?.type === "boolean") {
    value = raw === "on" ? true : raw === "off" ? false : raw;
  } else {
    value = raw;
  }
  const target = typeof body.target === "string" ? body.target : "";
  return {
    value,
    ...(body.scope === "org" ? { org: target } : {}),
    ...(body.scope === "project" ? { project: target } : {}),
    ...(typeof body.confirm === "string" ? { confirm: body.confirm.trim() } : {}),
  };
}

app.post("/:name", bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
  const logger = loggerFor(c);
  const user = await flagAdminSession(c, logger);
  if (user === null) return notFoundResponse(c);
  const name = c.req.param("name");
  if (!isFlagName(name)) return notFoundResponse(c);

  const body = await c.req.parseBody();
  // Only the scopes the form offers; anything else must not quietly become
  // "everyone". (No scope at all is the form without the scope picker.)
  if (
    body.scope !== undefined &&
    body.scope !== "default" &&
    body.scope !== "org" &&
    body.scope !== "project"
  ) {
    return renderPage(
      c,
      logger,
      user,
      { kind: "error", message: "Choose who this applies to." },
      400,
    );
  }
  // An org or project scope with no name must not quietly become "everyone".
  if (
    (body.scope === "org" || body.scope === "project") &&
    String(body.target ?? "").trim() === ""
  ) {
    return renderPage(
      c,
      logger,
      user,
      {
        kind: "error",
        message: `Enter the ${body.scope === "org" ? "org's name" : "project as namespace/slug"}.`,
      },
      400,
    );
  }
  const parsed = parseFlagWrite(name, formInput(name, body));
  if (!parsed.ok) {
    return renderPage(c, logger, user, { kind: "error", message: parsed.refusal.message }, 400);
  }
  const applied = await applyFlagWrite(c.env, parsed.write, { id: user.id, via: "page" }, logger);
  if (!applied.ok) {
    return renderPage(
      c,
      logger,
      user,
      { kind: "error", message: applied.refusal.message },
      applied.refusal.status,
    );
  }
  const scope = parsed.write.scope;
  if (applied.warning !== undefined) {
    // Saved, but Flagship changed underneath: show the page with the warning
    // rather than redirect, so the server's own message reaches the admin.
    return renderPage(c, logger, user, {
      kind: "warning",
      flag: name,
      scope:
        scope.kind === "default"
          ? "everyone"
          : scope.kind === "org"
            ? `org ${scope.org}`
            : `project ${scope.project}`,
      message: applied.warning,
    });
  }
  const query = new URLSearchParams({
    changed: name,
    scope:
      scope.kind === "default"
        ? "everyone"
        : scope.kind === "org"
          ? `org:${scope.org}`
          : `project:${scope.project}`,
  });
  return c.redirect(`/admin/flags?${query.toString()}#flags`, 303);
});

export { app as adminFlagsRouter };
