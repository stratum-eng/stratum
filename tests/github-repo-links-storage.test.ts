/**
 * The canonical Stratum project for each GitHub repository (SI-430): every
 * function of src/storage/github-repo-links.ts against a real SQLite D1.
 *
 * The module keeps one row per `owner/repo`, keyed by name (lowercase), and
 * leaves authorization to its callers (src/github/repo-authorization.ts). So a
 * repository renamed or transferred on GitHub is, to this table, a different
 * name: the old row stays with its holder until the holder is displaced or
 * deleted, and the new name is free to claim.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimRepoLink,
  getRepoLink,
  type RepoLinkProject,
  replaceRepoLink,
} from "../src/storage/github-repo-links";
import type { Logger } from "../src/utils/logger";
import { makeSparseD1, makeThrowingD1 } from "./helpers/failing-d1";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

const ALPHA: RepoLinkProject = { id: "prj_alpha", namespace: "acme", slug: "alpha" };
const BETA: RepoLinkProject = { id: "prj_beta", namespace: "globex", slug: "beta" };
const GAMMA: RepoLinkProject = { id: "prj_gamma", namespace: "alice", slug: "gamma" };

let db: D1Database;
let raw: Raw;

async function holder(owner: string, repo: string): Promise<string | null> {
  const link = await getRepoLink(db, owner, repo, logger);
  if (!link.success) throw link.error;
  return link.data?.projectId ?? null;
}

async function claim(owner: string, repo: string, project: RepoLinkProject): Promise<string> {
  const result = await claimRepoLink(db, owner, repo, project, logger);
  if (!result.success) throw result.error;
  return result.data;
}

async function replace(
  owner: string,
  repo: string,
  from: string,
  to: RepoLinkProject,
): Promise<boolean> {
  const result = await replaceRepoLink(db, owner, repo, from, to, logger);
  if (!result.success) throw result.error;
  return result.data;
}

/** What the project deletion cascade does to this table (PROJECT_ID_ONLY_TABLES). */
function deleteProjectRows(projectId: string): void {
  raw.prepare("DELETE FROM github_repo_links WHERE project_id = ?").run(projectId);
}

