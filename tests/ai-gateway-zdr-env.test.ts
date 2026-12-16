/**
 * `AI_GATEWAY_ZDR` (SI-210), where the providers are built: only the exact
 * value `on` turns Zero Data Retention on, for review calls and the daily
 * canary alike. The header itself is tested in `llm-provider.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderOptions } from "../src/evaluation/llm-provider";
import { buildEvaluators } from "../src/services/change-flow";
import { runEvaluationCanary } from "../src/services/evaluation-health";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";

const built = vi.hoisted(() => ({ options: [] as Array<ProviderOptions | undefined> }));

vi.mock("../src/evaluation/llm-provider", async (importActual) => {
  const actual = await importActual<typeof import("../src/evaluation/llm-provider")>();
  class RecordingWorkersAiProvider extends actual.WorkersAiProvider {
    constructor(...args: ConstructorParameters<typeof actual.WorkersAiProvider>) {
      super(...args);
      built.options.push(args[1]);
    }
  }
  return { ...actual, WorkersAiProvider: RecordingWorkersAiProvider };
});

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const project: ProjectEntry = {
  id: "proj_abc",
  name: "my-repo",
  slug: "my-repo",
  namespace: "@alice",
  ownerId: "user_alice",
  ownerType: "user",
  remote: "https://artifacts.example.com/repos/my-repo",
  createdAt: "2026-01-01T00:00:00.000Z",
};

function makeEnv(zdr: string | undefined): Env {
  return {
    ARTIFACTS: {} as Env["ARTIFACTS"],
    STATE: {} as KVNamespace,
    DB: {} as D1Database,
    AI: { run: vi.fn(async () => ({ response: '{"score":1,"passed":true,"reason":"ok"}' })) },
    ...(zdr !== undefined ? { AI_GATEWAY_ZDR: zdr } : {}),
  };
}

const VALUES: Array<[string | undefined, boolean]> = [
  ["on", true],
  [undefined, false],
  ["true", false],
  ["ON", false],
  ["", false],
];

describe("AI_GATEWAY_ZDR (SI-210)", () => {
  beforeEach(() => {
    built.options.length = 0;
  });

  it.each(VALUES)("review calls: %j turns Zero Data Retention %s", async (value, on) => {
    await buildEvaluators(
      makeEnv(value),
      { evaluators: [{ type: "llm", model: "openai/gpt-5.6-luna" }] },
      project,
      logger,
    );
    expect(built.options).toHaveLength(1);
    expect(built.options[0]?.zeroDataRetention).toBe(on);
  });

  it.each(VALUES)("the canary: %j turns Zero Data Retention %s", async (value, on) => {
    await runEvaluationCanary(makeEnv(value), logger);
    expect(built.options).toHaveLength(1);
    expect(built.options[0]?.zeroDataRetention).toBe(on);
  });
});
