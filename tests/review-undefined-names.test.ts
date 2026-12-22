import { describe, expect, it, vi } from "vitest";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import type { LlmProvider, Message } from "../src/evaluation/llm-provider";
import type { ReviewFileSource } from "../src/evaluation/review-context";
import {
  declaresName,
  dropUndefinedNameClaims,
  type ReviewFinding,
  undefinedNameClaim,
  undefinedNameClaimPaths,
} from "../src/evaluation/review-findings";
import type { Logger } from "../src/utils/logger";
import { ok } from "../src/utils/result";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

function finding(title: string, body = "", file = "src/queue/import-queue.ts"): ReviewFinding {
  return {
    file,
    line: 450,
    severity: "blocker",
    category: "correctness",
    title,
    body,
    confidence: 1,
  };
}

// The finding Stratum Review raised twice on PR #723 (SI-158).
const PR_723 = finding(
  "finishImport references an undefined logger",
  "The exported finishImport function has no logger parameter and does not define a local logger, but passes logger to updateImportStatus and later helper calls. TypeScript compilation fails with an unresolved identifier.",
);

const MODULE = [
  'import { createLogger } from "../utils/logger";',
  "",
  'const logger = createLogger({ component: "ImportQueue" });',
  "",
  "export async function finishImport() {",
  "  logger.info('done');",
  "}",
].join("\n");

describe("undefinedNameClaim", () => {
  it("reads the name a finding calls undefined", () => {
    expect(undefinedNameClaim(PR_723)).toBe("logger");
    expect(undefinedNameClaim(finding("finishImport uses an undefined variable logger"))).toBe(
      "logger",
    );
    expect(undefinedNameClaim(finding("Calls unresolved `retryLater`"))).toBe("retryLater");
    expect(undefinedNameClaim(finding("Build breaks", "Cannot find name 'parseThing'."))).toBe(
      "parseThing",
    );
    expect(undefinedNameClaim(finding("`retry` is not defined in this module"))).toBe("retry");
    expect(
      undefinedNameClaim(finding("Crash", "`logger` is neither a parameter nor defined here.")),
    ).toBe("logger");
    expect(undefinedNameClaim(finding("Uses undeclared variable `count`"))).toBe("count");
  });

  it("does not read a property of a member expression as a name", () => {
    expect(undefinedNameClaim(finding("`options.logger` is not defined when called with {}"))).toBe(
      undefined,
    );
    expect(undefinedNameClaim(finding("Reads an undefined options.logger"))).toBe(undefined);
    expect(undefinedNameClaim(finding("References an undefined logger."))).toBe("logger");
  });

  it("ignores findings about behavior, not names", () => {
    expect(undefinedNameClaim(finding("Lookup returns undefined when the key is missing"))).toBe(
      undefined,
    );
    expect(undefinedNameClaim(finding("`result` is undefined when the map misses"))).toBe(
      undefined,
    );
    expect(undefinedNameClaim(finding("Passes an undefined value to the writer"))).toBe(undefined);
    expect(undefinedNameClaim(finding("Passes an undefined config to the worker"))).toBe(undefined);
    expect(undefinedNameClaim(finding("finishImport uses an undefined logger"))).toBe(undefined);
    expect(undefinedNameClaim(finding("`config` is not defined when the variable is unset"))).toBe(
      undefined,
    );
    expect(undefinedNameClaim(finding("Race between two writers"))).toBe(undefined);
  });
});

