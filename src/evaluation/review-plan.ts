/**
 * How the `llm` evaluator splits a diff into the parts it reviews (SI-34).
 *
 * The evaluator used to keep the first `maxDiffChars` of the diff and drop the
 * rest. The diff arrives sorted by path, so whatever sorted last was never
 * read, and the gate still passed: a 484,150-char change passed after the model
 * had seen 48,000 of it. This module replaces that cut with a plan:
 *
 * 1. Split the diff into files, and leave out generated, lock and vendored
 *    files (plus any the policy's `ignore` globs name). They are listed, never
 *    silently dropped.
 * 2. Order what is left by how much a reviewer needs to see it: policy and
 *    workflow config, migrations and security-sensitive code first, then
 *    source, then other code, tests, config and docs.
 * 3. Pack the files into parts no larger than the per-call window. A file
 *    larger than the window is split at hunk boundaries (then line boundaries)
 *    with its header repeated, so no part is ever cut mid-file without saying
 *    which file it belongs to.
 * 4. Stop at the review budget, a total character ceiling across all parts,
 *    and at a hard cap on the number of parts. Whatever did not fit is
 *    reported as unreviewed, which the evaluator turns into a verdict that
 *    cannot pass.
 *
 * Pure and synchronous: no model, no I/O. The evaluator owns the calls.
 */
import { classifyDiffLines, gitHeaderPath, headerPath } from "./diff-lines";

/** One file's section of a unified diff. */
export interface DiffFileSection {
  /**
   * Repo-relative path: the new side, or the old side for a deletion. Absent
   * for text before the first file header, or for a "diff" with no headers at
   * all, which is reviewed as one anonymous section.
   */
  path: string | undefined;
  /** Lines from `diff --git` up to (not including) the first hunk. */
  header: string[];
  /** Each hunk's lines, starting with its `@@` line. */
  hunks: string[][];
  /** Length of the section's text, header and hunks joined with newlines. */
  chars: number;
}

/** Label used for diff text that belongs to no file header. */
export const UNNAMED_SECTION_LABEL = "(diff text outside any file header)";

/**
 * Lockfiles, build output and vendored code: content a reviewer reads no more
 * than a model should, and which is usually most of a large diff. Matched as
 * `ignore` globs are. Never applied to `.stratum/` or `.github/`, see
 * {@link isProtectedPath}.
 */
export const DEFAULT_IGNORE_GLOBS: readonly string[] = [
  // Lockfiles
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "Gemfile.lock",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "mix.lock",
  "pubspec.lock",
  "Podfile.lock",
  "packages.lock.json",
  // Generated
  "worker-configuration.d.ts",
  "*.min.js",
  "*.min.css",
  "*.map",
  "*.snap",
  "__snapshots__/",
  "*.generated.*",
  "*_pb2.py",
  "*.pb.go",
  // Vendored and build output
  "vendor/",
  "node_modules/",
  "dist/",
];

/**
 * Paths that are always reviewed, whatever a glob says. A change to the
 * repository's merge policy or its CI workflows is exactly what review exists
 * for, and an `ignore: ["**"]` must not be able to switch that off.
 */
export function isProtectedPath(path: string): boolean {
  return path.startsWith(".stratum/") || path.startsWith(".github/");
}

/**
 * Compile one gitignore-style glob to a matcher for a repo-relative path.
 *
 * - A pattern with no `/` matches the file name in any directory.
 * - A pattern ending in `/` matches everything under a directory of that name,
 *   anywhere (or under that exact path, if it also contains another `/`).
 * - `**` crosses directories, `*` and `?` do not.
 */