beforeEach(() => {
  ({ db, raw } = makeSqliteD1());
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("reading a link", () => {
  it("answers null for a repository nobody holds", async () => {
    expect(await getRepoLink(db, "acme", "widgets", logger)).toEqual({ success: true, data: null });
  });

  it("returns the whole link, stored lowercase, whatever case it is asked in", async () => {
    await claim("Acme", "Widgets", ALPHA);
    const link = await getRepoLink(db, "ACME", "wIdGeTs", logger);
    expect(link).toEqual({
      success: true,
      data: {
        owner: "acme",
        repo: "widgets",
        projectId: "prj_alpha",
        namespace: "acme",
        slug: "alpha",
      },
    });
  });
});

describe("two projects linking the same repository", () => {
  it("gives it to the first, and tells the second who holds it", async () => {
    expect(await claim("acme", "widgets", ALPHA)).toBe("prj_alpha");
    expect(await claim("acme", "widgets", BETA)).toBe("prj_alpha");
    expect(await holder("acme", "widgets")).toBe("prj_alpha");
    const rows = raw.prepare("SELECT COUNT(*) AS n FROM github_repo_links").get() as { n: number };
    expect(rows.n).toBe(1);
  });

  it("treats a differently-cased name as the same repository", async () => {
    await claim("acme", "widgets", ALPHA);
    expect(await claim("ACME", "Widgets", BETA)).toBe("prj_alpha");
  });

  it("is idempotent for the holder", async () => {
    await claim("acme", "widgets", ALPHA);
    expect(await claim("acme", "widgets", ALPHA)).toBe("prj_alpha");
  });

  it("lets one project hold several repositories", async () => {
    await claim("acme", "widgets", ALPHA);
    await claim("acme", "gadgets", ALPHA);
    expect(await holder("acme", "widgets")).toBe("prj_alpha");
    expect(await holder("acme", "gadgets")).toBe("prj_alpha");
  });

  it("lets two concurrent claims write exactly one row, both reading back the winner", async () => {
    const [first, second] = await Promise.all([
      claimRepoLink(db, "acme", "widgets", ALPHA, logger),
      claimRepoLink(db, "acme", "widgets", BETA, logger),
    ]);
    expect(first.success && second.success).toBe(true);
    if (!first.success || !second.success) return;
    expect(first.data).toBe(second.data);
    expect([ALPHA.id, BETA.id]).toContain(first.data);
  });
});

describe("handing a repository to a new holder", () => {
  beforeEach(async () => {
    await claim("acme", "widgets", ALPHA);
  });

  it("moves it from the named holder to the new project", async () => {
    expect(await replace("ACME", "widgets", "prj_alpha", BETA)).toBe(true);
    const link = await getRepoLink(db, "acme", "widgets", logger);
    expect(link.success && link.data).toMatchObject({
      projectId: "prj_beta",
      namespace: "globex",
      slug: "beta",
    });
  });

  it("does nothing when the holder is not the one named, so a concurrent replacement stands", async () => {
    expect(await replace("acme", "widgets", "prj_alpha", BETA)).toBe(true);
    // A second caller that read ALPHA as the holder must not overwrite BETA.
    expect(await replace("acme", "widgets", "prj_alpha", GAMMA)).toBe(false);
    expect(await holder("acme", "widgets")).toBe("prj_beta");
  });

  it("does nothing for a repository nobody holds", async () => {
    expect(await replace("acme", "nothing", "prj_alpha", BETA)).toBe(false);
    expect(await holder("acme", "nothing")).toBeNull();
  });
});

describe("unlinking", () => {
  it("frees the repository when the holding project is deleted, for the next claimant", async () => {
    await claim("acme", "widgets", ALPHA);
    await claim("acme", "gadgets", BETA);
    deleteProjectRows("prj_alpha");
    expect(await holder("acme", "widgets")).toBeNull();
    expect(await holder("acme", "gadgets")).toBe("prj_beta");
    expect(await claim("acme", "widgets", GAMMA)).toBe("prj_gamma");
  });
});

describe("a repository renamed or transferred on GitHub", () => {
  beforeEach(async () => {
    await claim("acme", "widgets", ALPHA);
  });

  it("does not follow a rename: the new name is unheld until someone claims it", async () => {
    // GitHub renamed acme/widgets to acme/sprockets.
    expect(await holder("acme", "sprockets")).toBeNull();
    expect(await holder("acme", "widgets")).toBe("prj_alpha");
    // The holder claims the new name like any other.
    expect(await claim("acme", "sprockets", ALPHA)).toBe("prj_alpha");
  });

  it("leaves the new name to whichever authorized project claims it first", async () => {
    // Only the caller's authorization check decides who may claim; this table
    // keeps one holder per name.
    expect(await claim("acme", "sprockets", BETA)).toBe("prj_beta");
    expect(await claim("acme", "sprockets", ALPHA)).toBe("prj_beta");
  });

  it("treats a transfer to another owner as a different repository, the old row kept until displaced", async () => {
    // GitHub transferred acme/widgets to globex/widgets.
    expect(await holder("globex", "widgets")).toBeNull();
    expect(await claim("globex", "widgets", BETA)).toBe("prj_beta");
    expect(await holder("acme", "widgets")).toBe("prj_alpha");
    // A new repository GitHub later creates at the old name is handed on only
    // from the holder the caller found unauthorized.
    expect(await replace("acme", "widgets", "prj_alpha", GAMMA)).toBe(true);
    expect(await holder("acme", "widgets")).toBe("prj_gamma");
  });
});

describe("when D1 fails", () => {
  for (const thrown of [new Error("D1 down"), "plain string failure"]) {
    const label = thrown instanceof Error ? "an Error" : "a non-Error";

    it(`returns a database error for ${label}`, async () => {
      const failing = makeThrowingD1(thrown);
      const results = [
        await getRepoLink(failing, "a", "b", logger),
        await claimRepoLink(failing, "a", "b", ALPHA, logger),
        await replaceRepoLink(failing, "a", "b", "prj_alpha", BETA, logger),
      ];
      for (const result of results) {
        expect(result.success).toBe(false);
        if (result.success) continue;
        expect(result.error.code).toBe("DATABASE_ERROR");
        expect(result.error.statusCode).toBe(500);
      }
      expect(logger.error).toHaveBeenCalledTimes(results.length);
      const firstCall = vi.mocked(logger.error).mock.calls[0];
      expect(firstCall?.[1]).toBe(thrown instanceof Error ? thrown : undefined);
    });
  }

  it("reports a claim whose row cannot be read back", async () => {
    const result = await claimRepoLink(
      makeSparseD1({ meta: { changes: 0 } }),
      "a",
      "b",
      ALPHA,
      logger,
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("DATABASE_ERROR");
    expect(result.error.message).toBe("GitHub repo link vanished after claim");
  });
});
