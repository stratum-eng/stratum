import { describe, expect, it, vi } from "vitest";
import { projectForRepo } from "../src/events/repo-events";
import { createWorkspaceFork } from "../src/services/change-flow";
import {
  artifactsRepoIndexKey,
  artifactsRepoOwner,
  projectRepoName,
  recordArtifactsRepoOwner,
} from "../src/storage/project-repo";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

const remoteFor = (repo: string) =>
  `https://acct.artifacts.cloudflare.net/git/stratum-prod/${repo}.git`;

function project(
  id: string,
  namespace: string,
  slug: string,
  remote = remoteFor(`${namespace.replace("@", "")}__${slug}`),
): ProjectEntry {
  return {
    id,
    name: slug,
    slug,
    namespace,
    ownerId: "usr_ada",
    ownerType: "user",
    remote,
    createdAt: "2026-12-16T00:00:00.000Z",
  };
}

describe("a project's Artifacts repo (SI-254)", () => {
  it("is the repo its remote names, even when its path spells another name", () => {
    // Moved from @ada/api to @acme/api: the repo keeps its first name.
    expect(projectRepoName(project("p1", "@acme", "api", remoteFor("ada__api")))).toBe("ada__api");
    expect(projectRepoName(project("p2", "@ada", "web"))).toBe("ada__web");
  });

  it("falls back to the name its path gives when the remote isn't an Artifacts repo", () => {
    expect(projectRepoName(project("p3", "@ada", "api", ""))).toBe("ada__api");
    expect(projectRepoName(project("p4", "acme", "api", "https://example.com/x.git"))).toBe(
      "acme__api",
    );
  });

  it("records and reads which project owns a repo", async () => {
    const kv = makeFakeKV();
    expect(await artifactsRepoOwner(kv, "ada__api")).toBeNull();
    await recordArtifactsRepoOwner(kv, "ada__api", "p1");
    expect(kv.store.get(artifactsRepoIndexKey("ada__api"))).toBe("p1");
    expect(await artifactsRepoOwner(kv, "ada__api")).toBe("p1");
  });
});

describe("the project a repo event is for (SI-254)", () => {
  it("finds a moved project through the repo index", async () => {
    const kv = makeFakeKV();
    await setProject(kv, project("p1", "@acme", "api", remoteFor("ada__api")), logger);
    // The path the repo name spells holds nothing now.
    expect(await projectForRepo({ STATE: kv } as unknown as Env, "ada__api", logger)).toBeNull();

    await recordArtifactsRepoOwner(kv, "ada__api", "p1");
    const found = await projectForRepo({ STATE: kv } as unknown as Env, "ada__api", logger);
    expect(found?.id).toBe("p1");
    expect(found?.namespace).toBe("@acme");
  });

  it("ignores an index entry whose project no longer uses that repo", async () => {
    const kv = makeFakeKV();
    await setProject(kv, project("p1", "@acme", "api", remoteFor("acme__api")), logger);
    await recordArtifactsRepoOwner(kv, "ada__api", "p1");
    expect(await projectForRepo({ STATE: kv } as unknown as Env, "ada__api", logger)).toBeNull();

    // A project that never moved is still found by the name its path gives.
    await setProject(kv, project("p2", "@ada", "web"), logger);
    expect((await projectForRepo({ STATE: kv } as unknown as Env, "ada__web", logger))?.id).toBe(
      "p2",
    );
  });
});

describe("a workspace forked from a moved project (SI-254)", () => {
  it("forks the repo the project's remote names, not the one its path spells", async () => {
    const kv = makeFakeKV();
    const moved = project("p1", "@acme", "api", remoteFor("ada__api"));
    const asked: string[] = [];
    const ARTIFACTS = {
      get: vi.fn(async (name: string) => {
        asked.push(name);
        return { fork: async (fork: string) => ({ remote: remoteFor(fork) }) };
      }),
    };
    const forked = await createWorkspaceFork({ STATE: kv, ARTIFACTS } as unknown as Env, logger, {
      project: moved,
      workspaceName: "fix-login",
      actor: { userId: "usr_ada" },
    });
    expect(forked.success && forked.data.remote).toBe(remoteFor("fix-login"));
    expect(asked).toEqual(["ada__api"]);
  });
});
