import { describe, expect, it, vi } from "vitest";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import { WorkersAiProvider } from "../src/evaluation/llm-provider";
import { SecretScanEvaluator } from "../src/evaluation/secret-scanner";
import type { EvalPolicy } from "../src/evaluation/types";
import type { AiBinding } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { WORKERS_AI_TEST_MODEL } from "./helpers/llm-models";

// Stratum issue #7. Asked to review for "leaked credentials", the `llm` gate
// failed a policy for naming a project secret (`secretRef:
// WEBHOOK_STRATUM_REVIEW`), which is what the docs tell people to write. The
// model is now told a secret's name is a reference, not a value, while still
// judging credentials written in as values (a low-entropy password can pass the
// secret scan). The scan passes a secret's name and still blocks its value.

const mockLogger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => mockLogger),
};

const policy: EvalPolicy = {
  evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }],
  requireAll: true,
  minScore: 0.7,
};

// Assembled at runtime so this file never holds a complete credential-shaped
// literal, which the secret scan (and push protection) would block.
const SECRET_VALUE = `${"hR8s2Kd91mZqLpXw"}4Yv7NbT3cFgJ6aQe`;

function policyDiff(addedLines: string[]): string {
  return [
    "diff --git a/.stratum/policy.yaml b/.stratum/policy.yaml",
    "--- a/.stratum/policy.yaml",
    "+++ b/.stratum/policy.yaml",
    "@@ -1,1 +1,5 @@",
    " evaluators:",
    ...addedLines.map((l) => `+${l}`),
  ].join("\n");
}

const NAMES_A_SECRET = policyDiff([
  "  - type: checks",
  "    url: https://ci.example.com/stratum",
  "    secretRef: WEBHOOK_STRATUM_REVIEW",
  "    checks: [test]",
]);

const CARRIES_A_SECRET = policyDiff([
  "  - type: webhook",
  "    url: https://ci.example.com/stratum",
  `    secret: ${SECRET_VALUE}`,
]);

const VERDICT = JSON.stringify({ score: 0.9, passed: true, reason: "OK" });

async function systemPromptFor(diff: string): Promise<string> {
  const ai: AiBinding = { run: vi.fn().mockResolvedValue({ response: VERDICT }) };
  await new LLMEvaluator(new WorkersAiProvider(ai)).evaluate(diff, policy, mockLogger);
  const runMock = ai.run as ReturnType<typeof vi.fn>;
  const messages = (
    runMock.mock.calls[0] as [string, { messages: Array<{ role: string; content: string }> }]
  )[1].messages;
  return messages.find((m) => m.role === "system")?.content ?? "";
}

describe("LLM gate and secret names (#7)", () => {
  it("asks the model about credential values, not about leaks in general", async () => {
    const system = await systemPromptFor(NAMES_A_SECRET);
    expect(system).not.toMatch(/review the diff for[^.]*leaked credentials/i);
    // A plain password can slip past the entropy-based scan, so values stay in scope.
    expect(system).toMatch(/credentials written\s+into it as literal values/);
    expect(system).toContain("connection string");
  });

  it("tells the model a secret's name is a reference, not a value", async () => {
    const system = await systemPromptFor(NAMES_A_SECRET);
    expect(system).toContain("references, not values");
    expect(system).toContain("secretRef");
  });

  it("secret scan passes a policy whose secretRef names a project secret", async () => {
    const result = await new SecretScanEvaluator().evaluate(NAMES_A_SECRET, policy, mockLogger);
    expect(result.success && result.data.passed).toBe(true);
  });

  it("secret scan still blocks a policy that carries a secret's value", async () => {
    const result = await new SecretScanEvaluator().evaluate(CARRIES_A_SECRET, policy, mockLogger);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.passed).toBe(false);
      expect(result.data.issues?.some((i) => i.startsWith("High-Entropy Credential"))).toBe(true);
    }
  });
});
