import { describe, expect, it, vi } from "vitest";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import type { LlmProvider, Message } from "../src/evaluation/llm-provider";
import type { ReviewFileSource } from "../src/evaluation/review-context";
import {
  type ReviewFinding,
  declaresName,
  dropUndefinedNameClaims,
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

  it("counts a type-only binding only for a claim about a type", () => {
    expect(declaresName("import type { Logger } from './l';", "Logger")).toBe(false);
    expect(declaresName("import { type Logger } from './l';", "Logger")).toBe(false);
    expect(declaresName("import type Big from 'big';", "Big")).toBe(false);
    expect(declaresName("interface Logger {}", "Logger")).toBe(false);
    expect(declaresName("import type { Logger } from './l';", "Logger", "", { types: true })).toBe(
      true,
    );
    expect(declaresName("interface Logger {}", "Logger", "", { types: true })).toBe(true);
    expect(declaresName("import factory, * as logger from './l';", "logger")).toBe(true);
    const typeClaim = finding(
      "`Logger` is not defined",
      "The parameter's type annotation uses it.",
    );
    const valueClaim = finding("`Logger` is not defined", "new Logger() throws at runtime.");
    const texts = new Map([["src/queue/import-queue.ts", "import type { Logger } from './l';\n"]]);
    expect(dropUndefinedNameClaims([typeClaim, valueClaim], texts)).toEqual({
      kept: [valueClaim],
      dropped: [typeClaim],
    });
  });

  it("does not count an ambient declaration for a runtime claim", () => {
    expect(declaresName("declare const logger: Logger;", "logger")).toBe(false);
    expect(declaresName("declare const logger: Logger;", "logger", "", { types: true })).toBe(true);
  });

  it("does not count a const declared after a top-level use", () => {
    const later = "logger.info('start');\nconst logger = make();\n";
    expect(declaresName(later, "logger", "", { line: 1 })).toBe(false);
    const inFunction = "function run() {\n  logger.info('start');\n}\nconst logger = make();\n";
    expect(declaresName(inFunction, "logger", "", { line: 2 })).toBe(true);
    const hoisted = "logger();\nfunction logger() {}\n";
    expect(declaresName(hoisted, "logger", "", { line: 1 })).toBe(true);
    expect(declaresName("run()\ndef run():\n    pass\n", "run", "a.py", { line: 1 })).toBe(false);
  });

  it("counts nothing when the source does not read cleanly", () => {
    expect(declaresName("const logger = make();\nfunction f() {", "logger")).toBe(false);
    expect(declaresName("function f() {\nx = 1];\nconst logger = 1;\n[}", "logger")).toBe(false);
    expect(declaresName("const logger = make();\nconst s = 'open;\n", "logger")).toBe(false);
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
