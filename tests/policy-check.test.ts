/**
 * SI-229: checking a policy file before it is committed, with the rules the
 * merge gates use. The route, the MCP tool and the CLI all answer from
 * `checkPolicyContent`; none reads the project's own policy or writes.
 */
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { checkPolicyContent, POLICY_CHECK_MAX_BYTES } from "../src/evaluation/policy-check";
import type { StratumClient } from "../src/mcp/client";
import { buildTools } from "../src/mcp/tools";
import { policyCheckRouter } from "../src/routes/policy-check";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";

const check = (content: string) => checkPolicyContent(content, new Map());

describe("checkPolicyContent", () => {
  it("accepts a valid policy and lists the evaluators it would run", () => {
    const result = check(
      "evaluators:\n  - type: diff\n  - type: llm\n    advisory: true\nminScore: 0.8\n",
    );
    expect(result).toEqual({ valid: true, errors: [], evaluators: ["diff", "llm"] });
  });

  it("gives a YAML syntax error its line and column", () => {
    const result = check("evaluators:\n  - type: diff\n   bad: [unclosed\n");
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.line).toBeGreaterThanOrEqual(2);
    expect(result.errors[0]?.column).toBeGreaterThanOrEqual(1);
  });

  it("names an unknown evaluator type on its own line", () => {
    const result = check("evaluators:\n  - type: diff\n  - type: lint\n");
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      expect.objectContaining({
        line: 3,
        message: expect.stringContaining("Unknown evaluator type 'lint'"),
      }),
    ]);
  });

  it("refuses wrong field types, on their lines", () => {
    const minScore = check("evaluators:\n  - type: diff\nminScore: high\n");
    expect(minScore.errors).toEqual([
      expect.objectContaining({ line: 3, message: "'minScore' must be a number from 0 to 1" }),
    ]);
    const requireAll = check("evaluators:\n  - type: diff\nrequireAll: yes please\n");
    expect(requireAll.errors[0]).toMatchObject({ line: 3 });
    const notList = check("evaluators: diff\n");
    expect(notList.errors[0]).toMatchObject({ line: 1, message: "'evaluators' must be a list" });
    const noType = check("evaluators:\n  - advisory: true\n");
    expect(noType.errors[0]).toMatchObject({
      line: 2,
      message: "evaluators[0] has no string 'type'",
    });
  });

  it("refuses an entry the gate would drop, with the gate's reason", () => {
    const result = check("evaluators:\n  - type: diff\n  - type: webhook\n    timeoutMs: 1000\n");
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatchObject({ line: 3 });
    expect(result.errors[0]?.message).toContain("evaluators[1]");
  });

  it("refuses an empty file and one with no evaluators", () => {
    expect(check("").errors[0]?.message).toContain("empty");
    expect(check("   \n").valid).toBe(false);
    expect(check("minScore: 0.5\n").errors[0]?.message).toContain("Missing 'evaluators'");
  });

  it("passes on what only the whole file shows, like a second llm entry", () => {
    const result = check("evaluators:\n  - type: llm\n  - type: llm\n");
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toContain("'llm' entries");
  });
});

const logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

const project: ProjectEntry = {
  id: "proj_1",
  name: "api",
  slug: "api",
  namespace: "@ada",
  ownerId: "usr_ada",
  ownerType: "user",
  remote: "https://artifacts.example.com/repos/api",
  createdAt: "2026-12-01T00:00:00.000Z",
  visibility: "private",
};

async function route(userId: string | undefined, body: unknown) {
  const kv = makeFakeKV();
  await setProject(kv, project, logger);
  const app = new Hono<{ Bindings: Env; Variables: { userId?: string } }>();
  app.use("*", async (c, next) => {
    if (userId) c.set("userId", userId);
    await next();
  });
  app.route("/api/projects", policyCheckRouter);
  const env = { STATE: kv, DB: {} } as unknown as Env;
  return app.fetch(
    new Request("https://stratum.test/api/projects/@ada/api/policy/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
  );
}

describe("POST /api/projects/:ns/:slug/policy/check", () => {
  it("answers a reader with the check, reading nothing from the project's repository", async () => {
    const res = await route("usr_ada", { content: "evaluators:\n  - type: diff\n" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ valid: true, errors: [], evaluators: ["diff"] });
  });

  it("hides a private project from someone who can't read it", async () => {
    expect((await route("usr_eve", { content: "evaluators: []\n" })).status).toBe(404);
    expect((await route(undefined, { content: "evaluators: []\n" })).status).toBe(404);
  });

  it("refuses a missing content and a body over the size limit before parsing", async () => {
    expect((await route("usr_ada", {})).status).toBe(400);
    expect((await route("usr_ada", "not json")).status).toBe(400);
    const big = `evaluators:\n  - type: diff\n#${"x".repeat(POLICY_CHECK_MAX_BYTES)}\n`;
    expect((await route("usr_ada", { content: big })).status).toBe(413);
  });
});

describe("stratum_check_policy", () => {
  it("sends the content to the check and returns its answer", async () => {
    const answer = {
      valid: false,
      errors: [{ line: 2, column: 5, message: "bad" }],
      evaluators: [],
    };
    const checkPolicy = vi.fn(async () => answer);
    const client = { checkPolicy } as unknown as StratumClient;
    const tool = buildTools(client).find((t) => t.name === "stratum_check_policy");
    if (!tool) throw new Error("tool missing");
    const result = await tool.handler({ project: "@ada/api", content: "evaluators: x\n" });
    expect(checkPolicy).toHaveBeenCalledWith({ namespace: "@ada", slug: "api" }, "evaluators: x\n");
    expect(JSON.parse(result.content[0]?.text ?? "{}")).toEqual(answer);
  });
});
