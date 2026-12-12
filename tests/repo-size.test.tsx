/**
 * Repository size against the storage limit (SI-68): the nightly backup
 * measures it from its full clone, stores it on the backup's own row, and
 * project settings show it.
 */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it, vi } from "vitest";
import { type RepoSnapshot, repoObjectBytes } from "../src/backup/repo-snapshot";
import { type BackupDeps, runBackup } from "../src/backup/run-backup";
import {
  ARTIFACTS_LEGACY_REPO_LIMIT_BYTES,
  ARTIFACTS_REPO_LIMIT_BYTES,
  artifactsRepoLimitBytes,
} from "../src/services/import-size-check";
import type { NodeFS } from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import { getRepoSize, recordRepoSize } from "../src/storage/repo-size";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { ProjectSettingsPage, type RepoSizeView } from "../src/ui/pages/project-settings";
import { ok } from "../src/utils/result";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeFakeR2 } from "./helpers/fake-r2";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Parameters<typeof runBackup>[1];

describe("recordRepoSize and getRepoSize", () => {
  it("stores the latest size and leaves the backup cursor alone", async () => {
    const { db, raw } = makeSqliteD1();
    expect(await getRepoSize(db, "p1")).toBeNull();

    raw
      .prepare("INSERT INTO backup_state (project_id, last_backed_up_at) VALUES (?, ?)")
      .run("p1", "2026-12-01T04:00:00Z");
    await recordRepoSize(db, "p1", 42_000_000, "2026-12-11T04:00:00Z");
    await recordRepoSize(db, "p1", 43_000_000, "2026-12-12T04:00:00Z");

    expect(await getRepoSize(db, "p1")).toEqual({
      bytes: 43_000_000,
      measuredAt: "2026-12-12T04:00:00Z",
    });
    const row = raw
      .prepare("SELECT last_backed_up_at FROM backup_state WHERE project_id = ?")
      .get("p1") as { last_backed_up_at: string };
    expect(row.last_backed_up_at).toBe("2026-12-01T04:00:00Z");
  });

  it("creates the row for a project the backup has not reached yet", async () => {
    const { db } = makeSqliteD1();
    await recordRepoSize(db, "p2", 1_000, "2026-12-12T04:00:00Z");
    expect(await getRepoSize(db, "p2")).toEqual({
      bytes: 1_000,
      measuredAt: "2026-12-12T04:00:00Z",
    });
  });

  it("records nothing for a size that is not a size", async () => {
    const { db } = makeSqliteD1();
    await recordRepoSize(db, "p3", Number.NaN, "2026-12-12T04:00:00Z");
    await recordRepoSize(db, "p3", -1, "2026-12-12T04:00:00Z");
    expect(await getRepoSize(db, "p3")).toBeNull();
  });
});

describe("repoObjectBytes", () => {
  it("adds up every pack and loose object under .git/objects, and nothing else", async () => {
    const memory = new MemoryFS();
    const fs = memory.toNodeFS() as unknown as NodeFS;
    await fs.promises.mkdir("/repo/.git/objects/pack", { recursive: true });
    await fs.promises.mkdir("/repo/.git/objects/ab", { recursive: true });
    await fs.promises.writeFile("/repo/.git/objects/pack/pack-1.pack", new Uint8Array(1_000));
    await fs.promises.writeFile("/repo/.git/objects/pack/pack-1.idx", new Uint8Array(100));
    await fs.promises.writeFile("/repo/.git/objects/ab/cdef", new Uint8Array(10));
    await fs.promises.writeFile("/repo/README.md", new Uint8Array(5_000));
    await fs.promises.writeFile("/repo/.git/HEAD", "ref: refs/heads/main\n");

    expect(await repoObjectBytes(fs, "/repo")).toBe(1_110);
    expect(await repoObjectBytes(fs, "/repo/")).toBe(1_110);
  });

  it("is undefined when there is no object store to read", async () => {
    const fs = new MemoryFS().toNodeFS() as unknown as NodeFS;
    expect(await repoObjectBytes(fs, "/missing")).toBeUndefined();
  });
});

function project(id: string): ProjectEntry {
  return {
    id,
    name: id,
    slug: id,
    namespace: "@owner",
    ownerId: "u1",
    ownerType: "user",
    remote: `https://acct.artifacts.cloudflare.net/git/@owner/${id}.git`,
    createdAt: "2026-10-01T00:00:00.000Z",
  };
}

function fakeSnapshot(id: string): RepoSnapshot {
  return {
    pack: new Uint8Array([1, 2, 3]),
    manifest: {
      projectId: id,
      project: project(id),
      tipSha: `sha-${id}`,
      objectCount: 1,
      byteCount: 3,
      capturedAt: "2026-12-12T04:00:00Z",
    },
  };
}

