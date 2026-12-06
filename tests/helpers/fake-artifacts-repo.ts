/**
 * In-memory git repositories and a fake Artifacts binding that answers the
 * native read API (`log`, `readCommit`, `readTree`, `readBlob`) from them.
 * The same construction as `tests/native-diff.test.ts`.
 */
import git from "isomorphic-git";
import type { NodeFS } from "../../src/storage/git-ops";
import type { ArtifactsCommitMetadata, ArtifactsRepo, ArtifactsTreeEntry } from "../../src/types";

export type FileSpec = string | Uint8Array | { content: string | Uint8Array; mode: string };
/** A tree as a nested object: a string or bytes is a file, an object a directory. */
export type TreeSpec = { [name: string]: FileSpec | TreeSpec | { gitlink: string } };

/** One commit: its tree, its parents (by label), its message. */
export interface CommitSpec {
  label: string;
  tree: TreeSpec;
  parents: string[];
}

function isFile(value: unknown): value is FileSpec {
  return (
    typeof value === "string" ||
    value instanceof Uint8Array ||
    (typeof value === "object" && value !== null && "mode" in value && "content" in value)
  );
}

async function writeTree(fs: NodeFS, spec: TreeSpec): Promise<string> {
  const entries: { mode: string; path: string; oid: string; type: "blob" | "tree" | "commit" }[] =
    [];
  for (const [name, value] of Object.entries(spec)) {
    if (typeof value === "object" && value !== null && "gitlink" in value) {
      entries.push({ mode: "160000", path: name, oid: value.gitlink as string, type: "commit" });
    } else if (isFile(value)) {
      const { content, mode } =
        typeof value === "string" || value instanceof Uint8Array
          ? { content: value, mode: "100644" }
          : value;
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      const oid = await git.writeBlob({ fs, dir: "/", blob: bytes });
      entries.push({ mode, path: name, oid, type: "blob" });
    } else {
      const oid = await writeTree(fs, value as TreeSpec);
      entries.push({ mode: "040000", path: name, oid, type: "tree" });
    }
  }
  return git.writeTree({ fs, dir: "/", tree: entries });
}

/** Write a history into `fs`; returns each commit's oid by label. Deterministic. */
export async function writeHistory(
  fs: NodeFS,
  commits: CommitSpec[],
  branch: string,
): Promise<Map<string, string>> {
  await git.init({ fs, dir: "/", defaultBranch: branch });
  const oids = new Map<string, string>();
  let t = 1_700_000_000;
  for (const commit of commits) {
    const tree = await writeTree(fs, commit.tree);
    const who = { name: "Ada", email: "ada@test", timestamp: t++, timezoneOffset: 0 };
    const oid = await git.writeCommit({
      fs,
      dir: "/",
      commit: {
        tree,
        parent: commit.parents.map((label) => oids.get(label) as string),
        author: who,
        committer: who,
        message: `${commit.label}\n\nBody of ${commit.label}.\n`,
      },
    });
    oids.set(commit.label, oid);
  }
  const tip = commits[commits.length - 1] as CommitSpec;
  await git.writeRef({
    fs,
    dir: "/",
    ref: `refs/heads/${branch}`,
    value: oids.get(tip.label) as string,
    force: true,
  });
  return oids;
}

const typeOf = (mode: string): ArtifactsTreeEntry["type"] => {
  if (mode === "040000" || mode === "40000") return "tree";
  if (mode === "160000") return "gitlink";
  if (mode === "120000") return "symlink";
  if (mode === "100755") return "exec";
  return "blob";
};

export type Calls = { log: number; readCommit: number; readTree: number; readBlob: number };

export function fakeRepo(
  fs: NodeFS,
  remote: string,
  calls: Calls,
  failOn?: keyof Calls,
): ArtifactsRepo {
  const readCommit = async (hash: string): Promise<ArtifactsCommitMetadata | null> => {
    try {
      const { commit } = await git.readCommit({ fs, dir: "/", oid: hash });
      return {
        hash,
        treeHash: commit.tree,
        message: commit.message.replace(/\n$/, ""),
        author: { name: commit.author.name, email: commit.author.email },
        committer: { name: commit.committer.name, email: commit.committer.email },
        parents: commit.parent,
        authoredAt: commit.author.timestamp,
        committedAt: commit.committer.timestamp,
      };
    } catch {
      return null;
    }
  };
  const fail = (method: keyof Calls) => {
    calls[method]++;
    if (failOn === method) throw new Error(`${method} is not supported`);
  };
  return {
    name: remote,
    remote,
    info: async () => ({ name: remote, remote, defaultBranch: "main" }),
    log: async ({ ref = "main", limit = 50 } = {}) => {
      fail("log");
      let oid: string;
      try {
        oid = await git.resolveRef({ fs, dir: "/", ref });
      } catch {
        return [];
      }
      const out: ArtifactsCommitMetadata[] = [];
      for (let next: string | undefined = oid; next && out.length < limit; ) {
        const commit = await readCommit(next);
        if (!commit) break;
        out.push(commit);
        next = commit.parents[0];
      }
      return out;
    },
    readCommit: async (hash) => {
      fail("readCommit");
      return readCommit(hash);
    },
    readTree: async (hash) => {
      fail("readTree");
      try {
        const { tree } = await git.readTree({ fs, dir: "/", oid: hash });
        return tree.map((entry) => ({
          name: entry.path,
          mode: entry.mode === "040000" ? "40000" : entry.mode,
          hash: entry.oid,
          type: typeOf(entry.mode),
        }));
      } catch {
        return null;
      }
    },
    readBlob: async (hash) => {
      fail("readBlob");
      try {
        const { blob } = await git.readBlob({ fs, dir: "/", oid: hash });
        return new Blob([blob]);
      } catch {
        return null;
      }
    },
    readFile: async () => null,
    createToken: async () => ({ plaintext: "t", expiresAt: 0 }),
    fork: async () => ({ name: "", remote: "", token: "" }),
  };
}
