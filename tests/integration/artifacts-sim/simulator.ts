/**
 * The local Artifacts simulator for this suite: Miniflare's own `artifacts`
 * binding (workerd plus Miniflare's local git backend), started in this
 * process, and real `git` driving it over smart HTTP on 127.0.0.1.
 *
 * Nothing here reaches the network or needs Cloudflare credentials: the
 * binding is local (`dev.remote` is false), the dev registry and telemetry are
 * off, and every git remote is checked to be on 127.0.0.1 before git touches it.
 * State lives in one `mkdtemp` directory per run, removed by {@link Simulator.dispose}.
 *
 * See README.md in this folder for where the simulator differs from
 * production and what this file adapts because of it.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Log, LogLevel, Miniflare } from "miniflare";
import { disposeRpc } from "../../../src/storage/rpc-dispose";
import type {
  ArtifactsListRefsResult,
  ArtifactsNamespace,
  ArtifactsRef,
  ArtifactsRepo,
} from "../../../src/types";

/** The namespace the suite's binding is bound to, as `[[artifacts]]` binds production's. */
export const NAMESPACE = "stratum";

/**
 * The remote production would hand out for `name`. Production code only reads
 * natively from a remote on `*.artifacts.cloudflare.net` over HTTPS
 * (`artifactsRepoNameFromRemote`); the simulator's remotes are
 * `http://127.0.0.1:<port>/...`, so the native path is given this form instead.
 */
export function productionRemote(name: string): string {
  return `https://sim.artifacts.cloudflare.net/git/${NAMESPACE}/${name}.git`;
}

export interface Simulator {
  /** The local binding, as the Worker's `env.ARTIFACTS` sees it (simulator remotes). */
  artifacts: ArtifactsNamespace;
  /**
   * The same binding with each repo's `info().remote` in production form
   * ({@link productionRemote}), for code that only accepts production remotes.
   * Refs read the way production reads them, and `listRefs` is answered; see
   * {@link productionShaped}.
   */
  productionShaped: ArtifactsNamespace;
  /**
   * Repo handles opened through {@link Simulator.productionShaped} and how many
   * of them were disposed. The simulator's own stubs cannot be disposed from
   * Node (see README.md), so this count is how a missed dispose shows up.
   */
  handles: { opened: number; disposed: number };
  /**
   * Every line Miniflare logged in this run: its own log, and workerd's
   * output (the Worker's console and the runtime's warnings), each prefixed
   * with its level.
   */
  log(): readonly string[];
  /**
   * Has the Worker `console.warn` `marker` and waits until the line reaches
   * {@link Simulator.log}: shows the log capture sees workerd's warnings.
   */
  warnThroughWorker(marker: string): Promise<void>;
  /** A new empty git work tree in the run's temporary directory. */
  workTree(label: string): Promise<WorkTree>;
  /** Stops workerd and the git backend and removes the run's temporary directory. */
  dispose(): Promise<void>;
}

// `/warn?m=<marker>` writes a warning through the Worker's console, for
// `warnThroughWorker`; anything else answers a fixed text.
const WORKER = `export default {
  fetch(request) {
    const marker = new URL(request.url).searchParams.get("m");
    if (marker) console.warn(marker);
    return new Response("artifacts simulator");
  },
};`;

/** Miniflare's log, kept in memory instead of printed. */
class CapturedLog extends Log {
  constructor(private readonly lines: string[]) {
    super(LogLevel.DEBUG);
  }
  protected override log(message: string): void {
    this.lines.push(message);
  }
}

