/**
 * The `llm` gate's verdict as structured findings (SI-30).
 *
 * Until SI-30 the model answered `{ score, passed, reason, issues: string[] }`:
 * one sentence and bare strings, with no file, line or severity, so nothing
 * could be anchored, ranked or scored. It now answers with findings, and the
 * gate fails a change on what those findings say rather than on the model's own
 * boolean. The old shape is still read for one release, so a model or a BYOK
 * provider that keeps answering it is not failed for the format alone.
 */

export const FINDING_SEVERITIES = ["blocker", "major", "minor", "nit"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/** One problem the reviewer reported, where it said it is. */
export interface ReviewFinding {
  file: string;
  /**
   * The new-side line the reviewer named. Absent when it gave none, or one
   * that is not a line number: a finding is never shown at a line it did not
   * name.
   */
  line?: number;
  endLine?: number;
  severity: FindingSeverity;
  category: string;
  title: string;
  body: string;
  /** 0 to 1: how sure the reviewer is that this is a real problem. */
  confidence: number;
}

/**
 * How sure a blocker or major finding must be before it fails the change. Below
 * it the finding is still reported, so a person can judge it, but a hunch does
 * not block a merge on its own.
 */
export const BLOCKING_CONFIDENCE = 0.7;

/** Findings one model answer may carry; past this the rest are dropped. */
const MAX_FINDINGS_PER_ANSWER = 50;
const MAX_TITLE_CHARS = 200;
const MAX_BODY_CHARS = 1_000;
const MAX_CATEGORY_CHARS = 40;
const MAX_FILE_CHARS = 400;

/**
 * The schema the model is asked to fill, sent as JSON mode where the provider
 * supports it. `passed` is accepted but not trusted: see `blocks`.
 */
export const VERDICT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    score: { type: "number", minimum: 0, maximum: 1 },
    passed: { type: "boolean" },
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          file: { type: "string" },
          line: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
          severity: { type: "string", enum: [...FINDING_SEVERITIES] },
          category: { type: "string" },
          title: { type: "string" },
          body: { type: "string" },
          confidence: { type: "number", minimum: 0, maximum: 1 },
        },
        required: ["file", "line", "severity", "category", "title", "body", "confidence"],
      },
    },
  },
  required: ["score", "summary", "findings"],
};

/** A verdict read from one model answer, whichever shape it came in. */
export interface ParsedVerdict {
  score: number;
  /**
   * Whether this answer passes the change. For a structured answer, derived
   * from its findings; for the old shape, the model's own boolean.
   */
  passed: boolean;
  reason: string;
  findings: ReviewFinding[];
  /** Old-shape issue strings, reported as given. Empty for a structured answer. */
  issues: string[];
  shape: "findings" | "legacy";
  /**
   * The answer's `checks` list as the model sent it, unread: only the
   * evaluator knows which checks the policy declared (SI-61).
   */
  checks?: unknown;
}

/**
 * Read a model's answer. `null` when it is not a verdict in either shape, which
 * the evaluator fails closed on: a gate whose verdict cannot be read has not
 * passed.
 *
 * One fenced code block around the JSON is tolerated, because models add one
 * despite being told not to and the content inside is the verdict asked for.
 * Prose around it is not: a score is never inferred from text.
 */
