import { describe, expect, it, vi } from "vitest";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import { WorkersAiProvider } from "../src/evaluation/llm-provider";
import { type SandboxCheckout, SandboxEvaluator } from "../src/evaluation/sandbox-evaluator";
import type { EvalPolicy } from "../src/evaluation/types";
import { getChangeCostSummary, recordCosts } from "../src/storage/costs";
import type { AiBinding, SandboxBinding } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { WORKERS_AI_TEST_MODEL } from "./helpers/llm-models";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const mockLogger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => mockLogger),
};

interface CostRow {
  id: string;
  project: string;
  project_id: string | null;
  change_id: string | null;
  workspace: string | null;
  kind: string;
  quantity: number;
  estimated: number;
  created_at: string;
}

function makeCostsD1(): { db: D1Database; rows: CostRow[] } {
  const rows: CostRow[] = [];

  function makeStmt(sql: string, bindings: unknown[]) {
    const upper = sql.trim().toUpperCase();
    const stmt = {
      bind: (...args: unknown[]) => makeStmt(sql, args),
      run: async () => {
        if (upper.startsWith("INSERT INTO COST_RECORDS")) {
          rows.push({
            id: bindings[0] as string,
            project: bindings[1] as string,
            project_id: bindings[2] as string | null,
            change_id: bindings[3] as string | null,
            workspace: bindings[4] as string | null,
            kind: bindings[5] as string,
            quantity: bindings[6] as number,
            estimated: bindings[7] as number,
            created_at: bindings[8] as string,
          });
        }
        return { success: true, meta: {} };
      },
      all: async <T>() => {
        const scoped = rows.filter((r) => r.change_id === bindings[0]);
        const byKind = new Map<string, { total: number; any_estimated: number }>();
        for (const row of scoped) {
          const entry = byKind.get(row.kind) ?? { total: 0, any_estimated: 0 };
          entry.total += row.quantity;
          entry.any_estimated = Math.max(entry.any_estimated, row.estimated);
          byKind.set(row.kind, entry);
        }
        const results = [...byKind.entries()].map(([kind, entry]) => ({ kind, ...entry }));
        return { results: results as T[], success: true, meta: {} };
      },
    };
    return stmt;
  }

  const db = {
    prepare: (sql: string) => makeStmt(sql, []),
    batch: async (statements: Array<{ run(): Promise<unknown> }>) =>
      Promise.all(statements.map((stmt) => stmt.run())),
  } as unknown as D1Database;
  return { db, rows };
}

describe("cost storage", () => {
  it("records samples and aggregates per change by kind", async () => {
    const { db } = makeCostsD1();
    await recordCosts(db, mockLogger, { project: "p", changeId: "chg_1", workspace: "ws" }, [
      { kind: "git_ops", quantity: 2 },
      { kind: "llm_tokens", quantity: 1200, estimated: true },
      { kind: "sandbox_ms", quantity: 4500 },
    ]);
    await recordCosts(db, mockLogger, { project: "p", changeId: "chg_1" }, [
      { kind: "git_ops", quantity: 1 },
    ]);
    await recordCosts(db, mockLogger, { project: "p", changeId: "chg_other" }, [
      { kind: "git_ops", quantity: 9 },
    ]);

    const summary = await getChangeCostSummary(db, mockLogger, "chg_1");
    expect(summary.success).toBe(true);
    if (!summary.success) return;
    const byKind = Object.fromEntries(summary.data.map((e) => [e.kind, e]));
    expect(byKind.git_ops?.total).toBe(3);
    expect(byKind.llm_tokens?.total).toBe(1200);
    expect(byKind.llm_tokens?.estimated).toBe(true);
    expect(byKind.sandbox_ms?.total).toBe(4500);
    expect(byKind.sandbox_ms?.estimated).toBe(false);
  });

  it("is a no-op for an empty sample list", async () => {
    const { db, rows } = makeCostsD1();
    const result = await recordCosts(db, mockLogger, { project: "p" }, []);
    expect(result.success).toBe(true);
    expect(rows).toHaveLength(0);
  });

  it("returns an error result when the database fails, without throwing", async () => {
    const badDb = {
      prepare: () => {
        throw new Error("D1 down");
      },
    } as unknown as D1Database;
    const result = await recordCosts(badDb, mockLogger, { project: "p" }, [
      { kind: "git_ops", quantity: 1 },
    ]);
    expect(result.success).toBe(false);
  });
});

