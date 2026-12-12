import { describe, expect, it } from "vitest";
import {
  type ReviewJobDispatch,
  ciExecutorConfig,
  connectionNeverMade,
  submitReviewJob,
} from "../src/services/ci-executor";
import { fakeCredential } from "./helpers/fake-credential";

const SECRET = fakeCredential("executor-shared-secret-", "0123456789abcdef");
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

function configThatThrows(message: string) {
  const config = ciExecutorConfig({
    CI_EXECUTOR_SECRET: SECRET,
    CI_EXECUTOR: { fetch: () => Promise.reject(new Error(message)) } as never,
  } as never);
  if (config.status !== "configured") throw new Error("not configured");
  return config;
}

const DISPATCH = { event: "review.requested", reviewId: "arv_1" } as ReviewJobDispatch;

describe("a review hand-off that fails in transit (SI-135)", () => {
  it("counts a connection lost after the request may have gone out as possibly delivered", async () => {
    const failure = await submitReviewJob(
      configThatThrows("Network connection lost."),
      logger,
      DISPATCH,
    );
    expect(failure).toMatchObject({ retryable: true, uncertain: true });
  });

  it("counts a refused connection as plainly not delivered", async () => {
    const failure = await submitReviewJob(
      configThatThrows("connect ECONNREFUSED 10.0.0.1:443"),
      logger,
      DISPATCH,
    );
    expect(failure).toMatchObject({ retryable: true });
    expect(failure?.uncertain).toBeUndefined();
  });

  it("tells a connection that was never made from one that broke", () => {
    expect(connectionNeverMade("getaddrinfo ENOTFOUND executor.example.com")).toBe(true);
    expect(connectionNeverMade("Connection refused")).toBe(true);
    expect(connectionNeverMade("socket hang up")).toBe(false);
    expect(connectionNeverMade("ECONNRESET")).toBe(false);
  });
});