export function parseVerdict(text: string): ParsedVerdict | null {
  let body: unknown;
  try {
    body = JSON.parse(unfence(text));
  } catch {
    return null;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const answer = body as Record<string, unknown>;
  if (typeof answer.score !== "number" || !Number.isFinite(answer.score)) return null;
  const score = Math.min(1, Math.max(0, answer.score));

  if (Array.isArray(answer.findings)) {
    const reason =
      typeof answer.summary === "string"
        ? answer.summary
        : typeof answer.reason === "string"
          ? answer.reason
          : undefined;
    if (reason === undefined) return null;
    const findings = answer.findings
      .slice(0, MAX_FINDINGS_PER_ANSWER)
      .map(normalizeFinding)
      .filter((f): f is ReviewFinding => f !== null);
    return {
      score,
      passed: !findings.some((finding) => blocks(finding)),
      reason,
      findings,
      issues: [],
      shape: "findings",
      ...(answer.checks !== undefined ? { checks: answer.checks } : {}),
    };
  }

  if (typeof answer.passed !== "boolean" || typeof answer.reason !== "string") return null;
  return {
    score,
    passed: answer.passed,
    reason: answer.reason,
    findings: [],
    issues:
      Array.isArray(answer.issues) && answer.issues.every((i) => typeof i === "string")
        ? (answer.issues as string[])
        : [],
    shape: "legacy",
    ...(answer.checks !== undefined ? { checks: answer.checks } : {}),
  };
}

/** The severities that fail a change when the policy names none (`llm.block`). */
export const DEFAULT_BLOCK_SEVERITIES: readonly FindingSeverity[] = ["blocker", "major"];

/**
 * Does this finding fail the change on its own? `block` is the policy's
 * `llm.block` (SI-131); only `blocker` and `major` are ever listed there.
 */
export function blocks(
  finding: ReviewFinding,
  block: readonly FindingSeverity[] = DEFAULT_BLOCK_SEVERITIES,
): boolean {
  return block.includes(finding.severity) && finding.confidence >= BLOCKING_CONFIDENCE;
}

/** Data formats by file extension, as a finding names them. */
const FORMAT_NAMES: Readonly<Record<string, string>> = {
  json: "json",
  jsonl: "json|jsonl",
  ndjson: "json|ndjson",
  yaml: "yaml|yml",
  yml: "yaml|yml",
  toml: "toml",
  xml: "xml",
  csv: "csv",
  tsv: "tsv",
};

/**
 * The phrasings of a finding that says `path`'s own text stops early or does
 * not parse (SI-106), as a part's edge makes a model say.
 *
 * Every file: an unterminated or unclosed bracket, string, block or tag, and a
 * missing closing bracket or quote. These name a piece of the file's text, so
 * "an unclosed resource" or "token truncation" is not one.
 *
 * A data file (JSON, YAML, TOML, XML, CSV and the like), which has no behavior
 * of its own to describe, also: "the file is truncated", "invalid JSON",
 * "unexpected end of JSON input", "the document ends abruptly". On a source file
 * those can describe what the code does ("returns unexpected end of input",
 * "writes a truncated file", "accepts invalid JSON"), so they are never read
 * as a claim about its text there.
 */
function cutFileClaimPatterns(path: string): RegExp[] {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
  const format = FORMAT_NAMES[extension];
  const bracket = "(?:brace|bracket|parenthesis|paren|string|block|tag|quote)";
  const always = [
    new RegExp(
      `\\b(?:unterminated|unclosed|never closed|not closed)\\s+(?:\\w+\\s+)?${bracket}s?\\b`,
      "i",
    ),
    /\bmissing\s+(?:a\s+|an\s+|the\s+)?(?:closing|terminating|final|end)\s+(?:brace|bracket|quote|tag|delimiter|paren\w*)/i,
  ];
  if (!format) return always;
  const whole = `(?:${format}|file|document|contents?|data)`;
  const piece = `(?:${whole}|array|object|list|map|record|row)`;
  const cut = "(?:truncated|cut (?:off|short)|incomplete|unterminated|unclosed)";
  const invalid = "(?:malformed|invalid|unparseable|not valid|not well-formed)";
  return [
    ...always,
    new RegExp(
      `\\b${whole}\\s+(?:is|was|appears|looks|seems)\\s+(?:to be\\s+)?(?:${cut}|${invalid})\\b`,
      "i",
    ),
    new RegExp(`\\b${cut}\\s+${piece}s?\\b`, "i"),
    new RegExp(`\\b${invalid}\\s+${whole}\\b`, "i"),
    new RegExp(`\\bunexpected\\s+end of (?:${format})\\s+(?:input|data|file)\\b`, "i"),
    new RegExp(`\\b${whole}\\s+(?:ends|stops)\\s+(?:abruptly|early|prematurely|mid)`, "i"),
    new RegExp(`\\b(?:${format})\\s+(?:parse|syntax)\\s+error\\b`, "i"),
  ];
}

/**
 * A title that says what code does ("Parser reports a missing closing brace",
 * "Invalid JSON accepted by endpoint"), not what the file's text is: such a
 * finding is never read as a cut-file claim, whatever words follow. Verbs
 * match in any form (accepts, accepted, accepting).
 */
const BEHAVIOR_TITLE =
  /\b(?:parser|loader|reader|decoder|validator|endpoint|handler|server|client|request|(?:accept|reject|return|report|throw|thrown|raise|emit|produce|log|swallow|ignore|allow)\w*)\b/i;

/** A path with no `./` in front. */
function plainPath(path: string): string {
  return path.trim().replace(/^\.\//, "");
}

/**
 * The cut edges a finding's path names. The path as given wins, so a real
 * `a/` or `b/` directory never collides with a file of the same name; only
 * when it names no cut file is a diff prefix (`a/`, `b/`) taken off.
 */
function edgesForPath<T>(edgesByPath: ReadonlyMap<string, T>, path: string): T | undefined {
  const plain = plainPath(path);
  const exact = edgesByPath.get(plain);
  if (exact !== undefined) return exact;
  const unprefixed = plain.replace(/^[ab]\//, "");
  return unprefixed === plain ? undefined : edgesByPath.get(unprefixed);
}

/**
 * How many lines inside the edge of what a part showed a finding may sit and
 * still be read as being about that edge. A part too full to carry its line
 * numbers leaves the model to count from the hunk header, so its count can
 * drift by a few lines over a long piece.
 */
const CUT_EDGE_SLACK = 10;
/** How many lines past the edge a finding may sit: where it says the file ends. */
const CUT_EDGE_OVERSHOOT = 50;

/**
 * Split one part's findings into those kept and those dropped because they
 * judge a file the part showed only some of (SI-106). A file longer than one
 * call's window is split across parts, so a part can end in the middle of a
 * JSON array or a function; the model reading it sees text that stops and
 * calls the file truncated or invalid. It never saw the whole file, so the
 * claim is about the split, not the change.
 *
 * A finding is dropped only when all three hold: its file is one the part
 * cut, it says that file's own text stops early or does not parse (see
 * {@link cutFileClaimPatterns}), and the line it cites is at or near where
 * the part's view of the file starts or stops. A finding with no
 * line, a finding about behavior ("this parser truncates user input"), a
 * finding in the middle of what the part showed, and the same claim on a file
 * the part showed whole are kept.
 */
export function dropCutFileClaims(
  findings: readonly ReviewFinding[],
  cutFiles: readonly {
    path: string;
    edges: readonly { side: "start" | "stop"; line: number }[];
  }[],
): { kept: ReviewFinding[]; dropped: ReviewFinding[] } {
  if (cutFiles.length === 0) return { kept: [...findings], dropped: [] };
  type Edge = { side: "start" | "stop"; line: number };
  const edgesByPath = new Map<string, Edge[]>();
  for (const cut of cutFiles) {
    const path = plainPath(cut.path);
    edgesByPath.set(path, [...(edgesByPath.get(path) ?? []), ...cut.edges]);
  }
  // At a stop edge, a line among the last few the part showed or a little
  // past them (where the model thinks the file ends); at a start edge, the
  // same before the first line shown.
  const near = (line: number, edge: Edge) => {
    const inside = edge.side === "stop" ? edge.line - line : line - edge.line;
    return inside <= CUT_EDGE_SLACK && inside >= -CUT_EDGE_OVERSHOOT;
  };
  // A finding with no line of its own is kept, even with an end line.
  const atEdge = (finding: ReviewFinding, edges: readonly Edge[]) => {
    if (finding.line === undefined) return false;
    const lines = [finding.line, finding.endLine].filter((n): n is number => n !== undefined);
    return lines.some((line) => edges.some((edge) => near(line, edge)));
  };
  const kept: ReviewFinding[] = [];
  const dropped: ReviewFinding[] = [];
  for (const finding of findings) {
    const edges = edgesForPath(edgesByPath, finding.file);
    const text = `${finding.title} ${finding.body}`;
    const claim =
      edges !== undefined &&
      !BEHAVIOR_TITLE.test(finding.title) &&
      cutFileClaimPatterns(finding.file).some((pattern) => pattern.test(text));
    if (claim && atEdge(finding, edges)) dropped.push(finding);
    else kept.push(finding);
  }
  return { kept, dropped };
}

/** A JavaScript-style identifier, as a finding quotes one. */
const IDENT = "[A-Za-z_$][\\w$]*";

/** After a captured name: the whole identifier, not the object of a member expression (`options.logger`). */
const NOT_MEMBER = "(?![\\w$]|\\.[A-Za-z_$])";

/** A word that says the thing is a binding, not a value. */
const KIND = "(?:variable|identifier|name|symbol|function|constant|binding)";

/** "`config` is not defined when the variable is unset" is about a value, not a name. */
const NOT_CONDITIONAL = "(?!\\s+(?:when|if|unless|until|for)\\b)";

/**
 * The phrasings of a finding that says a name is not defined where the diff
 * uses it (SI-158), each capturing the name: "references an undefined
 * logger", "uses undefined variable `x`", "`x` is not defined", "`x` is
 * neither a parameter nor defined", "Cannot find name 'x'". Only claims about
 * a NAME: "returns undefined when..." and "`x` is undefined when the map
 * misses" describe behavior and match none.
 */
const UNDEFINED_NAME_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\bcannot find name\\s+['"\`]?(${IDENT})${NOT_MEMBER}`, "i"),
  // "references an undefined logger": referencing is about a binding.
  new RegExp(
    `\\b(?:references?|referencing)\\s+(?:an?\\s+|the\\s+)?(?:undefined|undeclared|unresolved)\\s+(?:${KIND}\\s+)?\`?(${IDENT})${NOT_MEMBER}\`?`,
    "i",
  ),
  // Other verbs need a word that names a binding: "passes an undefined config"
  // is about a value, "uses undeclared variable x" about a name.
  new RegExp(
    `\\b(?:uses?|using|calls?|calling|reads?|passes|passing)\\s+(?:an?\\s+|the\\s+)?(?:(?:undeclared|unresolved)\\s+(?:${KIND}\\s+)?|undefined\\s+${KIND}\\s+)\`?(${IDENT})${NOT_MEMBER}\`?`,
    "i",
  ),
  new RegExp(
    `\\b(?:undefined|undeclared|unresolved)\\s+(?:variable|identifier|name|symbol|reference)\\s+\`(${IDENT})\``,
    "i",
  ),
  new RegExp(
    `\`?(?<![\\w$.])(${IDENT})\`?\\s+is\\s+(?:not defined|undeclared|never (?:defined|declared|imported))\\b${NOT_CONDITIONAL}`,
    "i",
  ),
  new RegExp(
    `\`?(?<![\\w$.])(${IDENT})\`?\\s+is\\s+neither\\b[^.]*\\b(?:defined|declared|imported)\\b`,
    "i",
  ),
];

/** Words a pattern can catch in place of a name; never treated as one. */
const NOT_A_NAME = new Set([
  "a",
  "an",
  "the",
  "it",
  "this",
  "that",
  "value",
  "variable",
  "identifier",
  "name",
  "symbol",
  "reference",
  "function",
  "when",
  "and",
  "or",
]);

/**
 * The name a finding says is not defined, read from its title first and then
 * its body, or undefined when it makes no such claim.
 */
export function undefinedNameClaim(finding: ReviewFinding): string | undefined {
  for (const text of [finding.title, finding.body]) {
    for (const pattern of UNDEFINED_NAME_PATTERNS) {
      const name = pattern.exec(text)?.[1];
      if (name !== undefined && !NOT_A_NAME.has(name.toLowerCase())) return name;
    }
  }
  return undefined;
}

/**
 * Whether `text` declares or imports `name` at the top level of the file,
 * where it is in scope everywhere below: a `const`, `let`, `var`, function,
 * class, interface, type, enum or namespace of that name (optionally
 * `export`ed or `declare`d), including a later declarator of a multi-binding
 * statement (`const first = 1, logger = make()`), a top-level destructuring
 * whose local binding is that name, or an import that binds it locally (JavaScript and TypeScript,
 * plus Python's `def`, `class` and imports and Go's `func` and `var`).
 * Comments and strings are skipped, and a declaration counts only outside
 * every bracket, so a name declared inside a function or block, however it
 * is indented, is not counted and a real out-of-scope use is still reported.
 * An alias binds only its new name: `import { logger as log }` and
 * `const { logger: log } = ctx` do not declare `logger`. A reading of the
 * source, not a parser: when the source cannot be read cleanly (an
 * unterminated string or comment, unbalanced brackets) nothing counts, so it
 * can only keep a finding, never drop a true one.
 */
export function declaresName(
  text: string,
  name: string,
  path = "",
  { line }: { line?: number } = {},
): boolean {
  const python = /\.pyi?$/i.test(plainPath(path));
  const lang = python ? "python" : /\.go$/i.test(plainPath(path)) ? "go" : "js";
  const jsx = /\.[jt]sx$/i.test(plainPath(path));
  const scanned = scanSource(text, lang, jsx);
  if (scanned === undefined) return false;
  const { code, depth, comment } = scanned;
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const after = "(?![\\w$])";
  // Only runtime bindings count: an ambient `declare`, an interface, a type
  // alias or a type-only import emits nothing at runtime, so it never
  // answers a claim that a name is undefined.
  const lead = `${python ? "^" : "^[ \\t]*"}(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?`;
  // A `const`, `let` or `class` (in Python, any binding) declared below the
  // use may not exist yet when the use runs: at the top level, or in a block
  // that runs as the module loads, it is still in its temporal dead zone. A
  // use inside a function that runs later would be fine, but telling the two
  // apart takes more than a scan, so a later declaration never counts.
  const useAt = line === undefined || lang === "go" ? undefined : lineStart(code, line);
  const tooLate = (index: number, kind: string): boolean =>
    useAt !== undefined &&
    index > useAt &&
    (python || /^(?:const|let|class|abstract|enum)/.test(kind));
  const atTop = (match: RegExpExecArray): boolean =>
    depth[match.index] === 0 && (python || startsStatement(code, match.index));
  const each = (pattern: RegExp, test: (match: RegExpExecArray) => boolean): boolean => {
    for (const match of code.matchAll(pattern)) {
      if (atTop(match) && test(match)) return true;
    }
    return false;
  };
  if (
    each(
      new RegExp(
        `${lead}(const|let|var|function\\s*\\*?|class|abstract\\s+class|enum|namespace|def|func)\\s+${n}${after}`,
        "gm",
      ),
      (match) => !tooLate(match.index, match[1] ?? ""),
    )
  ) {
    return true;
  }
  // Top-level destructuring: the local bindings of the pattern, then `=`.
  if (
    each(new RegExp(`${lead}(const|let|var)\\s*(?=[{[])`, "gm"), (match) => {
      if (tooLate(match.index, match[1] ?? "")) return false;
      const open = match.index + match[0].length;
      const close = closingBracket(code, open);
      if (close === undefined || !/^\s*=/.test(code.slice(close + 1))) return false;
      return patternNames(code.slice(open, close + 1)).includes(name);
    })
  ) {
    return true;
  }
  // Later declarators of a multi-binding statement: `const first = 1, logger = make();`.
  if (
    lang === "js" &&
    each(new RegExp(`${lead}(const|let|var)(?![\\w$])`, "gm"), (match) => {
      const kind = match[1] ?? "";
      return laterDeclarators(
        text,
        comment,
        code,
        depth,
        match.index + match[0].length,
        kind === "const",
        jsx,
      )
        .filter((binding) => binding.name === name)
        .some((binding) => !tooLate(binding.at, kind));
    })
  ) {
    return true;
  }
  if (python) {
    return (
      each(
        /^from[ \t]+\S+[ \t]+import[ \t]+(\([^)]*\)|[^\n]*)/gm,
        (match) =>
          !tooLate(match.index, "import") &&
          importedNames((match[1] ?? "").replace(/[()]/g, "")).includes(name),
      ) ||
      each(
        /^import[ \t]+([^\n]*)/gm,
        (match) =>
          !tooLate(match.index, "import") &&
          splitTopLevel(match[1] ?? "").some((part) => pythonModuleBinding(part) === name),
      )
    );
  }
  return (
    each(
      /^[ \t]*import\s+(type\s+)?(?:([A-Za-z_$][\w$]*)\s*,\s*)?\{([^}]*)\}\s*from\b/gm,
      (match) =>
        match[1] === undefined &&
        (match[2] === name || importedNames(match[3] ?? "").includes(name)),
    ) ||
    each(
      /^[ \t]*import\s+(type\s+)?(?:([A-Za-z_$][\w$]*)\s*,\s*)?(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s*(?:,|from\b)/gm,
      (match) => match[1] === undefined && (match[2] === name || match[3] === name),
    )
  );
}

/** Characters that, ending a line, carry the statement on to the next one. */
const CONTINUES_AFTER = /[,=([{+\-*/%&|?:<.!~^]/;
/** Characters that, starting a line, continue the statement from the line before. */
const CONTINUES_BEFORE = /[,.?:=+\-*/%&|<>)\]}]/;

/**
 * The names, with where each is bound, of the second and later declarators of the `const`, `let`
 * or `var` statement whose declarator list starts at `start`, in code whose
 * comments and strings are blanked: `logger` in `const first = 1, logger =
 * make();`. A declarator counts only at the statement's own bracket depth and
 * outside angle brackets (a type annotation's, or an initializer's type
 * parameters or arguments), and must be followed by `=` (or
 * a type annotation); in a `let` or `var`, a bare name ending the declarator
 * counts too. The statement ends at a `;` or at a line break that does not
 * continue it, and with `jsx`, at a `<` in an initializer, which may open an
 * element whose text would read as code. A reading, not a parser: anything it cannot place is left out,
 * which only keeps a finding.
 */
function laterDeclarators(
  text: string,
  comment: readonly boolean[],
  code: string,
  depth: number[],
  start: number,
  needsInit: boolean,
  jsx = false,
): { name: string; at: number }[] {
  const base = depth[start - 1] ?? 0;
  const names: { name: string; at: number }[] = [];
  let state: "binding" | "type" | "init" = "binding";
  let angle = 0;
  const nextCode = (from: number): number => {
    let k = from;
    while (k < code.length && /\s/.test(code[k] as string)) k++;
    return k;
  };
  const isAssign = (k: number): boolean =>
    code[k] === "=" &&
    code[k + 1] !== "=" &&
    code[k + 1] !== ">" &&
    !/[=!<>]/.test(code[k - 1] ?? "");
  // Whether the statement ends at the line break at `k`. In an initializer a
  // next line starting with `(` or `[` continues it, as JavaScript reads it
  // (`1\n[0]` is `1[0]`, SI-163); after a bare binding it does not.
  const endsAt = (k: number, inInit: boolean): boolean => {
    let p = k - 1;
    // Skip whitespace and comments. A string the scan blanked at the end of
    // the line is a value, so it ends the statement rather than carrying it on.
    while (p >= start && (comment[p] === true || /[ \t\r]/.test(text[p] as string))) p--;
    const before = p < start ? "" : code[p] === " " ? "x" : (code[p] as string);
    if (CONTINUES_AFTER.test(before)) return false;
    if (before === ">" && code[p - 1] === "=") return false;
    const after = code[nextCode(k)];
    if (inInit && (after === "(" || after === "[")) return false;
    return after === undefined || !CONTINUES_BEFORE.test(after);
  };
  const declarator = (from: number): void => {
    const at = nextCode(from);
    const c = code[at];
    if (c === "{" || c === "[") {
      const close = closingBracket(code, at);
      if (close !== undefined && isAssign(nextCode(close + 1))) {
        names.push(...patternNames(code.slice(at, close + 1)).map((name) => ({ name, at })));
      }
      return;
    }
    const id = new RegExp(`^${IDENT}`).exec(code.slice(at, at + 200))?.[0];
    if (id === undefined) return;
    const end = at + id.length;
    const k = nextCode(end);
    const follow = code[k];
    const bare =
      !needsInit &&
      (follow === undefined ||
        follow === "," ||
        follow === ";" ||
        (code.slice(end, k).includes("\n") && !CONTINUES_BEFORE.test(follow)));
    if (isAssign(k) || follow === ":" || (follow === "!" && code[k + 1] === ":") || bare) {
      names.push({ name: id, at });
    }
  };
  // In an initializer, a `<` opens type parameters or arguments, not a
  // comparison, when it starts the value or directly follows a name:
  // `<T, U = string>(x: T) => x` and `make<A, B>()`. A comparison written
  // `a<b` reads as one too, which only leaves a later declarator out.
  const opensTypeArguments = (k: number): boolean => {
    if (/[\w$]/.test(code[k - 1] ?? "")) return true;
    let p = k - 1;
    while (p >= start && /\s/.test(code[p] as string)) p--;
    if (p < start || /[=(,:?]/.test(code[p] as string)) return true;
    // `async <T, U = string>(x: T) => x`
    return /(?:^|[^\w$])async$/.test(code.slice(Math.max(0, p - 6), p + 1));
  };
  for (let i = start; i < code.length; i++) {
    if (depth[i] !== base) continue;
    const c = code[i];
    if (c === ";") break;
    if (c === "\n" && angle === 0 && endsAt(i, state === "init")) break;
    // In a .jsx or .tsx file a `<` in an initializer may open an element,
    // whose text the scan cannot tell from code: stop at it.
    if (jsx && state === "init" && c === "<") break;
    if (state === "binding" && c === ":") {
      state = "type";
    } else if (c === "<" && (state === "type" || opensTypeArguments(i))) {
      angle++;
    } else if (c === ">" && angle > 0 && code[i - 1] !== "=") {
      angle--;
    } else if (state !== "init" && angle === 0 && isAssign(i)) {
      state = "init";
    } else if (c === "," && angle === 0) {
      declarator(i + 1);
      state = "binding";
    }
  }
  return names;
}

/**
 * The local runtime names an import list binds: `a` and `c as d` bind a and
 * d; a `type b` specifier binds no runtime value.
 */
function importedNames(list: string): string[] {
  return splitTopLevel(list).flatMap((part) => {
    if (/^\s*type\s/.test(part)) return [];
    const words = part
      .trim()
      .replace(/^type\s+/, "")
      .split(/\s+as\s+/);
    const local = words[words.length - 1]?.trim() ?? "";
    return new RegExp(`^${IDENT}$`).test(local) ? [local] : [];
  });
}

/** The name Python's `import a.b` or `import a.b as c` binds: a, or c. */
function pythonModuleBinding(part: string): string | undefined {
  const words = part.trim().split(/\s+as\s+/);
  const local = words.length > 1 ? words[words.length - 1] : words[0]?.split(".")[0];
  return local?.trim();
}

/** The local names a destructuring pattern (`{...}` or `[...]`) binds. */
function patternNames(pattern: string): string[] {
  const object = pattern.startsWith("{");
  return splitTopLevel(pattern.slice(1, -1)).flatMap((element) => {
    const colon = object ? topLevelIndex(element, ":") : -1;
    return bindingNames(colon >= 0 ? element.slice(colon + 1) : element);
  });
}

/** The names one binding target binds: an identifier (with any default) or a nested pattern. */
function bindingNames(target: string): string[] {
  const t = target
    .trim()
    .replace(/^\.\.\./, "")
    .trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    const close = closingBracket(t, 0);
    return close === undefined ? [] : patternNames(t.slice(0, close + 1));
  }
  const id = new RegExp(`^(${IDENT})`).exec(t)?.[1];
  return id === undefined ? [] : [id];
}

/** `text` split at commas outside brackets. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let level = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") level++;
    else if (c === ")" || c === "]" || c === "}") level--;
    else if (c === "," && level === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.filter((part) => part.trim() !== "");
}

/** The first index of `char` in `text` outside brackets, or -1. */
function topLevelIndex(text: string, char: string): number {
  let level = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") level++;
    else if (c === ")" || c === "]" || c === "}") level--;
    else if (c === char && level === 0) return i;
  }
  return -1;
}

/** The index of the bracket closing the one at `open`, in text whose strings are blanked. */
function closingBracket(text: string, open: number): number | undefined {
  let level = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") level++;
    else if (c === ")" || c === "]" || c === "}") {
      level--;
      if (level === 0) return i;
    }
  }
  return undefined;
}

