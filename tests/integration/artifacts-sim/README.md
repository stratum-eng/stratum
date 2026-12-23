# Artifacts simulator suite (SI-412, SI-417, SI-418, SI-425)

Tests the native read and diff code against Cloudflare's local Artifacts
simulator instead of our hand-written fake
(`tests/helpers/fake-artifacts-namespace.ts`). SI-412 was the first part of
SI-350 (diffs); SI-417 is the second (read paths, refs and disposal); SI-418
adds repo tokens and keeps the fake on production's side where the simulator
differs (see the table at the end).

```sh
npm run test:artifacts-sim
```

Runs in about 35 seconds: each file starts its own simulator, and most of the
time is the simulator's local git backend, which takes 50 to 150 ms per read.
It needs `git` on the PATH. It makes no network calls beyond 127.0.0.1 and
needs no Cloudflare credentials. It is not part of `npm test`,
`npm run test:integration` or CI: its files end in `.sim.ts`, and the root
Vitest config only includes `*.test.ts`.

## What it covers

`native-diff-parity.sim.ts` runs five cases. Each one:

1. creates a project repo through the binding,
2. pushes a fixture history to it with real `git` (three commits),
3. forks a workspace through `forkArtifactsRepo` (the helper the workspace
   routes use),
4. pushes the workspace's change with real `git`,
5. asks `getDiffBetweenReposNative` and `getDiffBetweenRepos` (the clone path)
   for the change diff, and requires the same answer, field for field, with the
   diff text byte-identical. It also checks that the shas the diff reports are
   the ones git pushed.

| Case | Change | Also checked |
| --- | --- | --- |
| Rename | `git mv docs/old-name.md docs/new-name.md` | fork point, `behindBy` 0, one commit |
| Binary | one binary file changed, one added (NUL and invalid UTF-8 bytes) | both paths name both files |
| Deleted file | `git rm src/legacy.ts`, plus an edit | both changes in the diff |
| Workspace behind its project | workspace edits one file; the project then gains two commits | `behindBy` 2, fork point is where it forked, the project's new changes are not in the diff |
| Submodule | `.gitmodules` and a gitlink at `vendor/lib` | both paths refuse with `SUBMODULES_UNSUPPORTED` and the same message; the native path answers itself and does not hand off to the clone path |

Binary files go through both paths as text, decoded with replacement
characters. The two answers match, so this suite does not change that
behavior.

