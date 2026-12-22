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
 * 3. Pack the files into parts no larger than the per-call window, measured
 *    as the part is sent: with its line numbers (see {@link numberedLength}).
 *    A file larger than the window is split at hunk boundaries (then line
 *    boundaries) with its header repeated, so no part is ever cut mid-file
 *    without saying which file it belongs to. A docs file goes in the part
 *    with the code it most likely describes when that costs nothing (see
 *    {@link pairDocsWithCode}).
 * 4. Stop at the review budget, a total character ceiling across all parts,
 *    and at a hard cap on the number of parts. Whatever did not fit is
 *    reported as unreviewed, which the evaluator turns into a verdict that
 *    cannot pass.
 *
 * Pure and synchronous: no model, no I/O. The evaluator owns the calls.
 */
import {
  classifyDiffLines,
  gitHeaderPath,
  headerPath,
  numberDiffLines,
  readQuotedName,
} from "./diff-lines";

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
 * The globs a review leaves out: the built-in {@link DEFAULT_IGNORE_GLOBS}
 * unless the policy turned them off with `defaultIgnore: false` (SI-84), then
 * the policy's own `ignore` globs. With the built-in list off, the `ignore`
 * globs are the whole list, which is how a policy replaces it.
 */
export function reviewSkipGlobs(
  ignore: readonly string[] = [],
  defaultIgnore = true,
): readonly string[] {
  return defaultIgnore ? [...DEFAULT_IGNORE_GLOBS, ...ignore] : [...ignore];
}

/** A `**` segment: zero or more whole path segments. */
const GLOBSTAR = Symbol("globstar");
/** A trailing `**` or a directory pattern's contents: one or more segments. */
const GLOBSTAR_ONE_OR_MORE = Symbol("globstar-one-or-more");
type GlobSegment = string | typeof GLOBSTAR | typeof GLOBSTAR_ONE_OR_MORE;

