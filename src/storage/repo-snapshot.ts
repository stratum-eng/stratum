import type { KVNamespace } from "@cloudflare/workers-types";
import git from "isomorphic-git";
import type { ArtifactsNamespace } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, fromPromise, ok, type Result } from "../utils/result";
import { readRepoViewNative, TREE_TOO_LARGE } from "./artifacts-reads";
import { cloneRepo, freshRepoToken } from "./git-ops";

export const SNAPSHOT_COMMIT_LIMIT = 20;

const README_MAX_BYTES = 100 * 1024; // 100 KB

export type RepoSnapshot = {
  v: 1;
  files: string[];
  commits: Array<{ sha: string; message: string; author: string; timestamp: number }>;
  readme: string | null;
  readmeTruncated: boolean;
  snapshotAt: string; // UTC ISO-8601 with "Z" suffix
};

type MinimalFS = {
  promises: {
    readdir(path: string): Promise<string[]>;
    stat(path: string): Promise<{ isDirectory(): boolean; isFile(): boolean }>;
    readFile(path: string, opts?: { encoding?: string } | string): Promise<string | Uint8Array>;
  };
};

function snapshotKey(namespace: string, slug: string): string {
  return `repo_snapshot:${encodeURIComponent(namespace)}:${encodeURIComponent(slug)}`;
}

export async function writeRepoSnapshot(
  kv: KVNamespace,
  project: { namespace: string; slug: string },
  data: Omit<RepoSnapshot, "snapshotAt" | "v">,
  logger: Logger,
): Promise<Result<void, AppError>> {
  const snapshot: RepoSnapshot = {
    v: 1,
    ...data,
    snapshotAt: new Date().toISOString(),
  };

  try {
    await kv.put(snapshotKey(project.namespace, project.slug), JSON.stringify(snapshot), {
      expirationTtl: 604800, // 7 days
    });
    logger.debug("Wrote repo snapshot to KV", {
      namespace: project.namespace,
      slug: project.slug,
      fileCount: data.files.length,
      commitCount: data.commits.length,
    });
    return ok(undefined);
  } catch (error) {
    return err(
      new AppError(
        `Failed to write repo snapshot: ${error instanceof Error ? error.message : String(error)}`,
        "KV_ERROR",
        500,
      ),
    );
  }
}

export async function readRepoSnapshot(
  kv: KVNamespace,
  project: { namespace: string; slug: string },
  logger: Logger,
): Promise<Result<RepoSnapshot | null, AppError>> {
  const key = snapshotKey(project.namespace, project.slug);

  let raw: string | null;
  try {
    raw = await kv.get(key);
  } catch (error) {
    logger.warn("KV error reading repo snapshot", {
      namespace: project.namespace,
      slug: project.slug,
      error: error instanceof Error ? error.message : String(error),
    });
    return ok(null);
  }

  if (raw === null) {
    return ok(null);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn("Corrupt repo snapshot (JSON parse failure), deleting", {
      namespace: project.namespace,
      slug: project.slug,
    });
    kv.delete(key).catch(() => {});
    return ok(null);
  }

  if (typeof parsed !== "object" || parsed === null || (parsed as { v?: unknown }).v !== 1) {
    logger.warn("Repo snapshot schema version mismatch, deleting", {
      namespace: project.namespace,
      slug: project.slug,
    });
    kv.delete(key).catch(() => {});
    return ok(null);
  }

  return ok(parsed as RepoSnapshot);
}

async function walkDir(fs: MinimalFS, base: string, prefix: string): Promise<string[]> {
  const entries = await fs.promises.readdir(base);
  const files: string[] = [];

  for (const entry of entries) {
    if (entry === ".git") continue;
    const fullPath = base === "/" ? `/${entry}` : `${base}/${entry}`;
    let stat: { isDirectory(): boolean; isFile(): boolean };
    try {
      stat = await fs.promises.stat(fullPath);
    } catch {
      continue; // skip unreadable entries (e.g. broken symlinks)
    }
    if (stat.isDirectory()) {
      const sub = await walkDir(fs, fullPath, `${prefix}${entry}/`);
      files.push(...sub);
    } else {
      files.push(`${prefix}${entry}`);
    }
  }

  return files;
}

/** The README as a snapshot stores it: at most {@link README_MAX_BYTES}. */
function snapshotReadme(
  text: string,
  project: { namespace: string; slug: string },
  logger: Logger,
): { readme: string; readmeTruncated: boolean } {
  if (new TextEncoder().encode(text).byteLength <= README_MAX_BYTES) {
    return { readme: text, readmeTruncated: false };
  }
  logger.warn("writeSnapshotFromRepo: README truncated at 100 KB", {
    namespace: project.namespace,
    slug: project.slug,
  });
  return { readme: text.slice(0, README_MAX_BYTES), readmeTruncated: true };
}

type SnapshotContent = Omit<RepoSnapshot, "snapshotAt" | "v">;

/**
 * The snapshot's content read natively (SI-42): the same `readRepoViewNative`
 * the repo overview uses, so one `log`, a tree listing (SI-349) and one README
 * read, with no clone. Null when the native read fails, so the caller clones
 * instead; `too-large` when the tree is past the listing's entry cap, for
 * which nothing clones.
 */