export function compileGlob(pattern: string): (path: string) => boolean {
  const dirOnly = pattern.endsWith("/");
  let body = dirOnly ? pattern.slice(0, -1) : pattern;
  const anchored = body.startsWith("/");
  if (anchored) body = body.slice(1);
  const floating = !anchored && !body.includes("/");

  let source = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string;
    if (ch === "*") {
      if (body[i + 1] === "*") {
        // `**/` matches zero or more directories; a bare `**` anything.
        if (body[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }

  const prefix = floating ? "(?:^|.*/)" : "^";
  const suffix = dirOnly ? "/.*$" : "$";
  const re = new RegExp(`${prefix}${source}${suffix}`);
  return (path) => re.test(path);
}

/** True when a path matches any of the compiled globs and is not protected. */
function buildSkipMatcher(globs: readonly string[]): (path: string) => boolean {
  const matchers = globs.map(compileGlob);
  return (path) => !isProtectedPath(path) && matchers.some((m) => m(path));
}

const CODE_EXTENSIONS =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|rb|php|cs|c|h|cc|cpp|hpp|swift|scala|sql|sh|bash|vue|svelte|astro|ex|exs|lua|dart)$/i;
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|e2e)\/|\.(test|spec)\.[A-Za-z0-9]+$/;
const DOC_PATH = /\.(md|mdx|rst|txt|adoc)$|(^|\/)docs?\//i;
const SENSITIVE_NAME =
  /(^|[/._-])(auth|oauth|security|secret|secrets|crypto|permission|permissions|session|sessions|token|tokens|billing|payment|sandbox|policy)([/._-]|$)/i;

/**
 * How much a reviewer needs to read a file, lower first.
 *
 * 0: merge policy, CI workflows, migrations and security-sensitive source.
 * 1: application source under `src/`.
 * 2: other code.
 * 3: tests.
 * 4: config and data.
 * 5: docs.
 */
export function relevanceTier(path: string | undefined): number {
  if (path === undefined) return 1;
  if (isProtectedPath(path) || path.startsWith("migrations/")) return 0;
  const isTest = TEST_PATH.test(path);
  const isCode = CODE_EXTENSIONS.test(path);
  if (isCode && !isTest) {
    if (SENSITIVE_NAME.test(path)) return 0;
    return path.startsWith("src/") ? 1 : 2;
  }
  if (isTest) return 3;
  if (DOC_PATH.test(path)) return 5;
  return 4;
}

/** The path a `diff --git a/X b/Y` header names when the two sides differ. */
function renamedHeaderPath(text: string): string | undefined {
  if (!text.startsWith("diff --git a/")) return undefined;
  const at = text.lastIndexOf(" b/");
  return at > 0 ? text.slice(at + " b/".length) || undefined : undefined;
}

/**
 * Split a unified diff into per-file sections, reading headers by position
 * (see `diff-lines.ts`), so a line of content that looks like a header stays
 * content. Text before the first header, or a diff with no headers at all,
 * becomes one section with no path.
 */
export function splitDiffByFile(diff: string): DiffFileSection[] {
  const sections: DiffFileSection[] = [];
  let current: DiffFileSection | null = null;
  let gitPath: string | undefined;
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let newIsDevNull = false;

  const finish = () => {
    if (!current) return;
    if (current.header.length > 0 && current.header[0]?.startsWith("diff --git ")) {
      current.path = newIsDevNull ? (oldPath ?? gitPath) : (newPath ?? gitPath ?? oldPath);
    }
    const lines = current.header.length + current.hunks.reduce((n, h) => n + h.length, 0);
    const chars =
      current.header.reduce((n, l) => n + l.length, 0) +
      current.hunks.reduce((n, h) => n + h.reduce((m, l) => m + l.length, 0), 0) +
      Math.max(0, lines - 1);
    current.chars = chars;
    sections.push(current);
    current = null;
  };

  const lines = classifyDiffLines(diff);
  // A trailing newline produces one empty final "line"; it carries nothing.
  if (lines.length > 1 && lines[lines.length - 1]?.text === "") lines.pop();

  for (const line of lines) {
    if (line.kind === "file") {
      finish();
      current = { path: undefined, header: [line.text], hunks: [], chars: 0 };
      gitPath = gitHeaderPath(line.text) ?? renamedHeaderPath(line.text);
      oldPath = undefined;
      newPath = undefined;
      newIsDevNull = false;
      continue;
    }
    if (!current) {
      current = { path: undefined, header: [], hunks: [], chars: 0 };
      gitPath = oldPath = newPath = undefined;
      newIsDevNull = false;
    }
    if (line.kind === "old-header") oldPath = headerPath(line.text, "--- a/");
    if (line.kind === "new-header") {
      newPath = headerPath(line.text, "+++ b/");
      newIsDevNull = line.text === "+++ /dev/null";
    }
    if (line.kind === "hunk") {
      current.hunks.push([line.text]);
    } else if (current.hunks.length > 0) {
      (current.hunks[current.hunks.length - 1] as string[]).push(line.text);
    } else {
      current.header.push(line.text);
    }
  }
  finish();
  return sections;
}

/** The label a section is listed under. */
export function sectionLabel(section: DiffFileSection): string {
  return section.path ?? UNNAMED_SECTION_LABEL;
}

/** Cut a string into pieces of at most `size` characters. */
function hardCut(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out.length > 0 ? out : [""];
}

/**
 * Break one file's section into pieces of at most `window` characters, each
 * starting with the file's header so a model reading any piece knows whose
 * code it is. Whole hunks first; a hunk larger than the room left after the
 * header is split at line boundaries; a single line larger than that is cut.
 */
export function sectionPieces(section: DiffFileSection, window: number): string[] {
  const whole = [...section.header, ...section.hunks.flat()].join("\n");
  if (whole.length <= window) return [whole];

  // A section with no hunks (text with no `@@`, or no file header at all) has
  // no header worth repeating: its lines are the body, split like a hunk's.
  const hasHunks = section.hunks.length > 0;
  const prefix = hasHunks && section.header.length > 0 ? `${section.header.join("\n")}\n` : "";
  const room = window - prefix.length;
  // A header that leaves no useful room (absurdly long paths or mode lines):
  // fall back to plain cuts of the whole section.
  if (room < 200) return hardCut(whole, window);

  const bodies = hasHunks ? section.hunks : [section.header];
  const units: string[] = [];
  for (const hunk of bodies) {
    const text = hunk.join("\n");
    if (text.length <= room) {
      units.push(text);
      continue;
    }
    let group: string[] = [];
    let groupLen = 0;
    for (const line of hunk) {
      if (line.length > room) {
        if (group.length > 0) units.push(group.join("\n"));
        group = [];
        groupLen = 0;
        units.push(...hardCut(line, room));
        continue;
      }
      const add = group.length === 0 ? line.length : line.length + 1;
      if (groupLen + add > room) {
        units.push(group.join("\n"));
        group = [line];
        groupLen = line.length;
      } else {
        group.push(line);
        groupLen += add;
      }
    }
    if (group.length > 0) units.push(group.join("\n"));
  }
  if (units.length === 0) return hardCut(whole, window);

  const pieces: string[] = [];
  let cur: string[] = [];
  let curLen = 0;
  for (const unit of units) {
    const add = cur.length === 0 ? unit.length : unit.length + 1;
    if (cur.length > 0 && curLen + add > room) {
      pieces.push(prefix + cur.join("\n"));
      cur = [unit];
      curLen = unit.length;
    } else {
      cur.push(unit);
      curLen += add;
    }
  }
  if (cur.length > 0) pieces.push(prefix + cur.join("\n"));
  return pieces;
}

export interface ReviewPlanOptions {
  /** Most characters of diff one model call may carry. */
  windowChars: number;
  /** Most characters of diff the whole review may carry, across all parts. */
  budgetChars: number;
  /** Most model calls the review may make. */
  maxParts: number;
  /** Extra globs from the policy, on top of {@link DEFAULT_IGNORE_GLOBS}. */
  ignore?: readonly string[];
}

/** One model call's worth of diff. */
export interface ReviewPart {
  /** The diff text this part carries; never longer than the window. */
  text: string;
  /** Labels of the files (or file fragments) in this part, in order. */
  files: string[];
}

export interface ReviewPlan {
  parts: ReviewPart[];
  /**
   * True when the single part is the diff exactly as given: nothing was left
   * out, nothing reordered, nothing split. The evaluator then sends the same
   * prompt it always has.
   */
  passthrough: boolean;
  /** Files whose whole diff is in some part, in relevance order. */
  reviewed: string[];
  /** Files only some of whose diff fitted in the budget. */
  partial: string[];
  /** Files none of whose diff fitted in the budget. */
  unreviewed: string[];
  /** Generated, vendored or policy-ignored files, left out on purpose. */
  skipped: string[];
  /** Every file in the diff (sections with a path, plus an unnamed one if any). */
  totalFiles: number;
  /** Characters of diff the parts carry, and of the diff after skipping. */
  reviewedChars: number;
  reviewableChars: number;
}

/**
 * Plan a review: which files, in which order, in which parts, and what was
 * left out and why.
 */
export function planReview(diff: string, options: ReviewPlanOptions): ReviewPlan {
  const window = Math.max(1, Math.floor(options.windowChars));
  const budget = Math.max(window, Math.floor(options.budgetChars));
  const maxParts = Math.max(1, Math.floor(options.maxParts));

  const sections = splitDiffByFile(diff);
  const isSkipped = buildSkipMatcher([...DEFAULT_IGNORE_GLOBS, ...(options.ignore ?? [])]);

  const skipped: string[] = [];
  const kept: DiffFileSection[] = [];
  for (const section of sections) {
    if (section.path !== undefined && isSkipped(section.path)) skipped.push(section.path);
    else kept.push(section);
  }

  const reviewableChars = kept.reduce((n, s) => n + s.chars, 0);

  // Nothing left out and it fits one call: send the diff exactly as given.
  if (skipped.length === 0 && diff.length <= window) {
    return {
      parts: [{ text: diff, files: kept.map(sectionLabel) }],
      passthrough: true,
      reviewed: kept.map(sectionLabel),
      partial: [],
      unreviewed: [],
      skipped,
      totalFiles: sections.length,
      reviewedChars: diff.length,
      reviewableChars: diff.length,
    };
  }

  // Stable: equal tiers keep the diff's own (path) order, which keeps a
  // directory's files next to each other in the same part.
  const ranked = kept
    .map((section, index) => ({ section, index, tier: relevanceTier(section.path) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map(({ section }) => section);

  const parts: { pieces: string[]; len: number; files: string[] }[] = [];
  const reviewed: string[] = [];
  const partial: string[] = [];
  const unreviewed: string[] = [];
  let used = 0;

  for (const section of ranked) {
    const label = sectionLabel(section);
    const pieces = sectionPieces(section, window);
    let placed = 0;
    for (const [i, piece] of pieces.entries()) {
      if (used + piece.length > budget) break;
      const pieceLabel = pieces.length > 1 ? `${label} (${i + 1}/${pieces.length})` : label;
      // First fit: a small file goes into the first part with room for it.
      const target = parts.find(
        (p) => p.len + (p.pieces.length > 0 ? 1 : 0) + piece.length <= window,
      );
      if (target) {
        target.len += (target.pieces.length > 0 ? 1 : 0) + piece.length;
        target.pieces.push(piece);
        target.files.push(pieceLabel);
      } else if (parts.length < maxParts) {
        parts.push({ pieces: [piece], len: piece.length, files: [pieceLabel] });
      } else {
        break;
      }
      used += piece.length;
      placed++;
    }
    if (placed === pieces.length) reviewed.push(label);
    else if (placed > 0) partial.push(label);
    else unreviewed.push(label);
  }

  return {
    parts: parts.map((p) => ({ text: p.pieces.join("\n"), files: p.files })),
    passthrough: false,
    reviewed,
    partial,
    unreviewed,
    skipped,
    totalFiles: sections.length,
    reviewedChars: used,
    reviewableChars,
  };
}
