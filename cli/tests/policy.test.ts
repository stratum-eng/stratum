import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StratumClient } from "../src/client.js";
import { DEFAULT_POLICY_FILE, formatPolicyCheck } from "../src/policy.js";

describe("formatPolicyCheck (SI-229)", () => {
  it("prints file:line:column for each problem and exits 1", () => {
    const out = formatPolicyCheck(
      {
        valid: false,
        errors: [
          { line: 3, column: 11, message: "Unknown evaluator type 'lint'" },
          { line: 5, column: 1, message: "'minScore' must be a number from 0 to 1" },
        ],
        evaluators: [],
      },
      DEFAULT_POLICY_FILE,
    );
    expect(out).toEqual({
      lines: [
        ".stratum/policy.yaml:3:11 Unknown evaluator type 'lint'",
        ".stratum/policy.yaml:5:1 'minScore' must be a number from 0 to 1",
      ],
      exitCode: 1,
    });
  });

  it("prints one line and exits 0 for a valid policy", () => {
    expect(
      formatPolicyCheck({ valid: true, errors: [], evaluators: ["diff", "llm"] }, "p.yaml"),
    ).toEqual({ lines: ["p.yaml: valid (runs diff, llm)"], exitCode: 0 });
  });

  it("still exits 1 when an invalid answer names no line", () => {
    expect(formatPolicyCheck({ valid: false, errors: [], evaluators: [] }, "p.yaml").exitCode).toBe(
      1,
    );
  });
});

describe("StratumClient.checkPolicy", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ valid: true, errors: [], evaluators: [] })),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("posts the content to the project's policy check", async () => {
    const client = new StratumClient("https://stratum.example.com/", "stratum_user_key");
    await client.checkPolicy({ namespace: "@ada", slug: "api" }, "evaluators: []\n");
    const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect(url).toBe("https://stratum.example.com/api/projects/%40ada/api/policy/check");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ content: "evaluators: []\n" });
  });
});
