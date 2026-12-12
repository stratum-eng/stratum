/**
 * A 500's body never carries the failure's own text, and an evaluator that
 * could not run never shows its infrastructure detail to a project's readers.
 *
 * Failure text is storage, Artifacts or provider output (SQL fragments,
 * internal URLs, account ids, secret and env names). On a public project every
 * read route answers anonymous callers, so it is logged and the body says
 * "Internal error"; writers, who can fix an evaluator, still get its reason.
 */
import { describe, expect, it } from "vitest";
import { AI_LIMIT_REACHED_REASON } from "../src/evaluation/ai-limit";
import { AppError, NotFoundError } from "../src/utils/errors";
import {
  changeEvalReasonForViewer,
  evalReasonForViewer,
  evalRunForViewer,
} from "../src/utils/reader-views";
import { appError, handleError, internalError, internalErrorFrom } from "../src/utils/response";

const SECRET_DETAIL =
  "project secret OPENAI_KEY cannot be decrypted because the operator has not configured DEPLOY_SECRET_KEY";

async function bodyOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

describe("500 bodies", () => {
  it("internalErrorFrom sends fixed words, whatever the failure said", async () => {
    const res = internalErrorFrom(
      new Error("D1_ERROR: no such column: token_hash in SELECT * FROM api_tokens"),
    );
    expect(res.status).toBe(500);
    expect(await bodyOf(res)).toEqual({ error: "Internal error" });
  });

  it("internalErrorFrom can name an id this service minted", async () => {
    const res = internalErrorFrom(
      new Error("artifacts blew up"),
      undefined,
      "Failed (change chg_1)",
    );
    expect(await bodyOf(res)).toEqual({ error: "Failed (change chg_1)" });
  });

  it("internalErrorFrom keeps an AppError's code", async () => {
    const res = internalErrorFrom(
      new AppError("Artifacts: 503 from https://acct.example", "STORAGE_ERROR", 500),
      undefined,
      "Failed (change chg_1)",
    );
    expect(await bodyOf(res)).toEqual({ error: "Failed (change chg_1)", code: "STORAGE_ERROR" });
  });

  it("internalError logs its message and sends fixed words", async () => {
    const res = internalError("Failed to list files: storage said https://acct.example/x");
    expect(res.status).toBe(500);
    expect(await bodyOf(res)).toEqual({ error: "Internal error" });
  });

  it("appError keeps the code but not the message of a 500", async () => {
    const res = appError(
      new AppError("D1 write failed on row 3: UNIQUE constraint", "DATABASE_ERROR", 500),
    );
    expect(res.status).toBe(500);
    expect(await bodyOf(res)).toEqual({ error: "Internal error", code: "DATABASE_ERROR" });
  });

  it("appError keeps the message of every other status", async () => {
    const res = appError(new NotFoundError("Change", "chg_1"));
    expect(res.status).toBe(404);
    expect((await bodyOf(res)).error).toContain("chg_1");
  });

  it("handleError hides an unknown error's message", async () => {
    const res = handleError(new Error("https://acct.artifacts.cloudflare.net/git/x.git refused"));
    expect(res.status).toBe(500);
    expect(await bodyOf(res)).toEqual({ error: "Internal error" });
  });
});

