/**
 * SI-421: every machine-readable error code the API can return is listed on
 * the errors page (`docs/api/errors.md`), and every code listed there is one
 * the source still returns.
 *
 * Routes answer errors as `{ error, code }`, and codes arrive with features:
 * nothing else noticed when one shipped without a line on the errors page, or
 * when a listed one stopped existing. This test reads the source with the
 * TypeScript parser (not a grep) and collects every upper-case code string
 * (`STALE_BASE`, `CSRF`) that is written where a response's `code` comes from:
 *
 * - a `code` property in an object literal: `{ error, code: "X" }`, also
 *   through a ternary, `??`, `as`, or a `const` it names (in scope, or an
 *   exported `const` anywhere in `src/`, also when imported under another
 *   name, `import { X as Y }`, or read through `import * as ns` as `ns.X`);
 * - the code argument of `new AppError(message, "X", status)` and of a
 *   subclass's `super(message, "X", ...)`. `handleError` and `appError` send
 *   any `AppError`'s code, even on a 500 (whose message is fixed);
 * - the argument of a helper whose parameter named `code` reaches a `code`
 *   property or an `AppError`, such as a route's local `refuse(...)`. A helper
 *   whose `code` only ends up in a redirect's query string (a form's notice)
 *   is not one;
 * - a member of a string-literal union type whose name ends in `Code`.
 *
 * Codes collected anywhere in `src/` must be on the errors page or in
 * {@link NOT_DOCUMENTED} with a reason: besides the routes and services, that
 * takes in the storage, GitHub, backup, evaluation and deploy layers, whose
 * errors reach clients through `handleError` and routes that pass them on. A
 * code on the errors page must be collected somewhere in `src/`. A code
 * counts as listed on the errors page when it opens a bullet under
 * "Machine-readable error codes" (several may open one, joined by ` / `). The
 * import job failure categories, named there in prose, are not response codes
 * and do not count.
 *
 * The lower-case codes some settings routes send (`invalid-repo` from the
 * mirror route) are the settings page's notice vocabulary, documented with
 * their endpoints, and are not checked here. So are SCIM's and the OAuth
 * server's errors, which use their protocols' own vocabularies.
 *
 * `docs/api/openapi.yml` names codes in the `enum` of a `code` property and in
 * the description of the shared error schema's `code`; each of those must be
 * on the errors page too.
 */
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = new URL("../", import.meta.url);

/** Where codes are collected that must be on the errors page: all of `src/` (SI-426). */
const RETURNED_DIRS = ["src/"];

/** A machine-readable error code: upper case, digits and underscores. */
const CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

/** Reasons several {@link NOT_DOCUMENTED} codes share. */
const ERRNO =
  "The in-memory file system's errno code, read by isomorphic-git; git operations wrap a failure in their own error before a route sees it";
const ISSUE_IMPORT =
  "The issue import route answers with its settings notice vocabulary (`active`, `private`, `github`, `failed`), and the import queue records the rest on the run";
const OAUTH =
  "Raised for the OAuth server, which answers it with OAuth's own lower-case error (`invalid_scope`, `invalid_redirect_uri`, `invalid_client_metadata`)";
const EVALUATOR =
  "Raised by a model call inside an evaluator; runEvaluators turns any evaluator error into a failing run's reason, never a code";
const BACKUP =
  "Raised by backups (a cron) and restores; the admin restore routes answer any 500 with the fixed `Internal error` and no code";
const CLONE_FREE_COMMIT =
  "Raised by the clone-free commit builder, which no route calls yet (SI-46); document it when one does";

/**
 * Codes the collector finds in {@link RETURNED_DIRS} that no API client ever
 * receives, each with why. Keep this short: a code a client can see belongs on
 * the errors page.
 */
