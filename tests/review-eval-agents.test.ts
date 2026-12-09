import { describe, expect, it } from "vitest";
import { locateInText } from "../src/evaluation/review-eval";
import {
  type AgentFinding,
  type AgentOptions,
  agentVerdict,
  parseAgentOption,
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
