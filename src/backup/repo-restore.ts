import git from "isomorphic-git";
import {
  artifactsRepoNameFromRemote,
  isValidBranchName,
  type NodeFS,
  pushBranches,
  pushMain,
  pushTags,
} from "../storage/git-ops";
import { MemoryFS } from "../storage/memory-fs";
import { placeLooseObject, unpackObjects } from "../storage/object-loader";
import { readRepoRefs } from "../storage/repo-refs";
import { disposeRpc } from "../storage/rpc-dispose";
import type { ArtifactsNamespace, Env } from "../types";
import { projectDefaultBranch } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, fromPromise, ok, type Result } from "../utils/result";
import { isValidRefName } from "../utils/validation";
import type { RepoManifest, RepoSnapshot } from "./repo-snapshot";

const DIR = "/";
const GITDIR = "/.git";

const OBJECT_TYPES = ["blob", "tree", "commit", "tag"] as const;

async function sha1Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/**
 * The loose-object bytes (`<type> <len>\0<content>`) a snapshot entry stands for.
 *
 * Snapshots taken from a clone before the fix in `readWrappedObject` stored a
 * packed object's bare content instead of its wrapped bytes, with no record of
 * its type. The oid still pins the object down: exactly one of the four object
 * types wraps the content into bytes that hash to it. Bytes that already hash
 * to the oid come back as they are; bytes that match no type also come back as
 * they are, so the existing tip and tag checks still fail on them.
 *
 * @param oid - The object id the snapshot filed the bytes under
 * @param bytes - The bytes as stored in the snapshot
 * @returns The bytes to place as the loose object
 */
export async function looseObjectBytes(oid: string, bytes: Uint8Array): Promise<Uint8Array> {
  if ((await sha1Hex(bytes)) === oid) return bytes;
  for (const type of OBJECT_TYPES) {
    const header = new TextEncoder().encode(`${type} ${bytes.byteLength}\0`);
    const wrapped = new Uint8Array(header.byteLength + bytes.byteLength);
    wrapped.set(header, 0);
    wrapped.set(bytes, header.byteLength);
    if ((await sha1Hex(wrapped)) === oid) return wrapped;
  }
  return bytes;
}

/**
 * Reconstructs a repository in an in-memory Git store from a snapshot.
 *
 * Restores the default branch (when the manifest has a tip), any tagged references, and any other branch
 * refs the manifest carries, verifying that their referenced objects are
 * present in the snapshot.
 *
 * The verification matters because the backup captured the FULL reachable
 * object set: the reconstructed pack is closed under reachability, so the
 * original tip sha is preserved rather than a new one being synthesised. A
 * resolved tip that disagrees with the manifest means the pack was truncated,
 * which must fail rather than silently restore a different history.
 *
 * Operates on an in-memory store, so it is fully testable without Artifacts.
 *
 * @param pack - Serialized Git objects from the snapshot
 * @param manifest - Snapshot metadata containing the tip (absent for a tag-only snapshot, #251) and optional tags
 * @param branch - The branch to point at the tip; defaults to `main`, but imported repos keep their source branch name (master/trunk/…), and restoring one under the wrong name would leave the repo with no branch at its own default
 * @returns The in-memory filesystem, the repository directory, and the names of
 * the extra branch refs actually written — which is NOT simply
 * `manifest.branches`, since hostile, default-branch, and dangling entries are
 * skipped here. The caller pushes that list rather than the manifest's, so the
 * skip decisions live in one place and a push can never name a ref this repo
 * does not hold.
 */
