/**
 * The `stratum-evaluations` consumer's routing and retry branches (SI-419):
 * which message shapes reach which job, when a failure is retried, and when
 * the run or job is closed instead. The jobs themselves are mocked; their own
 * behaviour is covered in async-evaluation, async-review and review-job tests.
 */
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { handleEvaluationQueue, isReviewMessage } from "../src/queue/evaluation-queue";
import { runAgentReview } from "../src/services/agent-review";
import { failEvaluationJob, runEvaluationJob } from "../src/services/evaluation-run";
import { completeReviewerJob, runReviewJob } from "../src/services/review-job";
import type { Env, Message, MessageBatch } from "../src/types";

const logger = vi.hoisted(() => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
}));

vi.mock("../src/utils/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/logger")>()),
  createLogger: () => logger,
}));
vi.mock("../src/services/agent-review", () => ({ runAgentReview: vi.fn() }));
vi.mock("../src/services/evaluation-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/evaluation-run")>()),
  runEvaluationJob: vi.fn(),
  failEvaluationJob: vi.fn(),
}));
vi.mock("../src/services/review-job", () => ({
  runReviewJob: vi.fn(),
  completeReviewerJob: vi.fn(),
}));

const runEval = vi.mocked(runEvaluationJob);
const failEval = vi.mocked(failEvaluationJob);
const runReview = vi.mocked(runReviewJob);
const completeReview = vi.mocked(completeReviewerJob);
const runAgent = vi.mocked(runAgentReview);

const env = {} as Env;
const SHA = "a".repeat(40);

type FakeMessage = Omit<Message<unknown>, "ack" | "retry"> & {
  ack: Mock<() => void>;
  retry: Mock<(options?: { delaySeconds?: number }) => void>;
};

function message(body: unknown, attempts?: number, id = "m1"): FakeMessage {
  return {
    id,
    body,
    timestamp: new Date(),
    ...(attempts === undefined ? {} : { attempts }),
    ack: vi.fn(),
    retry: vi.fn(),
  } as unknown as FakeMessage;
}

function batch(...messages: FakeMessage[]): MessageBatch<unknown> {
  return { queue: "stratum-evaluations", messages } as unknown as MessageBatch<unknown>;
}

const ok = <T>(data: T) => ({ success: true as const, data });
const failure = (message: string, permanent: boolean) => ({
  success: false as const,
  error: Object.assign(new Error(message), { permanent }),
});

const EVALUATE = { type: "change.evaluate", changeId: "c1", runId: "r1" };
const REVIEW = { type: "review.run", jobId: "j1", changeId: "c1", runId: "r1", reviewer: "llm" };
const AGENT = { type: "change.agent_review", changeId: "c1", evaluatedSha: SHA };

beforeEach(() => {
  vi.clearAllMocks();
  runEval.mockResolvedValue(ok({}) as never);
  failEval.mockResolvedValue(undefined as never);
  runReview.mockResolvedValue(ok({}) as never);
  completeReview.mockResolvedValue(ok(undefined) as never);
  runAgent.mockResolvedValue(ok({}) as never);
});

describe("isReviewMessage", () => {
  it.each([
    ["a full review.run body", REVIEW, true],
    ["the container reviewer", { ...REVIEW, reviewer: "container" }, true],
    ["null", null, false],
    ["a string", "review.run", false],
    ["another type", { ...REVIEW, type: "change.evaluate" }, false],
    ["no job id", { ...REVIEW, jobId: "" }, false],
    ["no change id", { ...REVIEW, changeId: undefined }, false],
    ["no run id", { ...REVIEW, runId: 7 }, false],
    ["an unknown reviewer", { ...REVIEW, reviewer: "oracle" }, false],
  ])("%s → %s", (_label, body, expected) => {
    expect(isReviewMessage(body)).toBe(expected);
  });
});

