import { describe, expect, it } from "vitest";
import { locateInText } from "../src/evaluation/review-eval";
import {
  AGENT_REVIEW_PROMPT,
  AGENT_RUBRIC,
  AGENT_STRICT_PROMPT,
  type AgentFinding,
  type AgentOptions,
  CODEX_PRICES,
  agentBrief,
  agentVerdict,
  codexReservation,
  codexWorstCase,
  parseAgentOption,
  repoNotes,
  tighten,
} from "./review-eval/agents";

const f = (severity: string, summary: string): AgentFinding => ({
  file: "src/a.ts",
  line: 10,
  endLine: 12,
  severity,
  summary,
});

describe("agentic reviewers in the review eval suite", () => {
  it("fails a change only on a major or blocker finding, as the case rule does", () => {
    expect(agentVerdict([f("minor", "a"), f("nit", "b")], "x").passed).toBe(true);
    expect(agentVerdict([f("minor", "a"), f("major", "b")], "x").passed).toBe(false);
    expect(agentVerdict([], "x").passed).toBe(true);
  });

  it("writes each finding's location where the scorer reads it", () => {
    const [issue = ""] = agentVerdict([f("minor", "stale docs")], "x").issues ?? [];
    expect(locateInText(issue, ["src/a.ts"])).toEqual({ file: "src/a.ts", line: 10, endLine: 12 });
  });

  it("parses the agent suffixes and leaves others to the caller", () => {
    const options: AgentOptions = {};
    expect(parseAgentOption("verify", options)).toBe(true);
    expect(parseAgentOption("floor=minor", options)).toBe(true);
    expect(parseAgentOption("cap=4", options)).toBe(true);
    expect(parseAgentOption("strict", options)).toBe(true);
    expect(parseAgentOption("spend=0.5", options)).toBe(true);
    expect(parseAgentOption("context", options)).toBe(false);
    expect(options).toEqual({ verify: true, floor: "minor", cap: 4, strict: true, spend: 0.5 });
  });

  it("parses the cost suffixes (SI-105)", () => {
    const options: AgentOptions = {};
    expect(parseAgentOption("rubric", options)).toBe(true);
    expect(parseAgentOption("notes", options)).toBe(true);
    expect(parseAgentOption("outlimit=2500", options)).toBe(true);
    expect(parseAgentOption("timeout=240", options)).toBe(true);
    expect(parseAgentOption("outlimit=lots", options)).toBe(false);
    expect(options).toEqual({ rubric: true, notes: true, outputLimit: 2500, timeoutSeconds: 240 });
  });

  it("builds the brief from the base, then the rubric, then the repository map", () => {
    expect(agentBrief({}, "MAP")).toBe(AGENT_REVIEW_PROMPT);
    expect(agentBrief({ strict: true }, "MAP")).toBe(AGENT_STRICT_PROMPT);
    const all = agentBrief({ strict: true, rubric: true, notes: true }, "MAP");
    expect(all.startsWith(AGENT_STRICT_PROMPT)).toBe(true);
    expect(all.indexOf(AGENT_RUBRIC)).toBeGreaterThan(0);
    expect(all.indexOf("MAP")).toBeGreaterThan(all.indexOf(AGENT_RUBRIC));
    expect(agentBrief({ notes: true }, "MAP")).not.toContain(AGENT_RUBRIC);
  });

  it("ships a repository map that names no eval case", () => {
    const notes = repoNotes();
    expect(notes).toContain("docs/api/openapi.yml");
    expect(notes).not.toMatch(/#49\d|#50\d|pr-\d{3}/);
  });

  it("prices a Codex review's worst case above any review measured so far", () => {
    // Dec 9: the costliest Codex review was $0.75 at high effort.
    const sol = CODEX_PRICES["gpt-6.2-sol"];
    const terra = CODEX_PRICES["gpt-6.1-terra"];
    if (!sol || !terra) throw new Error("missing prices");
    expect(codexWorstCase(sol)).toBeGreaterThan(0.75);
    expect(codexWorstCase(terra)).toBeCloseTo(codexWorstCase(sol) / 2, 6);
  });

  it("reserves every pass a case can run, for as long as its deadline", () => {
    const sol = CODEX_PRICES["gpt-6.2-sol"];
    if (!sol) throw new Error("missing price");
    const one = codexWorstCase(sol);
    expect(codexReservation(sol, {}, 300_000)).toBeCloseTo(one, 6);
    expect(codexReservation(sol, {}, 240_000)).toBeCloseTo(0.8 * one, 6);
    expect(codexReservation(sol, { verify: true }, 300_000)).toBeCloseTo(2 * one, 6);
    expect(codexReservation(sol, {}, 600_000)).toBeCloseTo(2 * one, 6);
  });

  it("drops findings below the floor, then keeps the most serious up to the cap", () => {
    const findings = [
      f("nit", "1"),
      f("minor", "2"),
      f("blocker", "3"),
      f("minor", "4"),
      f("major", "5"),
    ];
    expect(tighten(findings, { floor: "minor" }).map((x) => x.summary)).toEqual([
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(tighten(findings, { cap: 2 }).map((x) => x.summary)).toEqual(["3", "5"]);
    expect(tighten(findings, { floor: "major", cap: 1 }).map((x) => x.summary)).toEqual(["3"]);
    expect(tighten(findings, {})).toHaveLength(5);
  });
});

describe("the Codex process environment", () => {
  it("passes only the Cloudflare token and what npx needs, never other credentials", async () => {
    const { codexEnv } = await import("./review-eval/agents");
    process.env.SOME_OTHER_TOKEN = "x";
    const env = codexEnv("/tmp/home", "cf-token");
    expect(env.CLOUDFLARE_API_KEY).toBe("cf-token");
    expect(env.CODEX_HOME).toBe("/tmp/home");
    // Its own home and npm cache, not the runner's.
    expect(env.HOME).toBe("/tmp/home");
    expect(env.npm_config_cache).toContain("stratum-review-eval-npm-cache");
    expect(env.SOME_OTHER_TOKEN).toBeUndefined();
    expect(Object.keys(env).sort()).toEqual(
      [
        "CLOUDFLARE_API_KEY",
        "CODEX_HOME",
        "HOME",
        "LANG",
        "PATH",
        "TERM",
        "TMPDIR",
        "npm_config_cache",
      ].sort(),
    );
    Reflect.deleteProperty(process.env, "SOME_OTHER_TOKEN");
  });
});

describe("the OpenCodeReview spend cap", () => {
  it("starts a case only while the worst case for every case in flight fits", async () => {
    const { SpendGuard } = await import("./review-eval/agents");
    const guard = new SpendGuard(0.25, 0.1);
    expect(guard.tryStart()).toBe(true);
    expect(guard.tryStart()).toBe(true);
    // A third in flight would reserve $0.30 against a $0.25 cap.
    expect(guard.tryStart()).toBe(false);
    expect(guard.charge(0.02)).toBe(0.02);
    guard.finish();
    // $0.02 spent plus two worst cases is $0.22, under the cap.
    expect(guard.tryStart()).toBe(true);
  });

  it("makes a case wait for room while others are in flight, and refuses only when none could fit", async () => {
    const { SpendGuard } = await import("./review-eval/agents");
    const guard = new SpendGuard(0.25, 0.1);
    expect(await guard.acquire()).toBe(true);
    expect(await guard.acquire()).toBe(true);
    let third: boolean | undefined;
    const waiting = guard.acquire().then((started) => {
      third = started;
    });
    await Promise.resolve();
    expect(third).toBeUndefined();
    guard.charge(0.02);
    guard.finish();
    await waiting;
    expect(third).toBe(true);
    // Spent so much that one case alone no longer fits: refused, not left waiting.
    const spent = new SpendGuard(0.25, 0.1);
    spent.charge(0.2);
    expect(await spent.acquire()).toBe(false);
  });

  it("charges a case that ends without usage its worst case", async () => {
    const { SpendGuard } = await import("./review-eval/agents");
    const guard = new SpendGuard(1, 0.1);
    expect(guard.tryStart()).toBe(true);
    expect(guard.charge(undefined)).toBe(0.1);
    guard.finish();
    expect(guard.spent).toBeCloseTo(0.1);
  });

  it("starts every case when there is no cap", async () => {
    const { SpendGuard } = await import("./review-eval/agents");
    const guard = new SpendGuard(undefined, 5);
    for (let i = 0; i < 10; i++) expect(guard.tryStart()).toBe(true);
  });

  it("reserves output at a tenth of the token budget", async () => {
    const { ocrWorstCase } = await import("./review-eval/agents");
    // 400k at $0.20/M input, plus 72k at $1.20/M output.
    expect(ocrWorstCase({ input: 0.2, output: 1.2 }, 400_000)).toBeCloseTo(0.1664, 4);
  });
});

describe("the OpenCodeReview reviewer", () => {
  // A stand-in for the CLI: it writes the given JSON to the --output path, so
  // ocrReviewer runs end to end without a model call.
  async function fakeOcr(json: string | undefined): Promise<string> {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "fake-ocr-"));
    const bin = join(dir, "ocr");
    // The JSON goes in a file the script copies, so no quote in it can break the script.
    let write = "";
    if (json !== undefined) {
      const canned = join(dir, "canned.json");
      writeFileSync(canned, json);
      // Found next to the script by "$0", so the temp path never passes through the shell.
      write = 'cp "$(dirname "$0")/canned.json" "$out"';
    }
    writeFileSync(
      bin,
      `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = --output ] && out="$2"; shift; done\n${write}\n`,
    );
    execFileSync("chmod", ["755", bin]);
    return bin;
  }

  // A case whose diff adds tsconfig.json, at this checkout's HEAD.
  async function headCase() {
    const { execFileSync } = await import("node:child_process");
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const text = execFileSync("git", ["show", `${sha}:tsconfig.json`], { encoding: "utf8" });
    const lines = text.replace(/\n$/, "").split("\n");
    const diff = [
      "diff --git a/tsconfig.json b/tsconfig.json",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/tsconfig.json",
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((l) => `+${l}`),
      "",
    ].join("\n");
    return { name: "ocr-test", diff, shouldPass: true, source: { sha } };
  }

  const route = { baseUrl: "http://127.0.0.1:9", model: "openai/gpt-5.6-luna" };

  it("refuses +spend for a model with no price", async () => {
    const { ocrReviewer } = await import("./review-eval/agents");
    expect(() =>
      ocrReviewer("ocr", route, "unpriced-model", undefined, "t", 1000, { spend: 1 }),
    ).toThrow("+spend needs a price for unpriced-model");
  });

  it("returns OCR_FAILED without running a case the spend cap declines", async () => {
    const { ocrReviewer } = await import("./review-eval/agents");
    const bin = await fakeOcr('{"comments":[]}');
    // The worst case for a 400k budget is about $0.17, over a $0.10 cap.
    const review = ocrReviewer(bin, route, "gpt-5.6-luna", undefined, "t", 30_000, { spend: 0.1 });
    const out = await review(await headCase());
    expect(out.result.success).toBe(false);
    if (!out.result.success) {
      expect(out.result.error.code).toBe("OCR_FAILED");
      expect(out.result.error.message).toContain("spend cap was reached");
    }
  });

  it("charges a run with no usage summary its worst case", async () => {
    const { ocrReviewer, ocrWorstCase, OCR_PRICES } = await import("./review-eval/agents");
    const bin = await fakeOcr(undefined);
    const review = ocrReviewer(bin, route, "gpt-5.6-luna", undefined, "t", 30_000, { spend: 1 });
    const out = await review(await headCase());
    expect(out.result.success).toBe(false);
    const price = OCR_PRICES["gpt-5.6-luna"];
    if (!price) throw new Error("no Luna price");
    expect(out.dollars).toBeCloseTo(ocrWorstCase(price, 400_000), 6);
  });

  it("maps comments to findings and prices the reported usage", async () => {
    const { ocrReviewer } = await import("./review-eval/agents");
    const bin = await fakeOcr(
      `{"summary":{"input_tokens":1000000,"output_tokens":100000,"cache_read_tokens":0},"comments":[{"path":"tsconfig.json","start_line":2,"severity":"high","content":"don't  merge\\nthis"}]}`,
    );
    const review = ocrReviewer(bin, route, "gpt-5.6-luna", undefined, "t", 30_000, { spend: 1 });
    const out = await review(await headCase());
    expect(out.result.success).toBe(true);
    expect(out.rawFindings).toEqual([
      { file: "tsconfig.json", line: 2, severity: "major", summary: "don't merge this" },
    ]);
    // 1M input at $0.20 plus 100k output at $1.20.
    expect(out.dollars).toBeCloseTo(0.32, 6);
  });
});

describe("the Codex process deadline", () => {
  it("ends at the deadline even when a grandchild holds the output open", async () => {
    const { runProcess } = await import("./review-eval/agents");
    const { execFileSync } = await import("node:child_process");
    const started = Date.now();
    // The grandchild prints its PID first, so the test can check that it died.
    const out = await runProcess("sh", ["-c", "sleep 30 & echo $!; sleep 30"], {
      cwd: ".",
      env: { PATH: process.env.PATH },
      timeoutMs: 300,
    });
    expect(out.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = out.stdout.trim();
    expect(pid).toMatch(/^\d+$/);
    const alive = () => {
      try {
        execFileSync("kill", ["-0", pid], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 2_000;
    while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(alive()).toBe(false);
  });
});