describe("declaresName", () => {
  it("finds top-level declarations and imports", () => {
    expect(declaresName(MODULE, "logger")).toBe(true);
    expect(declaresName(MODULE, "createLogger")).toBe(true);
    expect(declaresName(MODULE, "finishImport")).toBe(true);
    expect(declaresName("export default class Store {}", "Store")).toBe(true);
    expect(declaresName("import Big from 'big';", "Big")).toBe(true);
    expect(declaresName("import * as path from 'node:path';", "path")).toBe(true);
    expect(declaresName("import {\n  a,\n  type B,\n  c as d,\n} from './x';", "d")).toBe(true);
    expect(declaresName("const { env, logger: log } = ctx;", "env")).toBe(true);
    expect(declaresName("from utils import load, save\n", "save", "u.py")).toBe(true);
    expect(declaresName("def handler(event):\n    pass\n", "handler", "h.py")).toBe(true);
  });

  it("does not count a name declared only inside a function, or a longer name", () => {
    expect(declaresName("function f() {\n  const logger = make();\n}", "logger")).toBe(false);
    expect(declaresName("const loggerFactory = make();", "logger")).toBe(false);
    expect(declaresName("const x = obj.logger;", "logger")).toBe(false);
    expect(declaresName("// const logger = make();", "logger")).toBe(false);
  });

  it("skips comments, strings and unindented nested scopes", () => {
    expect(declaresName("/*\nconst logger = make();\n*/\nlogger.info();", "logger")).toBe(false);
    expect(declaresName("const doc = `\nconst logger = 1;\n`;", "logger")).toBe(false);
    expect(declaresName("const s = 'const logger = 1';", "logger")).toBe(false);
    expect(
      declaresName("function f() {\nconst logger = make();\n}\nlogger.info();", "logger"),
    ).toBe(false);
    expect(declaresName("if (ok) {\nlet logger = 1;\n}", "logger")).toBe(false);
    expect(declaresName("const re = /['\"{]/g;\nconst logger = make();", "logger")).toBe(true);
    expect(declaresName("const a = `${x}`;\nconst logger = make();", "logger")).toBe(true);
  });

  it("counts an alias's new name, not the name it renames", () => {
    expect(declaresName("const { logger: log } = ctx;", "logger")).toBe(false);
    expect(declaresName("const { logger: log } = ctx;", "log")).toBe(true);
    expect(declaresName("import { logger as log } from './x';", "logger")).toBe(false);
    expect(declaresName("import { logger as log } from './x';", "log")).toBe(true);
    expect(declaresName("const { a: { b = 1 }, ...rest } = obj;", "b")).toBe(true);
    expect(declaresName("const { a: { b = 1 }, ...rest } = obj;", "rest")).toBe(true);
    expect(declaresName("const [first, , third] = list;", "third")).toBe(true);
    expect(declaresName("from utils import load as l\n", "load", "x.py")).toBe(false);
    expect(declaresName("import os.path as p\n", "p", "x.py")).toBe(true);
  });

  it("does not count a named function expression", () => {
    expect(declaresName("const saved =\nfunction logger() {};\nlogger();", "logger")).toBe(false);
    expect(declaresName("export default\nclass Store {}", "Store")).toBe(true);
    expect(declaresName("const a = 1\nfunction logger() {}\n", "logger")).toBe(true);
  });

  it("counts only runtime bindings, never type-only ones", () => {
    expect(declaresName("import type { Logger } from './l';", "Logger")).toBe(false);
    expect(declaresName("import { type Logger } from './l';", "Logger")).toBe(false);
    expect(declaresName("import type Big from 'big';", "Big")).toBe(false);
    expect(declaresName("interface Logger {}", "Logger")).toBe(false);
    expect(declaresName("type Logger = Console;", "Logger")).toBe(false);
    expect(declaresName("declare const logger: Logger;", "logger")).toBe(false);
    expect(declaresName("import { type A, Logger } from './l';", "Logger")).toBe(true);
    expect(declaresName("import factory, * as logger from './l';", "logger")).toBe(true);
  });

  it("does not count a const declared below the use", () => {
    const later = "logger.info('start');\nconst logger = make();\n";
    expect(declaresName(later, "logger", "", { line: 1 })).toBe(false);
    const inBlock = "if (ready) {\n  logger.info('start');\n}\nconst logger = make();\n";
    expect(declaresName(inBlock, "logger", "", { line: 2 })).toBe(false);
    const above = "const logger = make();\nfunction run() {\n  logger.info('start');\n}\n";
    expect(declaresName(above, "logger", "", { line: 3 })).toBe(true);
    const hoisted = "logger();\nfunction logger() {}\n";
    expect(declaresName(hoisted, "logger", "", { line: 1 })).toBe(true);
    expect(declaresName("run()\ndef run():\n    pass\n", "run", "a.py", { line: 1 })).toBe(false);
  });

  it("counts nothing when the source does not read cleanly", () => {
    expect(declaresName("const logger = make();\nfunction f() {", "logger")).toBe(false);
    expect(declaresName("function f() {\nx = 1];\nconst logger = 1;\n[}", "logger")).toBe(false);
    expect(declaresName("const logger = make();\nconst s = 'open;\n", "logger")).toBe(false);
  });

  it("counts a later declarator of a multi-binding statement (SI-160)", () => {
    expect(declaresName("const first = 1, logger = make();", "logger")).toBe(true);
    expect(declaresName("export const a = f(1, 2),\n  logger = make();", "logger")).toBe(true);
    expect(declaresName("let a = 1\n  , logger = make()", "logger")).toBe(true);
    expect(declaresName("let ready, logger;", "logger")).toBe(true);
    expect(
      declaresName("const a: Map<string, number> = new Map(), logger = make();", "logger"),
    ).toBe(true);
    expect(declaresName("const a = 1, { logger } = ctx;", "logger")).toBe(true);
    expect(declaresName("const a = 1, { logger: log } = ctx;", "logger")).toBe(false);
    // Not a declarator: a comma inside a type's angle brackets or a call, or
    // after the statement has ended.
    expect(declaresName("let a: Map<string, logger>;", "logger")).toBe(false);
    expect(declaresName("const a = f(x, logger);", "logger")).toBe(false);
    expect(declaresName("const fn = <T, logger = string>(x: T) => x;", "logger")).toBe(false);
    expect(declaresName("let m = make<A, logger>(), b;", "logger")).toBe(false);
    expect(declaresName("const m = make<A, B>(), logger = 1;", "logger")).toBe(true);
    expect(declaresName("const ok = a > b, logger = 1;", "logger")).toBe(true);
    expect(declaresName("const a = 1;\nrun(b), logger = 2;", "logger")).toBe(false);
    expect(declaresName("const a = 1\nfoo, logger = 2", "logger")).toBe(false);
    expect(declaresName("function f() {\n  const a = 1, logger = make();\n}", "logger")).toBe(
      false,
    );
    // A const declarator needs an initializer to bind.
    expect(declaresName("const a = 1, logger;", "logger")).toBe(false);
    const later = "logger.info('start');\nconst a = 1, logger = make();\n";
    expect(declaresName(later, "logger", "", { line: 1 })).toBe(false);
    // The binding's own line decides, not the statement's first line.
    const inside = "const first = (\n  logger.info()\n), logger = make();\n";
    expect(declaresName(inside, "logger", "", { line: 2 })).toBe(false);
    expect(declaresName(inside, "logger", "", { line: 4 })).toBe(true);
    // A string ending a line ends the statement, even though the scan blanks it.
    expect(declaresName('const a = "ready"\nrun(), logger = make();', "logger")).toBe(false);
    expect(declaresName("const a = 1, // first\n  logger = make();", "logger")).toBe(true);
    expect(declaresName("const a = // first\n  1, logger = make();", "logger")).toBe(true);
    expect(declaresName("const a = /* a b */\n  1, logger = make();", "logger")).toBe(true);
    expect(declaresName("const first = a < b, logger = make();", "logger")).toBe(true);
    expect(declaresName("const fn = async <T, logger = string>(x: T) => x;", "logger")).toBe(false);
  });

  it("reads a next line starting with `(` or `[` as continuing an initializer (SI-163)", () => {
    expect(declaresName("const first = 1\n[0], logger = make();", "logger")).toBe(true);
    expect(declaresName("const first = run\n(a), logger = make();", "logger")).toBe(true);
    // After a bare `let` binding the line break still ends the statement.
    expect(declaresName("let first\n[logger] = pair;", "logger")).toBe(false);
    expect(declaresName("let first, logger\n[a] = pair;", "logger")).toBe(true);
  });

  it("counts a declaration after a line that ends in `>` with no semicolon (SI-160)", () => {
    expect(declaresName("type Pair = Map<string, number>\nconst logger = make();", "logger")).toBe(
      true,
    );
    expect(declaresName("type Fn = Array<string>\nfunction logger() {}", "logger")).toBe(true);
    expect(declaresName("export type X = Y<Z>\nimport { logger } from './l';", "logger")).toBe(
      true,
    );
    // A function after a comparison or an arrow still continues the expression.
    expect(declaresName("const big = a >\nfunction logger() {};", "logger")).toBe(false);
    expect(declaresName("const f = () =>\nfunction logger() {};", "logger")).toBe(false);
  });

  it("reads JSX files strictly, and never JSX text as a declarator (SI-160)", () => {
    // An apostrophe in JSX text no longer leaves the file unread (SI-163).
    const page = [
      'import { createLogger } from "../logger";',
      "const logger = createLogger();",
      "export function Page() {",
      "  return <p>Don't {format('x')}</p>;",
      "}",
    ].join("\n");
    expect(declaresName(page, "logger", "src/pages/page.tsx")).toBe(true);
    // Outside .jsx and .tsx an apostrophe after a word still opens a string.
    expect(declaresName(page, "logger", "src/pages/page.ts")).toBe(false);
    // Any letter counts, not only ASCII, and a regex holding one is still a regex.
    expect(
      declaresName("const p = <p>café's {f('x')}</p>;\nconst logger = 1;", "logger", "p.tsx"),
    ).toBe(true);
    expect(declaresName("const re = /Don't }'/;\nconst logger = 1;", "logger", "p.tsx")).toBe(true);
    // A string straight after a word reads as code; unbalanced, nothing counts.
    expect(declaresName("const s = x'(';\nconst logger = 1;", "logger", "p.tsx")).toBe(false);
    expect(
      declaresName("const view = (\n  <p>Don't; const logger = 1</p>\n);", "logger", "p.tsx"),
    ).toBe(false);
    // JSX text is not code: a comma and `=` in it declare nothing.
    expect(declaresName("const page = <p>Hello, logger = make()</p>;", "logger", "p.tsx")).toBe(
      false,
    );
    expect(declaresName("const a = 1, logger = make();", "logger", "p.tsx")).toBe(true);
    expect(declaresName("const seed = 1\nconst logger = make()", "logger", "p.tsx")).toBe(true);
  });

  it("in Python, counts only unindented declarations", () => {
    expect(declaresName("class A:\n    def run(self):\n        pass\n", "run", "a.py")).toBe(false);
    expect(declaresName("def run():\n    pass\n", "run", "a.py")).toBe(true);
    expect(declaresName('"""\ndef run():\n"""\n', "run", "a.py")).toBe(false);
  });
});