describe("malformed messages", () => {
  it.each([
    ["null", null],
    ["a number", 42],
    ["an unknown type", { type: "change.explode", changeId: "c1", runId: "r1" }],
    ["an evaluation with no run id", { type: "change.evaluate", changeId: "c1" }],
    [
      "an evaluation with an empty change id",
      { type: "change.evaluate", changeId: "", runId: "r1" },
    ],
    ["an agent review with a short sha", { ...AGENT, evaluatedSha: "abc123" }],
    ["an agent review with an upper-case sha", { ...AGENT, evaluatedSha: "A".repeat(40) }],
    ["an agent review with no change id", { ...AGENT, changeId: "" }],
    ["an agent review with a non-string change id", { ...AGENT, changeId: 5 }],
    ["an agent review with negative redeliveries", { ...AGENT, redeliveries: -1 }],
    ["an agent review with fractional redeliveries", { ...AGENT, redeliveries: 1.5 }],
  ])("acks %s with a logged error and runs nothing", async (_label, body) => {
    const msg = message(body, 1, "bad-1");
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(msg.retry).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      "Malformed evaluation queue message; acking",
      undefined,
      { messageId: "bad-1" },
    );
    expect(runEval).not.toHaveBeenCalled();
    expect(runReview).not.toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe("change.evaluate", () => {
  it("runs the evaluation as a queued job that may leave its AI review to a reviewer job", async () => {
    const msg = message(EVALUATE, 1);
    const waitUntil = vi.fn();
    await handleEvaluationQueue(batch(msg), env, waitUntil);
    expect(runEval).toHaveBeenCalledWith(
      env,
      logger,
      { changeId: "c1", runId: "r1" },
      { waitUntil, allowAsyncReview: true, queued: true },
    );
    expect(msg.ack).toHaveBeenCalledTimes(1);
  });

  it("passes rereview through, and no waitUntil when there is none", async () => {
    const msg = message({ ...EVALUATE, rereview: true });
    await handleEvaluationQueue(batch(msg), env);
    expect(runEval).toHaveBeenCalledWith(
      env,
      logger,
      { changeId: "c1", runId: "r1", rereview: true },
      { allowAsyncReview: true, queued: true },
    );
  });

  it("retries a transient failure before the last delivery", async () => {
    runEval.mockResolvedValue(failure("Artifacts timed out", false) as never);
    const msg = message(EVALUATE, 2);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(msg.ack).not.toHaveBeenCalled();
    expect(failEval).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith("Evaluation run failed; retrying", {
      changeId: "c1",
      runId: "r1",
      attempt: 2,
      error: "Artifacts timed out",
    });
  });

  it("treats a message with no attempt count as the first delivery", async () => {
    runEval.mockResolvedValue(failure("blip", false) as never);
    const msg = message(EVALUATE);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.retry).toHaveBeenCalled();
  });

  it("fails the run closed on the last delivery", async () => {
    runEval.mockResolvedValue(failure("Artifacts timed out", false) as never);
    const msg = message(EVALUATE, 3);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.retry).not.toHaveBeenCalled();
    expect(failEval).toHaveBeenCalledWith(env, logger, {
      changeId: "c1",
      runId: "r1",
      reason:
        "Evaluation did not complete: Artifacts timed out. Re-evaluate the change to try again.",
    });
    expect(msg.ack).toHaveBeenCalledTimes(1);
  });

  it("fails the run closed at once on a permanent failure", async () => {
    runEval.mockResolvedValue(failure("the project is gone", true) as never);
    const msg = message(EVALUATE, 1);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.retry).not.toHaveBeenCalled();
    expect(failEval).toHaveBeenCalledTimes(1);
    expect(msg.ack).toHaveBeenCalledTimes(1);
  });

  it("retries a runtime fault thrown below the job", async () => {
    runEval.mockRejectedValue(new Error("isolate reset"));
    const msg = message(EVALUATE, 1);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.retry).toHaveBeenCalledTimes(1);
  });

  it("fails the run closed when a non-Error is thrown on the last delivery", async () => {
    runEval.mockRejectedValue("socket hang up");
    const msg = message(EVALUATE, 3);
    await handleEvaluationQueue(batch(msg), env);
    expect(failEval).toHaveBeenCalledWith(env, logger, {
      changeId: "c1",
      runId: "r1",
      reason: "Evaluation did not complete: socket hang up. Re-evaluate the change to try again.",
    });
    expect(msg.ack).toHaveBeenCalledTimes(1);
  });
});