export async function reconstructRepo(
  pack: Uint8Array,
  manifest: RepoManifest,
  logger: Logger,
  branch = "main",
): Promise<Result<{ fs: NodeFS; dir: string; branches: string[] }, AppError>> {
  try {
    const fs = new MemoryFS().toNodeFS();
    await git.init({ fs, dir: DIR, defaultBranch: branch });

    for (const obj of unpackObjects(pack)) {
      await placeLooseObject(fs, GITDIR, obj.oid, await looseObjectBytes(obj.oid, obj.bytes));
    }
    const tipSha = manifest.tipSha;
    // A manifest without a tip is a tag-only snapshot (#251), but only when it
    // actually carries tags. With neither it describes nothing restorable, and
    // "succeeding" would publish an empty repo in place of whatever was lost.
    if (tipSha === undefined && (manifest.tags ?? []).length === 0) {
      return err(
        new AppError("Repo manifest has neither a tip sha nor any tags", "BACKUP_ERROR", 500),
      );
    }
    if (tipSha !== undefined) {
      await git.writeRef({
        fs,
        dir: DIR,
        ref: `refs/heads/${branch}`,
        value: tipSha,
        force: true,
      });

      const resolved = await git.resolveRef({ fs, dir: DIR, ref: branch });
      if (resolved !== tipSha) {
        return err(
          new AppError(
            `Reconstructed tip ${resolved} does not match manifest ${tipSha}`,
            "BACKUP_ERROR",
            500,
          ),
        );
      }
      // resolveRef only reads back the ref we just wrote; it does not prove the tip
      // COMMIT OBJECT actually unpacked into the store. readCommit does — it throws
      // if the object (or any pack it needs) is missing, catching a corrupt pack
      // that reconstructs a dangling ref.
      await git.readCommit({ fs, dir: DIR, oid: tipSha });
    }
    // No tip: HEAD stays an unborn symref to `branch`, exactly as in the source
    // repository. Pointing the branch at a tag's target instead would fabricate
    // a default branch the source never had.

    // Tag refs (#182). `tags` is OPTIONAL: manifests from backups taken before
    // tag support omit it, and such a restore must keep working unchanged.
    for (const tag of manifest.tags ?? []) {
      // The name becomes a ref path component and is written with force:true,
      // and the manifest is read back from storage — so validate here rather
      // than trust the snapshot writer. A name containing `..` would resolve
      // outside refs/tags/ and could overwrite refs/heads/main.
      if (!isValidRefName(tag.name)) {
        return err(new AppError(`Invalid tag name in manifest: ${tag.name}`, "BACKUP_ERROR", 500));
      }
      await git.writeRef({
        fs,
        dir: DIR,
        ref: `refs/tags/${tag.name}`,
        value: tag.oid,
        force: true,
      });
      // Same dangling-ref guard as the tip: prove the tag's object (annotated
      // tag object or lightweight target) actually unpacked.
      await git.readObject({ fs, dir: DIR, oid: tag.oid });
    }

    // Branch refs (#181). `branches` is OPTIONAL, and here absence and `[]` are
    // handled identically on purpose: a legacy manifest, a snapshot whose ref
    // advertisement failed, and a repo with genuinely no branches all restore
    // to "tip only", which is exactly what each of them should do. The manifest
    // keeps the three distinguishable (see `RepoManifest.branches`) for a reader
    // reporting on backup completeness; restore does not need the distinction.
    //
    // The tip ref written above is `refs/heads/${branch}`; `restoreProjectRepo`
    // passes the project's default branch for it, but a direct caller need not,
    // so both names are held back below rather than assuming the two agree.
    const tipBranches = new Set([branch, projectDefaultBranch(manifest.project)]);
    const branches: string[] = [];
    for (const branchRef of manifest.branches ?? []) {
      // Same untrusted-input reasoning as the tag loop: the manifest is read
      // back from storage and the name becomes a ref path written with
      // force:true. Here it matters more, not less — `refs/heads/` is the very
      // namespace a `../heads/main` traversal aims at.
      //
      // Unlike the tag loop this SKIPS rather than failing the restore, per the
      // spec's edge-case 16. The two other guards below already degrade that
      // way, and one unusable branch ref is not worth withholding the tip and
      // every tag from an operator: branch refs are the one part of a repo that
      // can be recreated by hand afterwards.
      // `isValidBranchName`, not `isValidRefName`: the restore path is the
      // designated UNTRUSTED input, so it must not be one guard weaker than the
      // request path. `HEAD` is the difference — legal for a tag, and refused
      // as a branch because it collides with the symbolic ref every client
      // resolves to find the default branch.
      if (!isValidBranchName(branchRef.name)) {
        logger.warn("Restore: skipping branch with an invalid name in manifest", {
          name: branchRef.name,
        });
        continue;
      }
      // The verified tip is already written at this exact ref, and a manifest
      // oid can be stale — overwriting it would restore a different history
      // than the one the tip check above just proved. No such guard exists on
      // the tag path because tags land in refs/tags/, a namespace the tip does
      // not occupy.
      if (tipBranches.has(branchRef.name)) {
        // Equal oids are the ordinary case and warrant no noise. A DISAGREEING
        // oid is the one an operator needs: it means the branch moved between
        // the ref advertisement and the object walk, so the tip this restore
        // verified is not the commit the manifest recorded for that name.
        if (tipSha === undefined) {
          // A tag-only snapshot recording a default-branch ref is internally
          // inconsistent: the walk found no HEAD history, so the advertisement
          // and the walk disagree. Restore stays tag-only rather than guess.
          logger.warn("Restore: skipping default-branch entry in a manifest with no tip", {
            name: branchRef.name,
            manifestOid: branchRef.oid,
          });
        } else if (branchRef.oid !== tipSha) {
          logger.warn("Restore: manifest entry for the tip branch is stale; keeping verified tip", {
            name: branchRef.name,
            manifestOid: branchRef.oid,
            tipSha,
          });
        }
        continue;
      }
      // Dangling-tip guard, checked BEFORE the write rather than after it as
      // the tag loop does: skipping means leaving no ref behind at all.
      const tip = await fromPromise(git.readObject({ fs, dir: DIR, oid: branchRef.oid }));
      if (!tip.success) {
        logger.warn("Restore: skipping branch whose tip is absent from the restored objects", {
          name: branchRef.name,
          oid: branchRef.oid,
        });
        continue;
      }
      // A branch must point at a COMMIT. The create path enforces this, so a
      // manifest saying otherwise is corrupt or hostile — and writing it would
      // fail the push with an ObjectTypeError AFTER the tip and every tag had
      // already landed, leaving a forced restore in partial state.
      if (tip.data.type !== "commit") {
        logger.warn("Restore: skipping branch whose tip is not a commit", {
          name: branchRef.name,
          oid: branchRef.oid,
          type: tip.data.type,
        });
        continue;
      }
      // Refs are files in a directory tree, so `main` and `main/x` cannot both
      // exist and `writeRef` throws ENOTDIR on the second. Caught per branch:
      // an unguarded throw here escapes to the outer catch and withholds the
      // tip and every tag over one unusable ref — exactly what the skip-don't-
      // fail choice above exists to avoid.
      const written = await fromPromise(
        git.writeRef({
          fs,
          dir: DIR,
          ref: `refs/heads/${branchRef.name}`,
          value: branchRef.oid,
          force: true,
        }),
      );
      if (!written.success) {
        logger.warn("Restore: skipping branch whose ref path collides with one already written", {
          name: branchRef.name,
          error: written.error instanceof Error ? written.error.message : String(written.error),
        });
        continue;
      }
      branches.push(branchRef.name);
    }

    logger.debug("Reconstructed repo", {
      tipSha,
      tagCount: manifest.tags?.length ?? 0,
      branchCount: branches.length,
    });
    return ok({ fs, dir: DIR, branches });
  } catch (error) {
    logger.error("Failed to reconstruct repo", error instanceof Error ? error : undefined);
    return err(new AppError("Failed to reconstruct repo", "BACKUP_ERROR", 500));
  }
}

