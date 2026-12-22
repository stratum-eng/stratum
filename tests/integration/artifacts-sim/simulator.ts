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
import { Miniflare } from "miniflare";
import { disposeRpc } from "../../../src/storage/rpc-dispose";
import type { ArtifactsNamespace, ArtifactsRepo } from "../../../src/types";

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
   */
  productionShaped: ArtifactsNamespace;
  /** A new empty git work tree in the run's temporary directory. */
  workTree(label: string): Promise<WorkTree>;
  /** Stops workerd and the git backend and removes the run's temporary directory. */
  dispose(): Promise<void>;
}

const WORKER = `export default { fetch() { return new Response("artifacts simulator"); } };`;

/** Starts the simulator. Takes a few seconds: workerd and the git backend start here. */
export async function startSimulator(): Promise<Simulator> {
  const root = mkdtempSync(join(tmpdir(), "stratum-artifacts-sim-"));
  const mf = new Miniflare({
    enableDevRegistry: false,
    telemetry: { enabled: false },
    logRequests: false,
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
  return {
    artifacts,
    productionShaped: productionShaped(artifacts),
    async workTree(label) {
      const dir = join(root, "work", `${++trees}-${label}`);
      mkdirSync(dir, { recursive: true });
      const tree = new WorkTree(dir, root);
      await tree.git(["init", "-q", "-b", "main"]);
      return tree;
    },
    async dispose() {
      try {
        await mf.dispose();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

/**
 * The binding, with each repo's `info().remote` reported in production form.
 * Only the calls the native diff makes are passed through, so a new call the
 * code under test starts making shows up here as a missing method rather than
 * silently reaching the simulator unadapted.
 */
function productionShaped(artifacts: ArtifactsNamespace): ArtifactsNamespace {
  const unsupported = (method: string) => () => {
    throw new Error(`artifacts-sim: ${method} is not passed through the production-shaped binding`);
  };
  return {
    create: unsupported("create"),
    list: unsupported("list"),
    delete: unsupported("delete"),
    import: unsupported("import"),
    async get(name) {
      const repo = await artifacts.get(name);
      const shaped = {
        name,
        info: async () => ({ ...(await repo.info()), remote: productionRemote(name) }),
        log: (opts?: Parameters<ArtifactsRepo["log"]>[0]) => repo.log(opts),
        readCommit: (hash: string) => repo.readCommit(hash),
        readTree: (hash: string) => repo.readTree(hash),
        readBlob: (hash: string) => repo.readBlob(hash),
      };
      // Production code releases each stub when it is done (`disposeRpc`);
      // pass that through to the simulator's stub.
      const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
      if (dispose !== undefined) {
        Object.defineProperty(shaped, dispose, { value: () => disposeRpc(repo) });
      }
      return shaped as unknown as ArtifactsRepo;
    },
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
