import git from "isomorphic-git";
import { type AppError, ExternalServiceError } from "../utils/errors";
import { FLUSH_PKT, ZERO_OID, encodePktLine, parseReportStatus } from "../utils/git-protocol";
import type { Logger } from "../utils/logger";
import { type Result, err, fromPromise, ok } from "../utils/result";
import { type DeepenFetch, type NodeFS, createHttpClient, withTimeout } from "./git-ops";

type HttpClient = ReturnType<typeof createHttpClient>;

/**
 * Pushing a change to GitHub, sending only what GitHub lacks (SI-95).
 *
 * isomorphic-git's `push` decides what to send by walking back from the tip
 * until it meets a commit the remote ADVERTISES, i.e. a ref tip. A workspace
 * fork's history shares commits with GitHub (layer mode syncs GitHub's commits
 * in under their own SHAs), but once GitHub's `main` has moved past the commit
 * the workspace was forked from, no advertised tip is in that history: the
 * walk runs to the root and every object the repository ever had is packed and
 * uploaded. Its thin-pack skip never applies to our clones either, so even the
 * good case sends the change commit's entire tree. Measured on this
 * repository: 37.5 MB and ~16 s for a one-file change.
 *
 * This walks back from the tip itself and stops at commits GitHub already has,
 * which it knows from the advertisement or asks GitHub about (`remoteHas`).
 * Every object reachable from those commits is on GitHub (a commit is only
 * there with its history), so the pack holds the change's own commits and the
 * trees and blobs their trees do not share with them, and nothing else. That
 * lets the caller clone shallow: the walk only needs the window from the tip
 * to the first commits GitHub has, and deepens the clone when it falls short.
 *
 * Anything it cannot settle comes back as `needs-full-history` rather than a
 * guess, and the caller falls back to the full clone and isomorphic-git's own
 * push. GitHub checks every push for connectivity, so a pack missing an object
 * is refused, not stored broken; that refusal comes back as `rejected`.
 */

/** Whether the remote holds a commit: `unknown` when it could not be asked. */
export type RemoteHas = (oid: string) => Promise<"yes" | "no" | "unknown">;

export type GitHubPushFailure =
  /** The walk could not be settled from this clone; push from full history instead. */
  | { kind: "needs-full-history"; reason: string }
  /** The remote answered and refused the update or the pack. Nothing moved. */
  | { kind: "rejected"; reason: string }
  /** The push could not be made or its answer read (network, auth, timeout). */
  | { kind: "error"; error: AppError };

export interface GitHubPushStats {
  /** Commits packed: the change's own, the ones GitHub did not have. */
  commits: number;
  /** Objects packed, commits included. */
  objects: number;
  /** Size of the pack sent. */
  bytes: number;
  /** Times GitHub was asked whether it holds a commit. */
  remoteChecks: number;
  /** Rounds of deepening the clone needed. */
  deepenRounds: number;
  /** The remote ref already pointed at the tip, so nothing was sent. */
  upToDate: boolean;
}

/** More of a change's own commits than this, and the full push is no slower. */
export const MAX_PUSH_COMMITS = 200;
/** Questions to GitHub before giving up on settling the walk. */
export const MAX_REMOTE_CHECKS = 25;
/** How far the clone may be deepened, in commits from the tip. */
export const MAX_PUSH_DEPTH = 400;
/** Same budget as `pushBranchToRemote`. */
const PUSH_TIMEOUT_MS = 30_000;

class NeedsDeeper {
  constructor(readonly oid: string) {}
}
class Unsettled {
  constructor(readonly reason: string) {}
}