/** Starts the simulator. Takes a few seconds: workerd and the git backend start here. */
export async function startSimulator(): Promise<Simulator> {
  const root = mkdtempSync(join(tmpdir(), "stratum-artifacts-sim-"));
  const lines: string[] = [];
  const mf = new Miniflare({
    enableDevRegistry: false,
    telemetry: { enabled: false },
    logRequests: false,
    log: new CapturedLog(lines),
    // workerd's stdout and stderr: the Worker's console, and the runtime's own
    // warnings (an RPC stub garbage-collected undisposed is one of them).
    handleStructuredLogs: ({ level, message }) => {
      lines.push(`[workerd ${level}] ${message}`);
    },
    resourcePersistencePath: join(root, "state"),
    workers: [
      {
        config: {
          name: "artifacts-sim",
          compatibilityDate: "2026-12-01",
          manifest: {
            mainModule: "worker.mjs",
            modulesRoot: root,
            modules: { "worker.mjs": { type: "esm", contents: WORKER } },
          },
          // What `[[artifacts]] binding = "ARTIFACTS" namespace = "stratum"` in
          // wrangler.toml becomes, kept local.
          env: { ARTIFACTS: { type: "artifacts", namespace: NAMESPACE, dev: { remote: false } } },
          exports: {},
        },
        dev: { rootPath: root, unsafeRegisterWorker: false },
      },
    ],
  });
  let bindings: Record<string, unknown>;
  try {
    bindings = await mf.getBindings();
  } catch (error) {
    await mf.dispose().catch(() => {});
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const artifacts = bindings.ARTIFACTS as ArtifactsNamespace;
  let trees = 0;
  const workTree = async (label: string) => {
    const dir = join(root, "work", `${++trees}-${label}`);
    mkdirSync(dir, { recursive: true });
    const tree = new WorkTree(dir, root);
    await tree.git(["init", "-q", "-b", "main"]);
    return tree;
  };
  let refReader: Promise<WorkTree> | undefined;
  // One read token per repo, minted on its first `listRefs`; the refs
  // themselves are read afresh on every call, so a later push is seen.
  const readAccess = new Map<string, Promise<{ remote: string; token: string }>>();
  const advertised = async (name: string) => {
    refReader ??= workTree("ls-remote");
    let access = readAccess.get(name);
    if (access === undefined) {
      access = (async () => {
        const repo = await artifacts.get(name);
        try {
          const [info, token] = await Promise.all([repo.info(), repo.createToken("read", 3600)]);
          return { remote: info.remote, token: token.plaintext };
        } finally {
          disposeRpc(repo);
        }
      })();
      readAccess.set(name, access);
    }
    const { remote, token } = await access;
    return (await refReader).lsRemote(remote, token);
  };
  const handles = { opened: 0, disposed: 0 };
  return {
    artifacts,
    productionShaped: productionShaped(artifacts, advertised, handles),
    handles,
    log: () => [...lines],
    async warnThroughWorker(marker) {
      const response = await mf.dispatchFetch(
        `http://artifacts-sim.local/warn?m=${encodeURIComponent(marker)}`,
      );
      await response.text();
      for (let tries = 0; tries < 100 && !lines.some((line) => line.includes(marker)); tries++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    workTree,
    async dispose() {
      try {
        await mf.dispose();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

/** A ref form production's `log` and `readFile` read as not found (SI-356). */
function productionRefusesRef(ref: string | undefined): boolean {
  return ref !== undefined && (ref.trim() === "HEAD" || ref.trim().startsWith("refs/"));
}

/**
 * The binding as production presents it to the read code:
 *
 * - each repo's `info().remote` is in production form ({@link productionRemote});
 * - `log` and `readFile` read `HEAD`, `refs/heads/<name>` and `refs/tags/<name>`
 *   as not found, as production does (SI-356). The simulator resolves them
 *   itself, which would hide a caller that forgot `toArtifactsRef`;
 * - `listRefs`, which the simulator lacks, is answered from the simulator's
 *   own ref advertisement, read with real `git ls-remote`
 *   (`advertised`), paged and sorted by full name as the binding documents.
 *
 * Only the calls the read code makes are passed through, so a new call the
 * code under test starts making shows up here as a missing method rather than
 * silently reaching the simulator unadapted. Every handle `get` opens, and
 * every one disposed, is counted in `handles`.
 */
function productionShaped(
  artifacts: ArtifactsNamespace,
  advertised: (name: string) => Promise<AdvertisedRef[]>,
  handles: { opened: number; disposed: number },
): ArtifactsNamespace {
  const unsupported = (method: string) => () => {
    throw new Error(`artifacts-sim: ${method} is not passed through the production-shaped binding`);
  };
  // One simulator stub per repo, shared by every handle `get` gives out. Each
  // stub reached from Node is a proxy whose every first method lookup is a
  // synchronous round trip to workerd, and it cannot be disposed from Node
  // anyway (see README.md); a fresh stub per handle made each read several
  // times slower and gained nothing.
  const stubs = new Map<string, Promise<ArtifactsRepo>>();
  return {
    create: unsupported("create"),
    list: unsupported("list"),
    delete: unsupported("delete"),
    import: unsupported("import"),
    async get(name) {
      let stub = stubs.get(name);
      if (stub === undefined) {
        stub = artifacts.get(name);
        stubs.set(name, stub);
        stub.catch(() => stubs.delete(name));
      }
      const repo = await stub;
      handles.opened++;
      const shaped = {
        name,
        info: async () => ({ ...(await repo.info()), remote: productionRemote(name) }),
        log: async (opts?: Parameters<ArtifactsRepo["log"]>[0]) =>
          productionRefusesRef(opts?.ref) ? [] : repo.log(opts),
        readCommit: (hash: string) => repo.readCommit(hash),
        readTree: (hash: string) => repo.readTree(hash),
        readBlob: (hash: string) => repo.readBlob(hash),
        readFile: async (args: { ref: string; path: string }) =>
          productionRefusesRef(args.ref) ? null : repo.readFile(args),
        listRefs: async (opts: { prefix?: string; limit?: number; cursor?: string } = {}) =>
          listRefsPage(await advertised(name), opts),
      };
      // Production code releases each stub when it is done (`disposeRpc`):
      // count it. The shared simulator stub is not released here; from Node
      // that would be a no-op anyway.
      const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
      if (dispose !== undefined) {
        Object.defineProperty(shaped, dispose, {
          value: () => {
            handles.disposed++;
          },
        });
      }
      return shaped as unknown as ArtifactsRepo;
    },
  };
}

/** One ref as `git ls-remote` gives it, with its peeled commit for an annotated tag. */
export interface AdvertisedRef {
  name: string;
  hash: string;
  peeledHash?: string;
}

/**
 * One `listRefs` page over `refs`, as the binding documents it: `prefix` must
 * start with `refs/`, `limit` is 1 to 100, refs are sorted by full name, and
 * `cursor` (here, the last name of the page) is set while more remain.
 */
function listRefsPage(
  refs: AdvertisedRef[],
  opts: { prefix?: string; limit?: number; cursor?: string },
): ArtifactsListRefsResult {
  const prefix = opts.prefix ?? "refs/";
  const limit = opts.limit ?? 100;
  if (!prefix.startsWith("refs/"))
    throw new Error("artifacts-sim: listRefs prefix must start with refs/");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("artifacts-sim: listRefs limit must be 1 to 100");
  }
  const matching = refs
    .filter((ref) => ref.name.startsWith(prefix))
    .filter((ref) => opts.cursor === undefined || ref.name > opts.cursor)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const page = matching.slice(0, limit);
  const last = page[page.length - 1];
  return {
    head: null,
    refs: page.map((ref): ArtifactsRef => {
      const kind = ref.name.startsWith("refs/heads/")
        ? "branch"
        : ref.name.startsWith("refs/tags/")
          ? "tag"
          : "other";
      return {
        name: ref.name,
        shortName: ref.name.replace(/^refs\/(heads|tags)\//, ""),
        kind,
        hash: ref.hash,
        ...(kind === "tag" ? { peeledHash: ref.peeledHash ?? null } : {}),
      };
    }),
    ...(matching.length > limit && last ? { cursor: last.name } : {}),
  };
}

/** The secret half of an Artifacts token (`<secret>?expires=<unix>`). */
function tokenSecret(token: string): string {
  return token.split("?", 1)[0] ?? "";
}

/** Refuses any remote that is not the local simulator, so git never leaves 127.0.0.1. */
function assertLocalRemote(remote: string): void {
  const url = new URL(remote);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    throw new Error(`artifacts-sim: refusing non-local remote ${url.origin}`);
  }
}

/** A git work tree driven by the real `git` binary. */
export class WorkTree {
  constructor(
    readonly dir: string,
    private readonly home: string,
  ) {}

  /**
   * Runs git in this work tree and answers its stdout. Async on purpose: the
   * simulator's git backend answers on this process's event loop, so a
   * synchronous child process would deadlock against it.
   *
   * @param extraEnv - Added to git's environment (used to pass credentials
   *   without putting them on the command line)
   */
  git(args: string[], extraEnv: Record<string, string> = {}): Promise<string> {
    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      // No system or user git config: fixed identity, no credential helpers.
      HOME: this.home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(this.home, "no-global-gitconfig"),
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Sim Author",
      GIT_AUTHOR_EMAIL: "author@sim.invalid",
      GIT_AUTHOR_DATE: "2026-12-01T12:00:00Z",
      GIT_COMMITTER_NAME: "Sim Author",
      GIT_COMMITTER_EMAIL: "author@sim.invalid",
      GIT_COMMITTER_DATE: "2026-12-01T12:00:00Z",
      // The simulator is on 127.0.0.1; never route it through a proxy.
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      ...extraEnv,
    };
    return new Promise((resolve, reject) => {
      const child = spawn("git", args, { cwd: this.dir, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`git ${args[0]} exited ${code}: ${stderr.trim()}`));
      });
    });
  }

  /** Writes a file (text or bytes), creating its directories. */
  write(path: string, content: string | Uint8Array): void {
    const full = join(this.dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }

  /** Stages everything and commits; answers the new commit's sha. */
  async commit(message: string): Promise<string> {
    await this.git(["add", "-A"]);
    await this.git(["commit", "-q", "-m", message]);
    return this.head();
  }

  async head(): Promise<string> {
    return (await this.git(["rev-parse", "HEAD"])).trim();
  }

  /**
   * The refs a simulator remote advertises (`git ls-remote`), each annotated
   * tag with the commit it peels to. The token goes to git as in {@link push}.
   */
  async lsRemote(remote: string, token: string): Promise<AdvertisedRef[]> {
    assertLocalRemote(remote);
    const basic = Buffer.from(`x:${tokenSecret(token)}`).toString("base64");
    const out = await this.git(["ls-remote", remote], {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    });
    const refs = new Map<string, AdvertisedRef>();
    const peeled = new Map<string, string>();
    for (const line of out.split("\n")) {
      const [hash, name] = line.split("\t");
      if (!hash || !name?.startsWith("refs/")) continue;
      if (name.endsWith("^{}")) peeled.set(name.slice(0, -3), hash);
      else refs.set(name, { name, hash });
    }
    for (const [name, hash] of peeled) {
      const ref = refs.get(name);
      if (ref) ref.peeledHash = hash;
    }
    return [...refs.values()];
  }

  /**
   * Clones a simulator remote into `into` (a new folder beside this work
   * tree) with `git clone`. The token goes to git as in {@link push}.
   */
  async clone(remote: string, token: string, into: string): Promise<void> {
    assertLocalRemote(remote);
    const basic = Buffer.from(`x:${tokenSecret(token)}`).toString("base64");
    await this.git(["clone", "-q", remote, join(dirname(this.dir), into)], {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    });
  }

  /**
   * Pushes `HEAD` to `main` on a simulator remote. The token goes to git as an
   * `http.extraHeader` through `GIT_CONFIG_*` environment variables, never on
   * the command line or in the URL.
   */
  async push(remote: string, token: string, refspec = "HEAD:refs/heads/main"): Promise<void> {
    assertLocalRemote(remote);
    const basic = Buffer.from(`x:${tokenSecret(token)}`).toString("base64");
    await this.git(["push", "-q", remote, refspec], {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    });
  }
}