describe("dropUndefinedNameClaims", () => {
  it("drops a claim the file disproves and keeps one it supports", () => {
    const texts = new Map([["src/queue/import-queue.ts", MODULE]]);
    expect(dropUndefinedNameClaims([PR_723], texts)).toEqual({ kept: [], dropped: [PR_723] });
    const gone = new Map([["src/queue/import-queue.ts", "export function finishImport() {}"]]);
    expect(dropUndefinedNameClaims([PR_723], gone)).toEqual({ kept: [PR_723], dropped: [] });
  });

  it("keeps a claim when the file is unreadable or missing, and every other finding", () => {
    const other = finding("Race between two writers");
    expect(dropUndefinedNameClaims([PR_723, other], new Map())).toEqual({
      kept: [PR_723, other],
      dropped: [],
    });
    const unreadable = new Map([["src/queue/import-queue.ts", null]]);
    expect(dropUndefinedNameClaims([PR_723], unreadable).kept).toEqual([PR_723]);
  });

  it("caps the files to read by distinct file, not by path spelling", () => {
    const a = { ...PR_723, file: "b/src/a.ts" };
    const b = { ...PR_723, file: "src/b.ts" };
    expect(undefinedNameClaimPaths([a, b], 1)).toEqual(["b/src/a.ts", "src/a.ts"]);
  });

  it("reads a path the diff prefixed with b/", () => {
    const prefixed = { ...PR_723, file: "b/src/queue/import-queue.ts" };
    expect(undefinedNameClaimPaths([prefixed])).toEqual([
      "b/src/queue/import-queue.ts",
      "src/queue/import-queue.ts",
    ]);
    const texts = new Map([["src/queue/import-queue.ts", MODULE]]);
    expect(dropUndefinedNameClaims([prefixed], texts).dropped).toEqual([prefixed]);
  });
});

