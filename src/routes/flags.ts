/**
 * Runtime feature flags for the instance administrator (SI-264).
 *
 *   GET /api/admin/flags          every flag: effective value, source, env var, overrides
 *   GET /api/admin/flags/:name    one flag
 *   PUT /api/admin/flags/:name    { value, org?, project?, confirm? }  (value null unsets)
 *
 * The `/admin/flags` page (src/routes/admin-flags.tsx) shows and changes the
 * same things through {@link describeFlags} and {@link applyFlagWrite}.
 *
 * Only the `ADMIN_EMAIL` account, signed in with a browser session, as for
 * `/admin/invites`: agent credentials, API tokens and the admin API key are
 * refused, so a flip is always a person at a browser. Writes from a session
 * pass the app-wide same-origin check (csrfMiddleware).
 *
 * Where a write goes: under the KV provider, to KV. Under Flagship with a
 * `FLAGSHIP_API_TOKEN`, to Flagship through its REST API, then mirrored to KV
 * so switching back to KV keeps the value. Under Flagship without the token
 * the flags are read-only here and change in Flagship's dashboard, as do
 * per-org and per-project overrides under Flagship. Every flip is audited as
 * `flag.changed`.
 *
 * Two flips at the same moment (SI-267): in KV each scope is its own key, so a
 * flip writes only its own scope and never undoes another's. Under Flagship a
 * flip reads the flag back after writing it and warns the administrator when
 * its rules or default changed underneath (`src/flag-providers/flagship-api.ts`).
 */
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  type FlagshipWriteResult,
  type FlagshipWriteWarning,
  setFlagshipFlagValue,
} from "../flag-providers/flagship-api";
import { flagshipConfigUsable } from "../flag-providers/flagship-api";
import {
  FLAG_NAMES,
  type FlagName,
  type FlagProviderKind,
  type FlagScope,
  type FlagSource,
  type FlagValue,
  evaluateFlag,
  flagDefinition,
  flagProviderKind,
  isFlagName,
  normalizeOrg,
  normalizeProject,
  varValue,
} from "../flags";
import { recordAudit } from "../storage/audit";
import {
  type StoredFlagValue,
  listFlagOverrides,
  readFlagDocument,
  writeFlagScope,
} from "../storage/flag-store";
import { getUser } from "../storage/users";
import type { Env } from "../types";
import { resolveAdminAuth } from "../utils/admin";
import { type Logger, createLogger } from "../utils/logger";
import { badRequest, forbidden, internalError, notFound, ok } from "../utils/response";

type AppContext = Context<{ Bindings: Env }>;

export interface FlagAdminUser {
  id: string;
  email: string;
  username: string;
  displayName?: string | undefined;
}

/**
 * The instance administrator signed in with a browser session, or null for
 * anyone else: another account, an agent, an API token or OAuth grant, or the
 * admin API key.
 */
export async function flagAdminSession(
  c: AppContext,
  logger: Logger,
): Promise<FlagAdminUser | null> {
  const userId = c.get("userId");
  if (userId === undefined || c.get("authVia") !== "session") return null;
  if (c.get("agentId") !== undefined || c.get("oauthGrantId") !== undefined) return null;
  const auth = await resolveAdminAuth(c.env, { userId }, logger);
  if (!auth.authorized || auth.via !== "user") return null;
  const user = await getUser(c.env.DB, userId, logger);
  if (!user.success) return null;
  return {
    id: user.data.id,
    email: user.data.email,
    username: user.data.username,
    ...(user.data.displayName ? { displayName: user.data.displayName } : {}),
  };
}

/** How this instance takes a flip. */
export type FlagWriteMode =
  | { kind: "kv" }
  | { kind: "flagship-api" }
  | { kind: "read-only"; reason: "no-token" | "no-ids" };

export function flagWriteMode(env: Env): FlagWriteMode {
  if (flagProviderKind(env) === "kv") return { kind: "kv" };
  if (!env.FLAGSHIP_API_TOKEN) return { kind: "read-only", reason: "no-token" };
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
  const appId = env.FLAGSHIP_APP_ID?.trim() ?? "";
  if (!flagshipConfigUsable(accountId, appId)) return { kind: "read-only", reason: "no-ids" };
  return { kind: "flagship-api" };
}

export interface FlagOverride {
  scope: "org" | "project";
  target: string;
  value: FlagValue;
}