/** Whether the refs the remote now advertises are the ones the backup recorded. */
export interface RestoreVerification {
  ok: boolean;
  /** Refs compared. */
  checked: number;
  /** Refs that are missing or point elsewhere, as `<ref>: expected <oid>, found <oid|nothing>`. */
  mismatches: string[];
  /** Set when the refs could not be read; `ok` is then false, whatever landed. */
  error?: string;
}

/**
 * Read the restored refs back from the remote and compare them with the
 * manifest. Extra refs on the remote are not mismatches: a forced restore leaves
 * refs the snapshot never recorded, on purpose.
 *
 * Read with `listRefs` (SI-348), or the git ref handshake where that is
 * unavailable.
 */
async function verifyRestoredRefs(
  artifacts: ArtifactsNamespace,
  remote: string,
  token: string,
  manifest: RepoManifest,
  branch: string,
  logger: Logger,
): Promise<RestoreVerification> {
  const advertised = await readRepoRefs(remote, token, logger, { artifacts });
  if (!advertised.success) {
    return { ok: false, checked: 0, mismatches: [], error: advertised.error.message };
  }
  const expected: Array<{ ref: string; oid: string; found: string | undefined }> = [];
  if (manifest.tipSha !== undefined) {
    expected.push({
      ref: `refs/heads/${branch}`,
      oid: manifest.tipSha,
      found: advertised.data.branches[branch],
    });
  }
  for (const record of manifest.branches ?? []) {
    if (record.name === branch) continue;
    expected.push({
      ref: `refs/heads/${record.name}`,
      oid: record.oid,
      found: advertised.data.branches[record.name],
    });
  }
  for (const record of manifest.tags ?? []) {
    expected.push({
      ref: `refs/tags/${record.name}`,
      oid: record.oid,
      found: advertised.data.tags[record.name],
    });
  }
  const mismatches = expected
    .filter(({ oid, found }) => found !== oid)
    .map(({ ref, oid, found }) => `${ref}: expected ${oid}, found ${found ?? "nothing"}`);
  return { ok: mismatches.length === 0, checked: expected.length, mismatches };
}