async function snapshotContentNative(
  artifacts: ArtifactsNamespace,
  project: { remote: string; namespace: string; slug: string },
  branch: string,
  logger: Logger,
): Promise<SnapshotContent | "too-large" | null> {
  const view = await readRepoViewNative(artifacts, project.remote, logger, branch, {
    commitDepth: SNAPSHOT_COMMIT_LIMIT,
  });
  if (!view.success && view.error.code === TREE_TOO_LARGE) {
    logger.warn("writeSnapshotFromRepo: tree too large to list, skipping snapshot", {
      namespace: project.namespace,
      slug: project.slug,
    });
    return "too-large";
  }
  if (!view.success) {
    logger.warn("writeSnapshotFromRepo: native read failed, falling back to a clone", {
      namespace: project.namespace,
      slug: project.slug,
      code: view.error.code,
    });
    return null;
  }
  const { files, commits, readme } = view.data;
  // A view without a file list is one whose tree walk failed: clone instead
  // of overwriting the snapshot with no files.
  if (files === null) {
    logger.warn("writeSnapshotFromRepo: native read listed no files, falling back to a clone", {
      namespace: project.namespace,
      slug: project.slug,
    });
    return null;
  }
  return {
    files,
    commits,
    // A README that exists but did not read is null, as on the clone path.
    ...(readme === null
      ? { readme: null, readmeTruncated: false }
      : snapshotReadme(readme, project, logger)),
  };
}

/** The snapshot's content from a full clone with checkout: the fallback path. */
async function snapshotContentFromClone(
  artifacts: ArtifactsNamespace,
  project: { remote: string; namespace: string; slug: string },
  branch: string,
  logger: Logger,
): Promise<SnapshotContent | null> {
  const tokenResult = await freshRepoToken(artifacts, project.remote, "read", logger);
  if (!tokenResult.success) {
    logger.warn("writeSnapshotFromRepo: token mint failed, skipping snapshot", {
      namespace: project.namespace,
      slug: project.slug,
      error: tokenResult.error.message,
    });
    return null;
  }
  const cloneResult = await cloneRepo(project.remote, tokenResult.data, logger, { ref: branch });

  if (!cloneResult.success) {
    logger.warn("writeSnapshotFromRepo: clone failed, skipping snapshot", {
      namespace: project.namespace,
      slug: project.slug,
      error: cloneResult.error.message,
    });
    return null;
  }

  const { fs, dir } = cloneResult.data;
  const minimalFs: MinimalFS = fs as unknown as MinimalFS;

  // Files
  let files: string[] = [];
  try {
    files = await walkDir(minimalFs, dir, "");
  } catch (error) {
    logger.warn("writeSnapshotFromRepo: file walk failed", {
      namespace: project.namespace,
      slug: project.slug,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // Commits
  let commits: RepoSnapshot["commits"] = [];
  const logResult = await fromPromise(
    git.log({ fs: fs as Parameters<typeof git.log>[0]["fs"], dir, depth: SNAPSHOT_COMMIT_LIMIT }),
  );
  if (logResult.success) {
    commits = logResult.data.map((c) => ({
      sha: c.oid,
      message: c.commit.message.trim(),
      author: `${c.commit.author.name} <${c.commit.author.email}>`,
      timestamp: c.commit.author.timestamp,
    }));
  } else {
    logger.warn("writeSnapshotFromRepo: git log failed", {
      namespace: project.namespace,
      slug: project.slug,
    });
  }

  // README
  let readme: string | null = null;
  let readmeTruncated = false;
  const readmePath = files.find((f) => f.toLowerCase() === "readme.md");
  if (readmePath) {
    try {
      const raw = await minimalFs.promises.readFile(`/${readmePath}`, { encoding: "utf8" });
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      ({ readme, readmeTruncated } = snapshotReadme(text, project, logger));
    } catch {
      // README unreadable — leave null
    }
  }

  return { files, commits, readme, readmeTruncated };
}

/**
 * Writes the project's repo snapshot (files, recent commits, README) to KV,
 * read natively and by cloning only when the native read fails (SI-42).
 * Never throws; null when nothing could be read.
 */
export async function writeSnapshotFromRepo(
  kv: KVNamespace,
  artifacts: ArtifactsNamespace,
  project: { remote: string; namespace: string; slug: string; defaultBranch?: string },
  logger: Logger,
  opts: { cloneFallback?: boolean } = {},
): Promise<{ fileCount: number; persisted: boolean } | null> {
  try {
    // Imported repos keep the source's default branch name; "main" otherwise.
    const branch = project.defaultBranch ?? "main";
    // `cloneFallback: false` is for callers that run on every push (SI-43): a
    // clone holds the whole repository in the Worker, so they leave the
    // snapshot as it was when the native read fails, for the next sync.
    // A tree too large to list (SI-349) is not cloned either: the snapshot
    // stays as it was.
    const native = await snapshotContentNative(artifacts, project, branch, logger);
    if (native === "too-large") return null;
    const content =
      native ??
      (opts.cloneFallback === false
        ? null
        : await snapshotContentFromClone(artifacts, project, branch, logger));
    if (content === null) return null;
    const { files, commits, readme } = content;

    const writeResult = await writeRepoSnapshot(kv, project, content, logger);

    if (!writeResult.success) {
      logger.warn("writeSnapshotFromRepo: KV write failed", {
        namespace: project.namespace,
        slug: project.slug,
        error: writeResult.error.message,
      });
    } else {
      logger.info("Repo snapshot written", {
        namespace: project.namespace,
        slug: project.slug,
        fileCount: files.length,
        commitCount: commits.length,
        hasReadme: readme !== null,
      });
    }
    // The walk succeeded even if the KV write did not — the count is still a
    // real signal callers can surface as import progress. `persisted` says
    // whether the snapshot was stored (SI-152).
    return { fileCount: files.length, persisted: writeResult.success };
  } catch (error) {
    logger.warn("writeSnapshotFromRepo: unexpected error, skipping snapshot", {
      namespace: project.namespace,
      slug: project.slug,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