describe("an evaluator's reason, as a reader sees it", () => {
  it("withholds why an evaluator could not be built", () => {
    const reason = evalReasonForViewer({
      evaluatorType: "llm",
      reason: `llm unavailable: ${SECRET_DETAIL}`,
    });
    expect(reason).not.toContain("DEPLOY_SECRET_KEY");
    expect(reason).not.toContain("OPENAI_KEY");
    expect(reason).toBe("llm unavailable: the details are shown to the project's writers.");
  });

  it("withholds a provider error from an AI review that gave no verdict", () => {
    const reason = evalReasonForViewer({
      evaluatorType: "llm",
      reason:
        "LLM evaluator error on part 2 of 3: 401 from https://gateway.ai.cloudflare.com/v1/acct",
      outcome: { kind: "incomplete" },
    });
    expect(reason).not.toContain("gateway");
    expect(reason).toBe("LLM evaluator error: the details are shown to the project's writers.");
  });

  it("keeps the advisory lead on an incomplete advisory review", () => {
    const reason = evalReasonForViewer({
      evaluatorType: "llm",
      reason: "Advisory, would have failed: LLM error: socket hang up",
    });
    expect(reason).toBe(
      "Advisory, would have failed: LLM evaluator error: the details are shown to the project's writers.",
    );
  });

  it("withholds the spend-limit reason too", () => {
    expect(evalReasonForViewer({ evaluatorType: "llm", reason: AI_LIMIT_REACHED_REASON })).toBe(
      "LLM evaluator error: the details are shown to the project's writers.",
    );
  });

  it("keeps a timeout, which names only a duration", () => {
    const reason = "LLM evaluator failed closed: no verdict within 120000ms.";
    expect(evalReasonForViewer({ evaluatorType: "llm", reason })).toBe(reason);
  });

  it("rebuilds a timeout from its own words, dropping anything appended", () => {
    const reason = evalReasonForViewer({
      evaluatorType: "llm",
      reason: `LLM evaluator failed closed on part 1 of 2: no verdict within 90000ms. ${SECRET_DETAIL}`,
      outcome: { kind: "incomplete" },
    });
    expect(reason).toBe("LLM evaluator failed closed on part 1 of 2: no verdict within 90000ms.");
    expect(
      evalReasonForViewer({
        evaluatorType: "llm",
        reason:
          "Advisory, would have failed: llm evaluator did not finish within 5000ms: gateway 502",
      }),
    ).toBe("Advisory, would have failed: llm evaluator did not finish within 5000ms.");
  });

  it("keeps the coverage sentence after a timeout, and nothing past it", () => {
    expect(
      evalReasonForViewer({
        evaluatorType: "llm",
        reason:
          "Advisory, would have failed: LLM evaluator failed closed on part 2 of 4: no verdict within 120000ms. Reviewed only up to 15e308a; the commits after it have not been reviewed. 401 from gateway",
      }),
    ).toBe(
      "Advisory, would have failed: LLM evaluator failed closed on part 2 of 4: no verdict within 120000ms. Reviewed only up to 15e308a; the commits after it have not been reviewed.",
    );
  });

  it("withholds why an advisory evaluator could not be built, keeping its lead", () => {
    expect(
      evalReasonForViewer({
        evaluatorType: "llm",
        reason: `Advisory, would have failed: llm unavailable: ${SECRET_DETAIL}`,
      }),
    ).toBe(
      "Advisory, would have failed: llm unavailable: the details are shown to the project's writers.",
    );
    expect(
      evalReasonForViewer({
        evaluatorType: "webhook",
        reason: "Advisory, would have failed: Webhook evaluator failed closed: 500 from receiver",
      }),
    ).toBe(
      "Advisory, would have failed: Webhook evaluator failed closed: the details are shown to the project's writers.",
    );
  });

  it("withholds the webhook evaluator's signing-secret failure", () => {
    const reason = evalReasonForViewer({
      evaluatorType: "webhook",
      reason: "Webhook: signing secret unavailable (project secret HOOK_KEY is not set).",
    });
    expect(reason).toBe(
      "Webhook: signing secret unavailable: the details are shown to the project's writers.",
    );
  });

  it("keeps a verdict's reason: what the review found, which rule failed", () => {
    for (const run of [
      { evaluatorType: "llm", reason: "Advisory, would have passed: No issues found." },
      { evaluatorType: "diff", reason: "Diff failed: touches a protected path" },
      { evaluatorType: "sandbox", reason: "Tests failed: 2 of 40" },
    ]) {
      expect(evalReasonForViewer(run)).toBe(run.reason);
    }
  });

  it("evalRunForViewer strips cost and withholds the reason together", () => {
    const view = evalRunForViewer(
      {
        evaluatorType: "llm",
        reason: `llm unavailable: ${SECRET_DETAIL}`,
        usdMicros: 10,
        llmModel: "m",
      },
      false,
    );
    expect(view).toEqual({
      evaluatorType: "llm",
      reason: "llm unavailable: the details are shown to the project's writers.",
    });
  });

  it("gives writers the reason unchanged", () => {
    const run = { evaluatorType: "llm", reason: `llm unavailable: ${SECRET_DETAIL}` };
    expect(evalRunForViewer(run, true)).toBe(run);
  });
});

describe("a change's combined reason, as a reader sees it", () => {
  it("is replaced when any evaluator in it could not run", () => {
    const reason = changeEvalReasonForViewer(
      `Diff failed: touches a protected path llm unavailable: ${SECRET_DETAIL}`,
    );
    expect(reason).not.toContain("DEPLOY_SECRET_KEY");
    expect(reason).toBe(
      "One or more evaluators could not run: the details are shown to the project's writers.",
    );
  });

  it("is kept when every part is a verdict", () => {
    for (const reason of ["All evaluators passed.", "Diff failed: touches a protected path"]) {
      expect(changeEvalReasonForViewer(reason)).toBe(reason);
    }
  });
});