`read-paths.sim.ts` (SI-417) pushes one fixture repository with real `git`
before its cases run: a linear `main` of six commits, a lightweight tag `v1.0`
and an annotated tag `v2.0`, a branch `feature/login`, a branch `no-policy`
without `.stratum/policy.yaml`, a branch `big-policy` whose policy file is
over the policy check's 64 KiB limit (`POLICY_CHECK_MAX_BYTES`), and a branch
`merged` with merges in its history (SI-425, below). Each case asks
a native reader (through the production-shaped binding) and the clone reader
it replaces (through the simulator's git smart HTTP) the same question and
requires the same answer. Where the clone path cannot take a ref at all (a
commit hash, `HEAD`), real `git` in the work tree that pushed the history is
the reference instead.

| Case | Native | Compared with |
| --- | --- | --- |
| Policy file present, absent, over the size limit | `loadPolicy` with `artifacts` (`readFilesAtBranchNative`) | `loadPolicy` without it (clones); the whole `EvalPolicy` must match |
| Repo view at `main`, `feature/login`, `v1.0`, `v2.0` | `readRepoViewNative` | `loadRepoView`: head, files, commits, README, `complete` |
| File content at the same refs, and a missing path | `getFileContent` with `artifacts` (`readFileBytesNative`) | `getFileContent` without it |
| Repo view and file content at a full commit hash | `readRepoViewNative`, `getFileContent` | `git rev-parse`, `ls-tree`, `log --first-parent`, `show` |
| Refs | `readRefsNative` (`listRefs`) | `readAdvertisedRefs` (the git handshake): branches, tags, the annotated tag's peeled commit |
| Branch listing | `listRepoBranches` with `artifacts`; no token is minted and no git request is made | `listRepoBranches` without it |
| Tag listing, one tag annotated | `listRepoTags` with `artifacts`, a detail cache and `resolveTagDetailsNative` | `listRepoTags` without them (clones); a second native listing is answered from `listRefs` and the cache alone |
| Commit log with a limit, on two branches | `getCommitLogPreferNative` | `getCommitLog`, and `git log -n` |
| Commit log with an offset | the binding's own first-parent `log({ ref, limit, offset })` through `withNativeRepo` and `toArtifactsRef` | `getCommitLog` sliced, and `git log --first-parent --skip -n` (`main` is linear) |
| Commit log on a history with merges (SI-425) | `getCommitLogPreferNative`; `walkCommitLogNative` at four limit and offset pages; `readRepoViewNative`'s commits | `getCommitLog` and the pinned order it gives (sliced for the pages), `loadRepoView`'s commits, and `git log --skip -n` (not first-parent) |
| Ref forms (SI-356) | `HEAD`, `refs/heads/main`, `main` and the hash; `refs/heads/feature/login`, `feature/login` and its hash; `refs/tags/<name>`, the bare name and the commit, for both tags | the same commit through `getCommitLogPreferNative` for every form; `readFilesAtBranchNative`, `readRepoViewNative` and `getFileContent` at `HEAD`, `refs/heads/feature/login` and `refs/tags/v2.0`, against `git` |
| Disposal | every case | see below |

Every case also checks, after it runs, that:

- nothing tried to fetch a host other than 127.0.0.1. `globalThis.fetch` is
  wrapped for the run: a native read that fell back would clone
  `https://sim.artifacts.cloudflare.net/...`, and that fetch is refused and
  recorded. The code under test's own "falling back" log lines are checked
  too;
- every repo handle the code under test opened through the binding in that
  case was disposed (counted by the production-shaped binding).

The last case checks the totals again, has the Worker write a warning through
its console to show that Miniflare's log capture sees workerd's warnings, and
requires that no captured line is the runtime's "RPC stub was not disposed"
warning. Miniflare's own log (`log`) and workerd's output
(`handleStructuredLogs`) are both captured; see `Simulator.log()`.

`main` is linear, and the merges are on their own branch, `merged`. Off `c3`
it has a side line of two commits whose dates fall between the branch's own,
merged in with `git merge --no-ff`, and then `main` merged in. That second
merge brings in `c4` to `c6`, which have the same date as `c1` to `c3` (every
commit on `main` does), so equal dates are ordered by the walk's tie rule
(the commit queued first goes first). The side commits are made on a detached
HEAD, so no extra branch is pushed. The binding's own `log` follows first
parents only, as our types document for production, so before SI-425 the
native readers left out the side commits and `c4` to `c6` while the clone
readers listed them. Now the native readers walk every parent
(`walkCommitLogNative`) and all three (native, clone, `git log`) agree.

Breaking a read on purpose makes these cases fail: reading the policy files
at `main` instead of the requested branch fails the absent and over-the-limit
policy cases; dropping `toArtifactsRef` from `readRepoViewNative` fails the
three ref-form cases; not disposing in `readNatively` fails the handle count; going back to the
binding's first-parent `log` in `getCommitLogPreferNative` and
`readRepoViewNative` fails the three SI-425 cases.

`tokens.sim.ts` (SI-418) covers repo tokens:

- A read token clones with real `git`; once `revokeToken` revokes it, the next
  clone is refused, and a fresh token clones again.
- One scenario runs against the simulator and against the fake
  (`tests/helpers/fake-artifacts-namespace.ts`), and the two answers must be
  equal, call for call: the token format and the fields `createToken` answers,
  the expiry, a read token fetching (HTTP Basic and Bearer) and refused a push
  (403), a write token pushing, another repo's token and no token refused
  (401), the TTL limits (`INVALID_TTL` below 60 or above 31,536,000 seconds),
  `revokeToken` by plaintext and by id (true, then false once revoked, false
  for an unknown id or another repo's token, `INVALID_INPUT` for an empty
  argument), git refusing each revoked token, and `listTokens` states. Git
  requests are compared by the HTTP status of the ref advertisement
  (`info/refs`), where both refuse a token. The simulator's own answers are
  also asserted, so a change in the simulator shows up as itself.

The simulator enforces revocation, scope and the repository a token belongs
to, so tokens are not a simulator-versus-production difference; the fake did
differ (see row 14 of the table below).

## How the simulator is run

`simulator.ts` starts Miniflare in the test process with one Worker bound to a
local `artifacts` binding (namespace `stratum`, `dev.remote: false`). This is
the same binding `[[artifacts]]` in `wrangler.toml` gives the app. Miniflare
runs workerd and a local git backend, and serves git smart HTTP at
`http://127.0.0.1:<port>/git/stratum/<repo>.git`. The test reaches the binding
through `mf.getBindings()`. The dev registry and telemetry are off. State
lives in one `mkdtemp` directory, which is removed when the run ends.

Versions used: miniflare 5.20261208.1 (pinned by wrangler 4.173.1), workerd
1.20261208.1, vitest 5.1.2, git 2.43.0.

Two other ways of running the simulator were not used:

- `@cloudflare/vitest-pool-workers` is not installed in this repository. With
  it, the code under test would run inside workerd. Here it runs in Node, as
  the rest of our tests do, and calls the binding through Miniflare's Node
  proxy.
- `wrangler`'s `getPlatformProxy` works too, but it sends a metrics request to
  `workers.cloudflare.com` unless `WRANGLER_SEND_METRICS=false`. When proxy
  variables are set, it also installs a process-wide fetch proxy agent, which
  would route the clone path's requests to 127.0.0.1 through that proxy.
  Miniflare on its own does neither.

`miniflare` is not in our `package.json`. It is installed as wrangler's pinned
dependency, so upgrading wrangler upgrades the simulator.

## Where the simulator differs from production

Three behaviours exist for each binding call: production's, the simulator's,
and our fake's (`tests/helpers/fake-artifacts-namespace.ts`), which most
Artifacts tests in the main suite run against. Where the simulator differs
from production, the fake follows production. Each row below has one test in
`tests/artifacts-fake-production-behaviour.test.ts`, under the same number,
that fails if the fake takes the simulator's behaviour; keep the table and
that file listing the same items.

Sources: "SDK notes" are the Artifacts SDK authors' notes of Dec 8 2026,
quoted in SI-350; "binding docs" is Cloudflare's Artifacts Workers binding
reference as of the 2026-12-17 SDK release; "workers-types" is `ArtifactsRepo`
in `@cloudflare/workers-types` 5.20261211.1; SI-356 is the reason
`toArtifactsRef` (`src/storage/native-reads.ts`) exists.

| # | Item | Simulator | Production (source) | Fake before SI-418 |
| --- | --- | --- | --- | --- |
| 1 | `HEAD` as a ref | `log`, `readFile` resolve it | not found (SDK notes; SI-356; `src/types.ts` for the tree listing). An omitted ref reads the default branch | resolved it |
| 2 | `refs/heads/<name>` | resolved | not found; the short name resolves (SDK notes; SI-356) | resolved it |
| 3 | `refs/tags/<name>`, bare tag names | both resolved | `refs/tags/...` not found (SI-356); a bare tag name resolves (binding docs, "branch, tag, or commit") | resolved both; an annotated tag name gave an empty log |
| 4 | `listRefs` | missing (SI-348) | present: sorted, paged, `peeledHash` for annotated tags (`src/types.ts`, binding docs) | missing |
| 5 | Recursive tree listing (`readTree(opts)`) | missing (SI-349) | present (binding docs, `src/types.ts`) | answered `null`, so readers walked |
| 6 | `readTree` with a commit hash | rejected | the commit's root tree; a blob or tag throws `INVALID_INPUT` (SDK notes, binding docs) | root tree; a blob gave `null`, a tag its tree |
| 7 | `readCommit` of a tree or blob | throws `INTERNAL_ERROR` | `null` (SDK notes, binding docs) | `null` |
| 8 | `log({ limit: 0 })` | throws `Invalid limit` | accepted (SDK notes); what it answers is not established, the fake answers `[]` | `[]` |
| 9 | Remote URL | `http://127.0.0.1:<port>/git/<ns>/<repo>.git` | `https://<account>.artifacts.cloudflare.net/git/<ns>/<repo>.git` (git protocol docs, workers-types) | production form |
| 10 | Annotated tag object | `readCommit` throws `INTERNAL_ERROR`, `readBlob` gives `null` | `readCommit` and `readBlob` give `null`, `readTree` throws `INVALID_INPUT` (binding docs) | `readCommit` gave the tagged commit |
| 11 | Short commit hash | not found | not established; the fake keeps the simulator's answer on purpose | not found |
| 12 | `log` first parents, `offset`, limit cap | first parents; `offset` past the end gives `[]`; caps `limit` at 1,000 | the same (binding docs, workers-types) | ignored `offset` |
| 13 | Disposal | stubs reach Node without `Symbol.dispose` | handles are disposable RPC stubs, and a disposed stub refuses calls (`src/types.ts`, workers-types, Workers RPC docs) | not disposable |
| 14 | Tokens | as production (see `tokens.sim.ts`) | `art_v2_x_<40 hex>?expires=`, read or write scope, Basic or Bearer, TTL 60 to 31,536,000 s (default 86,400), `revokeToken`, `listTokens`, ISO `expiresAt` (git protocol and authentication docs, workers-types) | `art_v1_`, scope and TTL ignored, one hour, no revocation or expiry, numeric `expiresAt` |
| 15 | Missing objects and repos | `null`; `get` throws `NOT_FOUND` | the same (`src/types.ts`, workers-types); wording not established | `null`; `get` threw without a code |

Rows that are not binding behaviour, and so have no fake test: where the code
runs (Node, not workerd), speed, and what is not exercised; see below.

`src/types.ts` declares `createToken`'s `expiresAt` as a number, while
workers-types and the simulator answer an ISO string; nothing in `src` reads
it. It also does not declare `revokeToken` or `listTokens`, which nothing in
`src` calls.

### Details and adaptations


- **Remote URLs.** The simulator's remotes are
  `http://127.0.0.1:<port>/git/<namespace>/<repo>.git`. Production's are
  `https://<account>.artifacts.cloudflare.net/git/<namespace>/<repo>.git`.
  `artifactsRepoNameFromRemote` only accepts the production form. This is
  deliberate: a token minted from the name must never go to a non-Artifacts
  host. As a result, the native path refuses a simulator remote and falls
  back.
  - Adaptation: the native path is given `productionShaped`, the same binding
    with each repo's `info().remote` reported as
    `https://sim.artifacts.cloudflare.net/...`, and production-form remotes.
    The wrapper passes through only the calls the native reads make (`get`,
    `info`, `log`, `readCommit`, `readTree`, `readBlob`, `readFile`,
    `listRefs`, and releasing the handle). Any other call throws. As a result,
    the check in `readNatively` that the repo's `info().remote` matches the
    remote it was asked for is not really exercised here: it compares the
    wrapper's answer with itself.
  - The clone path is given the simulator's own `http://127.0.0.1` remotes and
    tokens unchanged, so it really clones over git smart HTTP. Production
    clones over HTTPS. The Artifacts operation meter (`fetchArtifactsGit`)
    does not count these clones, because the host is not an Artifacts host.
- **Tokens.** Simulator tokens look like `art_v2_x_<40 hex>?expires=<unix>`,
  the format Cloudflare's git protocol docs give for production. Our code
  only uses the part before `?` (HTTP Basic password), as in production. The
  simulator does enforce tokens: a push or `ls-remote` without a token, or
  with another repo's token, is refused, a `read` token cannot push, and a
  revoked token is refused (`tokens.sim.ts`).
- **Where the code runs.** The code under test runs in Node, not in a workerd
  isolate, so the 128 MB isolate limit and Workers' outbound `fetch` rules are
  not simulated. Calls to the binding cross Miniflare's Node-to-workerd proxy
  instead of a Worker binding.
- **Missing objects and repos.** `readCommit`, `readTree` and `readBlob`
  return `null` for an object the store lacks, as our types expect. `get` on a
  repo that does not exist throws `Repository not found` (code `NOT_FOUND`).
  `fork` onto a name that exists throws `repo already exists`. Production's
  codes are in `@cloudflare/workers-types`; its wording was not compared.

- **Ref forms.** The simulator's `log` and `readFile` resolve `HEAD`,
  `refs/heads/<name>`, `refs/tags/<name>` and bare tag names themselves.
  Production reads `HEAD` and `refs/...` as not found (SI-356, the reason
  `toArtifactsRef` exists). Left alone, the simulator would hide a reader that
  forgot `toArtifactsRef`.
  - Adaptation: `productionShaped`'s `log` answers `[]` and its `readFile`
    answers `null` for `HEAD` and any `refs/...` ref, as production does. One
    case checks both halves: the simulator itself resolves `refs/heads/main`,
    and the production-shaped binding does not. Bare tag names are passed
    through: Cloudflare's binding docs say `log` and `readFile` take a
    "branch, tag, or commit".
- **`listRefs`.** The simulator has no `listRefs` (SI-348), so without help
  every native branch and tag listing, and `toArtifactsRef` for
  `refs/tags/<name>`, would fall back to the git handshake or leave the ref
  unresolved.
  - Adaptation: `productionShaped` answers `listRefs` from the simulator's own
    refs, read with real `git ls-remote` on every call (with one read token
    per repo): names, oids, and each annotated tag's peeled commit from its
    `^{}` line, sorted by full name and paged with a cursor as the binding
    documents (`prefix` must start with `refs/`, `limit` 1 to 100). `head` is
    always `null`; nothing under test reads it. So the listing code is tested
    on real refs, but the transport is the handshake, not Artifacts'
    `listRefs`.
- **Annotated tag objects.** `readCommit` on a tag object (or on a tree or
  blob) throws `An internal error occurred.` rather than answering `null`, and
  `readBlob` on a tag object answers `null`. So `resolveTagDetailsNative`
  never resolves an annotated tag here: `resolveOneTag`'s throw is caught and
  the tag is left out, which is how the listing code treats a tag it cannot
  read. Cloudflare's binding docs give production's answer: `readCommit` is
  `null` for a tag, tree or blob.
  - Adaptation: the native tag listing is given an HTTP client that sends a
    clone of the production-form remote to the simulator (same repo, same
    path), so the listing's own clone step runs for real and stores the tag
    in the detail cache. The case checks that the resolver resolved nothing,
    that the clone ran, and that a second listing needs no clone.
- **Short hashes.** `log` and `readFile` answer `[]` and `null` for an
  abbreviated commit hash; only full hashes resolve. `toArtifactsRef` passes
  short hashes through unchanged, so the result is "not found". Not part of a
  case.
- **`log` limits.** `log({ limit: 0 })` throws `Invalid limit: must be a
  positive integer.` An `offset` past the end answers `[]`. The log follows
  first parents only, as our types document for production. `log` from a full
  commit hash reads that commit's own first-parent chain, which is how
  `walkCommitLogNative` reads a merge's side line.
- **Disposal.** The simulator's repo stubs reach Node through Miniflare's
  proxy, which answers `undefined` for every symbol property, so
  `Symbol.dispose` on them is not there and `disposeRpc` does nothing. A stub
  is released in workerd only when Node garbage-collects its proxy, and
  workerd would warn about it only when workerd later garbage-collects the
  stub. So within a run the "not disposed" warning cannot show up, whatever
  the code under test does.
  - Adaptation: the production-shaped binding counts the handles it gives
    out and the ones disposed, and each case requires the two to match. The
    log check is kept, with a canary warning to show the capture works, so a
    simulator that does surface the warning will fail the suite. The binding
    also hands every handle for a repo the same simulator stub: each proxied
    stub costs a synchronous round trip per first method lookup, and cannot be
    released from Node anyway.
- **Speed.** Each binding read takes 50 to 150 ms (`log` about 110 ms,
  `readFile` about 140 ms, `readCommit` about 65 ms, `info` under 15 ms), and
  the simulator serves them one at a time. The ref-form cases therefore run
  every reader only at one form per kind of conversion and the cheapest
  reader (`getCommitLogPreferNative`, one `log`) at every form.
- **Tree listing.** The simulator has neither `readTreeAtPath` nor the
  `readTree` listing overload (SI-349), so `listTreeNative` walks the tree
  folder by folder (it logs the listing method as `none`). The recursive
  listing itself is not exercised.
- **Not exercised.** `import`, event subscriptions, jurisdictions, and
  namespace limits.

No production-only binding call was needed beyond `listRefs` above. The fake
is used in this suite only by `tokens.sim.ts`, to compare its token answers
with the simulator's.