describe("runBackup records each repository's size", () => {
  it("records the size of a repo it backed up and of one it skipped as too large", async () => {
    const { db } = makeSqliteD1();
    const env = { BACKUPS: makeFakeR2(), DB: db, STATE: makeFakeKV() } as unknown as Env;
    await setProject(env.STATE as KVNamespace, project("small"), logger);
    await setProject(env.STATE as KVNamespace, project("huge"), logger);
    await setProject(env.STATE as KVNamespace, project("unknown"), logger);
    const deps: BackupDeps = {
      snapshotRepo: async (_env, p) => {
        if (p.id === "huge") {
          return ok({ status: "skipped", reason: "too large", repoBytes: 900_000_000 });
        }
        if (p.id === "unknown") return ok({ status: "ok", snapshot: fakeSnapshot(p.id) });
        return ok({ status: "ok", snapshot: fakeSnapshot(p.id), repoBytes: 12_000_000 });
      },
    };

    await runBackup(env, logger, "2026-12-12T04:00:00Z", deps);

    expect(await getRepoSize(db, "small")).toEqual({
      bytes: 12_000_000,
      measuredAt: "2026-12-12T04:00:00Z",
    });
    expect(await getRepoSize(db, "huge")).toEqual({
      bytes: 900_000_000,
      measuredAt: "2026-12-12T04:00:00Z",
    });
    expect(await getRepoSize(db, "unknown")).toBeNull();
  });
});

describe("artifactsRepoLimitBytes", () => {
  it("is 1 GB from 2026-09-29 and 10 GB before, and the lower one when unreadable", () => {
    expect(artifactsRepoLimitBytes("2026-09-29T00:00:00.000Z")).toBe(ARTIFACTS_REPO_LIMIT_BYTES);
    expect(artifactsRepoLimitBytes("2026-12-01T00:00:00.000Z")).toBe(ARTIFACTS_REPO_LIMIT_BYTES);
    expect(artifactsRepoLimitBytes("2026-09-28T23:59:59.000Z")).toBe(
      ARTIFACTS_LEGACY_REPO_LIMIT_BYTES,
    );
    expect(artifactsRepoLimitBytes("not a date")).toBe(ARTIFACTS_REPO_LIMIT_BYTES);
  });
});

describe("project settings show the repository size (SI-68)", () => {
  const render = (repoSize: RepoSizeView | undefined, createdAt = "2026-11-01T00:00:00.000Z") =>
    renderToString(
      <ProjectSettingsPage
        project={{ name: "api", namespace: "@ana", slug: "api", createdAt }}
        isOwner={true}
        {...(repoSize ? { repoSize } : {})}
        user={{ id: "usr_1", email: "ana@example.com", username: "ana" }}
      />,
    );
  const measuredAt = "2026-12-12T04:00:00.000Z";

  it("shows the size against the 1 GB limit, with a meter that says the same in words", () => {
    const html = render({ state: "measured", bytes: 420_000_000, measuredAt });
    expect(html).toContain("Repository size");
    expect(html).toContain("About 420 MB of 1 GB");
    expect(html).toContain("(42%)");
    expect(html).toContain('class="storage-meter"');
    expect(html).toContain('aria-label="Repository storage: about 42% of the 1 GB limit used"');
    expect(html).toContain("width: 42%");
    expect(html).toContain("Measured by the nightly backup");
    expect(html).not.toContain("Nearly full");
  });

  it("warns from 80% and says what to do", () => {
    const html = render({ state: "measured", bytes: 850_000_000, measuredAt });
    expect(html).toContain("storage-meter-warning");
    expect(html).toContain('<span class="badge badge-warning">Nearly full</span>');
    expect(html).toContain("Pushes and imports are refused at 1 GB.");
  });

  it("does not round 79.6% up into a warning", () => {
    const html = render({ state: "measured", bytes: 796_000_000, measuredAt });
    expect(html).toContain("(79%)");
    expect(html).not.toContain("Nearly full");
  });

  it("says full at the limit, and never draws the bar past it", () => {
    const html = render({ state: "measured", bytes: 1_200_000_000, measuredAt });
    expect(html).toContain("storage-meter-full");
    expect(html).toContain('<span class="badge badge-error">Full</span>');
    expect(html).toContain("(120%)");
    expect(html).toContain("width: 100%");
  });

  it("uses the 10 GB limit for a project created before 2026-09-29", () => {
    const html = render(
      { state: "measured", bytes: 850_000_000, measuredAt },
      "2026-06-01T00:00:00.000Z",
    );
    expect(html).toContain("About 850 MB of 10 GB");
    expect(html).not.toContain("Nearly full");
  });

  it("says when a size is not measured yet, and does not show 0", () => {
    for (const html of [render({ state: "unmeasured" }), render(undefined)]) {
      expect(html).toContain("Not measured yet. The nightly backup measures it");
      expect(html).not.toContain("storage-meter");
    }
  });

  it("tells a failed read apart from no measurement", () => {
    const html = render({ state: "unavailable" });
    expect(html).toContain("could not be read just now");
    expect(html).not.toContain("Not measured yet");
  });
});