/**
 * Whether one path segment matches one pattern segment, where `*` is any run
 * of characters and `?` any one. The classic greedy matcher with a single
 * backtrack point: at most pattern length times segment length steps, however
 * many stars the pattern has, so a pattern from a policy file cannot make
 * matching take combinatorial time the way a backtracking regex can.
 */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    const pc = pattern[p];
    if (pc !== undefined && pc !== "*" && (pc === "?" || pc === text[t])) {
      p++;
      t++;
    } else if (pc === "*") {
      star = p++;
      mark = t;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/**
 * Compile one gitignore-style glob to a matcher for a repo-relative path.
 *
 * - A pattern with no `/` matches the file name in any directory.
 * - A pattern ending in `/` matches everything under a directory of that name,
 *   anywhere (or under that exact path, if it also contains another `/`).
 * - `*` and `?` stay inside one directory. A `**` segment crosses directories;
 *   `**` inside a segment is an ordinary `*`, as in gitignore.
 *
 * Matched segment by segment rather than through a regular expression, with
 * the work bounded by pattern size times path size: the patterns come from a
 * repository's policy file, and a regex built from one can backtrack
 * combinatorially on a path it does not match.
 */
export function compileGlob(pattern: string): (path: string) => boolean {
  const dirOnly = pattern.endsWith("/");
  let body = dirOnly ? pattern.slice(0, -1) : pattern;
  const anchored = body.startsWith("/");
  if (anchored) body = body.slice(1);
  const floating = !anchored && !body.includes("/");

  const segments: GlobSegment[] = body
    .split("/")
    .map((seg) => (seg === "**" ? GLOBSTAR : seg.replace(/\*{2,}/g, "*")));
  // `a/**` names what is inside `a`, not `a` itself.
  if (!dirOnly && segments[segments.length - 1] === GLOBSTAR) {
    segments[segments.length - 1] = GLOBSTAR_ONE_OR_MORE;
  }
  if (floating) segments.unshift(GLOBSTAR);
  if (dirOnly) segments.push(GLOBSTAR_ONE_OR_MORE);

  return (path) => {
    const parts = path.split("/");
    const width = parts.length + 1;
    // 0 unknown, 1 matches, 2 does not: each (segment, part) pair once.
    const memo = new Uint8Array((segments.length + 1) * width);
    const match = (si: number, pi: number): boolean => {
      if (si === segments.length) return pi === parts.length;
      const key = si * width + pi;
      const known = memo[key];
      if (known) return known === 1;
      const seg = segments[si] as GlobSegment;
      const rest = parts.length - pi;
      let result: boolean;
      if (seg === GLOBSTAR) {
        result = match(si + 1, pi) || (rest > 0 && match(si, pi + 1));
      } else if (seg === GLOBSTAR_ONE_OR_MORE) {
        result = rest > 0 && (match(si + 1, pi + 1) || match(si, pi + 1));
      } else {
        result = rest > 0 && matchSegment(seg, parts[pi] as string) && match(si + 1, pi + 1);
      }
      memo[key] = result ? 1 : 2;
      return result;
    };
    return match(0, 0);
  };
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
  if (!text.startsWith("diff --git ")) return undefined;
  if (text.endsWith('"')) {
    // git quotes a name holding a control character, a quote or a backslash.
    const at = text.lastIndexOf(' "b/');
    const quoted = at > 0 ? readQuotedName(text, at + 1) : undefined;
    if (quoted === undefined || quoted.end !== text.length) return undefined;
    return quoted.name.startsWith("b/") ? quoted.name.slice("b/".length) || undefined : undefined;
  }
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
 * Characters a piece of diff takes as the evaluator sends it: with each added
 * and unchanged line led by its new-file line number and a tab, and each
 * removed line by a tab (`numberDiffLines`, SI-33). The numbers add about 7%
 * to a diff, so a part packed to the window by its raw length went over it
 * once numbered and was sent without them, and the model then had to count
 * lines to place a finding. Parts are packed by this length instead.
 */
export function numberedLength(text: string): number {
  return numberDiffLines(text).length;
}

/** The old- and new-side start lines of a `@@ -a,b +c,d @@` hunk header. */
const HUNK_START = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
/** Room kept in each group of a split hunk for its continuation header. */
const CONTINUATION_RESERVE = 48;

/** A run of a file's diff and its length once numbered. */
interface PieceUnit {
  text: string;
  cost: number;
}

/**
 * Break one file's section into pieces whose numbered form (see
 * {@link numberedLength}) is at most `window` characters, each starting with
 * the file's header so a model reading any piece knows whose code it is.
 * Whole hunks first; a hunk larger than the room left after the header is
 * split at line boundaries; a single line larger than that is cut. Only a
 * piece that cannot be made to fit numbered (a header that leaves no room) is
 * measured by its raw length, and the evaluator sends that one unnumbered.
 */
export function sectionPieces(section: DiffFileSection, window: number): string[] {
  const whole = [...section.header, ...section.hunks.flat()].join("\n");
  if (whole.length <= window && numberedLength(whole) <= window) return [whole];

  // A section with no hunks (text with no `@@`, or no file header at all) has
  // no header worth repeating: its lines are the body, split like a hunk's.
  const hasHunks = section.hunks.length > 0;
  // Header lines come before any hunk, so they are never numbered.
  const prefix = hasHunks && section.header.length > 0 ? `${section.header.join("\n")}\n` : "";
  const room = window - prefix.length;
  // A header that leaves no useful room (absurdly long paths or mode lines):
  // fall back to plain cuts of the whole section.
  if (room < 200) return hardCut(whole, window);

  const bodies = hasHunks ? section.hunks : [section.header];
  // Every unit opens with its hunk's own `@@` line, a continuation header, or
  // (in a hunk with no readable start) nothing that numbering reads, so its
  // numbered length is the same alone as next to the units before it.
  const units: PieceUnit[] = [];
  const unit = (text: string) => units.push({ text, cost: numberedLength(text) });
  for (const hunk of bodies) {
    const text = hunk.join("\n");
    const cost = numberedLength(text);
    if (cost <= room) {
      units.push({ text, cost });
      continue;
    }
    // A hunk split across parts keeps its coordinates: every group after the
    // first opens with a continuation header naming the old- and new-side
    // lines it starts at, so a part read on its own can still report the
    // absolute line numbers that findings are anchored to.
    const start = hasHunks ? HUNK_START.exec(hunk[0] ?? "") : null;
    let oldLine = start ? Number(start[1]) : 0;
    let newLine = start ? Number(start[2]) : 0;
    const groupRoom = start ? room - CONTINUATION_RESERVE : room;
    let group: string[] = [];
    let groupLen = 0;
    const flush = () => {
      if (group.length > 0) unit(group.join("\n"));
      group = [];
      groupLen = 0;
    };
    const open = () => {
      if (!start || units.length === unitsBefore) return;
      const header = `@@ -${oldLine} +${newLine} @@ (continued)`;
      group = [header];
      groupLen = header.length;
    };
    const unitsBefore = units.length;
    hunk.forEach((line, index) => {
      // What numbering puts in front of this line: the new-side number and a
      // tab for an added or unchanged line, a tab alone for a removed one,
      // nothing for the hunk's own `@@` line or an unmarked line.
      const marker = line[0];
      const width =
        !start || index === 0
          ? 0
          : marker === " " || marker === "+"
            ? String(newLine).length + 1
            : marker === "-"
              ? 1
              : 0;
      const cost = line.length + width;
      if (cost > groupRoom) {
        flush();
        // One line too long for a part (minified or generated code): every
        // slice opens with a continuation header naming that line, and each
        // slice after the first repeats its +/-/space marker, so a slice read
        // on its own still carries the line's coordinates (SI-85). `room` is at
        // least 200 here, but the loop only runs with a positive slice size.
        const header = `@@ -${oldLine} +${newLine} @@ (continued)`;
        const lead = marker ?? "";
        const first = room - header.length - 1 - width;
        const size = first - lead.length;
        // Index 0 is the hunk's own `@@` line; a hunk's first body line is 1.
        if (start && index > 0 && size > 0) {
          unit(`${header}\n${line.slice(0, first)}`);
          for (let at = first; at < line.length; at += size) {
            unit(`${header}\n${lead}${line.slice(at, at + size)}`);
          }
        } else {
          for (const slice of hardCut(line, room)) unit(slice);
        }
      } else {
        const add = group.length === 0 ? cost : cost + 1;
        if (group.length > 0 && groupLen + add > groupRoom) {
          flush();
          open();
        } else if (group.length === 0) {
          open();
        }
        groupLen += group.length === 0 ? cost : cost + 1;
        group.push(line);
      }
      // Advance past this line: context moves both sides, a removal the old,
      // an addition the new. The hunk's own header line moves neither.
      if (!start || index === 0) return;
      if (marker === " ") {
        oldLine++;
        newLine++;
      } else if (marker === "-") oldLine++;
      else if (marker === "+") newLine++;
    });
    flush();
  }
  if (units.length === 0) return hardCut(whole, window);

  const pieces: string[] = [];
  let cur: string[] = [];
  let curLen = 0;
  for (const { text, cost } of units) {
    const add = cur.length === 0 ? cost : cost + 1;
    if (cur.length > 0 && curLen + add > room) {
      pieces.push(prefix + cur.join("\n"));
      cur = [text];
      curLen = cost;
    } else {
      cur.push(text);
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
  /**
   * False leaves out only what `ignore` names: the policy turned the built-in
   * list off (SI-84). Default true.
   */
  defaultIgnore?: boolean;
}

/** One model call's worth of diff. */
export interface ReviewPart {
  /**
   * The diff text this part carries; never longer than the window, nor once
   * numbered (`numberDiffLines`), unless it is a single piece of a file that
   * cannot fit numbered on its own.
   */
  text: string;
  /** Labels of the files (or file fragments) in this part, in order. */
  files: string[];
  /**
   * The files this part shows only some of, because their diff was longer
   * than one call's window and was split across parts (SI-106). The model is
   * told, and a finding that calls one of them truncated or invalid at the
   * edge of what the part showed is dropped: it judged the whole file from a
   * window of it.
   */
  cut: CutFile[];
}

/** A file a part shows only some of, and where its view of the file is cut. */
export interface CutFile {
  path: string;
  /**
   * Where this part's view of the file stops short of the file's own diff, by
   * new-side line: a `start` edge at the first line shown when an earlier part
   * holds the lines before it, a `stop` edge at the last line shown when a
   * later part (or nothing, past the budget) holds the lines after it.
   */
  edges: CutEdge[];
}

/** One edge of a part's view of a cut file. */
export interface CutEdge {
  side: "start" | "stop";
  line: number;
}

const PIECE_HUNK_START = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * The first and last new-side line numbers a piece of one file's diff shows,
 * counting added and unchanged lines from each hunk (or continuation) header.
 * `null` when the piece shows none, such as a piece of removals only.
 */
export function pieceNewLineRange(piece: string): { first: number; last: number } | null {
  let next: number | null = null;
  let first: number | null = null;
  let last: number | null = null;
  for (const { kind, text } of classifyDiffLines(piece)) {
    if (kind === "hunk") {
      const match = PIECE_HUNK_START.exec(text);
      next = match ? Number(match[1]) : null;
    } else if (kind === "file") {
      next = null;
    } else if ((kind === "added" || kind === "context") && next !== null) {
      if (first === null) first = next;
      last = next;
      next += 1;
    }
  }
  return first !== null && last !== null ? { first, last } : null;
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
 * Docs that describe code: prose, a changelog entry, an API description. A
 * mismatch between one of these and the code is a finding only a part holding
 * both can make, so the planner tries to keep them together.
 */
const DOC_LIKE_PATH =
  /\.(md|mdx|rst|txt|adoc)$|(^|\/)docs?\/|(^|\/)changelog|(^|\/)(openapi|swagger)[^/]*\.(ya?ml|json)$/i;

/** Path words too common to say which code a doc is about. */
const COMMON_PATH_WORDS = new Set([
  "src",
  "lib",
  "app",
  "doc",
  "docs",
  "test",
  "tests",
  "spec",
  "index",
  "main",
  "readme",
  "changelog",
  "website",
  "content",
  "guide",
  "guides",
  "reference",
  "user",
  "api",
  "md",
  "mdx",
  "txt",
  "yml",
  "yaml",
  "json",
  "tsx",
  "jsx",
  "mjs",
  "cjs",
]);

/** The words of a path that can tie a doc to code: lower case, three letters or more. */
function pathWords(path: string): Set<string> {
  return new Set(
    path
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 3 && !COMMON_PATH_WORDS.has(word)),
  );
}

/** A file's name without its directory or extensions: `review-plan` for `src/x/review-plan.ts`. */
function fileStem(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.indexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** Whether `word` stands in `text` as a whole word (no letter, digit or `_` either side). */
function mentions(text: string, word: string): boolean {
  const isWordChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    if (!isWordChar(text[at - 1]) && !isWordChar(text[at + word.length])) return true;
  }
  return false;
}

/**
 * Which code section each doc most likely describes, as an index into
 * `sections`. The rule, kept simple so the plan stays predictable:
 *
 * - A doc is a section whose path {@link DOC_LIKE_PATH} matches; code is a
 *   section of tier 0 to 2 (source, not tests or config).
 * - A doc scores against each code file: 4 if its diff names the file's path,
 *   2 if it names the file's stem as a word (`review-plan`, `changes`, at
 *   least four characters), and 1 for each path word the two share
 *   (`docs/api/endpoints/changes.md` and `src/routes/changes.ts` share
 *   `changes`).
 * - The highest score wins; a tie goes to the code earlier in `sections`
 *   (the more relevant). A doc that scores 0 against everything is unpaired.
 */
export function pairDocsWithCode(sections: readonly DiffFileSection[]): Map<number, number> {
  const code: { index: number; path: string; stem: string; words: Set<string> }[] = [];
  sections.forEach((section, index) => {
    const path = section.path;
    if (path === undefined || DOC_LIKE_PATH.test(path) || relevanceTier(path) > 2) return;
    code.push({ index, path, stem: fileStem(path), words: pathWords(path) });
  });
  const pairs = new Map<number, number>();
  if (code.length === 0) return pairs;
  sections.forEach((section, index) => {
    const path = section.path;
    if (path === undefined || !DOC_LIKE_PATH.test(path)) return;
    const text = [...section.header, ...section.hunks.flat()].join("\n");
    const words = pathWords(path);
    let best = -1;
    let bestScore = 0;
    for (const candidate of code) {
      let score = 0;
      if (text.includes(candidate.path)) score += 4;
      if (candidate.stem.length >= 4 && mentions(text, candidate.stem)) score += 2;
      for (const word of candidate.words) if (words.has(word)) score += 1;
      if (score > bestScore) {
        bestScore = score;
        best = candidate.index;
      }
    }
    if (best !== -1) pairs.set(index, best);
  });
  return pairs;
}

interface PackedPart {
  pieces: string[];
  /** Raw characters of the joined pieces. */
  len: number;
  /** Characters of the joined pieces once numbered, as the evaluator sends them. */
  shown: number;
  /** Holds one piece too long to send numbered: nothing joins it. */
  closed: boolean;
  files: string[];
  cut: CutFile[];
}

interface Packing {
  parts: PackedPart[];
  reviewed: string[];
  partial: string[];
  unreviewed: string[];
  used: number;
}

/**
 * Pack sections into parts, in the order given. `home` names, for a doc's
 * section, the code section whose part it should join when that part has
 * room; any other piece goes to the first part with room (first fit).
 */
function pack(
  sections: readonly DiffFileSection[],
  window: number,
  budget: number,
  maxParts: number,
  home: ReadonlyMap<DiffFileSection, DiffFileSection> = new Map(),
): Packing {
  const parts: PackedPart[] = [];
  const reviewed: string[] = [];
  const partial: string[] = [];
  const unreviewed: string[] = [];
  /** The part each section's first placed piece went into. */
  const firstPart = new Map<DiffFileSection, number>();
  let used = 0;

  for (const section of sections) {
    const label = sectionLabel(section);
    const pieces = sectionPieces(section, window);
    const homeSection = home.get(section);
    const preferred = homeSection !== undefined ? firstPart.get(homeSection) : undefined;
    let placed = 0;
    /** The part each placed piece went into, by piece index. */
    const placedIn: number[] = [];
    for (const [i, piece] of pieces.entries()) {
      const pieceLabel = pieces.length > 1 ? `${label} (${i + 1}/${pieces.length})` : label;
      const shown = numberedLength(piece);
      // A piece joins a part only if it starts a file (`diff --git`), which
      // resets numbering, so the part's numbered length is the sum of its
      // pieces' plus the newlines between them. A piece too long to send
      // numbered (only a header that leaves no room makes one) goes alone.
      const joins = piece.startsWith("diff --git ") && shown <= window;
      const fits = (p: PackedPart) =>
        !p.closed && p.shown + (p.pieces.length > 0 ? 1 : 0) + shown <= window;
      const home = preferred !== undefined ? parts[preferred] : undefined;
      const target = !joins ? undefined : home && fits(home) ? home : parts.find(fits);
      // Appending costs the newline that joins it to the part, and the budget
      // counts that newline too, so the parts never carry more than it allows.
      // The budget counts the diff's own characters; the numbers are the
      // window's concern.
      const cost = target ? (target.pieces.length > 0 ? 1 : 0) + piece.length : piece.length;
      if (used + cost > budget) break;
      if (target) {
        target.len += cost;
        target.shown += (target.pieces.length > 0 ? 1 : 0) + shown;
        target.pieces.push(piece);
        target.files.push(pieceLabel);
        placedIn.push(parts.indexOf(target));
      } else if (parts.length < maxParts) {
        parts.push({
          pieces: [piece],
          len: piece.length,
          shown,
          closed: shown > window,
          files: [pieceLabel],
          cut: [],
        });
        placedIn.push(parts.length - 1);
      } else {
        break;
      }
      if (i === 0) firstPart.set(section, placedIn[0] as number);
      used += cost;
      placed++;
    }
    // A part shows only some of a split file. Its view is cut where the
    // neighbouring piece is in another part, or in no part at all; two
    // neighbouring pieces in the same part join with no edge between them.
    if (pieces.length > 1) {
      placedIn.forEach((partIndex, i) => {
        const part = parts[partIndex];
        if (!part) return;
        const range = pieceNewLineRange(pieces[i] as string);
        const edges: CutEdge[] = [];
        if (range && i > 0 && placedIn[i - 1] !== partIndex) {
          edges.push({ side: "start", line: range.first });
        }
        if (range && i < pieces.length - 1 && placedIn[i + 1] !== partIndex) {
          edges.push({ side: "stop", line: range.last });
        }
        const known = part.cut.find((c) => c.path === label);
        if (known) known.edges.push(...edges);
        else part.cut.push({ path: label, edges });
      });
    }
    if (placed === pieces.length) reviewed.push(label);
    else if (placed > 0) partial.push(label);
    else unreviewed.push(label);
  }
  return { parts, reviewed, partial, unreviewed, used };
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
  const isSkipped = buildSkipMatcher(reviewSkipGlobs(options.ignore, options.defaultIgnore));

  const skipped: string[] = [];
  const kept: DiffFileSection[] = [];
  for (const section of sections) {
    if (section.path !== undefined && isSkipped(section.path)) skipped.push(section.path);
    else kept.push(section);
  }

  const reviewableChars = kept.reduce((n, s) => n + s.chars, 0);

  // Nothing left out and it fits one call, line numbers and all: send the
  // diff exactly as given. One that fits only without its numbers is planned
  // like a larger diff, so every part goes out numbered.
  if (skipped.length === 0 && diff.length <= window && numberedLength(diff) <= window) {
    return {
      parts: [{ text: diff, files: kept.map(sectionLabel), cut: [] }],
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

  let packing = pack(ranked, window, budget, maxParts);

  // Keep docs with their code (see pairDocsWithCode): move each paired doc to
  // just after its code and prefer that code's part, then keep the result
  // only if it costs nothing: every file still fully read, and no more parts
  // (calls) than relevance order alone. Otherwise docs keep their place last,
  // where the budget reaches them only after the code.
  const pairs = pairDocsWithCode(ranked);
  const fullyRead = (p: Packing) => p.partial.length === 0 && p.unreviewed.length === 0;
  if (pairs.size > 0 && fullyRead(packing)) {
    const home = new Map<DiffFileSection, DiffFileSection>();
    const docsOf = new Map<number, DiffFileSection[]>();
    for (const [doc, code] of pairs) {
      home.set(ranked[doc] as DiffFileSection, ranked[code] as DiffFileSection);
      docsOf.set(code, [...(docsOf.get(code) ?? []), ranked[doc] as DiffFileSection]);
    }
    const order: DiffFileSection[] = [];
    ranked.forEach((section, index) => {
      if (pairs.has(index)) return;
      order.push(section, ...(docsOf.get(index) ?? []));
    });
    const paired = pack(order, window, budget, maxParts, home);
    // Both read every file, so `reviewed` holds the same names: keep them
    // in relevance order, as documented.
    if (fullyRead(paired) && paired.parts.length <= packing.parts.length) {
      packing = { ...paired, reviewed: packing.reviewed };
    }
  }

  return {
    parts: packing.parts.map((p) => ({ text: p.pieces.join("\n"), files: p.files, cut: p.cut })),
    passthrough: false,
    reviewed: packing.reviewed,
    partial: packing.partial,
    unreviewed: packing.unreviewed,
    skipped,
    totalFiles: sections.length,
    reviewedChars: packing.used,
    reviewableChars,
  };
}