export interface FlagRow {
  name: FlagName;
  type: "boolean" | "string";
  description: string;
  envVar: string;
  guarded: boolean;
  values?: readonly string[];
  /** The value everyone gets with no org or project in context. */
  value: FlagValue;
  source: FlagSource;
  /** What the env var alone would give. */
  varValue: FlagValue;
  /** The instance-wide value stored in KV, if any. */
  kvValue?: FlagValue;
  overrides: FlagOverride[];
  /** KV could not be read for this flag; the overrides list may be incomplete. */
  kvUnreadable?: boolean;
}

function overridesOf(
  orgs: Record<string, StoredFlagValue>,
  projects: Record<string, StoredFlagValue>,
): FlagOverride[] {
  return [
    ...Object.entries(orgs).map(([target, value]) => ({
      scope: "org" as const,
      target,
      value,
    })),
    ...Object.entries(projects).map(([target, value]) => ({
      scope: "project" as const,
      target,
      value,
    })),
  ].sort((a, b) => a.target.localeCompare(b.target));
}

export async function describeFlag(env: Env, name: FlagName): Promise<FlagRow> {
  const def = flagDefinition(name);
  const effective = await evaluateFlag(env, name);
  const read = env.STATE
    ? await readFlagDocument(env.STATE, name)
    : { ok: true as const, doc: null };
  const doc = read.ok ? read.doc : null;
  const listed =
    env.STATE && read.ok
      ? await listFlagOverrides(env.STATE, name, doc)
      : read.ok
        ? { ok: true as const, orgs: {}, projects: {} }
        : { ok: false as const };
  return {
    name,
    type: def.type,
    description: def.description,
    envVar: def.envVar,
    guarded: def.guarded,
    ...(def.type === "string" && def.values !== undefined ? { values: def.values } : {}),
    value: effective.value,
    source: effective.source,
    varValue: varValue(env, name),
    ...(doc?.value !== undefined ? { kvValue: doc.value } : {}),
    overrides: listed.ok ? overridesOf(listed.orgs, listed.projects) : [],
    ...(read.ok && listed.ok ? {} : { kvUnreadable: true }),
  };
}

export async function describeFlags(env: Env): Promise<FlagRow[]> {
  return Promise.all(FLAG_NAMES.map((name) => describeFlag(env, name)));
}

/** A checked flip: a known flag, a value of its type, and a valid scope. */
export interface FlagWrite {
  name: FlagName;
  /** null unsets: the scope falls back to the next source. */
  value: FlagValue | null;
  scope: { kind: "default" } | { kind: "org"; org: string } | { kind: "project"; project: string };
}

export type FlagWriteInput = {
  value?: unknown;
  org?: unknown;
  project?: unknown;
  confirm?: unknown;
};

export type FlagWriteRefusal = { status: 400 | 409 | 502; message: string };

/** Validates a flip. Only registry flags, values of the flag's type, and slug-shaped scopes. */
export function parseFlagWrite(
  name: FlagName,
  input: FlagWriteInput,
): { ok: true; write: FlagWrite } | { ok: false; refusal: FlagWriteRefusal } {
  const def = flagDefinition(name);
  const refuse = (message: string) => ({
    ok: false as const,
    refusal: { status: 400 as const, message },
  });

  if (def.guarded && input.confirm !== name) {
    return refuse(`Type the flag's name, ${name}, to confirm this change.`);
  }

  let value: FlagValue | null;
  if (input.value === null) {
    value = null;
  } else if (def.type === "boolean") {
    if (typeof input.value !== "boolean") return refuse(`${name} takes true or false.`);
    value = input.value;
  } else {
    if (typeof input.value !== "string") return refuse(`${name} takes a string.`);
    const text = def.values !== undefined ? input.value.trim() : input.value;
    if (!def.accepts(text)) {
      return refuse(
        def.values !== undefined
          ? `${name} is one of ${def.values.join(", ")}.`
          : `${name} is a list of project ids or <namespace>/<slug> names, separated by commas or spaces.`,
      );
    }
    value = text;
  }

  for (const field of ["org", "project"] as const) {
    const given = input[field];
    if (given !== undefined && given !== null && typeof given !== "string") {
      return refuse(`${field} is a string.`);
    }
    // An empty scope must never quietly widen into "everyone".
    if (typeof given === "string" && given.trim() === "") return refuse(`${field} is empty.`);
  }
  const org = typeof input.org === "string" ? input.org : undefined;
  const project = typeof input.project === "string" ? input.project : undefined;
  if (org !== undefined && project !== undefined) {
    return refuse("Give an org or a project, not both.");
  }
  if (org !== undefined) {
    const normalized = normalizeOrg(org);
    if (normalized === null) return refuse("That is not an org name.");
    return { ok: true, write: { name, value, scope: { kind: "org", org: normalized } } };
  }
  if (project !== undefined) {
    const normalized = normalizeProject(project);
    if (normalized === null) return refuse("A project is <namespace>/<slug>.");
    return { ok: true, write: { name, value, scope: { kind: "project", project: normalized } } };
  }
  return { ok: true, write: { name, value, scope: { kind: "default" } } };
}