async function readShallow(fs: NodeFS, dir: string): Promise<Set<string>> {
  const gitdir = `${dir === "/" ? "" : dir}/.git`;
  const file = await fromPromise(fs.promises.readFile(`${gitdir}/shallow`, { encoding: "utf8" }));
  if (!file.success) return new Set();
  return new Set(
    String(file.data)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

/**
 * The commits to send, newest first, and the commits GitHub already has that
 * they stand on. Throws {@link NeedsDeeper} at the clone's shallow edge and
 * {@link Unsettled} when the limits are reached.
 */
async function walkToRemote(
  fs: NodeFS,
  dir: string,
  tip: string,
  advertised: ReadonlySet<string>,
  remoteHas: RemoteHas,
  answers: Map<string, boolean>,
  counters: { remoteChecks: number },
): Promise<{ commits: string[]; frontier: Set<string> }> {
  const shallow = await readShallow(fs, dir);
  const commits: string[] = [];
  const frontier = new Set<string>();
  const seen = new Set<string>();
  const stack = [tip];
  while (stack.length > 0) {
    const oid = stack.pop() as string;
    if (seen.has(oid)) continue;
    seen.add(oid);
    if (advertised.has(oid)) {
      frontier.add(oid);
      continue;
    }
    // The tip is the change's own evaluated commit; GitHub has it only if it
    // was pushed before, and then it is advertised. Asking would cost a round
    // trip on every promotion to learn nothing.
    if (oid !== tip) {
      let has = answers.get(oid);
      if (has === undefined) {
        if (counters.remoteChecks >= MAX_REMOTE_CHECKS) {
          throw new Unsettled(`asked GitHub about ${MAX_REMOTE_CHECKS} commits without settling`);
        }
        counters.remoteChecks += 1;
        const answer = await remoteHas(oid);
        if (answer === "unknown") throw new Unsettled(`could not ask GitHub about ${oid}`);
        has = answer === "yes";
        answers.set(oid, has);
      }
      if (has) {
        frontier.add(oid);
        continue;
      }
    }
    // A boundary commit's parents are not in the clone: what lies beyond it
    // is unknown, so the window has to grow before the walk can go on.
    if (shallow.has(oid)) throw new NeedsDeeper(oid);
    const { commit } = await git.readCommit({ fs, dir, oid });
    commits.push(oid);
    if (commits.length > MAX_PUSH_COMMITS) {
      throw new Unsettled(`more than ${MAX_PUSH_COMMITS} commits GitHub does not have`);
    }
    for (const parent of commit.parent) stack.push(parent);
  }
  return { commits, frontier };
}

/** Every tree and blob reachable from `treeOid`, into `into`. */
async function addWholeTree(
  fs: NodeFS,
  dir: string,
  treeOid: string,
  into: Set<string>,
): Promise<void> {
  if (into.has(treeOid)) return;
  into.add(treeOid);
  const { tree } = await git.readTree({ fs, dir, oid: treeOid });
  for (const entry of tree) {
    if (entry.type === "blob") into.add(entry.oid);
    else if (entry.type === "tree") await addWholeTree(fs, dir, entry.oid, into);
    // A submodule ("commit") entry names another repository's commit: neither
    // side holds it here, and git never packs it.
  }
}

/** The trees and blobs under `treeOid` the remote lacks, into `send`. */
async function addMissingTree(
  fs: NodeFS,
  dir: string,
  treeOid: string,
  remote: ReadonlySet<string>,
  send: Set<string>,
): Promise<void> {
  // An unchanged subtree has the same oid on both sides: skip it whole.
  if (remote.has(treeOid) || send.has(treeOid)) return;
  send.add(treeOid);
  const { tree } = await git.readTree({ fs, dir, oid: treeOid });
  for (const entry of tree) {
    if (entry.type === "blob") {
      if (!remote.has(entry.oid)) send.add(entry.oid);
    } else if (entry.type === "tree") {
      await addMissingTree(fs, dir, entry.oid, remote, send);
    }
  }
}

function basicAuth(token: string): string {
  return `Basic ${btoa(`x-access-token:${token}`)}`;
}

async function readAll(body: AsyncIterableIterator<Uint8Array> | undefined): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  if (body) for await (const chunk of body) chunks.push(chunk);
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function* once(bytes: Uint8Array): AsyncIterableIterator<Uint8Array> {
  yield bytes;
}

/**
 * Push `localRef`'s tip to `remoteRef` on a GitHub repository, sending only
 * the objects GitHub does not already have. See the module comment.
 *
 * The ref update names the remote's current value as its old value, so a
 * concurrent update of `remoteRef` is refused (`rejected`) rather than
 * overwritten; the update is otherwise unconditional, as a force-push is.
 */
export async function pushMissingToGitHub(
  fs: NodeFS,
  dir: string,
  opts: {
    url: string;
    remoteRef: string;
    localRef: string;
    token: string;
    remoteHas: RemoteHas;
    /** Fetches more history into the clone; without it a shallow edge falls back. */
    deepen?: DeepenFetch;
    /** The clone's starting window, so deepening can double it. */
    startDepth?: number;
  },
  logger: Logger,
  httpClient: HttpClient = createHttpClient(),
): Promise<Result<GitHubPushStats, GitHubPushFailure>> {
  const fail = (failure: GitHubPushFailure) => err(failure);
  const gitError = (message: string, cause: unknown) =>
    fail({
      kind: "error",
      error: new ExternalServiceError("Git", message, cause instanceof Error ? cause : undefined),
    });

  const tipResult = await fromPromise(git.resolveRef({ fs, dir, ref: opts.localRef }));
  if (!tipResult.success) return gitError("Failed to resolve local tip", tipResult.error);
  const tip = tipResult.data;

  const info = await fromPromise(
    withTimeout(
      git.getRemoteInfo2({
        http: httpClient,
        url: opts.url,
        forPush: true,
        // receive-pack has no protocol v2; asking for it gets a v0 answer
        // without the service line, which isomorphic-git cannot read.
        protocolVersion: 1,
        onAuth: () => ({ username: "x-access-token", password: opts.token }),
      }),
      PUSH_TIMEOUT_MS,
      "pushMissingToGitHub: discovery",
    ),
  );
  if (!info.success) return gitError("Failed to read GitHub's refs", info.error);
  const refs = info.data.refs ?? [];
  const advertised = new Set(refs.map((r) => r.oid));
  const old = refs.find((r) => r.ref === opts.remoteRef)?.oid ?? ZERO_OID;

  const stats: GitHubPushStats = {
    commits: 0,
    objects: 0,
    bytes: 0,
    remoteChecks: 0,
    deepenRounds: 0,
    upToDate: old === tip,
  };
  if (old === tip) return ok(stats);

  // Walk, growing the clone each time the walk reaches its shallow edge.
  const answers = new Map<string, boolean>();
  let window = Math.max(1, opts.startDepth ?? 1);
  let walked: { commits: string[]; frontier: Set<string> } | undefined;
  while (walked === undefined) {
    try {
      walked = await walkToRemote(fs, dir, tip, advertised, opts.remoteHas, answers, stats);
    } catch (thrown) {
      if (thrown instanceof Unsettled) {
        return fail({ kind: "needs-full-history", reason: thrown.reason });
      }
      if (!(thrown instanceof NeedsDeeper)) {
        return gitError("Failed to walk the change's history", thrown);
      }
      if (opts.deepen === undefined || window >= MAX_PUSH_DEPTH) {
        return fail({
          kind: "needs-full-history",
          reason: `history beyond ${thrown.oid} is not in the clone (window ${window})`,
        });
      }
      const next = Math.min(window * 2, MAX_PUSH_DEPTH);
      const deepened = await opts.deepen(next - window);
      if (!deepened.success) return fail({ kind: "error", error: deepened.error });
      window = next;
      stats.deepenRounds += 1;
    }
  }

  // What GitHub has: everything under the trees of the commits the walk
  // stopped at. Each is a parent of a commit in the clone, so it is in the
  // clone too, unless it is an advertised tip the change does not descend from
  // (then it is not a parent, and it was never reached).
  const remote = new Set<string>();
  const send = new Set<string>();
  const objects = await fromPromise(
    (async () => {
      for (const oid of walked.frontier) {
        const { commit } = await git.readCommit({ fs, dir, oid });
        await addWholeTree(fs, dir, commit.tree, remote);
      }
      for (const oid of walked.commits) {
        send.add(oid);
        const { commit } = await git.readCommit({ fs, dir, oid });
        await addMissingTree(fs, dir, commit.tree, remote, send);
      }
      return git.packObjects({ fs, dir, oids: [...send] });
    })(),
  );
  if (!objects.success) return gitError("Failed to pack the change's objects", objects.error);
  const packfile = objects.data.packfile;
  if (packfile === undefined) return gitError("Packing returned no packfile", undefined);
  stats.commits = walked.commits.length;
  stats.objects = send.size;
  stats.bytes = packfile.byteLength;

  const caps = info.data.capabilities;
  const wanted = ["report-status", ...("side-band-64k" in caps ? ["side-band-64k"] : [])];
  const command = encodePktLine(`${old} ${tip} ${opts.remoteRef}\0${wanted.join(" ")}\n`);
  const body = new Uint8Array(command.byteLength + FLUSH_PKT.byteLength + packfile.byteLength);
  body.set(command, 0);
  body.set(FLUSH_PKT, command.byteLength);
  body.set(packfile, command.byteLength + FLUSH_PKT.byteLength);

  const posted = await fromPromise(
    withTimeout(
      (async () => {
        const response = await httpClient.request({
          url: `${opts.url}/git-receive-pack`,
          method: "POST",
          headers: {
            "content-type": "application/x-git-receive-pack-request",
            accept: "application/x-git-receive-pack-result",
            authorization: basicAuth(opts.token),
            "user-agent": "git/isomorphic-git stratum",
          },
          body: once(body),
        });
        return { status: response.statusCode, body: await readAll(response.body) };
      })(),
      PUSH_TIMEOUT_MS,
      "pushMissingToGitHub: receive-pack",
    ),
  );
  if (!posted.success) return gitError("Failed to push to GitHub", posted.error);
  if (posted.data.status < 200 || posted.data.status >= 300) {
    return gitError(`GitHub answered the push with HTTP ${posted.data.status}`, undefined);
  }
  const report = parseReportStatus(posted.data.body);
  if (!report.success) return fail({ kind: "error", error: report.error });
  if (report.data.unpack !== "ok") {
    return fail({ kind: "rejected", reason: `unpack: ${report.data.unpack}` });
  }
  const refResult = report.data.results.find((r) => r.ref === opts.remoteRef);
  if (refResult === undefined || !refResult.ok) {
    return fail({ kind: "rejected", reason: refResult?.reason ?? "no status for the ref" });
  }
  logger.debug("Pushed only what GitHub lacked", { remoteRef: opts.remoteRef, ...stats });
  return ok(stats);
}
