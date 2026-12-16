import { describe, expect, it, vi } from "vitest";
import { projectForChange } from "../src/storage/project-for-change";
import { getProjectById, listProjects, projectIdIndexKey, setProject } from "../src/storage/state";
import type { ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

function project(id: string, namespace: string, slug: string): ProjectEntry {
  return {
    id,
    name: slug,
    slug,
    namespace,
    ownerId: "usr_ada",
    ownerType: "user",
    remote: `https://example.invalid/git/${namespace.slice(1)}__${slug}.git`,
    createdAt: "2026-12-16T00:00:00.000Z",
  };
}

describe("the project id index (SI-254)", () => {
  it("is written with the project and read instead of listing every project", async () => {
    const kv = makeFakeKV();
    const api = project("p-api", "@ada", "api");
    await setProject(kv, api, logger);
    expect(JSON.parse(kv.store.get(projectIdIndexKey("p-api")) ?? "{}")).toEqual({
      namespace: "@ada",
      slug: "api",
    });

    const list = vi.spyOn(kv, "list");
    const found = await getProjectById(kv, "p-api", logger);
    expect(found.success && found.data.id).toBe("p-api");
    expect(list).not.toHaveBeenCalled();
  });

  it("is never listed as a project", async () => {
    const kv = makeFakeKV();
    await setProject(kv, project("p-api", "@ada", "api"), logger);
    const all = await listProjects(kv, logger);
    expect(all.success && all.data.map((entry) => entry.id)).toEqual(["p-api"]);
  });

  it("falls back to the scan when the index can't be read", async () => {
    const kv = makeFakeKV();
    await setProject(kv, project("p-api", "@ada", "api"), logger);
    const realGet = kv.get.bind(kv);
    vi.spyOn(kv, "get").mockImplementation((async (key: string) => {
      if (key === projectIdIndexKey("p-api")) throw new Error("KV unavailable");
      return realGet(key);
    }) as typeof kv.get);
    const found = await getProjectById(kv, "p-api", logger);
    expect(found.success && found.data.id).toBe("p-api");
  });

  it("is filled in by the scan for a project written before the index", async () => {
    const kv = makeFakeKV();
    const api = project("p-old", "@ada", "api");
    kv.store.set("project:@ada:api", JSON.stringify(api));

    const found = await getProjectById(kv, "p-old", logger);
    expect(found.success && found.data.id).toBe("p-old");
    expect(kv.store.has(projectIdIndexKey("p-old"))).toBe(true);
  });

  it("is trusted only while its path still holds the same project", async () => {
    const kv = makeFakeKV();
    await setProject(kv, project("p-gone", "@ada", "api"), logger);
    // The project was deleted and a new one took its path; the stale index must
    // not hand back the newcomer under the old id.
    kv.store.set("project:@ada:api", JSON.stringify(project("p-new", "@ada", "api")));
    const stale = await getProjectById(kv, "p-gone", logger);
    expect(stale.success).toBe(false);
    if (!stale.success) expect(stale.error.code).toBe("NOT_FOUND");

    // A corrupt index reads as a miss and the scan still finds the project.
    kv.store.set(projectIdIndexKey("p-new"), "{not json");
    const repaired = await getProjectById(kv, "p-new", logger);
    expect(repaired.success && repaired.data.id).toBe("p-new");
    expect(JSON.parse(kv.store.get(projectIdIndexKey("p-new")) ?? "{}").slug).toBe("api");
  });
});

describe("projectForChange (SI-254)", () => {
  it("resolves a change with no project id by name, as before", async () => {
    const kv = makeFakeKV();
    await setProject(kv, project("p-api", "@ada", "api"), logger);
    const found = await projectForChange(kv, { project: "@ada/api" }, logger);
    expect(found.success && found.data.id).toBe("p-api");
    const nullId = await projectForChange(kv, { project: "@ada/api", projectId: null }, logger);
    expect(nullId.success && nullId.data.id).toBe("p-api");
  });

  it("keeps the name lookup when it carries the change's id", async () => {
    const kv = makeFakeKV();
    await setProject(kv, project("p-api", "@ada", "api"), logger);
    const list = vi.spyOn(kv, "list");
    const found = await projectForChange(kv, { project: "@ada/api", projectId: "p-api" }, logger);
    expect(found.success && found.data.id).toBe("p-api");
    expect(list).not.toHaveBeenCalled();
  });

  it("follows the id when the name now points at another project or nothing", async () => {
    const kv = makeFakeKV();
    // The change was opened on @ada/api; the project now lives at @acme/api and a
    // new project took @ada/api.
    await setProject(kv, project("p-api", "@acme", "api"), logger);
    await setProject(kv, project("p-other", "@ada", "api"), logger);
    const moved = await projectForChange(kv, { project: "@ada/api", projectId: "p-api" }, logger);
    expect(moved.success && moved.data.namespace).toBe("@acme");

    const nothingThere = await projectForChange(
      kv,
      { project: "@ada/web", projectId: "p-api" },
      logger,
    );
    expect(nothingThere.success && nothingThere.data.id).toBe("p-api");
  });

  it("never hands a change another project's record when its own is gone", async () => {
    const kv = makeFakeKV();
    await setProject(kv, project("p-other", "@ada", "api"), logger);
    const found = await projectForChange(
      kv,
      { project: "@ada/api", projectId: "p-deleted" },
      logger,
    );
    expect(found.success).toBe(false);
    if (!found.success) expect(found.error.code).toBe("NOT_FOUND");
  });
});