export interface FlagWriteDeps {
  /** The Flagship API seam, replaced in tests. */
  setFlagshipValue?: typeof setFlagshipFlagValue;
}

function scopeOf(write: FlagWrite): FlagScope {
  return write.scope.kind === "org"
    ? { org: write.scope.org }
    : write.scope.kind === "project"
      ? { org: write.scope.project.split("/")[0], project: write.scope.project }
      : {};
}

async function writeKv(env: Env, write: FlagWrite): Promise<void> {
  // Only this flip's own scope key is written (an instance-wide flip carries
  // any legacy overrides in `flag:<name>` along unchanged), so a flip of
  // another scope of the same flag at the same moment survives.
  await writeFlagScope(env.STATE, write.name, write.scope, write.value);
}

/**
 * Applies a checked flip where this instance takes it, and audits it. The
 * caller has already established that `actor` is the instance administrator.
 */
export async function applyFlagWrite(
  env: Env,
  write: FlagWrite,
  actor: { id: string; via: "api" | "page" },
  logger: Logger,
  deps: FlagWriteDeps = {},
): Promise<
  | { ok: true; provider: FlagProviderKind; warning?: string }
  | { ok: false; refusal: FlagWriteRefusal }
> {
  const mode = flagWriteMode(env);
  if (mode.kind === "read-only") {
    return {
      ok: false,
      refusal: {
        status: 409,
        message:
          mode.reason === "no-token"
            ? "Flags on this instance are read from Flagship and change in the Flagship dashboard."
            : "Flagship writes need CLOUDFLARE_ACCOUNT_ID and FLAGSHIP_APP_ID set; until then flags change in the Flagship dashboard.",
      },
    };
  }
  if (mode.kind === "flagship-api" && write.scope.kind !== "default") {
    return {
      ok: false,
      refusal: {
        status: 409,
        message:
          "Under Flagship, per-org and per-project overrides are edited in the Flagship dashboard.",
      },
    };
  }
  if (mode.kind === "flagship-api" && write.value === null) {
    return {
      ok: false,
      refusal: {
        status: 400,
        message: "Under Flagship, set a value; it cannot be unset from here.",
      },
    };
  }
  // The merge fast path throws at merge time without its bucket (ADR 004),
  // so this switch is never turned on where it would break merges.
  if (write.name === "repo-do-enabled" && write.value === true && !env.REPO_OBJECTS) {
    return {
      ok: false,
      refusal: {
        status: 409,
        message: "repo-do-enabled needs the REPO_OBJECTS bucket bound on this instance.",
      },
    };
  }

  const before = await evaluateFlag(env, write.name, scopeOf(write));

  let flagshipWarning: FlagshipWriteWarning | undefined;
  if (mode.kind === "flagship-api" && write.value !== null) {
    const setValue = deps.setFlagshipValue ?? setFlagshipFlagValue;
    let result: FlagshipWriteResult;
    try {
      result = await setValue(
        {
          accountId: env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "",
          appId: env.FLAGSHIP_APP_ID?.trim() ?? "",
          token: env.FLAGSHIP_API_TOKEN ?? "",
        },
        write.name,
        write.value,
      );
    } catch {
      result = { ok: false, message: "Flagship could not be reached." };
    }
    if (!result.ok) {
      logger.warn("Flagship refused a flag change", { flag: write.name, reason: result.message });
      return { ok: false, refusal: { status: 502, message: result.message } };
    }
    flagshipWarning = result.warning;
    if (flagshipWarning !== undefined) {
      logger.warn("Flagship flag changed while a flip was saved", {
        flag: write.name,
        check: flagshipWarning.kind,
      });
    }
  }
  const check: Record<string, string> =
    flagshipWarning !== undefined ? { flagshipCheck: flagshipWarning.kind } : {};

  try {
    await writeKv(env, write);
  } catch (error) {
    logger.error(
      mode.kind === "flagship-api"
        ? "Flag set in Flagship but could not be mirrored to KV"
        : "Could not write a flag to KV",
      error instanceof Error ? error : undefined,
      { flag: write.name },
    );
    if (mode.kind === "kv") {
      return {
        ok: false,
        refusal: { status: 502, message: "The flag could not be saved. Try again." },
      };
    }
    // Flagship took the value, so it is live; only the KV copy is missing.
    // Record the flip (it happened) and tell the admin to save it again, so a
    // later switch back to KV doesn't silently lose it.
    await auditFlip(env, write, actor, before, "flagship", logger, {
      ...check,
      kvMirror: "failed",
    });
    return {
      ok: false,
      refusal: {
        status: 502,
        message:
          "Saved in Flagship, but the copy kept for switching back to KV could not be written. Save the same value again.",
      },
    };
  }

  const provider: FlagProviderKind = mode.kind === "flagship-api" ? "flagship" : "kv";
  await auditFlip(env, write, actor, before, provider, logger, check);
  return flagshipWarning !== undefined
    ? { ok: true, provider, warning: flagshipWarning.message }
    : { ok: true, provider };
}

