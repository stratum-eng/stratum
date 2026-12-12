/**
 * A whole `git diff --binary` in one workspace commit (SI-138).
 *
 * An agent with no git credential lands its work through the commit API. This
 * takes the output of one command, `git diff --binary <base>`, and applies it
 * as `git apply` would: changed, new, deleted and renamed files, mode changes
 * and binary patches, all in one commit. Parsing happens before the clone, so
 * a malformed diff costs no git work; staging happens on the clone's index,
 * so bytes (binary included) never pass through a string.
 *
 * Every check refuses the whole diff with nothing changed:
 * - each path follows the commit path rules (no `..`, no leading `/`, nothing
 *   in `.git`, no empty or `.` segment), and no path is named twice;
 * - a file the diff changes, deletes or renames must be a tracked file, at the
 *   version the diff's `index` line names, with the mode its `old mode` names;
 * - a file the diff creates must not exist, and no tracked file may sit at
 *   one of its parent directories (which also stops a write through a
 *   symlink);
 * - symlinks and submodules are refused (mode 120000 and 160000), both as a
 *   result and as a tracked file the diff would edit or rename;
 * - every result is checked against the blob id on the diff's `index` line,
 *   so a diff that drifted in transit or was applied to the wrong base fails
 *   instead of landing a different file;
 * - binary data is inflated with its declared size as a hard cap.
 */
import git from "isomorphic-git";
import { pathProblem } from "../utils/commit-paths";
import { AppError, ExternalServiceError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, fromPromise, ok } from "../utils/result";
import { type IndexEntry, lookUpIndex } from "./commit-edits";
import { MAX_FILE_BYTES, type NodeFS } from "./git-ops";
import { type Hunk, HunkBudget, HunkError, applyHunks, parseHunks, quoteLine } from "./hunks";

/** A `GIT binary patch` block's forward half, still compressed. */
interface BinaryPatch {
  kind: "literal" | "delta";
  /** The inflated size the patch declares. */
  size: number;
  /** The base85-decoded, still deflated bytes. */
  deflated: Uint8Array;
}

/** One file's section of a `git diff`. */
export interface FileDiff {
  /** The path before (null for a new file). */
  oldPath: string | null;
  /** The path after (null for a deleted file). */
  newPath: string | null;
  oldMode?: string;
  newMode?: string;
  /** Blob ids from the `index` line, as sent (often abbreviated). */
  oldOid?: string;
  newOid?: string;
  hunks: Hunk[];
  binary?: BinaryPatch;
  /** The 1-based line of its `diff --git` header. */
  line: number;
}

/** What a diff commit staged, for the answer. */
export interface DiffSummary {
  added: string[];
  modified: string[];
  deleted: string[];
  renamed: Record<string, string>;
  modes: Record<string, string>;
}

function invalid(message: string): Result<never, AppError> {
  return err(new AppError(message, "INVALID_INPUT", 422));
}

/** The hex sha256 of a string's UTF-8 bytes, as `sha256sum` prints it. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/**
 * Read one path token from `text` at `start`: a C-quoted string as git writes
 * a path with unusual characters, or a bare run up to `stop` (or the end).
 * Returns the path and where the token ended.
 */
function readPathToken(text: string, start: number, stop?: string): { path: string; end: number } {
  if (text[start] !== '"') {
    const end = stop === undefined ? text.length : text.indexOf(stop, start);
    const stopAt = end < 0 ? text.length : end;
    return { path: text.slice(start, stopAt), end: stopAt };
  }
  const bytes: number[] = [];
  let i = start + 1;
  while (i < text.length && text[i] !== '"') {
    if (text[i] === "\\") {
      const next = text[i + 1] ?? "";
      if (/[0-7]/.test(next)) {
        bytes.push(Number.parseInt(text.slice(i + 1, i + 4), 8));
        i += 4;
        continue;
      }
      const code = C_ESCAPES[next];
      if (code === undefined) throw new Error(`unknown escape \\${next} in a quoted path`);
      bytes.push(code);
      i += 2;
      continue;
    }
    // Whole code points, so a character outside the BMP (two UTF-16 units)
    // is encoded as itself, not as two broken halves.
    const whole = String.fromCodePoint(text.codePointAt(i) as number);
    bytes.push(...new TextEncoder().encode(whole));
    i += whole.length;
  }
  if (text[i] !== '"') throw new Error("a quoted path is not closed");
  return {
    path: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes)),
    end: i + 1,
  };
}