describe("review.run", () => {
  it("runs the reviewer job and acks", async () => {
    const msg = message(REVIEW, 1);
    const waitUntil = vi.fn();
    await handleEvaluationQueue(batch(msg), env, waitUntil);
    expect(runReview).toHaveBeenCalledWith(env, logger, { jobId: "j1" }, { waitUntil });
    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(runEval).not.toHaveBeenCalled();
  });

  it("runs it with no options when there is no waitUntil", async () => {
    await handleEvaluationQueue(batch(message(REVIEW)), env);
    expect(runReview).toHaveBeenCalledWith(env, logger, { jobId: "j1" }, {});
  });

  it("retries a transient failure", async () => {
    runReview.mockResolvedValue(failure("model 503", false) as never);
    const msg = message(REVIEW, 1);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(completeReview).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith("Review job failed; retrying", {
      jobId: "j1",
      attempt: 1,
      error: "model 503",
    });
  });

  it("retries a thrown fault, and treats a missing attempt count as the first", async () => {
    runReview.mockRejectedValue("boom");
    const msg = message(REVIEW);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.retry).toHaveBeenCalledTimes(1);
  });

  it("completes the job as incomplete on the last delivery", async () => {
    runReview.mockRejectedValue(new Error("model 503"));
    const msg = message(REVIEW, 3);
    await handleEvaluationQueue(batch(msg), env);
    expect(completeReview).toHaveBeenCalledWith(env, logger, {
      jobId: "j1",
      failure: "the AI review job failed: model 503",
    });
    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it("completes the job at once on a permanent failure", async () => {
    runReview.mockResolvedValue(failure("the change is gone", true) as never);
    const msg = message(REVIEW, 1);
    await handleEvaluationQueue(batch(msg), env);
    expect(completeReview).toHaveBeenCalledTimes(1);
    expect(msg.ack).toHaveBeenCalledTimes(1);
  });

  it("logs a job it could not complete, leaves it to the sweep, and still acks", async () => {
    runReview.mockResolvedValue(failure("the change is gone", true) as never);
    const completeError = new Error("D1 busy");
    completeReview.mockResolvedValue({ success: false, error: completeError } as never);
    const msg = message(REVIEW, 1);
    await handleEvaluationQueue(batch(msg), env);
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to complete a failed review job",
      completeError,
      { jobId: "j1" },
    );
    expect(msg.ack).toHaveBeenCalledTimes(1);
  });
});

describe("change.agent_review", () => {
  it("runs the agent review and acks", async () => {
    const msg = message({ ...AGENT, redeliveries: 2 }, 1);
    await handleEvaluationQueue(batch(msg), env);
    expect(runAgent).toHaveBeenCalledWith(env, logger, { ...AGENT, redeliveries: 2 });
    expect(msg.ack).toHaveBeenCalledTimes(1);
  });

  it("accepts a 64-character sha", async () => {
    const msg = message({ ...AGENT, evaluatedSha: "b".repeat(64) });
    await handleEvaluationQueue(batch(msg), env);
    expect(runAgent).toHaveBeenCalledTimes(1);
  });

  it("retries a transient failure", async () => {
    runAgent.mockResolvedValue(failure("executor busy", false) as never);
    const msg = message(AGENT, 2);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(logger.warn).toHaveBeenCalledWith("Agent review request failed; retrying", {
      changeId: "c1",
      attempt: 2,
      error: "executor busy",
    });
  });

  it("drops it with a log after the last delivery", async () => {
    runAgent.mockRejectedValue(new Error("executor busy"));
    const msg = message(AGENT, 3);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.retry).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith("Agent review request dropped", undefined, {
      changeId: "c1",
      attempt: 3,
      error: "executor busy",
    });
  });

  it("drops it at once on a permanent failure, and never fails the change", async () => {
    runAgent.mockResolvedValue(failure("no executor configured", true) as never);
    const msg = message(AGENT);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(failEval).not.toHaveBeenCalled();
    expect(completeReview).not.toHaveBeenCalled();
  });

  it("retries a thrown non-Error on the first delivery", async () => {
    runAgent.mockRejectedValue("reset");
    const msg = message(AGENT);
    await handleEvaluationQueue(batch(msg), env);
    expect(msg.retry).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Agent review request failed; retrying",
      expect.objectContaining({ attempt: 1, error: "reset" }),
    );
  });
});

describe("a batch", () => {
  it("handles every message in order, each on its own outcome", async () => {
    runEval.mockResolvedValueOnce(failure("blip", false) as never);
    const first = message(EVALUATE, 1, "a");
    const second = message(REVIEW, 1, "b");
    const third = message("junk", 1, "c");
    await handleEvaluationQueue(batch(first, second, third), env);
    expect(first.retry).toHaveBeenCalledTimes(1);
    expect(second.ack).toHaveBeenCalledTimes(1);
    expect(third.ack).toHaveBeenCalledTimes(1);
  });
});