async function auditFlip(
  env: Env,
  write: FlagWrite,
  actor: { id: string; via: "api" | "page" },
  before: { value: FlagValue; source: FlagSource },
  provider: FlagProviderKind,
  logger: Logger,
  extra: Record<string, string> = {},
): Promise<void> {
  await recordAudit(env.DB, logger, {
    action: "flag.changed",
    actorType: "user",
    actorId: actor.id,
    subject: write.name,
    detail: {
      flag: write.name,
      old: before.value,
      oldSource: before.source,
      new: write.value,
      scope:
        write.scope.kind === "default"
          ? "default"
          : write.scope.kind === "org"
            ? `org:${write.scope.org}`
            : `project:${write.scope.project}`,
      provider,
      via: actor.via,
      ...extra,
    },
  });
}

function loggerFor(c: AppContext): Logger {
  return createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });
}

const app = new Hono<{ Bindings: Env }>();

function serialize(row: FlagRow, mode: FlagWriteMode) {
  return {
    ...row,
    writable: mode.kind !== "read-only",
    overridesEditable: mode.kind === "kv",
  };
}

app.get("/", async (c) => {
  const logger = loggerFor(c);
  if ((await flagAdminSession(c, logger)) === null) {
    return forbidden("Instance administrator access required");
  }
  const mode = flagWriteMode(c.env);
  try {
    const rows = await describeFlags(c.env);
    return ok({
      provider: flagProviderKind(c.env),
      writeMode: mode.kind,
      flags: rows.map((row) => serialize(row, mode)),
    });
  } catch (error) {
    logger.error("Could not describe flags", error instanceof Error ? error : undefined);
    return internalError("Could not read flags");
  }
});

app.get("/:name", async (c) => {
  const logger = loggerFor(c);
  if ((await flagAdminSession(c, logger)) === null) {
    return forbidden("Instance administrator access required");
  }
  const name = c.req.param("name");
  if (!isFlagName(name)) return notFound("Flag", name.slice(0, 64));
  const mode = flagWriteMode(c.env);
  return ok({
    provider: flagProviderKind(c.env),
    flag: serialize(await describeFlag(c.env, name), mode),
  });
});

app.put("/:name", bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
  const logger = loggerFor(c);
  const admin = await flagAdminSession(c, logger);
  if (admin === null) return forbidden("Instance administrator access required");
  const name = c.req.param("name");
  if (!isFlagName(name)) return notFound("Flag", name.slice(0, 64));
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return badRequest("Send a JSON body with value");
  }
  if (typeof body !== "object" || body === null || !("value" in body)) {
    return badRequest("Send a JSON body with value (null to unset)");
  }
  const parsed = parseFlagWrite(name, body as FlagWriteInput);
  if (!parsed.ok)
    return Response.json({ error: parsed.refusal.message }, { status: parsed.refusal.status });
  const applied = await applyFlagWrite(c.env, parsed.write, { id: admin.id, via: "api" }, logger);
  if (!applied.ok) {
    return Response.json({ error: applied.refusal.message }, { status: applied.refusal.status });
  }
  const mode = flagWriteMode(c.env);
  return ok({
    provider: applied.provider,
    ...(applied.warning !== undefined ? { warning: applied.warning } : {}),
    flag: serialize(await describeFlag(c.env, name), mode),
  });
});

export { app as flagsRouter };