describe("LLMEvaluator: undefined-name findings (SI-158)", () => {
  const verdict = JSON.stringify({
    score: 0.05,
    summary: "finishImport references an undefined logger.",
    findings: [
      {
        file: PR_723.file,
        line: 450,
        severity: "blocker",
        category: "correctness",
        title: PR_723.title,
        body: PR_723.body,
        confidence: 1,
      },
    ],
  });
  const diff = [
    "diff --git a/src/queue/import-queue.ts b/src/queue/import-queue.ts",
    "--- a/src/queue/import-queue.ts",
    "+++ b/src/queue/import-queue.ts",
    "@@ -450,1 +450,2 @@",
    " export async function finishImport() {",
    "+  logger.info('done');",
    "",
  ].join("\n");
  const policy = { evaluators: [{ type: "llm" as const }] };

  function provider() {
    const sent: Message[][] = [];
    const p: LlmProvider = {
      run: vi.fn(async (_m: string, messages: Message[]) => {
        sent.push(messages);
        return ok({ text: verdict, usage: { inputTokens: 10, outputTokens: 10 } });
      }),
    };
    return { p, sent };
  }

  function source(text: string | null): ReviewFileSource & { asked: string[][] } {
    const asked: string[][] = [];
    return {
      asked,
      async readFiles(paths) {
        asked.push([...paths]);
        return new Map(paths.map((path) => [path, text]));
      },
    };
  }

  it("drops the false blocker and passes when the file declares the name", async () => {
    const { p, sent } = provider();
    const files = source(MODULE);
    const result = await new LLMEvaluator(p).evaluate(diff, policy, logger, { files });
    expect(result.success && result.data.passed).toBe(true);
    expect((result.success && result.data.issues) || []).not.toContainEqual(
      expect.stringContaining("undefined logger"),
    );
    expect(files.asked).toEqual([["src/queue/import-queue.ts"]]);
    // The file is read for the check only; the model was never sent it.
    expect(sent.flat().some((m) => m.content.includes('component: "ImportQueue"'))).toBe(false);
  });

  it("keeps the blocker when the declaration really is gone", async () => {
    const { p } = provider();
    const files = source("export async function finishImport() {\n  logger.info('done');\n}\n");
    const result = await new LLMEvaluator(p).evaluate(diff, policy, logger, { files });
    expect(result.success && result.data.passed).toBe(false);
  });

  it("keeps the blocker when the files cannot be read", async () => {
    const { p } = provider();
    const files: ReviewFileSource = {
      readFiles: async () => {
        throw new Error("down");
      },
    };
    const result = await new LLMEvaluator(p).evaluate(diff, policy, logger, { files });
    expect(result.success && result.data.passed).toBe(false);
  });

  it("tells the model a name outside the hunks may be declared elsewhere", async () => {
    const { p, sent } = provider();
    await new LLMEvaluator(p).evaluate(diff, policy, logger, {});
    const system = sent[0]?.find((m) => m.role === "system")?.content ?? "";
    expect(system).toContain(
      "do not report a name as undefined only because its declaration is not shown",
    );
    expect(system).toContain("uses outside the function or block that declares it");
  });
});