/** A path from a header, without git's `a/` or `b/` prefix; null for /dev/null. */
function headerPath(raw: string, prefix: "a/" | "b/"): string | null {
  const { path } = readPathToken(raw, 0, "\t");
  if (path === "/dev/null") return null;
  if (!path.startsWith(prefix)) {
    throw new Error(
      `the path ${quoteLine(path)} does not start with ${prefix}; make the diff with plain \`git diff --binary\` (no --no-prefix or custom prefixes)`,
    );
  }
  return path.slice(2);
}

/** The two paths of a `diff --git a/X b/Y` line, when they can be read alone. */
function gitHeaderPaths(rest: string): { a: string; b: string } | null {
  if (rest.startsWith('"')) {
    const first = readPathToken(rest, 0);
    if (rest[first.end] !== " ") return null;
    const second = readPathToken(rest, first.end + 1);
    if (!first.path.startsWith("a/") || !second.path.startsWith("b/")) return null;
    return { a: first.path.slice(2), b: second.path.slice(2) };
  }
  // Unquoted: unambiguous only when both sides name the same path, which is
  // every case without a rename (renames carry their own header lines).
  if (rest.length % 2 === 0) return null;
  const half = (rest.length - 1) / 2;
  const a = rest.slice(0, half);
  const b = rest.slice(half + 1);
  if (rest[half] !== " " || !a.startsWith("a/") || !b.startsWith("b/")) return null;
  if (a.slice(2) !== b.slice(2)) return null;
  return { a: a.slice(2), b: b.slice(2) };
}

const BASE85 =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";
const BASE85_VALUE = new Map([...BASE85].map((ch, i) => [ch, i]));

/** Decode one line of a git binary patch: a length letter, then base85. */
function decodeBinaryLine(line: string): Uint8Array {
  const lead = line.charCodeAt(0);
  const length =
    lead >= 65 && lead <= 90 ? lead - 64 : lead >= 97 && lead <= 122 ? lead - 96 + 26 : -1;
  const body = line.slice(1);
  if (length < 1 || body.length !== Math.ceil(length / 4) * 5) {
    throw new Error("a binary patch line is malformed");
  }
  const out = new Uint8Array(Math.ceil(length / 4) * 4);
  for (let group = 0; group < body.length / 5; group++) {
    let value = 0;
    for (let k = 0; k < 5; k++) {
      const digit = BASE85_VALUE.get(body[group * 5 + k] as string);
      if (digit === undefined) throw new Error("a binary patch line holds a non-base85 character");
      value = value * 85 + digit;
    }
    if (value > 0xffffffff) throw new Error("a binary patch line is malformed");
    out[group * 4] = (value >>> 24) & 0xff;
    out[group * 4 + 1] = (value >>> 16) & 0xff;
    out[group * 4 + 2] = (value >>> 8) & 0xff;
    out[group * 4 + 3] = value & 0xff;
  }
  return out.subarray(0, length);
}

