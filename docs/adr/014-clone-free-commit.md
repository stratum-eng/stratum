# ADR 014: Clone-Free Commits and Squash Merges

## Status

Proposed, 2026-12-22. Answers SI-46 ("Spike: clone-free commit and squash
merge with native reads plus a thin pack"). Decision: **go, conditional on one
staging test** (Test A below). The prototype is
`src/storage/clone-free-commit.ts`; no route calls it.

## Context

### How commits and merges are made today

- **Workspace commit** (`POST /workspaces/:name/commit`, the `stratum_commit`
  tool): clone the workspace repo into a memory filesystem, write the files,
  `git.commit`, then push with isomorphic-git (`commitAndPush` in
  `src/storage/git-ops.ts`).
- **Squash merge** (`squashMerge`): clone the project, fetch the workspace,
  list every file on both sides, copy changed files into the work tree, commit,
  push.
- **ADR 004 staged-tree path** (behind the `repo-do-enabled` flag): after each
  workspace commit, `stageWorkspaceTree` writes every object reachable from the
  tip tree (all trees and all blobs) to R2 and to the repo Durable Object.
  `batchMergeStagedTrees` then places those objects in a warm clone of the
  project held by the Durable Object, synthesizes a commit, runs an
  isomorphic-git three-way merge and pushes.

Every path holds a clone in a 128 MB isolate. isomorphic-git's push writes
whole, undeltified objects (its `_pack` has no delta step), so today's pushes
are already neither thin nor delta-compressed.

### What exists to build on

- Native reads through the Artifacts binding: `readTree(hash)`,
  `readBlob(hash)`, `readCommit`, `log` (`src/types.ts`), and the tree
  comparison from SI-41 (`compareTrees` in `src/storage/native-diff.ts`), which
  reads only folders whose ids differ.
- Real git object encoding (`src/storage/git-objects.ts`).
- A hand-built receive-pack v1 request already runs in production:
  `pushRefWithoutObjects` in `git-ops.ts` (SI-211) sends
  `<zeros> <oid> <ref>\0report-status`, a flush-pkt and an empty pack, and
  reads the report-status back.

### What the prototype does

`buildCloneFreeCommit(reader, input)`:

1. Takes a tree reader (`readTree(hash)`, the binding's own method), the base
   commit and its root tree, a ref, and a map of path → write or delete.
2. Reads only the base folders on changed paths, one `readTree` each, and
   never a blob.
3. Encodes the new blobs, every folder on a changed path up to the root (in
   git's entry order), and one commit whose parent is the base.
4. Writes a version 2 pack of whole, zlib-deflated objects, and a receive-pack
   v1 request: one command `<base commit> <new commit> <ref>` with
   `report-status`, a flush-pkt, the pack. The old oid is required; the
   request cannot be built without it, so the remote moves the ref only if it
   still holds the base.
5. Refuses before reading anything: `..`, a leading `/`, empty or `.`
   segments, a NUL byte, anything inside `.git` in any case (the commit route's
   `pathProblem` plus two rules), paths deeper than 64. It refuses writing over
   a folder or a submodule, writing under a file the same commit does not
   delete, deleting a path that is not a file, a change that leaves the tree
   as it is, more than 2,000 folder reads, a file over 32 MiB, and a request
   over 50,000 objects or 32 MiB (a parameter, never above Artifacts' 64 MiB),
   checked while the objects are built rather than after. It never sees a
   token: the caller sends the body.

`tests/clone-free-commit.test.ts` checks it two ways. Against the in-memory
fake Artifacts repo: root tree oids equal what git writes for the same tree,
object and read counts, refusals, and the request parsed back with
`parseReceivePackRequest`, `packObjectCount` and `scanPack`. Against real git
(skipped where `git` is missing): real git builds the base repo and answers the
folder reads (`git ls-tree`), the request goes through
`git receive-pack --stateless-rpc`, which answers `unpack ok` and
`ok refs/heads/main`; `git fsck --strict` passes; the tree equals
`git write-tree` after the same edits through git's index; and a second request
built on the now stale base gets `ng refs/heads/main` with the ref unchanged.

## The four questions

### 1. Does Artifacts accept a thin pack whose bases live only in the target repo?

**Unverified. The docs do not say, and the prototype does not need it.**

What Cloudflare's docs say (read 2026-12-22):

- Git protocol page: "Push uses the standard v1 receive-pack flow." and
  "Artifacts does not support v2 receive-pack." Nothing about `thin-pack`,
  `no-thin`, `ofs-delta`, deltas or missing objects.
- Workers binding page: `fork(name, opts?)` with `readOnly` and
  `defaultBranchOnly`; it does not say whether a fork copies or shares
  objects. No binding method writes objects or refs: pushing is the only write.
- "Fork repositories from templates" guide: a fork copies "all history and
  refs, or the default branch's full history with `default_branch_only`", and
  "Copy time grows with the number of files and folders in the commit, more
  than with total size." That reads as a copy, not a shared object store, but
  it is said of forks in general, not stated as a guarantee.

So the safe assumption, and the one the prototype makes: a workspace and its
project hold separate copies, and an object the workspace created is not in
the project. The prototype sends every new object whole, so it is correct
whether or not thin packs are accepted and whether or not forks share objects.

A thin pack would only save bytes when a changed file is large and its
previous version is in the target (a one-line edit to a 20 MiB file sends the
whole file deflated instead of a small delta). Today's isomorphic-git pushes
already send it whole, so non-thin is no regression. Whether to add deltas is
Test B, below; it does not block the decision.

### 2. How do the 64 MiB and 50,000-object push limits interact with large merges?

**Confirmed from the docs (limits page): "64 MiB per push. Includes all data
sent in the push." and "50,000 objects, such as file versions, folders, and
commits." Also "32 MiB per file" and "100,000 files and subfolders in a single
folder". The arithmetic below is from the prototype.**

A squash commit carries:

- one blob per changed file whose content is new;
- one tree per distinct folder on a changed path, the root included (a folder
  with many changed files counts once);
- one commit.

So objects = new blobs + distinct folders on changed paths + 1. Deletes add no
blob, only their folders. Each folder is at most one tree per level, and paths
are at most 64 deep.

Measured with the prototype (generated TypeScript files of about 2 KB):

| Changed files | Folders | Objects | Pack |
|---|---|---|---|
| 2,000 in 10 × 10 folders | 111 | 2,112 | 0.96 MB |
| 20,000 in 20 × 50 folders | 1,021 | 21,022 | 9.3 MB |
| 40,000 in 100 folders | 101 | 40,102 | 18.4 MB |
| 100,000 in one folder | 2 | 100,003 | refused |

What that means:

- The object limit is reached at about 49,000 changed files, whatever their
  size, when the files share a few hundred folders, as in the table above.
  Every distinct folder is one more object, so the limit comes sooner when
  files are spread out. If each changed file sits in a new folder of its own,
  each file costs two objects and the limit is reached at about 25,000 files.
  If each file sits in its own chain of new folders, it is reached at
  50,000 ÷ (1 + folders per file) files: about 16,600 at two levels deep, and
  about 770 at the 64-level depth limit. The byte limit is reached first when changed files average more than
  about 1.3 KB after deflate (64 MiB ÷ 50,000), which is most code over a few
  KB, or any binary file. For ordinary changes neither is close: the commit
  route already caps a commit at 2,000 files.
- Bytes come from blobs. A rewritten folder is sent whole, about 28 bytes plus
  the name per entry, and the 20-byte ids do not compress. A folder at
  Artifacts' 100,000-entry limit is about 3–4 MB raw and at least 2 MB deflated
  every time a file in it changes.
- The API commit route accepts files up to 10 MiB and 2,000 of them, so a
  single API commit can exceed 64 MiB. Clone-free must refuse such a request
  before sending (the prototype does) and the route falls back to, or tells
  the caller to use, git push in parts.
- A squash cannot be split across pushes without leaving intermediate commits
  on the project branch, which a squash is meant to avoid. A squash over the
  limits stays on the clone path, which hits the same Artifacts limits; in
  practice such a change is refused either way.
- Memory: the pack, the request body and the blobs being packed are all held
  at once. Within a 128 MB isolate a squash should stop well below 64 MiB of
  blob bytes; a Stratum cap of 32 MiB per request is the suggested start.
  The prototype takes that cap as a parameter (default 32 MiB, never above
  64 MiB) and checks it while building, not after: it adds up the written
  files' sizes before reading or encoding anything, counts objects as each
  blob and folder is made, and adds up the pack's size as each object is
  compressed into it. Each check refuses as soon as its limit is passed.

### 3. Is a three-way merge with conflicts still a git job?

**Yes (design decision, not a doc fact).** Clone-free covers only what needs
no content merge:

- **Workspace commit**: always on top of the workspace head read natively. The
  CAS refuses it if the head moved; the route rebuilds once on the new head or
  reports the race.
- **Squash merge when the project has not moved since the fork point**: the
  new tree is the workspace tree. Changes come from `compareTrees` (with
  `modeChanges: true`, since a squash carries mode-only changes today), blobs
  from `readBlob` on the workspace.
- **Squash merge when the project moved but on other paths**: if no path
  changed on both sides since the fork point (two `compareTrees` calls, and no
  file/folder shape clash), apply the workspace's changes onto the project tip.

Any path changed on both sides, a submodule, or a missing object goes to the
existing clone path (`mergeWorkspaceIntoProject`, the merge queue Durable
Object), which runs isomorphic-git's three-way merge and reports conflicts as
it does now. A fast-forward merge that keeps the workspace's history is also
left there: it must send every workspace commit missing from the project, not
one.

### 4. How does this compare with ADR 004's R2 staged-tree path?

| | ADR 004 staged tree | Clone-free |
|---|---|---|
| Work per workspace commit | every object reachable from the tip, to R2 and the DO, O(repository) | none beyond the commit itself |
| Merge needs a project clone | yes, a warm clone in the repo DO | no |
| Reads per merge | R2 or DO SQLite for the staged objects | one `readTree` per changed folder on each side, one `readBlob` per changed file |
| Content merges | yes (isomorphic-git) | no; hands them to the clone path |
| Ref safety | isomorphic-git's non-force push | explicit old oid in the request |
| State to clean up | R2 keys and DO rows per workspace (SI-197) | none |
| Batching | group commit, one push per batch | possible: chain N clean squashes in one pack and one CAS |

Clone-free does the same job for the common case with no stored state and no
clone, and it keeps ADR 004's core idea (objects first, one compare-and-swap on
the ref). The staged-tree path is still the only fetch-free route for content
merges; once clean squashes are clone-free it carries only the conflict case,
where the clone path already works, and can be retired.

## Decision

**Go, conditional on Test A passing on staging.**

- Build clone-free first for the workspace commit route (file writes, deletes,
  modes, renames; patches after a native file read), then for clean squash
  merges. Keep the clone path as the fallback for anything the native reads or
  the push refuse, and for every content merge.
- Send whole objects only. Do not depend on thin packs; revisit only if Test B
  shows Artifacts accepts them and large-file edits matter.
- If Test A fails (Artifacts refuses a hand-built pack, or does not refuse a
  stale old oid), this is a no-go: the CAS is the whole safety argument.

What is confirmed and what is not:

| Claim | Status |
|---|---|
| Push limits 64 MiB / 50,000 objects / 32 MiB per file | Confirmed, Artifacts limits page |
| Push is receive-pack v1 only | Confirmed, Artifacts git protocol page |
| A hand-built v1 request with report-status reaches Artifacts and is answered | Confirmed by production code (SI-211, empty pack) |
| Tree and pack bytes match stock git; a stale old oid is refused | Confirmed against stock git 2.43 (test) |
| Artifacts accepts a non-empty hand-built pack and honours the old oid | **Unverified: Test A** |
| Thin packs accepted | **Unverified: Test B**, not needed |
| Forks copy rather than share objects | Docs suggest a copy; **unverified: Test C**, not needed |

## Staging tests

Each needs a scratch Artifacts repo on staging, made for the test and deleted
after it. Tokens are minted inside the Worker (`freshRepoToken`) and never
logged or put in a URL.

**Test A (required): a hand-built whole-object pack with a CAS.**

1. Create a scratch repo with a few files in nested folders, and read its head
   with the binding: `log({ ref: "main", limit: 1 })` gives the base commit and
   tree.
2. Call `buildCloneFreeCommit(repo, ...)` with the repo stub as the reader and
   changes that edit a nested file, add a file in a new folder, delete a file,
   and set a file executable.
3. POST `requestBody` to `<remote>/git-receive-pack` with
   `content-type: application/x-git-receive-pack-request`, as
   `pushRefWithoutObjects` does, and parse the answer with
   `parseReportStatus`.
   Expected: HTTP 200, `unpack ok`, `ok refs/heads/main`; `log` now gives the
   built commit; `readCommit` gives the built tree; a fresh `git clone` of the
   repo passes `git fsck --strict`.
4. Send a second request built on the same, now stale, base.
   Expected: `ng refs/heads/main <reason>` and the head unchanged. Record the
   exact reason text so the route can map it.

**Test B (informational): thin packs.**

1. GET `<remote>/info/refs?service=git-receive-pack` and record the
   capabilities on the first line. `no-thin` there means Artifacts refuses thin
   packs, and the test ends.
2. Otherwise, in a clone, change one line of a 1 MiB text file, commit, and
   run `git pack-objects --thin --stdout --revs` with `<new>` and `^<base>` on
   stdin; send it in a receive-pack body with the CAS line.
   Expected if accepted: `unpack ok`, and a fresh clone passes
   `git fsck --strict`.

**Test C (informational): do forks share objects?**

1. Fork the scratch repo; in the fork, commit a file with unique content X.
2. In the parent, send a receive-pack request whose pack holds only a tree and
   commit that name X's blob, and not the blob.
   Expected: refused (an unpack or connectivity error, or `ng`). If it is
   accepted, forks share objects, and a squash could skip resending
   workspace blobs.

## Next steps

1. Run Test A on staging (and B and C if convenient); record results here.
2. `sendReceivePack(remote, body)`: mint a write token, POST the body, parse
   report-status, map `ng` (lost CAS) apart from transport errors. Unit-tested
   against the fake git server.
3. Workspace commit route, behind a flag: build the commit natively for
   writes, deletes, modes and renames (a rename reuses the source blob id, no
   read); fall back to the clone path on any native failure or limit. Answer
   `landed` from the built changes. Bundles and diffs keep their paths.
4. Squash merge shadow mode: build the clean-squash tree natively next to the
   clone path, compare tree oids, log mismatches, push nothing. Then switch
   over for clean squashes when the shadow shows no mismatches for a week.
5. A request cap below 64 MiB for what a Worker holds in memory (start at
   32 MiB of blob bytes), with a clear refusal that points to git push.
6. `treeObject` in `git-objects.ts` sorts names as plain strings, which is
   wrong when a folder `foo` sits beside `foo.txt`. Its callers (the repo DO
   benchmark and the metrics route) only build flat trees, so nothing is wrong
   today; switch it to `encodeGitTree`'s order or say so in its comment.
7. When clean squashes are clone-free, retire the ADR 004 staged-tree path
   (`repo-do-enabled`) and its R2 and Durable Object storage.

## Consequences

- Workspace commits and clean squashes stop cloning: cost scales with the
  change, not the repository.
- Correctness rests on two things the code computes itself: git's object
  encoding (checked against stock git) and the old-oid compare-and-swap
  (checked against stock git, pending Artifacts in Test A).
- Two paths remain for merges: clone-free for clean ones, the clone path for
  the rest. The fallback must stay tested.
- Large edits to large files send the whole file, as today.

## Sources

- Artifacts limits: https://developers.cloudflare.com/artifacts/platform/limits/
- Artifacts git protocol: https://developers.cloudflare.com/artifacts/api/git-protocol/
- Artifacts Workers binding: https://developers.cloudflare.com/artifacts/api/workers-binding/
- Fork repositories from templates: https://developers.cloudflare.com/artifacts/guides/fork-from-templates/
- How Artifacts works: https://developers.cloudflare.com/artifacts/concepts/how-artifacts-works/
- Git pack format and receive-pack: https://git-scm.com/docs/gitformat-pack and https://git-scm.com/docs/gitprotocol-pack