const NOT_DOCUMENTED: Record<string, string> = {
  RESYNC_CONFIRMATION_REQUIRED:
    "Only the settings page's form post can get it, and a form post is answered with a redirect, never JSON",
  MERGE_NOT_RECORDED:
    "A placeholder for a merge whose status write never ran; only the merge landing lease reads it",
  IMPORT_FAILED:
    "Raised by a background import, which records the message on the import status; no request waits on it",
  IMPORT_INCOMPLETE:
    "Raised by a background sync, which records the message on the sync status; no request waits on it",
  INVALID_PROJECT:
    "A guard for a project record with no namespace or slug, which no request can name: routes find a project by both",
  AI_LIMIT_REACHED: EVALUATOR,
  LLM_PROVIDER_RESPONSE: EVALUATOR,
  ARTIFACTS_FILE_TOO_LARGE:
    "File reads, the API's included, show the file as too large to display; listings and logs fall back to a clone",
  NATIVE_DIFF_UNAVAILABLE: "Its only caller reads it as 'build the diff from clones instead'",
  BACKUP_ERROR: BACKUP,
  CONFIG_ERROR: BACKUP,
  KV_ERROR: "A failed repository snapshot write, which its only caller logs and carries on from",
  INVALID_REMOTE:
    "A guard against storing a workspace whose remote is not an Artifacts remote; workspace creation answers its failure with a code-less 500",
  PASSKEY_EXISTS: "Passkey registration answers it as a 409 with its message and no code",
  MIRROR_TARGET_TAKEN: "The mirror settings route answers it with its notice vocabulary (`taken`)",
  DEPLOY_CONFIG_TOO_LARGE:
    "Raised by the deploy runner, a queue consumer, which records it on the deployment",
  GITHUB_BRANCH_NOT_FOUND:
    "Raised by background imports, which record it on the import, and by resync, which answers RESYNC_UPSTREAM_UNAVAILABLE",
  PR_FETCH_TOO_LARGE: "Its only caller, the pull request import, answers PR_TOO_LARGE in its place",
  INVALID_STATE:
    "Reaches no client: POST .../sync refuses a project it can't sync from before the update check that raises it, the scheduled auto-sync only logs it, the import cancel route answers it as a code-less 400, GitHub verdict posting only logs it, and import status writes take only valid statuses",
  SYNC_ERROR:
    "Reaches no client: POST .../sync answers a failed update check with a code-less 500 and records it on the project, and the scheduled auto-sync only logs it",
  EEXIST: ERRNO,
  EINVAL: ERRNO,
  EISDIR: ERRNO,
  ELOOP: ERRNO,
  ENOENT: ERRNO,
  ENOTDIR: ERRNO,
  ENOTEMPTY: ERRNO,
  GITHUB_PRIVATE_ISSUES_NOT_LINKED: ISSUE_IMPORT,
  GITHUB_VISIBILITY_UNCHECKED: ISSUE_IMPORT,
  IMPORT_ACTIVE: ISSUE_IMPORT,
  QUEUE_UNAVAILABLE: ISSUE_IMPORT,
  QUEUE_SEND_FAILED: ISSUE_IMPORT,
  INVALID_CLIENT_METADATA: OAUTH,
  INVALID_REDIRECT_URI: OAUTH,
  INVALID_SCOPE: OAUTH,
  FILE_TOO_LARGE: CLONE_FREE_COMMIT,
  NOTHING_TO_COMMIT: CLONE_FREE_COMMIT,
  PUSH_TOO_LARGE: CLONE_FREE_COMMIT,
  TOO_MANY_TREES: CLONE_FREE_COMMIT,
};

/** One source file, by its path from the repository root. */
interface SourceFile {
  path: string;
  text: string;
}

/** Every code the collector found, with the `path:line` places it was found. */
type CodeSites = Map<string, string[]>;

type FunctionLike =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration;

function isFunctionLike(node: ts.Node): node is FunctionLike {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function isExported(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  );
}

function propertyName(node: ts.PropertyAssignment): string | undefined {
  return ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : undefined;
}