/** Inflate zlib data, refusing to produce more than `limit` bytes. */
async function inflateCapped(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("its data inflates past the size it declares");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** Apply a git delta (the pack format's copy/insert ops) to `source`. */
function applyDelta(source: Uint8Array, delta: Uint8Array): Uint8Array {
  let pos = 0;
  const varint = (): number => {
    let value = 0;
    let scale = 1;
    for (;;) {
      if (pos >= delta.length) throw new Error("the delta is truncated");
      const byte = delta[pos++] as number;
      value += (byte & 0x7f) * scale;
      scale *= 128;
      if (!(byte & 0x80)) return value;
      if (scale > 2 ** 35) throw new Error("the delta is malformed");
    }
  };
  const sourceSize = varint();
  const targetSize = varint();
  if (sourceSize !== source.length) {
    throw new Error("the delta was made against a different version of the file");
  }
  if (targetSize > MAX_FILE_BYTES) throw new Error("the delta's result is over the per-file limit");
  const out = new Uint8Array(targetSize);
  let at = 0;
  while (pos < delta.length) {
    const op = delta[pos++] as number;
    if (op & 0x80) {
      let offset = 0;
      let size = 0;
      for (let bit = 0; bit < 4; bit++) {
        if (op & (1 << bit)) offset += (delta[pos++] ?? 0) * 2 ** (8 * bit);
      }
      for (let bit = 0; bit < 3; bit++) {
        if (op & (1 << (4 + bit))) size += (delta[pos++] ?? 0) * 2 ** (8 * bit);
      }
      if (size === 0) size = 0x10000;
      if (offset + size > source.length || at + size > targetSize) {
        throw new Error("the delta copies past the end of a file");
      }
      out.set(source.subarray(offset, offset + size), at);
      at += size;
    } else if (op !== 0) {
      if (pos + op > delta.length || at + op > targetSize) {
        throw new Error("the delta inserts past the end of a file");
      }
      out.set(delta.subarray(pos, pos + op), at);
      pos += op;
      at += op;
    } else {
      throw new Error("the delta holds a reserved opcode");
    }
  }
  if (at !== targetSize) throw new Error("the delta's result is shorter than it declares");
  return out;
}

const KNOWN_MODES = new Set(["100644", "100755", "120000", "160000", "040000"]);

/**
 * Parse a whole `git diff --binary` output. Throws an Error whose message
 * names the line; never returns a partial parse.
 */
export function parseGitDiff(text: string, maxFiles = Number.POSITIVE_INFINITY): FileDiff[] {
  const lines = text.split("\n");
  // Drop only the empty string after the final newline: a further empty line
  // can be the last hunk's empty context line with its space stripped.
  if (text.endsWith("\n")) lines.pop();
  if (lines.length === 0) throw new Error("the diff is empty");
  const diffs: FileDiff[] = [];
  let i = 0;
  if (!(lines[0] as string).startsWith("diff --git ")) {
    throw new Error(
      `line 1 of the diff should start with "diff --git", but reads ${quoteLine(lines[0] as string)}. Send the output of \`git diff --binary <base>\` exactly as git printed it`,
    );
  }
  while (i < lines.length) {
    const header = lines[i] as string;
    // Blank lines after the last file are not another file.
    if (header === "" && lines.slice(i).every((line) => line === "")) break;
    if (!header.startsWith("diff --git ")) {
      throw new Error(
        `line ${i + 1} of the diff: expected the next file's "diff --git" line, but found ${quoteLine(header)}. Likely cause: a hunk with more lines than its header counts, or text pasted between files`,
      );
    }
    const file: FileDiff = { oldPath: null, newPath: null, hunks: [], line: i + 1 };
    const fromHeader = gitHeaderPaths(header.slice("diff --git ".length));
    let isNew = false;
    let isDeleted = false;
    let renameFrom: string | null = null;
    let renameTo: string | null = null;
    let minus: string | null | undefined;
    let plus: string | null | undefined;
    let binaryWithoutData = false;
    i++;
    const at = () => `line ${i + 1} of the diff`;
    while (i < lines.length && !(lines[i] as string).startsWith("diff --git ")) {
      const line = lines[i] as string;
      try {
        if (line.startsWith("@@")) {
          const path = plus ?? minus ?? renameTo ?? fromHeader?.b ?? "the file";
          const parsed = parseHunks(path, lines, i);
          file.hunks.push(...parsed.hunks);
          i = parsed.next;
          continue;
        }
        if (line.startsWith("old mode ")) file.oldMode = line.slice(9);
        else if (line.startsWith("new mode ")) file.newMode = line.slice(9);
        else if (line.startsWith("deleted file mode ")) {
          isDeleted = true;
          file.oldMode = line.slice(18);
        } else if (line.startsWith("new file mode ")) {
          isNew = true;
          file.newMode = line.slice(14);
        } else if (line.startsWith("rename from ")) renameFrom = readPathToken(line, 12).path;
        else if (line.startsWith("rename to ")) renameTo = readPathToken(line, 10).path;
        else if (line.startsWith("copy from ") || line.startsWith("copy to ")) {
          throw new Error(
            "copies are not supported; make the diff without -C or --find-copies so the copy is a new file",
          );
        } else if (
          line.startsWith("similarity index ") ||
          line.startsWith("dissimilarity index ")
        ) {
          // Informational.
        } else if (line.startsWith("index ")) {
          const match = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: (\d{6}))?$/.exec(line);
          if (!match) throw new Error(`${quoteLine(line)} is not a valid index line`);
          file.oldOid = match[1];
          file.newOid = match[2];
          if (match[3]) {
            file.oldMode ??= match[3];
            file.newMode ??= match[3];
          }
        } else if (line.startsWith("--- ")) minus = headerPath(line.slice(4), "a/");
        else if (line.startsWith("+++ ")) plus = headerPath(line.slice(4), "b/");
        else if (line.startsWith("Binary files ")) binaryWithoutData = true;
        else if (line === "GIT binary patch") {
          i++;
          const kindLine = lines[i] ?? "";
          const kind = /^(literal|delta) (\d+)$/.exec(kindLine);
          if (!kind)
            throw new Error(`expected "literal N" or "delta N", found ${quoteLine(kindLine)}`);
          const size = Number(kind[2]);
          if (size > MAX_FILE_BYTES) {
            throw new Error(`a binary patch declares ${size} bytes, over the per-file limit`);
          }
          i++;
          const parts: Uint8Array[] = [];
          while (i < lines.length && lines[i] !== "") {
            if ((lines[i] as string).startsWith("diff --git ")) {
              throw new Error("the binary patch is not ended by an empty line");
            }
            parts.push(decodeBinaryLine(lines[i] as string));
            i++;
          }
          const total = parts.reduce((n, p) => n + p.byteLength, 0);
          const deflated = new Uint8Array(total);
          let offset = 0;
          for (const part of parts) {
            deflated.set(part, offset);
            offset += part.byteLength;
          }
          file.binary = { kind: kind[1] as "literal" | "delta", size, deflated };
          // Skip the reverse half (literal/delta back to the old file), which
          // only `git apply -R` reads.
          i++;
          if (/^(literal|delta) \d+$/.test(lines[i] ?? "")) {
            i++;
            while (i < lines.length && lines[i] !== "") {
              // Never read the next file's section as reverse data.
              if ((lines[i] as string).startsWith("diff --git ")) {
                throw new Error("the reverse binary patch is not ended by an empty line");
              }
              i++;
            }
            i++;
          }
          continue;
        } else {
          throw new Error(`unexpected line ${quoteLine(line)}`);
        }
      } catch (error) {
        if (error instanceof HunkError) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`${at()}: ${reason}`);
      }
      i++;
    }

    const where = `the file at line ${file.line} of the diff`;
    if (binaryWithoutData) {
      throw new Error(
        `${where} is a binary change without its data ("Binary files … differ"); make the diff with \`git diff --binary\``,
      );
    }
    if (renameFrom !== null || renameTo !== null) {
      if (renameFrom === null || renameTo === null) {
        throw new Error(`${where} has only one of "rename from" and "rename to"`);
      }
      file.oldPath = renameFrom;
      file.newPath = renameTo;
    } else {
      const a = minus !== undefined ? minus : (fromHeader?.a ?? undefined);
      const b = plus !== undefined ? plus : (fromHeader?.b ?? undefined);
      if (a === undefined || b === undefined) {
        throw new Error(`${where}: could not read its path from ${quoteLine(header)}`);
      }
      file.oldPath = isNew ? null : a;
      file.newPath = isDeleted ? null : b;
      if (isNew && fromHeader) file.newPath = fromHeader.b;
      if (isDeleted && fromHeader) file.oldPath = fromHeader.a;
    }
    if (isNew && isDeleted) throw new Error(`${where} is marked both new and deleted`);
    for (const mode of [file.oldMode, file.newMode]) {
      if (mode !== undefined && !KNOWN_MODES.has(mode)) {
        throw new Error(`${where} has an unknown file mode ${quoteLine(mode)}`);
      }
    }
    if (file.binary && file.hunks.length > 0) {
      throw new Error(`${where} has both text hunks and a binary patch`);
    }
    const zero = (oid: string | undefined) => oid === undefined || /^0+$/.test(oid);
    if (
      (file.binary || file.hunks.length > 0) &&
      (file.newOid === undefined ||
        (!isDeleted && zero(file.newOid)) ||
        (!isNew && zero(file.oldOid)))
    ) {
      throw new Error(
        `${where} changes content but has no \`index\` line, so its result cannot be checked; send the diff exactly as git printed it`,
      );
    }
    diffs.push(file);
    if (diffs.length > maxFiles) {
      throw new Error(
        `the diff changes more than ${maxFiles} files, over the limit for one commit`,
      );
    }
  }
  return diffs;
}

