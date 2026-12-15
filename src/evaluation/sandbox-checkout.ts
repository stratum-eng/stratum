/**
 * Check a commit out inside a sandbox container, with git, instead of cloning
 * the repository into the Worker and writing it across file by file (SI-139).
 *
 * The sandbox evaluator and the post-merge check used to read the whole tree
 * into Worker memory (`readRepoFiles`) and hand every file to the container
 * through `writeFile`. A large repository could not be checked at all, binary
 * files needed a base64 round trip, and the Worker held the whole tree. Here
 * the Worker hands over only a short-lived, read-scoped token, and the
 * container fetches and checks out the pinned commit itself.
 *
 * The token never appears in a command, a URL or a log line. It goes into a
 * git credentials file through `writeFile` (whose content the binding does
 * not echo), git reads it from there, and the same command deletes the file
 * before it exits, whether the fetch worked or not, so it is gone before any
 * project command runs.
 */
import type { SandboxInstance } from "../types";

/**
 * Where the credentials file is staged, in the sandbox's working directory.
 * Removed by the checkout command itself, before it exits.
 */
export const CHECKOUT_CREDENTIALS_PATH = ".stratum-git-credentials";

/**
 * Files whose presence decides the install step (see `installCommandFor`).
 * The checkout reports which of these the commit has, so the Worker never
 * needs the tree to choose the install command.
 */
export const CHECKOUT_PROBE_FILES = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
] as const;

/** What to check out, and the token to fetch it with. */
export interface CheckoutTarget {
  /** The repository's https remote, with no credentials in it. */
  remote: string;
  /** A read-scoped token for `remote`. Written to a file, never into a command. */
  token: string;
  /** The full commit id to check out. */
  commit: string;
}

/** The outcome of a checkout run. `present` is set only when it succeeded. */
export interface CheckoutResult {
  exitCode: number;
  /** The command's own output, with the token never in it. */
  output: string;
  /** Which of {@link CHECKOUT_PROBE_FILES} the checked-out commit has. */
  present: ReadonlySet<string>;
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PRESENT_PREFIX = "stratum-present:";

/**
 * The remote as git should be given it, or an error saying why it cannot be.
 *
 * Only plain https remotes with no user, password, query or fragment are
 * accepted: the token travels in the credentials file, so a remote that
 * carries its own credentials is a mistake upstream, and anything that is not
 * https would send the token somewhere it was not meant for. The result is
 * single-quoted into a shell command, so a quote in it is refused too.
 */
function checkedRemote(remote: string): URL {
  let url: URL;
  try {
    url = new URL(remote);
  } catch {
    throw new Error("Checkout remote is not a valid URL");
  }
  if (url.protocol !== "https:") throw new Error("Checkout remote must use https");
  if (url.username !== "" || url.password !== "") {
    throw new Error("Checkout remote must not carry credentials");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new Error("Checkout remote must not have a query or fragment");
  }
  if (url.href.includes("'")) throw new Error("Checkout remote must not contain a quote");
  if (!isNamedPublicHost(url.hostname)) {
    throw new Error("Checkout remote must name a public host, not an address or a local name");
  }
  return url;
}

/**
 * Is `hostname` a DNS name that could be public? A repository remote is always
 * one (Stratum's own git host), so anything else is refused before the token
 * is staged: an IP literal of any kind (which is how loopback, private,
 * link-local and metadata addresses are written), `localhost`, a one-label
 * name, and the suffixes reserved for local or internal use. This cannot stop
 * a public name that resolves to a private address; the sandbox's network and
 * the fact that the remote comes from Stratum's own records, never a request,
 * are what cover that.
 */
function isNamedPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "" || host.startsWith("[") || host.includes(":")) return false; // IPv6
  if (/^[0-9.]+$/.test(host)) return false; // IPv4, any spelling WHATWG normalises
  if (/^0x[0-9a-f]+$/.test(host)) return false;
  if (!host.includes(".")) return false;
  const reserved = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".intranet"];
  if (host === "localhost" || reserved.some((suffix) => host.endsWith(suffix))) return false;
  return true;
}