function calleeName(node: ts.CallExpression | ts.NewExpression): string | undefined {
  if (node.expression.kind === ts.SyntaxKind.SuperKeyword) return "super";
  return ts.isIdentifier(node.expression) ? node.expression.text : undefined;
}

/** String literals an expression can evaluate to, without following names. */
function literalStrings(expr: ts.Expression | undefined, out: string[] = []): string[] {
  if (!expr) return out;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) out.push(expr.text);
  else if (ts.isConditionalExpression(expr)) {
    literalStrings(expr.whenTrue, out);
    literalStrings(expr.whenFalse, out);
  } else if (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  ) {
    literalStrings(expr.expression, out);
  }
  return out;
}

/** The parameter named `code` (or `errorCode`), if the function has one. */
function codeParameter(fn: FunctionLike): { index: number; name: string } | undefined {
  const index = fn.parameters.findIndex(
    (p) => ts.isIdentifier(p.name) && /^(?:code|errorCode)$/.test(p.name.text),
  );
  const param = fn.parameters[index];
  return param && ts.isIdentifier(param.name) ? { index, name: param.name.text } : undefined;
}

/** Whether a function's `name` parameter reaches a `code` property or an AppError's code. */
function carriesCode(fn: FunctionLike, name: string): boolean {
  let carries = false;
  const visit = (node: ts.Node): void => {
    if (carries) return;
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === "code" && name === "code") {
      carries = true;
    } else if (
      ts.isPropertyAssignment(node) &&
      propertyName(node) === "code" &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === name
    ) {
      carries = true;
    } else if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments) {
      const callee = calleeName(node);
      const arg = node.arguments[1];
      if ((callee === "AppError" || callee === "super") && arg && ts.isIdentifier(arg)) {
        carries = arg.text === name;
      }
    }
    ts.forEachChild(node, visit);
  };
  if (fn.body) visit(fn.body);
  return carries;
}

/**
 * Collects every error code written where a response's `code` comes from.
 * See the file comment for the patterns.
 */