/**
 * Check a parsed diff's paths before any git work: each path follows the
 * commit path rules and appears at most once on each side, a path that stays
 * in place is named nowhere else, and no new file sits under another.
 */
export function diffPathProblem(diffs: readonly FileDiff[]): string | null {
  const before = new Set<string>();
  const after = new Set<string>();
  for (const file of diffs) {
    for (const [path, role] of [
      [file.oldPath, "diff (old side)"],
      [file.newPath, "diff (new side)"],
    ] as const) {
      if (path === null) continue;
      const problem = pathProblem(path, role);
      if (problem) return problem;
      if (path.split("/").includes(".")) {
        return `${role} path ${JSON.stringify(path)} has a "." segment`;
      }
      // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
      if (/[\u0000-\u001f\u007f]/.test(path)) {
        return `${role} path ${JSON.stringify(path)} holds a control character`;
      }
    }
    if (file.oldPath !== null) {
      if (before.has(file.oldPath)) {
        return `${JSON.stringify(file.oldPath)} appears twice in the diff`;
      }
      before.add(file.oldPath);
    }
    if (file.newPath !== null) {
      if (after.has(file.newPath)) {
        return `${JSON.stringify(file.newPath)} appears twice in the diff`;
      }
      after.add(file.newPath);
    }
  }
  for (const path of after) {
    const segments = path.split("/");
    for (let j = 1; j < segments.length; j++) {
      const parent = segments.slice(0, j).join("/");
      if (after.has(parent)) {
        return `the diff leaves ${JSON.stringify(parent)} as a file and also writes ${JSON.stringify(path)} under it`;
      }
    }
  }
  return null;
}

