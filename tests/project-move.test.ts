import { describe, expect, it, vi } from "vitest";
import { moveProjectToOrg } from "../src/services/project-move";
import { getProjectAlias } from "../src/storage/project-alias";
import { projectForChange } from "../src/storage/project-for-change";
import { artifactsRepoOwner, repoNameForNewProject } from "../src/storage/project-repo";
import {
  getProjectById,
  getProjectByPath,
  projectIdIndexKey,
  setProject,
} from "../src/storage/state";
import type { CredentialBinding, Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

const UNBOUND: CredentialBinding = { kind: "unbound" };
const remoteFor = (repo: string) =>
  `https://acct.artifacts.cloudflare.net/git/stratum-prod/${repo}.git`;

const ada = { userId: "usr_ada", username: "ada" };

function personalProject(overrides: Partial<ProjectEntry> = {}): ProjectEntry {
  return {
    id: "p-api",
    name: "api",
    slug: "api",
    namespace: "@ada",
    ownerId: "usr_ada",
    ownerType: "user",
    remote: remoteFor("ada__api"),
    createdAt: "2026-12-16T00:00:00.000Z",
    visibility: "public",
    ...overrides,
  };
}

/** A Stratum with Ada (admin of acme), Bo (member of acme) and Ada's project @ada/api. */
async function world(project = personalProject()) {
  const kv = makeFakeKV();
  const { db, raw } = makeSqliteD1();
  const user = raw.prepare(
    "INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)",
  );
  user.run("usr_ada", "ada@example.com", "ada", "h1");
  user.run("usr_bo", "bo@example.com", "bo", "h2");
  raw
    .prepare("INSERT INTO orgs (id, name, slug, owner_id) VALUES (?, ?, ?, ?)")
    .run("org_acme", "Acme", "acme", "usr_ada");
  const member = raw.prepare("INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)");
  member.run("org_acme", "usr_ada", "admin");
  member.run("org_acme", "usr_bo", "member");
  raw
    .prepare(
      "INSERT INTO namespace_claims (namespace, slug, owner_id, created_at) VALUES (?, ?, ?, ?)",
    )
    .run("@ada", "api", "usr_ada", "2026-12-16T00:00:00Z");
  raw
    .prepare(
      "INSERT INTO changes (id, project, project_id, workspace, status) VALUES (?, ?, ?, ?, ?)",
    )
    .run("chg_1", "@ada/api", project.id, "fix-login", "accepted");
  raw
    .prepare(
      "INSERT INTO issues (id, project, project_id, number, title, author_type, author_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run("iss_1", "@ada/api", project.id, 1, "Login is slow", "user", "usr_ada", "t", "t");
  await setProject(kv, project, logger);
  const env = { STATE: kv, DB: db } as unknown as Env;
  return { env, kv, raw };
}

const move = (env: Env, overrides: Partial<Parameters<typeof moveProjectToOrg>[2]> = {}) =>
  moveProjectToOrg(env, logger, {
    project: personalProject(),
    orgSlug: "acme",
    actor: ada,
    binding: UNBOUND,
    ...overrides,
  });

describe("moving a personal project into an organization (SI-254)", () => {
  it("moves the project to the org's path, keeping its id, repo, changes and issues", async () => {
    const { env, kv, raw } = await world();
    const result = await move(env);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.project).toMatchObject({
      id: "p-api",
      namespace: "@acme",
      slug: "api",
      ownerType: "org",
      ownerId: "org_acme",
      remote: remoteFor("ada__api"),
    });

    const atNew = await getProjectByPath(kv, "@acme", "api", logger);
    expect(atNew.success && atNew.data.id).toBe("p-api");
    expect((await getProjectByPath(kv, "@ada", "api", logger)).success).toBe(false);
    const byId = await getProjectById(kv, "p-api", logger);
    expect(byId.success && byId.data.namespace).toBe("@acme");

    expect(await getProjectAlias(kv, "@ada", "api", logger)).toMatchObject({ projectId: "p-api" });
    expect(await artifactsRepoOwner(kv, "ada__api")).toBe("p-api");

    // A change opened before the move still finds its project, by id.
    const owner = await projectForChange(kv, { project: "@ada/api", projectId: "p-api" }, logger);
    expect(owner.success && owner.data.namespace).toBe("@acme");
    expect(raw.prepare("SELECT project FROM changes WHERE id = 'chg_1'").get()).toEqual({
      project: "@acme/api",
    });
    expect(raw.prepare("SELECT project FROM issues WHERE id = 'iss_1'").get()).toEqual({
      project: "@acme/api",
    });
    expect(raw.prepare("SELECT COUNT(*) AS n FROM namespace_claims").get()).toEqual({ n: 0 });
    const audit = raw
      .prepare("SELECT action, actor_id, org_id, project_id, detail FROM audit_log")
      .get() as Record<string, string>;
    expect(audit).toMatchObject({
      action: "project.moved",
      actor_id: "usr_ada",
      org_id: "org_acme",
      project_id: "p-api",
    });
    expect(JSON.parse(audit.detail ?? "{}")).toEqual({
      from: "@ada/api",
      to: "@acme/api",
      orgId: "org_acme",
    });
  });

  it("updates a linked GitHub repository's path once the org has the App installation", async () => {
    const { env, raw } = await world();
    raw
      .prepare(
        "INSERT INTO github_repo_links (owner, repo, project_id, namespace, slug) VALUES (?, ?, ?, ?, ?)",
      )
      .run("ada-gh", "api", "p-api", "@ada", "api");
    raw
      .prepare(
        "INSERT INTO github_app_installations (installation_id, account_login, account_id, account_type, stratum_owner_type, stratum_owner_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(7, "ada-gh", "1", "User", "org", "org_acme");
    const result = await move(env);
    expect(result.success).toBe(true);
    expect(raw.prepare("SELECT namespace, slug FROM github_repo_links").get()).toEqual({
      namespace: "@acme",
      slug: "api",
    });
  });
});

describe("a move that fails partway (SI-254)", () => {
  it("keeps the id index pointing at the moved project", async () => {
    const { env, kv } = await world();
    expect((await move(env)).success).toBe(true);
    const indexed = kv.store.get(projectIdIndexKey("p-api"));
    expect(indexed).toBeDefined();
    expect(String(indexed)).toContain("@acme");
  });

  it("is rolled back when the database update fails, so the old owner keeps only the old path", async () => {
    const { env, kv } = await world();
    const failing = {
      ...env,
      DB: new Proxy(env.DB, {
        get(target, prop, receiver) {
          if (prop === "batch") return () => Promise.reject(new Error("d1 down"));
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    } as Env;
    const run = await move(failing);
    expect(run.success).toBe(false);
    expect((await getProjectByPath(kv, "@acme", "api", logger)).success).toBe(false);
    const still = await getProjectByPath(kv, "@ada", "api", logger);
    expect(still.success && still.data.ownerType).toBe("user");
    const byId = await getProjectById(kv, "p-api", logger);
    expect(byId.success && byId.data.namespace).toBe("@ada");
    expect(await getProjectAlias(kv, "@ada", "api", logger)).toBeNull();
    // And the move can simply be tried again.
    expect((await move(env)).success).toBe(true);
  });

  it("is finished by trying again when the old record outlived it", async () => {
    const { env, kv } = await world();
    // A move that wrote the new record and stopped before deleting the old one.
    await setProject(
      kv,
      personalProject({ namespace: "@acme", ownerType: "org", ownerId: "org_acme" }),
      logger,
    );
    await setProject(kv, personalProject(), logger);
    const run = await move(env);
    expect(run.success).toBe(true);
    expect((await getProjectByPath(kv, "@ada", "api", logger)).success).toBe(false);
    const atNew = await getProjectByPath(kv, "@acme", "api", logger);
    expect(atNew.success && atNew.data.ownerType).toBe("org");
  });
});

describe("a move is refused (SI-254)", () => {
  async function refusedWith(code: string, run: Awaited<ReturnType<typeof move>>, kv: KVNamespace) {
    expect(run.success).toBe(false);
    if (!run.success) expect(run.error.code).toBe(code);
    // Nothing moved.
    const still = await getProjectByPath(kv, "@ada", "api", logger);
    expect(still.success && still.data.ownerType).toBe("user");
    expect((await getProjectByPath(kv, "@acme", "api", logger)).success).toBe(false);
  }

  it("for someone who doesn't own the project, as if it weren't there", async () => {
    const { env, kv } = await world();
    await refusedWith(
      "NOT_FOUND",
      await move(env, { actor: { userId: "usr_bo", username: "bo" } }),
      kv,
    );
  });

  it("for a project that already belongs to an organization", async () => {
    const { env } = await world();
    const run = await move(env, {
      project: personalProject({ ownerType: "org", ownerId: "usr_ada" }),
    });
    expect(run.success).toBe(false);
    if (!run.success) expect(run.error.code).toBe("ALREADY_IN_ORG");
  });

  it("into an organization that doesn't exist", async () => {
    const { env, kv } = await world();
    await refusedWith("ORG_NOT_FOUND", await move(env, { orgSlug: "nope" }), kv);
  });

  it("for an org member who isn't an admin", async () => {
    const { env, kv, raw } = await world(personalProject({ ownerId: "usr_bo", namespace: "@bo" }));
    raw.prepare("DELETE FROM changes").run();
    const run = await moveProjectToOrg(env, logger, {
      project: personalProject({ ownerId: "usr_bo", namespace: "@bo" }),
      orgSlug: "acme",
      actor: { userId: "usr_bo", username: "bo" },
      binding: UNBOUND,
    });
    expect(run.success).toBe(false);
    if (!run.success) expect(run.error.code).toBe("NOT_ORG_ADMIN");
    expect((await getProjectByPath(kv, "@bo", "api", logger)).success).toBe(true);
  });

  it("for a token limited to one project", async () => {
    const { env, kv } = await world();
    await refusedWith(
      "TOKEN_CANNOT_MOVE",
      await move(env, { binding: { kind: "project", projectId: "p-api" } }),
      kv,
    );
  });

  it("when the org already has a project at that name", async () => {
    const { env, kv } = await world();
    await setProject(
      kv,
      personalProject({ id: "p-other", namespace: "@acme", ownerType: "org", ownerId: "org_acme" }),
      logger,
    );
    const run = await move(env);
    expect(run.success).toBe(false);
    if (!run.success) expect(run.error.code).toBe("TARGET_TAKEN");
  });

  it("when a project that moved away still forwards from that name", async () => {
    const { env, kv } = await world();
    await kv.put(
      "project-alias:@acme:api",
      JSON.stringify({ projectId: "p-gone", movedAt: "2026-12-01T00:00:00Z" }),
    );
    await refusedWith("TARGET_TAKEN", await move(env), kv);
  });

  it("while a change is being evaluated", async () => {
    const { env, kv, raw } = await world();
    raw.prepare("UPDATE changes SET status = 'evaluating'").run();
    await refusedWith("CHANGE_EVALUATING", await move(env), kv);
  });

  it("while an import or sync is running", async () => {
    const { env, kv, raw } = await world();
    raw
      .prepare(
        "INSERT INTO import_jobs (id, project_id, namespace, slug, status, source_url, branch) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("imp_1", "p-api", "@ada", "api", "cloning", "https://github.com/ada/api", "main");
    await refusedWith("IMPORT_RUNNING", await move(env), kv);
  });

  it("when the linked GitHub account's App installation isn't linked to the org", async () => {
    const { env, kv, raw } = await world();
    raw
      .prepare(
        "INSERT INTO github_repo_links (owner, repo, project_id, namespace, slug) VALUES (?, ?, ?, ?, ?)",
      )
      .run("ada-gh", "api", "p-api", "@ada", "api");
    // Linked to Ada personally, not to the org.
    raw
      .prepare(
        "INSERT INTO github_app_installations (installation_id, account_login, account_id, account_type, stratum_owner_type, stratum_owner_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(7, "ada-gh", "1", "User", "user", "usr_ada");
    const run = await move(env);
    await refusedWith("GITHUB_NOT_LINKED", run, kv);
    if (!run.success) expect(run.error.message).toContain("ada-gh");
  });
});

describe("a new project at a path a project moved away from (SI-254)", () => {
  it("gets its own repo name instead of the one the moved project still uses", async () => {
    const { env, kv } = await world();
    expect(await repoNameForNewProject(kv, "@ada", "api", logger)).toBe("ada__api");
    expect((await move(env)).success).toBe(true);
    const name = await repoNameForNewProject(kv, "@ada", "api", logger);
    expect(name).toMatch(/^ada__api__[0-9a-f]{8}$/);
  });

  it("reuses the path's name when the project that held it is gone", async () => {
    const kv = makeFakeKV();
    await kv.put("artifacts-repo:ada__api", "p-deleted");
    expect(await repoNameForNewProject(kv, "@ada", "api", logger)).toBe("ada__api");
  });
});