function collectCodes(files: SourceFile[]): CodeSites {
  const sources = files.map((file) =>
    ts.createSourceFile(
      file.path,
      file.text,
      ts.ScriptTarget.ES2022,
      true,
      file.path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    ),
  );

  // Exported string constants, for a `code: SOME_CODE` that imports its value.
  const exportedConstants = new Map<string, string[]>();
  // Helpers whose `code` parameter reaches a response: exported functions and
  // classes by name everywhere, every other function in its own file.
  const sharedHelpers = new Map<string, number>([["AppError", 1]]);
  const localHelpers = new Map<ts.SourceFile, Map<string, number>>();

  for (const source of sources) {
    const local = new Map<string, number>();
    localHelpers.set(source, local);
    const visit = (node: ts.Node): void => {
      if (
        ts.isVariableStatement(node) &&
        node.parent === source &&
        isExported(node) &&
        node.declarationList.flags & ts.NodeFlags.Const
      ) {
        for (const decl of node.declarationList.declarations) {
          const values = literalStrings(decl.initializer);
          if (ts.isIdentifier(decl.name) && values.length > 0) {
            exportedConstants.set(decl.name.text, values);
          }
        }
      }
      let name: string | undefined;
      let fn: FunctionLike | undefined;
      if (ts.isFunctionDeclaration(node) && node.name) {
        name = node.name.text;
        fn = node;
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        name = node.name.text;
        fn = node.initializer;
      }
      if (name && fn) {
        const param = codeParameter(fn);
        if (param && carriesCode(fn, param.name)) {
          local.set(name, param.index);
          if (isExported(node)) sharedHelpers.set(name, param.index);
        }
      }
      if (ts.isClassDeclaration(node) && node.name) {
        for (const member of node.members) {
          if (!ts.isConstructorDeclaration(member)) continue;
          const param = codeParameter(member);
          if (param && carriesCode(member, param.name)) {
            local.set(node.name.text, param.index);
            sharedHelpers.set(node.name.text, param.index);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  /** The values of the `const` a name refers to: the nearest in scope, else an export. */
  const resolve = (id: ts.Identifier): string[] => {
    for (let node: ts.Node | undefined = id.parent; node; node = node.parent) {
      if (
        isFunctionLike(node) &&
        node.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === id.text)
      ) {
        return [];
      }
      const statements =
        ts.isBlock(node) ||
        ts.isSourceFile(node) ||
        ts.isModuleBlock(node) ||
        ts.isCaseClause(node) ||
        ts.isDefaultClause(node)
          ? node.statements
          : undefined;
      for (const statement of statements ?? []) {
        if (
          !ts.isVariableStatement(statement) ||
          !(statement.declarationList.flags & ts.NodeFlags.Const)
        ) {
          continue;
        }
        for (const decl of statement.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === id.text) {
            return literalStrings(decl.initializer);
          }
        }
      }
    }
    const imported = importedName(id);
    if (imported !== undefined) return exportedConstants.get(imported) ?? [];
    return exportedConstants.get(id.text) ?? [];
  };

  /**
   * The exported name a local name was imported as: `SHARED` for both
   * `import { SHARED }` and `import { SHARED as ALIASED }`.
   */
  const importedName = (id: ts.Identifier): string | undefined => {
    for (const statement of id.getSourceFile().statements) {
      const bindings = ts.isImportDeclaration(statement)
        ? statement.importClause?.namedBindings
        : undefined;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const specifier of bindings.elements) {
        if (specifier.name.text === id.text) return (specifier.propertyName ?? specifier.name).text;
      }
    }
    return undefined;
  };

  /** Whether a name is bound by `import * as name`. */
  const isNamespaceImport = (id: ts.Identifier): boolean =>
    id
      .getSourceFile()
      .statements.some(
        (statement) =>
          ts.isImportDeclaration(statement) &&
          statement.importClause?.namedBindings !== undefined &&
          ts.isNamespaceImport(statement.importClause.namedBindings) &&
          statement.importClause.namedBindings.name.text === id.text,
      );

  const values = (expr: ts.Expression | undefined): string[] => {
    if (!expr) return [];
    if (ts.isIdentifier(expr)) return resolve(expr);
    if (
      ts.isPropertyAccessExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      ts.isIdentifier(expr.name) &&
      isNamespaceImport(expr.expression)
    ) {
      return exportedConstants.get(expr.name.text) ?? [];
    }
    if (ts.isConditionalExpression(expr))
      return [...values(expr.whenTrue), ...values(expr.whenFalse)];
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isSatisfiesExpression(expr)
    ) {
      return values(expr.expression);
    }
    if (
      ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      return [...values(expr.left), ...values(expr.right)];
    }
    return literalStrings(expr);
  };

  const sites: CodeSites = new Map();
  for (const source of sources) {
    const local = localHelpers.get(source) ?? new Map<string, number>();
    const record = (codes: string[], node: ts.Node): void => {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      for (const code of codes) {
        if (!CODE.test(code)) continue;
        const list = sites.get(code) ?? [];
        list.push(`${source.fileName}:${line}`);
        sites.set(code, list);
      }
    };
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && propertyName(node) === "code") {
        record(values(node.initializer), node);
      } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === "code") {
        record(resolve(node.name), node);
      } else if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments) {
        const callee = calleeName(node);
        const index =
          callee === "super"
            ? 1
            : callee === undefined
              ? undefined
              : (local.get(callee) ?? sharedHelpers.get(callee));
        if (index !== undefined) record(values(node.arguments[index]), node);
      } else if (ts.isTypeAliasDeclaration(node) && node.name.text.endsWith("Code")) {
        const members = ts.isUnionTypeNode(node.type) ? node.type.types : [node.type];
        for (const member of members) {
          if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) {
            record([member.literal.text], member);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

/** The codes that open a bullet under the errors page's "Machine-readable error codes". */
function documentedCodes(markdown: string): Set<string> {
  const codes = new Set<string>();
  let inSection = false;
  for (const line of markdown.split("\n")) {
    if (/^## /.test(line)) inSection = /^## Machine-readable error codes\s*$/.test(line);
    if (!inSection) continue;
    const head = /^- ((?:`[^`]+`)(?:\s*\/\s*`[^`]+`)*)/.exec(line);
    if (!head?.[1]) continue;
    for (const [, code] of head[1].matchAll(/`([^`]+)`/g)) {
      if (code && CODE.test(code)) codes.add(code);
    }
  }
  return codes;
}

/**
 * The codes the OpenAPI spec names: the `enum` of any string `code` property,
 * and the codes written in such a property's description.
 */
function openApiCodes(spec: unknown): Set<string> {
  const codes = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "code" && typeof child === "object" && child !== null && !Array.isArray(child)) {
        const schema = child as { type?: unknown; enum?: unknown; description?: unknown };
        if (schema.type === "string") {
          for (const item of Array.isArray(schema.enum) ? schema.enum : []) {
            if (typeof item === "string" && CODE.test(item)) codes.add(item);
          }
          if (typeof schema.description === "string") {
            for (const [word] of schema.description.matchAll(/\b[A-Z][A-Z0-9_]*[A-Z0-9]\b/g)) {
              if (word.length >= 3 && CODE.test(word)) codes.add(word);
            }
          }
        }
      }
      visit(child);
    }
  };
  visit(spec);
  return codes;
}

interface CodeComparison {
  /** Returned in the checked directories, not documented, not excluded. */
  undocumented: string[];
  /** Documented, but no source returns it. */
  stale: string[];
  /** Excluded, yet documented: one of the two is wrong. */
  excludedButDocumented: string[];
  /** Excluded, yet no checked directory returns it any more. */
  excludedButGone: string[];
}

/** Compares the codes the source returns with the ones the errors page lists. */
function compareCodes(args: {
  /** Codes found in the checked directories. */
  returned: Iterable<string>;
  /** Codes found anywhere in the source. */
  existing: Iterable<string>;
  documented: Iterable<string>;
  excluded: Iterable<string>;
}): CodeComparison {
  const returned = new Set(args.returned);
  const existing = new Set(args.existing);
  const documented = new Set(args.documented);
  const excluded = new Set(args.excluded);
  const sorted = (codes: Iterable<string>) => [...codes].sort();
  return {
    undocumented: sorted([...returned].filter((c) => !documented.has(c) && !excluded.has(c))),
    stale: sorted([...documented].filter((c) => !existing.has(c) && !returned.has(c))),
    excludedButDocumented: sorted([...excluded].filter((c) => documented.has(c))),
    excludedButGone: sorted([...excluded].filter((c) => !returned.has(c))),
  };
}

function readSource(): SourceFile[] {
  const src = new URL("src/", ROOT);
  return readdirSync(src, { recursive: true })
    .map((entry) => entry.split("\\").join("/"))
    .filter((entry) => /\.tsx?$/.test(entry) && !entry.endsWith(".d.ts"))
    .sort()
    .map((entry) => ({
      path: `src/${entry}`,
      text: readFileSync(new URL(entry, src), "utf8"),
    }));
}

function returnedIn(sites: CodeSites, dirs: string[]): Set<string> {
  return new Set(
    [...sites]
      .filter(([, places]) => places.some((place) => dirs.some((dir) => place.startsWith(dir))))
      .map(([code]) => code),
  );
}

describe("error codes and the errors page", () => {
  const sites = collectCodes(readSource());
  const returned = returnedIn(sites, RETURNED_DIRS);
  const documented = documentedCodes(readFileSync(new URL("docs/api/errors.md", ROOT), "utf8"));
  const comparison = compareCodes({
    returned,
    existing: sites.keys(),
    documented,
    excluded: Object.keys(NOT_DOCUMENTED),
  });

  it("finds codes on both sides", () => {
    expect(returned.size).toBeGreaterThan(100);
    expect(documented.size).toBeGreaterThan(100);
  });

  it("lists every code the API returns on the errors page", () => {
    const message = comparison.undocumented
      .map((code) => `${code} (${(sites.get(code) ?? []).slice(0, 3).join(", ")})`)
      .join("\n");
    expect(
      comparison.undocumented,
      `Add these to docs/api/errors.md with their status and meaning, or to NOT_DOCUMENTED with why no client sees them:\n${message}`,
    ).toEqual([]);
  });

  it("lists no code the source no longer returns", () => {
    expect(
      comparison.stale,
      "These are on docs/api/errors.md but nothing in src/ returns them: remove them",
    ).toEqual([]);
  });

  it("keeps the exclusions current", () => {
    expect(comparison.excludedButDocumented, "Documented and excluded: drop one").toEqual([]);
    expect(comparison.excludedButGone, "Excluded but no longer returned: drop it").toEqual([]);
    for (const reason of Object.values(NOT_DOCUMENTED)) expect(reason.length).toBeGreaterThan(20);
  });

  it("lists every code the OpenAPI spec names on the errors page", () => {
    const spec = parse(readFileSync(new URL("docs/api/openapi.yml", ROOT), "utf8"));
    const named = openApiCodes(spec);
    expect(named.size).toBeGreaterThan(0);
    const missing = [...named].filter((code) => !documented.has(code)).sort();
    expect(missing, "Named in docs/api/openapi.yml but not on docs/api/errors.md").toEqual([]);
  });
});

describe("the comparison itself", () => {
  const doc = [
    "# Error Codes",
    "",
    "## HTTP Status Codes",
    "",
    "- `NOT_A_CODE_SECTION` — ignored, outside the section",
    "",
    "## Machine-readable error codes",
    "",
    "- Rate limiting carries no code",
    "- `KEPT` — `409`; still returned",
    "- `REMOVED` — `410`; nothing returns it any more",
    "",
    "### Generic codes",
    "",
    "- `PAIR_ONE` / `PAIR_TWO` — `502`; two codes opening one bullet",
    "",
    "Prose naming `IN_PROSE` does not list it.",
  ].join("\n");

  it("reads codes only from bullet heads in the codes section", () => {
    expect([...documentedCodes(doc)].sort()).toEqual(["KEPT", "PAIR_ONE", "PAIR_TWO", "REMOVED"]);
  });

  it("fails on a code the source returns that the page does not list", () => {
    const sites = collectCodes([
      {
        path: "src/routes/fixture.ts",
        text: `
          export function handler(c) {
            if (c.a) return c.json({ error: "kept", code: "KEPT" }, 409);
            return c.json({ error: "new", code: "BRAND_NEW" }, 409);
          }
        `,
      },
    ]);
    const result = compareCodes({
      returned: returnedIn(sites, RETURNED_DIRS),
      existing: sites.keys(),
      documented: ["KEPT"],
      excluded: [],
    });
    expect(result.undocumented).toEqual(["BRAND_NEW"]);
    expect(result.stale).toEqual([]);
  });

  it("fails on a listed code no source returns", () => {
    const sites = collectCodes([
      { path: "src/routes/fixture.ts", text: `const r = { error: "x", code: "KEPT" };` },
    ]);
    const result = compareCodes({
      returned: returnedIn(sites, RETURNED_DIRS),
      existing: sites.keys(),
      documented: documentedCodes(doc),
      excluded: [],
    });
    expect(result.stale).toEqual(["PAIR_ONE", "PAIR_TWO", "REMOVED"]);
  });

  it("fails on an undocumented code raised in the storage layer, not only in routes", () => {
    const sites = collectCodes([
      {
        path: "src/storage/fixture.ts",
        text: `
          export function read() {
            return err(new AppError("too big", "STORAGE_ONLY_CODE", 413));
          }
        `,
      },
    ]);
    const result = compareCodes({
      returned: returnedIn(sites, RETURNED_DIRS),
      existing: sites.keys(),
      documented: ["KEPT"],
      excluded: [],
    });
    expect(result.undocumented).toEqual(["STORAGE_ONLY_CODE"]);
  });

  it("follows the ways a code reaches a response, and skips the ones that do not", () => {
    const sites = collectCodes([
      {
        path: "src/services/codes.ts",
        text: `
          export const SHARED = "FROM_EXPORT";
          export class JobError extends AppError {
            constructor(message: string, code: string) { super(message, code, 500); }
          }
          class Fixed extends AppError {
            constructor() { super("fixed", "FROM_SUPER", 409); }
          }
          type RefusalCode = "FROM_UNION" | "ALSO_UNION";
        `,
      },
      {
        path: "src/routes/handler.ts",
        text: `
          import { SHARED } from "../services/codes";
          const refuse = (code: string, status: number) => c.json({ error: "no", code }, status);
          const backToForm = (code: string) => c.redirect("/settings?notice=" + code);
          function handler(c, unknown: boolean) {
            const code = unknown ? "FROM_TERNARY_A" : "FROM_TERNARY_B";
            backToForm("ONLY_A_NOTICE");
            refuse("FROM_HELPER", 409);
            new JobError("m", "FROM_SUBCLASS_ARG");
            new AppError("m", "FROM_APP_ERROR", 400);
            c.json({ error: "x", code: SHARED });
            c.json({ error: "y", code: "invalid-repo" });
            return c.json({ error: "z", code });
          }
        `,
      },
    ]);
    expect([...sites.keys()].sort()).toEqual([
      "ALSO_UNION",
      "FROM_APP_ERROR",
      "FROM_EXPORT",
      "FROM_HELPER",
      "FROM_SUBCLASS_ARG",
      "FROM_SUPER",
      "FROM_TERNARY_A",
      "FROM_TERNARY_B",
      "FROM_UNION",
    ]);
    expect(sites.get("FROM_HELPER")).toEqual(["src/routes/handler.ts:8"]);
  });

  it("resolves a code constant imported under another name or through a namespace", () => {
    const sites = collectCodes([
      {
        path: "src/services/codes.ts",
        text: `
          export const SHARED = "FROM_ALIAS";
          export const VIA_NAMESPACE = "FROM_NAMESPACE";
          export const ALIASED = "WRONG_CONSTANT";
        `,
      },
      {
        path: "src/routes/handler.ts",
        text: `
          import { SHARED as ALIASED } from "../services/codes";
          import * as codes from "../services/codes";
          export function handler(c) {
            if (c.a) return c.json({ error: "x", code: ALIASED }, 409);
            return c.json({ error: "y", code: codes.VIA_NAMESPACE }, 409);
          }
        `,
      },
    ]);
    expect(sites.get("FROM_ALIAS")).toEqual(["src/routes/handler.ts:5"]);
    expect(sites.get("FROM_NAMESPACE")).toEqual(["src/routes/handler.ts:6"]);
    expect(sites.has("WRONG_CONSTANT")).toBe(false);
  });

  it("reads codes from the OpenAPI spec's code enums and descriptions", () => {
    const spec = {
      components: {
        schemas: {
          Error: {
            properties: {
              code: {
                type: "string",
                description: "Present on some errors (e.g. GONE, STALE_BASE, CI_PAUSED)",
              },
            },
          },
          Refusal: { properties: { code: { type: "string", enum: ["PR_EMPTY"] } } },
          Rpc: { properties: { code: { type: "integer", description: "JSON-RPC code" } } },
        },
      },
    };
    expect([...openApiCodes(spec)].sort()).toEqual(["CI_PAUSED", "GONE", "PR_EMPTY", "STALE_BASE"]);
  });
});