function shortOid(oid: string): string {
  return oid.slice(0, 12);
}

const SYMLINK = 0o120000;
const GITLINK = 0o160000;

/**
 * Apply a parsed diff to a clone's index: every result is computed and checked
 * first, then the index is changed in one pass, so a refusal leaves nothing
 * staged. The caller commits the index (`commitAndPush` with no writes).
 */
export async function stageCommitDiff(
  fs: NodeFS,
  dir: string,
  diffs: readonly FileDiff[],
  logger: Logger,
): Promise<Result<DiffSummary, AppError>> {
  const pathProblemFound = diffPathProblem(diffs);
  if (pathProblemFound) return invalid(pathProblemFound);
  const budget = new HunkBudget();

  const oldPaths = diffs.flatMap((f) => (f.oldPath === null ? [] : [f.oldPath]));
  const newPaths = diffs.flatMap((f) => (f.newPath === null ? [] : [f.newPath]));
  const lookup = await fromPromise(lookUpIndex(fs, dir, [...oldPaths, ...newPaths]));
  if (!lookup.success) {
    logger.error("Failed to read the index for a diff", lookup.error);
    return err(new ExternalServiceError("Git", "Failed to read the index", lookup.error));
  }
  const { files: tracked, blocked } = lookup.data;
  // Paths the diff takes away (deleted, or renamed from), which a new file
  // may reuse in the same commit.
  const freed = new Set(
    diffs
      .filter((f) => f.oldPath !== null && f.oldPath !== f.newPath)
      .map((f) => f.oldPath as string),
  );

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const summary: DiffSummary = { added: [], modified: [], deleted: [], renamed: {}, modes: {} };
  const removals: string[] = [];
  const writes: { path: string; oid?: string; bytes?: Uint8Array; mode: number }[] = [];
  let resultBytes = 0;

  for (const file of diffs) {
    const name = file.newPath ?? file.oldPath ?? "";
    const where = `${name} (line ${file.line} of the diff)`;
    let base: IndexEntry | undefined;
    if (file.oldPath !== null) {
      base = tracked.get(file.oldPath);
      if (!base) {
        return invalid(
          `${where}: ${file.oldPath} is not a file in the workspace, so the diff cannot change, delete or rename it. Was the diff made against another base?`,
        );
      }
      if ((base.mode === SYMLINK || base.mode === GITLINK) && file.newPath !== null) {
        return invalid(
          `${where}: ${file.oldPath} is a symlink or submodule in the workspace; the commit API changes only regular files. Push it over the workspace's git remote instead`,
        );
      }
      if (
        file.oldOid !== undefined &&
        !/^0+$/.test(file.oldOid) &&
        !base.oid.startsWith(file.oldOid)
      ) {
        const version = `the diff was made from version ${file.oldOid} of ${file.oldPath}, but the workspace has ${shortOid(base.oid)}`;
        // Say which hunk and line no longer match, when one doesn't.
        if (file.hunks.length > 0 && base.mode !== SYMLINK && base.mode !== GITLINK) {
          const text = await readText(fs, dir, base.oid, decoder);
          if (text !== null) {
            try {
              applyHunks(file.oldPath as string, text, file.hunks, budget);
            } catch (error) {
              if (!(error instanceof HunkError)) throw error;
              return invalid(`${error.message} (${version}.)`);
            }
          }
        }
        return invalid(
          `${where}: ${version}. Re-read the file (or rebuild on the workspace head) and diff again`,
        );
      }
      if (file.oldMode !== undefined && Number.parseInt(file.oldMode, 8) !== base.mode) {
        return invalid(
          `${where}: the diff says ${file.oldPath} has mode ${file.oldMode}, but in the workspace it has ${base.mode.toString(8)}`,
        );
      }
    }
    if (file.newPath === null) {
      // A deletion: any hunks must remove exactly the file as it is.
      if (base && file.hunks.length > 0 && base.mode !== SYMLINK && base.mode !== GITLINK) {
        const text = await readText(fs, dir, base.oid, decoder);
        if (text === null)
          return invalid(
            `${where}: the file is not UTF-8 text but the diff deletes it with text hunks`,
          );
        try {
          const left = applyHunks(file.oldPath as string, text, file.hunks, budget);
          if (left !== "") {
            return invalid(
              `${where}: the diff deletes the file, but its hunks do not cover all of it; the file in the workspace has more lines than the diff removes`,
            );
          }
        } catch (error) {
          if (error instanceof HunkError) return invalid(error.message);
          throw error;
        }
      }
      removals.push(file.oldPath as string);
      summary.deleted.push(file.oldPath as string);
      continue;
    }

    const newPath = file.newPath;
    if (file.oldPath !== newPath) {
      if ((tracked.has(newPath) && !freed.has(newPath)) || blocked.has(newPath)) {
        return invalid(
          `${where}: ${newPath} already exists in the workspace, or clashes with a directory or file there (a file or symlink at one of its parent directories)`,
        );
      }
    }
    const modeText = file.newMode ?? (base ? base.mode.toString(8) : "100644");
    const mode = Number.parseInt(modeText, 8);
    if (mode !== 0o100644 && mode !== 0o100755) {
      return invalid(
        `${where}: the diff gives ${newPath} mode ${modeText}; the commit API writes only regular (100644) and executable (100755) files, not symlinks or submodules. Push it over the workspace's git remote instead`,
      );
    }

    let result: { oid?: string; bytes?: Uint8Array };
    if (file.binary) {
      try {
        const inflated = await inflateCapped(file.binary.deflated, file.binary.size);
        if (inflated.byteLength !== file.binary.size) {
          throw new Error("its data inflates to a different size than it declares");
        }
        if (file.binary.kind === "literal") {
          result = { bytes: inflated };
        } else {
          if (!base) throw new Error("it is a delta, but there is no old file to apply it to");
          const { blob } = await git.readBlob({ fs, dir, oid: base.oid });
          result = { bytes: applyDelta(blob, inflated) };
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return invalid(`${where}: the binary patch does not apply: ${reason}`);
      }
    } else if (file.hunks.length > 0) {
      const text = base ? await readText(fs, dir, base.oid, decoder) : "";
      if (text === null) {
        return invalid(
          `${where}: ${file.oldPath} is not UTF-8 text, so text hunks cannot apply; make the diff with \`git diff --binary\` so it carries a binary patch`,
        );
      }
      try {
        result = { bytes: new TextEncoder().encode(applyHunks(newPath, text, file.hunks, budget)) };
      } catch (error) {
        if (error instanceof HunkError) return invalid(error.message);
        throw error;
      }
    } else if (base) {
      // A pure rename or mode change: the same blob, bytes untouched.
      result = { oid: base.oid };
    } else {
      // A new empty file.
      result = { bytes: new Uint8Array(0) };
    }

    let oid = result.oid;
    if (result.bytes) {
      if (result.bytes.byteLength > MAX_FILE_BYTES) {
        return invalid(`${where}: the result is over the ${MAX_FILE_BYTES}-byte per-file limit`);
      }
      resultBytes += result.bytes.byteLength;
      if (resultBytes > MAX_DIFF_RESULT_BYTES) {
        return invalid(
          `the files this diff produces add up to more than ${MAX_DIFF_RESULT_BYTES} bytes; split it across commits or push over the workspace's git remote`,
        );
      }
      oid = (await git.hashBlob({ object: result.bytes })).oid;
    }
    if (
      file.newOid !== undefined &&
      !/^0+$/.test(file.newOid) &&
      !(oid as string).startsWith(file.newOid)
    ) {
      return invalid(
        `${where}: applying the diff gave a different file than the one it was made from (expected blob ${file.newOid}, got ${shortOid(oid as string)}). The diff changed on the way, or was made against another version; send it exactly as git printed it`,
      );
    }

    writes.push({ path: newPath, ...(result.bytes ? { bytes: result.bytes } : { oid }), mode });
    if (file.oldPath === null) summary.added.push(newPath);
    else if (file.oldPath !== newPath) {
      summary.renamed[file.oldPath] = newPath;
      removals.push(file.oldPath);
    } else if (result.bytes || (base && base.mode !== mode)) {
      summary.modified.push(newPath);
    }
    if (base ? base.mode !== mode : mode === 0o100755) summary.modes[newPath] = modeText;
  }

  // Everything checked: change the index. Removals first, so a path a rename
  // or deletion frees can take a new file.
  for (const path of removals) {
    const removed = await fromPromise(git.remove({ fs, dir, filepath: path }));
    if (!removed.success) {
      logger.error("Failed to stage a removal from a diff", removed.error, { path });
      return err(new ExternalServiceError("Git", `Failed to remove ${path}`, removed.error));
    }
  }
  for (const write of writes) {
    let blobOid = write.oid;
    if (blobOid === undefined) {
      const written = await fromPromise(
        git.writeBlob({ fs, dir, blob: write.bytes as Uint8Array }),
      );
      if (!written.success) {
        logger.error("Failed to write a blob from a diff", written.error, { path: write.path });
        return err(new ExternalServiceError("Git", `Failed to write ${write.path}`, written.error));
      }
      blobOid = written.data;
    }
    const staged = await fromPromise(
      git.updateIndex({ fs, dir, filepath: write.path, oid: blobOid, mode: write.mode, add: true }),
    );
    if (!staged.success) {
      logger.error("Failed to stage a file from a diff", staged.error, { path: write.path });
      return err(new ExternalServiceError("Git", `Failed to stage ${write.path}`, staged.error));
    }
  }
  return ok(summary);
}

/** Cap on the bytes of the files one diff produces, held in the isolate. */
export const MAX_DIFF_RESULT_BYTES = 32 * 1024 * 1024;

async function readText(
  fs: NodeFS,
  dir: string,
  oid: string,
  decoder: TextDecoder,
): Promise<string | null> {
  const { blob } = await git.readBlob({ fs, dir, oid });
  if (blob.includes(0)) return null;
  try {
    return decoder.decode(blob);
  } catch {
    return null;
  }
}

/**
 * Refuse a diff made against anything but the workspace's head: `base` must
 * name the head commit, or the head's tree (what an earlier commit's `landed`
 * reported, for an agent whose local commits have other ids), in full or as a
 * prefix of 7 or more hex digits.
 */
export async function checkDiffBase(
  fs: NodeFS,
  dir: string,
  base: string,
  logger: Logger,
): Promise<Result<void, AppError>> {
  const read = await fromPromise(
    (async () => {
      const head = await git.resolveRef({ fs, dir, ref: "HEAD" });
      const { commit } = await git.readCommit({ fs, dir, oid: head });
      return { head, tree: commit.tree };
    })(),
  );
  if (!read.success) {
    logger.error("Failed to read the workspace head for a diff", read.error);
    return err(new ExternalServiceError("Git", "Failed to read the workspace head", read.error));
  }
  // The route checks this too; held here as well so no caller can pass a
  // short or empty prefix that matches any head.
  if (!/^[0-9a-fA-F]{7,40}$/.test(base)) {
    return err(
      new AppError("base must be 7 to 40 hex digits of a commit or tree id", "INVALID_INPUT", 422),
    );
  }
  const wanted = base.toLowerCase();
  if (read.data.head.startsWith(wanted) || read.data.tree.startsWith(wanted)) return ok(undefined);
  return err(
    new AppError(
      `the diff was made against ${base}, but the workspace head is commit ${read.data.head} (tree ${read.data.tree}). Diff against the workspace head, or pass the tree id an earlier commit's landed reported, and send it again`,
      "STALE_BASE",
      409,
    ),
  );
}
