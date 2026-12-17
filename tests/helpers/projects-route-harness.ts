/**
 * Shared set-up for the suites that drive `src/routes/projects.ts` through the
 * whole Worker (SI-309): the people and projects they act on, credentials
 * minted at runtime against real SQLite, and the assertions both files make.
 *
 * Module mocks stay in the test files themselves (`vi.mock` is hoisted per
 * file); this module only builds data and requests.
 */
import { expect } from "vitest";
import { createAgent } from "../../src/storage/agents";
import { createApiToken } from "../../src/storage/api-tokens";
import { createImportJob } from "../../src/storage/imports";
import { addOrgMember, createOrg } from "../../src/storage/orgs";
import { addTeamMember, createTeam } from "../../src/storage/teams";
import type { BoundCredentialBinding, Env, ProjectEntry } from "../../src/types";
import { hashToken } from "../../src/utils/crypto";
import { AppError } from "../../src/utils/errors";
import type { Logger } from "../../src/utils/logger";
import { err } from "../../src/utils/result";
import type { makeFakeKV } from "./fake-kv";

export type TestEnv = Env & { STATE: ReturnType<typeof makeFakeKV> };

/** Who calls: the personal projects' owner, an org writer and reader, a stranger,
 * the owner's token bound to another project, and the owner's agent. */
export interface Tokens {
  owner: string;
  writer: string;
  reader: string;
  outsider: string;
  boundElsewhere: string;
  agent: string;
}
export type Caller = keyof Tokens;

export function project(
  overrides: Partial<ProjectEntry> & { id: string; slug: string },
): ProjectEntry {
  return {
    name: overrides.slug,
    namespace: "@owner",
    ownerId: "usr_owner",
    ownerType: "user",
    remote: `https://acct.artifacts.cloudflare.net/git/x/${overrides.id}.git`,
    sourceUrl: "https://github.com/example/repo",
    sourceDefaultBranch: "main",
    createdAt: "2026-12-01T00:00:00.000Z",
    visibility: "private",
    ...overrides,
  };
}

export const PERSONAL = project({ id: "proj_repo", slug: "repo" });
/** The project `boundElsewhere` is bound to. */
export const OTHER = project({ id: "proj_other", slug: "other" });
export const PUBLIC = project({ id: "proj_public", slug: "open", visibility: "public" });

export function orgProject(orgId: string): ProjectEntry {
  return project({
    id: "proj_acme",
    slug: "app",
    namespace: "@acme",
    ownerId: orgId,
    ownerType: "org",
  });
}

/**
 * Four users; an org `acme` the owner administers, with the writer on a write
 * team and the reader on none; and a token for every caller.
 */
export async function seedPeople(
  env: TestEnv,
  logger: Logger,
): Promise<{ orgId: string; tokens: Tokens }> {
  const db = env.DB;
  for (const [id, username] of [
    ["usr_owner", "owner"],
    ["usr_writer", "writer"],
    ["usr_reader", "reader"],
    ["usr_outsider", "outsider"],
  ]) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }

  const org = await createOrg(db, logger, "usr_owner", "acme", "acme");
  if (!org.success) throw org.error;
  const orgId = org.data.id;
  await addOrgMember(db, logger, orgId, "usr_owner", "admin");
  await addOrgMember(db, logger, orgId, "usr_writer", "member");
  await addOrgMember(db, logger, orgId, "usr_reader", "member");
  const team = await createTeam(db, logger, orgId, "Writers", "writers", "write");
  if (!team.success) throw team.error;
  await addTeamMember(db, logger, team.data.id, "usr_writer");

  const mint = async (userId: string, binding?: BoundCredentialBinding): Promise<string> => {
    const minted = await createApiToken(db, logger, {
      userId,
      name: `t-${crypto.randomUUID()}`,
      scope: "read_write",
      ...(binding !== undefined ? { binding } : {}),
    });
    if (!minted.success) throw minted.error;
    return minted.data.plaintext;
  };
  const agent = await createAgent(db, "usr_owner", "projects-agent", logger);
  if (!agent.success) throw agent.error;

  return {
    orgId,
    tokens: {
      owner: await mint("usr_owner"),
      writer: await mint("usr_writer"),
      reader: await mint("usr_reader"),
      outsider: await mint("usr_outsider"),
      boundElsewhere: await mint("usr_owner", { kind: "project", projectId: OTHER.id }),
      agent: agent.data.plaintext,
    },
  };
}

/** An execution context whose `waitUntil` work a test can wait for. */
export function backgroundContext(): {
  ctx: ExecutionContext;
  settle: () => Promise<void>;
  reset: () => void;
} {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext,
    settle: async () => {
      while (pending.length > 0) await Promise.allSettled(pending.splice(0));
    },
    reset: () => {
      pending.length = 0;
    },
  };
}

export interface BodyOptions {
  rawBody?: string;
  form?: Record<string, string>;
}

/** A same-origin request with a bearer token; JSON unless a form is given. */
export function buildRequest(
  method: string,
  path: string,
  token: string,
  body?: unknown,
  opts: BodyOptions = {},
): Request {
  const headers: Record<string, string> = {
    Origin: "http://localhost",
    Authorization: `Bearer ${token}`,
  };
  let payload: string | undefined;
  if (opts.form !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(opts.form).toString();
  } else if (body !== undefined || opts.rawBody !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = opts.rawBody ?? JSON.stringify(body);
  }
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    redirect: "manual",
    ...(payload !== undefined ? { body: payload } : {}),
  });
}

export const storageError = (message = "D1 is unavailable") =>
  err(new AppError(message, "STORAGE_ERROR", 500));

export async function errorOf(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { error?: string }).error;
}

/** A 500 whose storage detail stays in the log: the caller gets the fixed body. */
export async function expectInternalError(res: Response): Promise<void> {
  expect(res.status).toBe(500);
  expect(await errorOf(res)).toBe("Internal error");
}

/** The 404 a missing project gets, which a refused caller must get too. */
export async function expectProjectNotFound(res: Response): Promise<void> {
  expect(res.status).toBe(404);
  expect(await errorOf(res)).toMatch(/^Project .* not found/);
}

/** An import job row for a project, at the status a test needs. */
export async function seedImport(
  env: TestEnv,
  logger: Logger,
  entry: { id: string; namespace: string; slug: string },
  status: string,
  opts: { updatedAt?: string; depth?: number } = {},
): Promise<string> {
  const id = `imp_${crypto.randomUUID()}`;
  const created = await createImportJob(
    env.DB,
    {
      id,
      projectId: entry.id,
      namespace: entry.namespace,
      slug: entry.slug,
      sourceUrl: "https://github.com/example/repo",
      branch: "main",
      ...(opts.depth !== undefined ? { depth: opts.depth } : {}),
    },
    logger,
  );
  if (!created.success) throw created.error;
  await env.DB.prepare("UPDATE import_jobs SET status = ?, updated_at = ? WHERE id = ?")
    .bind(status, opts.updatedAt ?? new Date().toISOString(), id)
    .run();
  return id;
}

export async function importStatusOf(env: TestEnv, id: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT status FROM import_jobs WHERE id = ?")
    .bind(id)
    .first<{ status: string }>();
  return row?.status;
}