/**
 * Restores a project's repository to Artifacts, optionally overwriting an
 * existing repository.
 *
 * The push leg is the one part that cannot run in CI -- it needs real
 * Artifacts -- so it is validated on staging via the runbook instead. Keep
 * that in mind when changing this function: the tests around it cover
 * reconstruction, not publication.
 *
 * @param snapshot - The repository snapshot and manifest to restore.
 * @param opts - Restore options; set `force` to overwrite an existing repository,
 * `targetName` to restore under another repo name (a drill's scratch repo), and
 * `verify` to read the refs back afterwards.
 * @returns The restored manifest tip SHA, absent for a tag-only restore (#251),
 * and the verification when asked for.
 */
export async function restoreProjectRepo(
  env: Env,
  snapshot: RepoSnapshot,
  opts: { force?: boolean; targetName?: string; verify?: boolean },
  logger: Logger,
): Promise<Result<{ tipSha?: string; verification?: RestoreVerification }, AppError>> {
  if (!env.ARTIFACTS)
    return err(new AppError("ARTIFACTS binding not configured", "CONFIG_ERROR", 500));

  const project = snapshot.manifest.project;
  const name = opts.targetName ?? artifactsRepoNameFromRemote(project.remote);
  if (!name)
    return err(new AppError("Project remote is not an Artifacts repo", "BACKUP_ERROR", 500));

  // Determine whether the repo already exists so we don't clobber live data.
  const existing = await fromPromise(env.ARTIFACTS.get(name));
  let remote: string;
  let token: string;
  const repoExists = existing.success && existing.data != null;

  if (repoExists) {
    // The repo handle and the token result are RPC objects: read what is
    // needed, then release both, or the runtime warns they were collected
    // undisposed.
    const handle = existing.data;
    try {
      if (!opts.force) {
        return err(
          new AppError(`Repo '${name}' already exists; pass force to overwrite`, "CONFLICT", 409),
        );
      }
      const tok = await fromPromise(handle.createToken("write"));
      if (!tok.success)
        return err(new AppError("Failed to mint write token", "STORAGE_ERROR", 500));
      try {
        // Awaited because a property of an RPC stub may arrive as a promise.
        const read = await fromPromise(Promise.resolve(handle.remote));
        if (!read.success)
          return err(new AppError(`Failed to read the remote of '${name}'`, "STORAGE_ERROR", 500));
        remote = read.data;
        token = tok.data.plaintext;
      } finally {
        disposeRpc(tok.data);
      }
    } finally {
      disposeRpc(handle);
    }
  } else {
    if (existing.success) disposeRpc(existing.data);
    const created = await fromPromise(env.ARTIFACTS.create(name));
    if (!created.success)
      return err(new AppError(`Failed to create repo '${name}'`, "STORAGE_ERROR", 500));
    remote = created.data.remote;
    token = created.data.token;
  }

  // If we freshly created the repo but the reconstruction or push fails, delete the
  // empty repo we just made — otherwise a retried restore sees it and (wrongly)
  // demands `force`, even though there is nothing to protect.
  const rollbackIfCreated = async () => {
    if (repoExists) return;
    const removed = await fromPromise(env.ARTIFACTS.delete(name));
    if (!removed.success) {
      logger.warn("Failed to roll back orphaned repo after a failed restore", { name });
    }
  };

  // Restore under the project's real default branch so an imported master/trunk
  // repo comes back with the ref every other git op targets.
  const branch = projectDefaultBranch(project);
  const rebuilt = await reconstructRepo(snapshot.pack, snapshot.manifest, logger, branch);
  if (!rebuilt.success) {
    await rollbackIfCreated();
    return err(rebuilt.error);
  }

  // A tag-only snapshot (#251) has no default branch to push, so only its tags
  // (below) are published and nothing is fabricated to stand in for `main`. A
  // fresh target therefore keeps an unborn default branch, as the source did.
  // A forced restore over an existing repo leaves that repo's default branch
  // as it was: deleting a branch the snapshot never recorded is not a restore's
  // call (docs/runbooks/backup-restore.md, tag-only snapshots).
  const tipSha = snapshot.manifest.tipSha;
  const mainPushed = tipSha !== undefined;
  if (mainPushed) {
    const pushed = await pushMain(remote, token, rebuilt.data.fs, rebuilt.data.dir, logger, {
      force: repoExists,
      branch,
    });
    if (!pushed.success) {
      // A PUSH_TIMEOUT is not a confirmed failure — the underlying push is
      // never actually cancelled, so it may still land after this returns.
      // Deleting the repo on that ambiguous a signal risks destroying a
      // restore that actually succeeded (or racing a delete against a push
      // still in flight); leave it in place and say the outcome is unknown
      // rather than assuming either "definitely restored" or "safe to clean up".
      if (pushed.error.code === "PUSH_TIMEOUT") {
        logger.error("Restore push timed out; outcome unknown, not rolling back", undefined, {
          name,
          repoExists,
          detail: pushed.error.message,
        });
        return err(pushed.error);
      }
      await rollbackIfCreated();
      return err(pushed.error);
    }
  } else {
    logger.info("Restoring a tag-only snapshot; no default-branch ref will be pushed", {
      name,
      branch,
    });
  }

  // Tag refs (#182): push after main so their target commits are already on the
  // remote. Optional field — a pre-tag-support manifest restores exactly as before.
  const tagNames = (snapshot.manifest.tags ?? []).map((t) => t.name);
  if (tagNames.length > 0) {
    const tagsPushed = await pushTags(
      remote,
      token,
      rebuilt.data.fs,
      rebuilt.data.dir,
      tagNames,
      logger,
      { force: repoExists },
    );
    if (!tagsPushed.success) {
      // Same ambiguity as pushMain's own PUSH_TIMEOUT check: the timed-out
      // tag (and everything after it) may still land, and rolling back would
      // also destroy main plus every tag already confirmed pushed on the
      // strength of a signal that isn't a confirmed failure.
      if (tagsPushed.error.code === "PUSH_TIMEOUT") {
        logger.error("Restore tag push timed out; outcome unknown, not rolling back", undefined, {
          name,
          repoExists,
          detail: tagsPushed.error.message,
        });
        return err(tagsPushed.error);
      }
      // rollbackIfCreated is a no-op for a pre-existing repo, so a forced restore
      // that fails here leaves main pushed and only some tags present. Say so
      // explicitly: the caller's error alone cannot convey how far it got.
      if (repoExists) {
        logger.error("Forced restore left partial state on an existing repo", undefined, {
          name,
          tipSha,
          mainPushed,
          tagCount: tagNames.length,
          detail: tagsPushed.error.message,
        });
      }
      await rollbackIfCreated();
      return err(tagsPushed.error);
    }
  }

  // Branch refs (#181): pushed last, after main and the tags, so every object
  // a branch tip needs is already on the remote. The names come from the
  // reconstruction, not from the manifest, so a skipped branch is never pushed.
  const branchNames = rebuilt.data.branches;
  // `pushBranches`, not `pushBranchToRemote`: the latter is the GitHub helper
  // and authenticates as `x-access-token` with the token verbatim. An Artifacts
  // token is `<secret>?expires=<ts>` and the suffix must be stripped, so the
  // GitHub helper would have failed EVERY restore that carried a branch — after
  // main and the tags had already landed.
  const branchesPushed = await pushBranches(
    remote,
    token,
    rebuilt.data.fs,
    rebuilt.data.dir,
    branchNames,
    logger,
    { force: repoExists },
  );
  if (!branchesPushed.success) {
    if (repoExists) {
      logger.error("Forced restore left partial state on an existing repo", undefined, {
        name,
        tipSha,
        mainPushed,
        tagCount: tagNames.length,
        branchCount: branchNames.length,
        detail: branchesPushed.error.message,
      });
    }
    await rollbackIfCreated();
    return err(branchesPushed.error);
  }

  logger.info("Restored project repo", {
    name,
    tipSha,
    tagCount: tagNames.length,
    branchCount: branchNames.length,
  });
  return ok({
    ...(tipSha !== undefined ? { tipSha } : {}),
    ...(opts.verify
      ? {
          verification: await verifyRestoredRefs(
            env.ARTIFACTS,
            remote,
            token,
            snapshot.manifest,
            branch,
            logger,
          ),
        }
      : {}),
  });
}