describe("keyed cost recording (SI-130)", () => {
  const owner = { ownerId: "usr_owner", ownerType: "user" as const };
  const samples = [
    { kind: "git_ops" as const, quantity: 3 },
    { kind: "llm_tokens" as const, quantity: 1200 },
  ];

  function ledger(raw: ReturnType<typeof makeSqliteD1>["raw"]) {
    return raw
      .prepare("SELECT kind, quantity, idempotency_key FROM cost_records ORDER BY idempotency_key")
      .all() as Array<{ kind: string; quantity: number; idempotency_key: string | null }>;
  }

  function usage(raw: ReturnType<typeof makeSqliteD1>["raw"]): number {
    const row = raw
      .prepare(
        "SELECT COALESCE(SUM(quantity), 0) AS total FROM usage_periods WHERE owner_id = ? AND meter = 'llm_tokens_month'",
      )
      .get("usr_owner") as { total: number };
    return row.total;
  }

  it("records the same spend once when it is recorded again under the same key", async () => {
    const { db, raw } = makeSqliteD1();
    const opts = {
      project: "p",
      changeId: "chg_1",
      ...owner,
      idempotencyKey: "reviewer_job:j1:t1",
    };

    const first = await recordCosts(db, mockLogger, opts, samples);
    const again = await recordCosts(db, mockLogger, opts, samples);

    expect(first.success).toBe(true);
    expect(again.success).toBe(true);
    expect(ledger(raw)).toEqual([
      { kind: "git_ops", quantity: 3, idempotency_key: "reviewer_job:j1:t1#0" },
      { kind: "llm_tokens", quantity: 1200, idempotency_key: "reviewer_job:j1:t1#1" },
    ]);
    // The usage aggregate counts it once too.
    expect(usage(raw)).toBe(1200);
  });

  it("records new spend under a new key, and unkeyed spend every time", async () => {
    const { db, raw } = makeSqliteD1();
    await recordCosts(db, mockLogger, { project: "p", ...owner, idempotencyKey: "k1" }, samples);
    await recordCosts(db, mockLogger, { project: "p", ...owner, idempotencyKey: "k2" }, samples);
    await recordCosts(db, mockLogger, { project: "p", ...owner }, samples);
    await recordCosts(db, mockLogger, { project: "p", ...owner }, samples);

    const rows = ledger(raw);
    expect(rows).toHaveLength(8);
    expect(rows.filter((row) => row.idempotency_key === null)).toHaveLength(4);
    expect(usage(raw)).toBe(4800);
  });

  it("writes a keyed recording's rows and usage together, so a retry after a failed usage write counts it", async () => {
    const { db, raw } = makeSqliteD1();
    raw.exec(
      "CREATE TRIGGER usage_down BEFORE INSERT ON usage_periods BEGIN SELECT RAISE(ABORT, 'usage down'); END",
    );
    const opts = { project: "p", ...owner, idempotencyKey: "reviewer_job:j1:t1" };

    const failed = await recordCosts(db, mockLogger, opts, samples);
    // Nothing is left half-written for the retry to skip.
    expect(failed.success).toBe(false);
    expect(ledger(raw)).toEqual([]);

    raw.exec("DROP TRIGGER usage_down");
    const retried = await recordCosts(db, mockLogger, opts, samples);
    expect(retried.success).toBe(true);
    expect(ledger(raw)).toHaveLength(2);
    expect(usage(raw)).toBe(1200);
  });

  it("keys a sample by its place in what was passed, past a dropped one", async () => {
    const { db, raw } = makeSqliteD1();
    const withBad = [{ kind: "git_ops" as const, quantity: Number.NaN }, ...samples];
    await recordCosts(db, mockLogger, { project: "p", ...owner, idempotencyKey: "k" }, withBad);
    await recordCosts(db, mockLogger, { project: "p", ...owner, idempotencyKey: "k" }, withBad);

    expect(ledger(raw).map((row) => row.idempotency_key)).toEqual(["k#1", "k#2"]);
    expect(usage(raw)).toBe(1200);
  });
});

describe("evaluator cost reporting", () => {
  it("LLM evaluator reports estimated token usage", async () => {
    const ai: AiBinding = {
      run: vi.fn().mockResolvedValue({
        response: JSON.stringify({ score: 0.9, passed: true, reason: "looks good" }),
      }),
    };
    const policy: EvalPolicy = { evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }] };

    const result = await new LLMEvaluator(new WorkersAiProvider(ai)).evaluate(
      "diff content",
      policy,
      mockLogger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.costs).toHaveLength(1);
    const cost = result.data.costs?.[0];
    expect(cost?.kind).toBe("llm_tokens");
    expect(cost?.estimated).toBe(true);
    expect(cost?.quantity).toBeGreaterThan(0);
  });

  it("LLM evaluator reports tokens even when the response fails to parse", async () => {
    const ai: AiBinding = {
      run: vi.fn().mockResolvedValue({ response: "not json at all" }),
    };
    const policy: EvalPolicy = { evaluators: [{ type: "llm", model: WORKERS_AI_TEST_MODEL }] };

    const result = await new LLMEvaluator(new WorkersAiProvider(ai)).evaluate(
      "diff",
      policy,
      mockLogger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.costs?.[0]?.kind).toBe("llm_tokens");
  });

  it("sandbox evaluator reports run duration", async () => {
    const sandbox: SandboxBinding = {
      create: vi.fn().mockResolvedValue({
        writeFile: vi.fn(),
        run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "" }),
        destroy: vi.fn(),
      }),
    };
    const policy: EvalPolicy = { evaluators: [{ type: "sandbox", command: "npm test" }] };

    const repo = { remote: "https://artifacts.example/ws.git", token: "t", ref: "a".repeat(40) };
    const checkout = vi
      .fn<SandboxCheckout>()
      .mockResolvedValue({ exitCode: 0, output: "", present: new Set(["src/index.ts"]) });
    const result = await new SandboxEvaluator(sandbox, repo, checkout).evaluate(
      "diff",
      policy,
      mockLogger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.costs?.[0]?.kind).toBe("sandbox_ms");
    expect(result.data.costs?.[0]?.quantity).toBeGreaterThanOrEqual(0);
  });
});