/**
 * The credentials file git's `store` helper reads: one line naming the host
 * with the token as its password. The username is the one the Worker's own git
 * calls send (`makeAuth` in `git-ops.ts`).
 */
export function credentialsFileFor(remote: string, token: string): string {
  const url = checkedRemote(remote);
  return `https://x:${encodeURIComponent(token)}@${url.host}\n`;
}

/**
 * The one shell command that checks `commit` out into the working directory.
 *
 * Every branch is fetched rather than the commit alone, because a Git server
 * may refuse to serve a commit that is not a ref's tip by id. History is
 * fetched in the container, not the Worker, which is the point of SI-139.
 * `credential.helper=` first clears any helper the image configures, so only
 * the staged file is consulted, and redirects are not followed, so the fetch
 * goes only to the host that was checked (the store helper would not send the
 * token to another host anyway). The `trap` deletes that file however the
 * command ends (keeping the command's exit status, which a bare `rm` in an
 * EXIT trap replaces in dash), and the explicit `rm` deletes it before checkout, so nothing
 * that runs afterwards can read it. The checked-out commit is compared with
 * the one asked for, so a moved ref can never stand in for the pinned commit.
 */
export function checkoutCommandFor(remote: string, commit: string): string {
  const url = checkedRemote(remote);
  if (!COMMIT_ID.test(commit)) throw new Error("Checkout commit must be a full commit id");
  const creds = CHECKOUT_CREDENTIALS_PATH;
  const probes = CHECKOUT_PROBE_FILES.map(
    (file) => `if [ -f ${file} ]; then echo ${PRESENT_PREFIX}${file}; fi`,
  ).join("; ");
  return [
    `trap 'rc=$?; rm -f ${creds}; exit $rc' EXIT`,
    "export GIT_TERMINAL_PROMPT=0",
    "git init -q .",
    `git -c credential.helper= -c "credential.helper=store --file=$PWD/${creds}" -c http.followRedirects=false fetch -q --no-tags '${url.href}' '+refs/heads/*:refs/remotes/origin/*'`,
    `rm -f ${creds}`,
    `git -c advice.detachedHead=false checkout -q --detach ${commit}`,
    `test "$(git rev-parse HEAD)" = ${commit}`,
    // Braced, so the probes run only after a checkout that worked, and a
    // failure earlier in the chain is still the command's exit status.
    `{ ${probes}; }`,
  ].join(" && ");
}

/**
 * Checks `target.commit` out into the sandbox's working directory.
 *
 * Throws only when the inputs are unusable (a remote that is not plain https,
 * a commit that is not a full id) or the binding itself throws. A checkout
 * that ran and failed returns its exit code and output, for the caller to
 * report.
 */
export async function checkoutInSandbox(
  instance: SandboxInstance,
  target: CheckoutTarget,
  opts: { timeout: number },
): Promise<CheckoutResult> {
  const command = checkoutCommandFor(target.remote, target.commit);
  await instance.writeFile(
    CHECKOUT_CREDENTIALS_PATH,
    credentialsFileFor(target.remote, target.token),
  );
  const run = await instance.run(command, { timeout: opts.timeout });
  const lines = `${run.stdout}\n${run.stderr}`.split("\n");
  const present = new Set<string>();
  const output: string[] = [];
  for (const line of lines) {
    if (line.startsWith(PRESENT_PREFIX)) present.add(line.slice(PRESENT_PREFIX.length).trim());
    else if (line.trim() !== "") output.push(line);
  }
  // A belt to the credentials file's braces: git does not print a password,
  // but the output goes into a verdict's reason, so make sure.
  const joined = output.join("\n");
  const text = target.token === "" ? joined : joined.split(target.token).join("[redacted]");
  return {
    exitCode: run.exitCode,
    output: text,
    present: run.exitCode === 0 ? present : new Set(),
  };
}