/** The offset where `line` (1-based) starts, or undefined past the end of the file. */
function lineStart(code: string, line: number): number | undefined {
  let at = 0;
  for (let n = 1; n < line; n++) {
    const next = code.indexOf("\n", at);
    if (next < 0) return undefined;
    at = next + 1;
  }
  return at;
}

/** Words after which what follows is an expression, not a statement. */
const EXPRESSION_AFTER_WORDS = new Set([
  "return",
  "yield",
  "await",
  "typeof",
  "void",
  "new",
  "delete",
  "in",
  "of",
  "case",
  "throw",
  "instanceof",
  "extends",
]);

/**
 * Whether the code at `index` starts a statement rather than continuing an
 * expression: `const saved =\nfunction logger() {}` is a named function
 * expression, whose name binds nothing outside it.
 */
function startsStatement(code: string, index: number): boolean {
  let j = index - 1;
  while (j >= 0 && /\s/.test(code[j] as string)) j--;
  if (j < 0) return true;
  const prev = code[j] as string;
  // `const`, `let`, `var`, `enum` and `import` never continue an expression.
  // A `function` or `class` after a type alias ending in `>` with no
  // semicolon (`type Pair = Map<A, B>`) starts a statement too.
  const word = /^[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?([A-Za-z_$][\w$]*)/.exec(
    code.slice(index, index + 80),
  )?.[1];
  if (prev === ">" && code[j - 1] !== "=") {
    if (word !== undefined && /^(?:const|let|var|enum|import)$/.test(word)) return true;
    const lineAt = code.lastIndexOf("\n", j) + 1;
    if (/^[ \t]*(?:export\s+)?(?:declare\s+)?type\s+[A-Za-z_$]/.test(code.slice(lineAt, j))) {
      return true;
    }
  }
  if (/[=(,:?![&|+\-*/%<>~^.]/.test(prev)) return false;
  if (/[\w$]/.test(prev)) {
    const word = /([A-Za-z_$][\w$]*)$/.exec(code.slice(Math.max(0, j - 20), j + 1))?.[1];
    return word === undefined || !EXPRESSION_AFTER_WORDS.has(word);
  }
  return true;
}

/** The bracket each closing bracket must match. */
const OPENER: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

/** Words after which a `/` starts a regular expression rather than a division. */
const REGEX_AFTER_WORDS = new Set([
  "return",
  "typeof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "void",
  "yield",
  "await",
  "delete",
  "instanceof",
  "new",
  "throw",
]);

/**
 * The source with every comment and string blanked to spaces (newlines kept,
 * so offsets and line starts stay put), and the bracket depth at each offset.
 * Undefined when the source does not read cleanly: an unterminated string,
 * comment or template, or brackets that do not balance or pair up.
 * `comment` marks the offsets that were comments, as against strings.
 *
 * With `jsx`, an apostrophe right after a letter or digit (`Don't`, `it's`)
 * is read as JSX text, not as the start of a string (SI-163): otherwise it
 * pairs with the next quote on the line, as in `<p>Don't {format('x')}</p>`,
 * and the brackets between stop balancing. Code almost never writes a string
 * straight after a word, and reading one as code only risks the file reading
 * as unbalanced, which keeps a finding.
 */
function scanSource(
  text: string,
  lang: "js" | "python" | "go",
  jsx = false,
): { code: string; depth: number[]; comment: boolean[] } | undefined {
  const out = text.split("");
  const depth = new Array<number>(text.length).fill(0);
  const comment = new Array<boolean>(text.length).fill(false);
  const stack: string[] = [];
  const templates: number[] = [];
  let lastCode = "";
  const blank = (from: number, to: number, isComment = false): void => {
    for (let k = from; k < to && k < text.length; k++) {
      depth[k] = stack.length;
      comment[k] = isComment;
      if (out[k] !== "\n") out[k] = " ";
    }
  };
  // Reads a template literal's text from `from` up to its closing backtick
  // or its next `${`. Returns where code resumes, or undefined when unterminated.
  const template = (from: number): number | undefined => {
    for (let j = from; j < text.length; j++) {
      if (text[j] === "\\") {
        j++;
      } else if (text[j] === "`") {
        blank(from, j + 1);
        return j + 1;
      } else if (lang === "js" && text[j] === "$" && text[j + 1] === "{") {
        blank(from, j + 2);
        templates.push(stack.length);
        stack.push("{");
        return j + 2;
      }
    }
    return undefined;
  };
  let i = 0;
  if (lang === "js" && text.startsWith("#!")) {
    const end = text.indexOf("\n");
    blank(0, end < 0 ? text.length : end, true);
    i = end < 0 ? text.length : end;
  }
  while (i < text.length) {
    const c = text[i] as string;
    const next = text[i + 1];
    if (lang === "python" ? c === "#" : c === "/" && next === "/") {
      const end = text.indexOf("\n", i);
      blank(i, end < 0 ? text.length : end, true);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (lang !== "python" && c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return undefined;
      blank(i, end + 2, true);
      i = end + 2;
      continue;
    }
    if (lang === "python" && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const quote = text.slice(i, i + 3);
      let j = i + 3;
      while (j < text.length && !text.startsWith(quote, j)) j += text[j] === "\\" ? 2 : 1;
      if (j >= text.length) return undefined;
      blank(i, j + 3);
      i = j + 3;
      continue;
    }
    const jsxApostrophe = jsx && c === "'" && /[\p{L}\p{N}]/u.test(text[i - 1] ?? "");
    if ((c === '"' || c === "'") && !jsxApostrophe) {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      if (j >= text.length || text[j] !== c) return undefined;
      blank(i, j + 1);
      i = j + 1;
      lastCode = c;
      continue;
    }
    if (c === "`" && lang !== "python") {
      const resume = template(i + 1);
      if (resume === undefined) return undefined;
      blank(i, i + 1);
      i = resume;
      lastCode = "`";
      continue;
    }
    if (lang === "js" && c === "/" && startsRegex(text, i, lastCode)) {
      let j = i + 1;
      let inClass = false;
      while (j < text.length && text[j] !== "\n") {
        if (text[j] === "\\") j++;
        else if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        else if (text[j] === "/" && !inClass) break;
        j++;
      }
      if (j < text.length && text[j] === "/") {
        j++;
        while (j < text.length && /[a-z]/i.test(text[j] as string)) j++;
        blank(i, j);
        i = j;
        lastCode = "/";
        continue;
      }
    }
    depth[i] = stack.length;
    if (c === "(" || c === "[" || c === "{") {
      stack.push(c);
    } else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== OPENER[c]) return undefined;
      if (c === "}" && templates.length > 0 && templates[templates.length - 1] === stack.length) {
        templates.pop();
        const resume = template(i + 1);
        if (resume === undefined) return undefined;
        i = resume;
        lastCode = "`";
        continue;
      }
    }
    if (!/\s/.test(c)) lastCode = c;
    i++;
  }
  if (stack.length > 0 || templates.length > 0) return undefined;
  return { code: out.join(""), depth, comment };
}

/** Whether the `/` at `i` starts a regular expression, judged by the code before it. */
function startsRegex(text: string, i: number, lastCode: string): boolean {
  const next = text[i + 1];
  if (next === "/" || next === "*") return false;
  if (lastCode === "") return true;
  if (/[\w$]/.test(lastCode)) {
    const word = /([A-Za-z_$][\w$]*)\s*$/.exec(text.slice(Math.max(0, i - 20), i))?.[1];
    return word !== undefined && REGEX_AFTER_WORDS.has(word);
  }
  return !/[)\]`'"/]/.test(lastCode);
}

/**
 * Split findings into those kept and those dropped because they call a name
 * undefined that the cited file, read at the revision under review, declares
 * or imports (SI-158). The review sees only the changed hunks, so a module's
 * own `logger`, declared at the top of the file, looks undefined to it. A file
 * that could not be read, or that does not declare the name, keeps the
 * finding: a definition the change really removed is still reported.
 */
export function dropUndefinedNameClaims(
  findings: readonly ReviewFinding[],
  texts: ReadonlyMap<string, string | null>,
): { kept: ReviewFinding[]; dropped: ReviewFinding[] } {
  const kept: ReviewFinding[] = [];
  const dropped: ReviewFinding[] = [];
  for (const finding of findings) {
    const name = undefinedNameClaim(finding);
    const text = name === undefined ? undefined : fileText(texts, finding.file);
    if (
      name !== undefined &&
      typeof text === "string" &&
      declaresName(text, name, finding.file, { line: finding.line })
    ) {
      dropped.push(finding);
    } else {
      kept.push(finding);
    }
  }
  return { kept, dropped };
}

/**
 * The paths to read for {@link dropUndefinedNameClaims}: each cited file,
 * with and without a diff prefix, for at most `maxFiles` distinct files.
 */
export function undefinedNameClaimPaths(
  findings: readonly ReviewFinding[],
  maxFiles = Number.POSITIVE_INFINITY,
): string[] {
  const paths = new Set<string>();
  const files = new Set<string>();
  for (const finding of findings) {
    if (undefinedNameClaim(finding) === undefined) continue;
    const plain = plainPath(finding.file);
    const unprefixed = plain.replace(/^[ab]\//, "");
    if (unprefixed === "") continue;
    if (!files.has(unprefixed) && files.size >= maxFiles) continue;
    files.add(unprefixed);
    paths.add(plain);
    paths.add(unprefixed);
  }
  return [...paths];
}

/** A finding's file text: the path as given, else without a diff prefix. */
function fileText(
  texts: ReadonlyMap<string, string | null>,
  path: string,
): string | null | undefined {
  const plain = plainPath(path);
  const exact = texts.get(plain);
  if (typeof exact === "string") return exact;
  const unprefixed = plain.replace(/^[ab]\//, "");
  return unprefixed === plain ? exact : texts.get(unprefixed);
}

/** Most severe first, then most confident, then by place in the diff. */
export function sortFindings(findings: readonly ReviewFinding[]): ReviewFinding[] {
  return [...findings].sort(
    (a, b) =>
      FINDING_SEVERITIES.indexOf(a.severity) - FINDING_SEVERITIES.indexOf(b.severity) ||
      b.confidence - a.confidence ||
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0),
  );
}

/**
 * One finding as a line of `EvalResult.issues`. The location is written as
 * `path:start-end`, the form the change page, the GitHub comment and the review
 * eval suite's location parser all read.
 */
export function formatFinding(finding: ReviewFinding): string {
  const where =
    finding.line === undefined
      ? finding.file
      : finding.endLine !== undefined && finding.endLine > finding.line
        ? `${finding.file}:${finding.line}-${finding.endLine}`
        : `${finding.file}:${finding.line}`;
  const confidence = Math.round(finding.confidence * 100) / 100;
  const body = finding.body.length > 0 ? `: ${finding.body}` : "";
  return `[${finding.severity}] ${where} ${finding.title}${body} (${finding.category}, confidence ${confidence})`;
}

export function unfence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```[A-Za-z]*\s*\n([\s\S]*?)\n?```$/.exec(trimmed);
  return fenced?.[1] ?? trimmed;
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function normalizeFinding(raw: unknown): ReviewFinding | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const f = raw as Record<string, unknown>;
  const title = typeof f.title === "string" ? oneLine(f.title, MAX_TITLE_CHARS) : "";
  const body = typeof f.body === "string" ? oneLine(f.body, MAX_BODY_CHARS) : "";
  // A finding that says nothing is not a finding, wherever it points.
  if (title.length === 0 && body.length === 0) return null;
  const file =
    typeof f.file === "string" && f.file.trim().length > 0
      ? oneLine(f.file.replace(/^[ab]\//, ""), MAX_FILE_CHARS)
      : "(unknown file)";
  const line = positiveInt(f.line);
  const endLine = line === undefined ? undefined : positiveInt(f.endLine);
  const severity = FINDING_SEVERITIES.includes(f.severity as FindingSeverity)
    ? (f.severity as FindingSeverity)
    : "minor";
  // A finding with no stated confidence is not assumed certain: below the
  // blocking bar, so it is reported but cannot fail the change alone.
  const confidence =
    typeof f.confidence === "number" && Number.isFinite(f.confidence)
      ? Math.min(1, Math.max(0, f.confidence))
      : 0.5;
  const category =
    typeof f.category === "string" && f.category.trim().length > 0
      ? oneLine(f.category, MAX_CATEGORY_CHARS)
      : "general";
  return {
    file,
    ...(line !== undefined ? { line } : {}),
    ...(line !== undefined && endLine !== undefined && endLine > line ? { endLine } : {}),
    severity,
    category,
    title: title.length > 0 ? title : oneLine(body, MAX_TITLE_CHARS),
    body: title.length > 0 ? body : "",
    confidence,
  };
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/** How far from a changed line a minor finding may sit and still be about it. */
const CHANGED_LINE_SLACK = 2;
/** How far apart two findings' lines may be and still be the same finding. */
const SAME_FINDING_LINE_SLACK = 5;

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const DIFF_FILE_HEADER = /^\+\+\+ b\/(.+)$/;

/**
 * The new-side lines a diff changes, by file: every added line, and the line
 * a removal sits before (so a finding about a deletion counts as on it).
 */
export function changedLinesByFile(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let file: string | undefined;
  let oldPath: string | undefined;
  let line: number | undefined;
  for (const text of diff.split("\n")) {
    if (text.startsWith("diff --git ")) {
      file = undefined;
      oldPath = undefined;
      line = undefined;
      continue;
    }
    if (line === undefined && text.startsWith("--- a/")) {
      oldPath = plainPath(text.slice("--- a/".length));
      continue;
    }
    if (line === undefined && text === "+++ /dev/null") {
      // A deleted file: its removals count as changes to its old path.
      file = oldPath;
      continue;
    }
    const header = line === undefined ? DIFF_FILE_HEADER.exec(text) : null;
    if (header) {
      file = plainPath(header[1] as string);
      continue;
    }
    const hunk = HUNK_HEADER.exec(text);
    if (hunk) {
      line = Math.max(1, Number(hunk[1]));
      continue;
    }
    if (file === undefined || line === undefined) continue;
    const lines = out.get(file) ?? new Set<number>();
    out.set(file, lines);
    if (text.startsWith("+")) {
      lines.add(line);
      line++;
    } else if (text.startsWith("-")) {
      lines.add(line);
    } else if (text.startsWith(" ")) {
      line++;
    }
  }
  return out;
}

/** An earlier finding as `formatFinding` wrote it: where it was and its category. */
const PRIOR_FINDING =
  /^\[(?:blocker|major|minor|nit)\] (\S+?)(?::(\d+)(?:-\d+)?)? (.*) \(([^,()]+), confidence [\d.]+\)$/s;

/**
 * A follow-up review's new findings, less those that only repeat what the last
 * review already said or that raise a small point on lines the follow-up did
 * not change (SI-145). Each earlier finding is re-checked and listed again
 * anyway, so a new finding in the same file, near the same line and of the same
 * category is the same finding said twice. A minor or nit finding away from
 * every changed line is about code the last review already read and passed
 * over; it would only add a round. Blocker and major findings are kept wherever
 * they are, since a real problem is worth a round whenever it is seen.
 */
export function dropRepeatedFindings(
  findings: readonly ReviewFinding[],
  args: { priorFindings: readonly string[]; diff: string },
): { kept: ReviewFinding[]; dropped: ReviewFinding[] } {
  const changed = changedLinesByFile(args.diff);
  const prior = args.priorFindings.flatMap((line) => {
    const match = PRIOR_FINDING.exec(line);
    if (!match) return [];
    const [, file, start, text, category] = match;
    return [
      {
        file: plainPath(file as string),
        line: start === undefined ? undefined : Number(start),
        // Title and body as one text: a title may hold ": " itself.
        text: (text as string).trim().toLowerCase(),
        category: (category as string).trim().toLowerCase(),
      },
    ];
  });
  // An earlier finding carried over from before the last review is listed
  // without its line (the code may have moved), so it matches by title then.
  const repeats = (finding: ReviewFinding) =>
    prior.some(
      (earlier) =>
        earlier.file === plainPath(finding.file) &&
        earlier.category === finding.category.trim().toLowerCase() &&
        (earlier.line !== undefined && finding.line !== undefined
          ? Math.abs(earlier.line - finding.line) <= SAME_FINDING_LINE_SLACK
          : sameTitle(earlier.text, finding.title)),
    );
  // The earlier text is "title" or "title: body"; the new title must be all of
  // the first, or end where the body starts.
  const sameTitle = (text: string, title: string) => {
    const t = title.trim().toLowerCase();
    return text === t || text.startsWith(`${t}: `);
  };
  const onChangedLine = (finding: ReviewFinding) => {
    const lines = edgesForPath(changed, finding.file);
    if (lines === undefined) return false;
    // A finding about a file the follow-up changed, with no line, stays.
    if (finding.line === undefined) return true;
    const from = finding.line - CHANGED_LINE_SLACK;
    const to = (finding.endLine ?? finding.line) + CHANGED_LINE_SLACK;
    for (const line of lines) if (line >= from && line <= to) return true;
    return false;
  };
  const small = (finding: ReviewFinding) =>
    finding.severity === "minor" || finding.severity === "nit";
  const kept: ReviewFinding[] = [];
  const dropped: ReviewFinding[] = [];
  for (const finding of findings) {
    if (repeats(finding) || (small(finding) && !onChangedLine(finding))) dropped.push(finding);
    else kept.push(finding);
  }
  return { kept, dropped };
}
