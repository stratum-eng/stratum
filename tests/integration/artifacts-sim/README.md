# Artifacts simulator suite (SI-412)

Tests the native read and diff code against Cloudflare's local Artifacts
simulator instead of our hand-written fake
(`tests/helpers/fake-artifacts-namespace.ts`). This is the first part of
SI-350.

```sh
npm run test:artifacts-sim
```

Runs in about 10 seconds. It needs `git` on the PATH. It makes no network
calls beyond 127.0.0.1 and needs no Cloudflare credentials. It is not part of
`npm test`, `npm run test:integration` or CI: its files end in `.sim.ts`, and
the root Vitest config only includes `*.test.ts`.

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

## Where the simulator differs from production (what this part hits)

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
    The wrapper passes through only the calls the native diff makes (`get`,
    `info`, `log`, `readCommit`, `readTree`, `readBlob`, and releasing the
    stub). Any other call throws. As a result, the check in `readNatively`
    that the repo's `info().remote` matches the remote it was asked for is not
    really exercised here: it compares the wrapper's answer with itself.
  - The clone path is given the simulator's own `http://127.0.0.1` remotes and
    tokens unchanged, so it really clones over git smart HTTP. Production
    clones over HTTPS. The Artifacts operation meter (`fetchArtifactsGit`)
    does not count these clones, because the host is not an Artifacts host.
- **Tokens.** Simulator tokens look like `art_v2_...?expires=...`. Our code
  only uses the part before `?` (HTTP Basic password), as in production. The
  simulator does enforce tokens: a push or `ls-remote` without a token, or
  with another repo's token, is refused, and a `read` token cannot push.
  Production's token format and limits were not compared.
- **Where the code runs.** The code under test runs in Node, not in a workerd
  isolate, so the 128 MB isolate limit and Workers' outbound `fetch` rules are
  not simulated. Calls to the binding cross Miniflare's Node-to-workerd proxy
  instead of a Worker binding.
- **Missing objects and repos.** `readCommit`, `readTree` and `readBlob`
  return `null` for an object the store lacks, as our types expect. `get` on a
  repo that does not exist throws `Repository not found`. `fork` onto a name
  that exists throws `repo already exists`. Production's wording was not
  compared, and these cases are not exercised by the five parity cases.
- **Not exercised.** `import`, `listRefs`, `readTreeAtPath`, event
  subscriptions, jurisdictions, and namespace limits are not used by this part.

No production-only binding call was needed: every call the native diff and the
fork make is answered by the simulator, so the fake is not used anywhere in
this suite.
