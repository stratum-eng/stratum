import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { matchProjectPath, movedProjectMiddleware } from "../src/middleware/moved-project";
import { setProjectAlias } from "../src/storage/project-alias";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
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

function movedProject(visibility: "public" | "private" = "private"): ProjectEntry {
  return {
    id: "p-api",
    name: "api",
    slug: "api",
    namespace: "@acme",
    ownerId: "org_acme",
    ownerType: "org",
    remote: "https://acct.artifacts.cloudflare.net/git/stratum-prod/ada__api.git",
    createdAt: "2026-12-16T00:00:00.000Z",
    visibility,
  };
}

async function harness(opts: { visibility?: "public" | "private"; userId?: string } = {}) {
  const kv = makeFakeKV();
  const { db, raw } = makeSqliteD1();
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run("usr_bo", "bo@example.com", "bo", "h");
  raw
    .prepare("INSERT INTO orgs (id, name, slug, owner_id) VALUES (?, ?, ?, ?)")
    .run("org_acme", "Acme", "acme", "usr_bo");
  raw
    .prepare("INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)")
    .run("org_acme", "usr_bo", "member");
  await setProject(kv, movedProject(opts.visibility), logger);
  await setProjectAlias(kv, "@ada", "api", { projectId: "p-api", movedAt: "2026-12-16T01:00:00Z" });

  const app = new Hono<{ Bindings: Env; Variables: { userId?: string } }>();
  app.use("*", async (c, next) => {
    if (opts.userId) c.set("userId", opts.userId);
    await next();
  });
  app.use("*", movedProjectMiddleware);
  // Every route answers as a missing project would, except the moved project's own path.
  app.all("*", (c) =>
    c.req.path.startsWith("/@acme/api") || c.req.path.startsWith("/api/projects/@acme/api")
      ? c.text("here")
      : c.json({ error: "Project not found" }, 404),
  );
  const env = { STATE: kv, DB: db } as unknown as Env;
  const request = (path: string, init?: RequestInit) =>
    app.request(`https://app.example${path}`, init, env);
  return { kv, request };
}

describe("old paths of a moved project (SI-254)", () => {
  it("send a page or a read to the same place at the new path", async () => {
    const { request } = await harness({ userId: "usr_bo" });
    const page = await request("/@ada/api/changes?status=open");
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("https://app.example/@acme/api/changes?status=open");

    const api = await request("/api/projects/@ada/api/issues");
    expect(api.status).toBe(302);
    expect(api.headers.get("location")).toBe("https://app.example/api/projects/%40acme/api/issues");
  });

  it("send a write or a git push on with its method, by a 307", async () => {
    const { request } = await harness({ userId: "usr_bo" });
    const push = await request("/@ada/api.git/git-receive-pack", { method: "POST" });
    expect(push.status).toBe(307);
    expect(push.headers.get("location")).toBe("https://app.example/@acme/api.git/git-receive-pack");
    const write = await request("/api/projects/ada/api/issues", { method: "POST", body: "{}" });
    expect(write.status).toBe(307);
  });

  it("stay a 404 for someone who can't read the moved project", async () => {
    const { request } = await harness();
    expect((await request("/@ada/api")).status).toBe(404);
    const stranger = await harness({ userId: "usr_nobody" });
    expect((await stranger.request("/@ada/api")).status).toBe(404);
  });

  it("forward a public project for anyone", async () => {
    const { request } = await harness({ visibility: "public" });
    expect((await request("/@ada/api")).status).toBe(302);
  });

  it("stop forwarding once a new project holds the old path", async () => {
    const { kv, request } = await harness({ userId: "usr_bo" });
    await setProject(
      kv,
      { ...movedProject(), id: "p-new", namespace: "@ada", ownerType: "user", ownerId: "usr_ada" },
      logger,
    );
    expect((await request("/@ada/api")).status).toBe(404);
  });

  it("leave paths no project moved from alone", async () => {
    const { request } = await harness({ userId: "usr_bo" });
    expect((await request("/@ada/web")).status).toBe(404);
    expect((await request("/settings/security")).status).toBe(404);
  });
});

describe("matchProjectPath", () => {
  it("reads the project out of page, API and git paths", () => {
    expect(matchProjectPath("/@ada/api/blob/main/README.md")).toEqual({
      prefix: "/",
      namespace: "@ada",
      slug: "api",
      gitSuffix: "",
      rest: "/blob/main/README.md",
    });
    expect(matchProjectPath("/api/projects/%40ada/api")).toMatchObject({
      namespace: "@ada",
      slug: "api",
      rest: "",
    });
    expect(matchProjectPath("/@ada/api.git/info/refs")).toMatchObject({
      slug: "api",
      gitSuffix: ".git",
    });
    expect(matchProjectPath("/settings/security")).toBeNull();
    expect(matchProjectPath("/api/projects")).toBeNull();
  });
});
