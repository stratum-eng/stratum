/**
 * The inbound GitHub webhook route (src/github/webhooks.ts), driven through its
 * router with signed deliveries the way tests/webhook-push.test.ts does. That
 * file and tests/pr-webhook-changes.test.ts cover the handlers' main paths; this
 * one covers what the route answers to a delivery it refuses (headers, secret,
 * signature, size, JSON), its duplicate-delivery handling, and each handler's
 * early returns (SI-314).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/github-bridge", () => ({ getProjectByGitHubRepo: vi.fn() }));
vi.mock("../src/storage/push-mirrors", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/push-mirrors")>()),
  pushMirrorMode: vi.fn(),
}));
vi.mock("../src/storage/changes", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/changes")>()),
  getChangeByGitHubBranch: vi.fn(),
  createChange: vi.fn(),
  updateChangeStatus: vi.fn(),
  recordGithubPrLink: vi.fn(),
}));
vi.mock("../src/github/pr-reconcile", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/pr-reconcile")>()),
  applyPullRequestClosed: vi.fn(),
}));
vi.mock("../src/storage/change-reviews", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/change-reviews")>()),
  applyExternalChangesRequested: vi.fn(),
}));
vi.mock("../src/storage/state", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/state")>()),
  getWorkspace: vi.fn(),
}));
vi.mock("../src/storage/sync", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/sync")>()),
  setSyncInProgress: vi.fn(),
}));
vi.mock("../src/storage/sync-claims", () => ({
  claimSync: vi.fn(),
  releaseSyncClaim: vi.fn(),
}));
vi.mock("../src/storage/imports", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/imports")>()),
  createImportJob: vi.fn(),
  getLatestImportDepth: vi.fn(),
}));
vi.mock("../src/queue/import-queue", async (importActual) => ({
  ...(await importActual<typeof import("../src/queue/import-queue")>()),
  queueSyncJob: vi.fn(),
}));
vi.mock("../src/storage/github-installations", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/github-installations")>()),
  upsertInstallation: vi.fn(),
  deleteInstallation: vi.fn(),
  setInstallationSuspended: vi.fn(),
}));
vi.mock("../src/github/app-auth", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/app-auth")>()),
  invalidateInstallationCache: vi.fn(),
}));
vi.mock("../src/storage/github-user-connections", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/github-user-connections")>()),
  deleteConnectionsForGitHubUser: vi.fn(),
}));
vi.mock("../src/storage/pr-review-state", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/pr-review-state")>()),
  dismissPrReview: vi.fn(),
  recordPrReview: vi.fn(),
}));
vi.mock("../src/github/mirror-pulls", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/mirror-pulls")>()),
  handleMirrorPullRequest: vi.fn(),
}));
vi.mock("../src/github/actions-checks", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/actions-checks")>()),
  handleGitHubChecksEvent: vi.fn(),
}));

import { handleGitHubChecksEvent } from "../src/github/actions-checks";
import { invalidateInstallationCache } from "../src/github/app-auth";
import { handleMirrorPullRequest } from "../src/github/mirror-pulls";
import { applyPullRequestClosed } from "../src/github/pr-reconcile";
import { githubWebhookRouter, MAX_GITHUB_WEBHOOK_BODY_BYTES } from "../src/github/webhooks";
import { queueSyncJob } from "../src/queue/import-queue";
import { applyExternalChangesRequested } from "../src/storage/change-reviews";
import {
  createChange,
  getChangeByGitHubBranch,
  recordGithubPrLink,
  updateChangeStatus,
} from "../src/storage/changes";
import { getProjectByGitHubRepo } from "../src/storage/github-bridge";
import {
  deleteInstallation,
  setInstallationSuspended,
  upsertInstallation,
} from "../src/storage/github-installations";
import { deleteConnectionsForGitHubUser } from "../src/storage/github-user-connections";
import { createImportJob, getLatestImportDepth } from "../src/storage/imports";
import { dismissPrReview, recordPrReview } from "../src/storage/pr-review-state";
import { pushMirrorMode } from "../src/storage/push-mirrors";
import { getWorkspace } from "../src/storage/state";
import { setSyncInProgress } from "../src/storage/sync";
import { claimSync, releaseSyncClaim } from "../src/storage/sync-claims";
import { AppError } from "../src/utils/errors";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";

// Built at runtime so no secret-shaped literal sits in the source.
const SECRET = fakeCredential("whsec-", "route".repeat(4));
const OTHER_SECRET = fakeCredential("whsec-", "other".repeat(4));
const ORIGIN = "https://stratum.test";

const PROJECT = {
  id: "proj-1",
  name: "repo",
  namespace: "@owner",
  slug: "repo",
  ownerId: "user-1",
  ownerType: "user" as const,
  remote: "https://artifacts.example.com/repo",
  sourceUrl: "https://github.com/owner/repo",
  sourceDefaultBranch: "main",
  createdAt: new Date().toISOString(),
};

const CHANGE = {
  id: "chg-1",
  project: "proj-1",
  workspace: "feature",
  status: "open" as const,
  githubBranch: "feature",
  githubPrNumber: 7,
  createdAt: new Date().toISOString(),
};

const REPOSITORY = { owner: { login: "owner" }, name: "repo" };

async function sign(body: string, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return `sha256=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

type TestEnv = {
  DB: D1Database;
  STATE: KVNamespace & { store: Map<string, string> };
  IMPORT_QUEUE?: Queue;
  GITHUB_WEBHOOK_SECRET?: string;
};

function makeEnv(overrides: Partial<TestEnv> = {}): TestEnv {
  return {
    DB: {} as D1Database,
    STATE: makeFakeKV(),
    IMPORT_QUEUE: { send: vi.fn() } as unknown as Queue,
    GITHUB_WEBHOOK_SECRET: SECRET,
    ...overrides,
  };
}

let deliveryCounter = 0;
function newDeliveryId(): string {
  deliveryCounter += 1;
  return `delivery-${deliveryCounter}`;
}

interface DeliverOptions {
  env?: TestEnv;
  deliveryId?: string;
  signature?: string | null;
  event?: string | null;
  headers?: Record<string, string>;
}

/** A signed delivery of `payload` (an object, or a raw string) as `event`. */
async function deliver(
  event: string,
  payload: unknown,
  options: DeliverOptions = {},
): Promise<{ res: Response; env: TestEnv; deliveryId: string }> {
  const env = options.env ?? makeEnv();
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const deliveryId = options.deliveryId ?? newDeliveryId();
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-github-delivery": deliveryId,
    ...options.headers,
  };
  const signature = options.signature === undefined ? await sign(body) : options.signature;
  if (signature !== null) headers["x-hub-signature-256"] = signature;
  const eventName = options.event === undefined ? event : options.event;
  if (eventName !== null) headers["x-github-event"] = eventName;
  const res = await githubWebhookRouter.request(
    "/",
    { method: "POST", headers, body },
    env as unknown as Record<string, unknown>,
  );
  return { res, env, deliveryId };
}

function projectFound(project: Record<string, unknown> = PROJECT) {
  vi.mocked(getProjectByGitHubRepo).mockResolvedValue({
    success: true,
    data: project,
  } as unknown as Awaited<ReturnType<typeof getProjectByGitHubRepo>>);
}

function projectMissing() {
  vi.mocked(getProjectByGitHubRepo).mockResolvedValue({
    success: false,
    error: new AppError("not found", "NOT_FOUND", 404),
  } as unknown as Awaited<ReturnType<typeof getProjectByGitHubRepo>>);
}

function changeFound(change: Record<string, unknown> | null = CHANGE) {
  vi.mocked(getChangeByGitHubBranch).mockResolvedValue(
    change as unknown as Awaited<ReturnType<typeof getChangeByGitHubBranch>>,
  );
}

const OK = { success: true, data: undefined } as const;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(pushMirrorMode).mockResolvedValue("layer");
  vi.mocked(handleMirrorPullRequest).mockResolvedValue("not-a-mirror");
  vi.mocked(handleGitHubChecksEvent).mockResolvedValue(undefined);
  vi.mocked(claimSync).mockResolvedValue("claimed");
  vi.mocked(releaseSyncClaim).mockResolvedValue(true);
  vi.mocked(setSyncInProgress).mockResolvedValue(OK as never);
  vi.mocked(createImportJob).mockResolvedValue(OK as never);
  vi.mocked(getLatestImportDepth).mockResolvedValue(undefined);
  vi.mocked(queueSyncJob).mockResolvedValue(undefined);
  vi.mocked(recordGithubPrLink).mockResolvedValue(OK as never);
  vi.mocked(updateChangeStatus).mockResolvedValue(OK as never);
  vi.mocked(applyPullRequestClosed).mockResolvedValue("merged" as never);
  vi.mocked(recordPrReview).mockResolvedValue(undefined);
  vi.mocked(dismissPrReview).mockResolvedValue(undefined);
  vi.mocked(applyExternalChangesRequested).mockResolvedValue({
    success: true,
    data: "evaluating",
  } as never);
  vi.mocked(upsertInstallation).mockResolvedValue(OK as never);
  vi.mocked(deleteInstallation).mockResolvedValue(OK as never);
  vi.mocked(setInstallationSuspended).mockResolvedValue(OK as never);
  vi.mocked(invalidateInstallationCache).mockResolvedValue(undefined as never);
  vi.mocked(deleteConnectionsForGitHubUser).mockResolvedValue({ success: true, data: 0 } as never);
  projectFound();
  changeFound();
});

// ---------------------------------------------------------------------------
// Refused deliveries
// ---------------------------------------------------------------------------

describe("refused deliveries", () => {
  it.each([
    ["signature", { signature: null }],
    ["event", { event: null }],
  ] as const)("answers 400 without the %s header", async (_name, options) => {
    const { res } = await deliver("ping", { zen: "hi" }, options);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Missing required headers" });
  });

  it("answers 400 without a delivery id", async () => {
    const body = JSON.stringify({ zen: "hi" });
    const res = await githubWebhookRouter.request(
      "/",
      {
        method: "POST",
        headers: { "x-hub-signature-256": await sign(body), "x-github-event": "ping" },
        body,
      },
      makeEnv() as unknown as Record<string, unknown>,
    );
    expect(res.status).toBe(400);
  });

  it("answers 501 when no webhook secret is configured", async () => {
    const env = makeEnv({ GITHUB_WEBHOOK_SECRET: undefined });
    const { res } = await deliver("ping", { zen: "hi" }, { env });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "Webhook not configured" });
  });

  it.each([
    ["signed with another secret", async (body: string) => sign(body, OTHER_SECRET)],
    ["without the sha256= prefix", async (body: string) => (await sign(body)).slice(7)],
    ["truncated", async (body: string) => (await sign(body)).slice(0, 40)],
    ["empty after the prefix", async () => "sha256="],
    ["not hex", async () => `sha256=${"zz".repeat(32)}`],
  ])("answers 401 to a signature %s, and claims nothing", async (_name, makeSignature) => {
    const payload = { action: "created", installation: { id: 1 } };
    const signature = await makeSignature(JSON.stringify(payload));
    const { res, env } = await deliver("installation", payload, { signature });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Invalid signature" });
    expect(invalidateInstallationCache).not.toHaveBeenCalled();
    expect(env.STATE.store.size).toBe(0);
  });

  it("answers 401 when a signed body was altered in transit", async () => {
    const signature = await sign(JSON.stringify({ zen: "original" }));
    const { res } = await deliver("ping", { zen: "altered" }, { signature });
    expect(res.status).toBe(401);
  });

  it("answers 400 to a signed body that is not JSON, without using up its delivery id", async () => {
    const env = makeEnv();
    const { res, deliveryId } = await deliver("ping", "{not json", { env });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid JSON" });
    expect(env.STATE.store.has(`webhook_delivery:${deliveryId}`)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Size limit
// ---------------------------------------------------------------------------

describe("body size limit", () => {
  /** A request whose body is a stream, so no Content-Length is derived from it. */
  function streamedRequest(
    bytes: number,
    headers: Record<string, string>,
  ): { request: Request; pulled: () => number } {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= bytes) {
          controller.close();
          return;
        }
        const size = Math.min(chunk.byteLength, bytes - sent);
        controller.enqueue(chunk.subarray(0, size));
        sent += size;
      },
    });
    const request = new Request(`${ORIGIN}/`, {
      method: "POST",
      headers,
      body: stream,
      duplex: "half",
    } as RequestInit);
    return { request, pulled: () => sent };
  }

  it("answers 413 to a declared Content-Length over the limit, before checking the signature", async () => {
    const env = makeEnv();
    // A wrong signature: a 401 here would mean the HMAC ran before the size check.
    const { res } = await deliver(
      "push",
      { ref: "refs/heads/main" },
      {
        env,
        signature: `sha256=${"0".repeat(64)}`,
        headers: { "content-length": String(MAX_GITHUB_WEBHOOK_BODY_BYTES + 1) },
      },
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(getProjectByGitHubRepo).not.toHaveBeenCalled();
    expect(env.STATE.store.size).toBe(0);
  });

  it("answers 413 to a body over the limit that declares no length, and stops reading it", async () => {
    const env = makeEnv();
    const total = MAX_GITHUB_WEBHOOK_BODY_BYTES * 3;
    const { request, pulled } = streamedRequest(total, {
      "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
      "x-github-event": "push",
      "x-github-delivery": newDeliveryId(),
    });
    expect(request.headers.get("content-length")).toBeNull();
    const res = await githubWebhookRouter.request(
      request,
      {},
      env as unknown as Record<string, unknown>,
    );
    expect(res.status).toBe(413);
    expect(pulled()).toBeLessThan(total);
    expect(getProjectByGitHubRepo).not.toHaveBeenCalled();
    expect(env.STATE.store.size).toBe(0);
  });

  it("answers 413 when the body outgrows a Content-Length that understated it", async () => {
    const env = makeEnv();
    const { request } = streamedRequest(MAX_GITHUB_WEBHOOK_BODY_BYTES + 1024, {
      "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
      "x-github-event": "push",
      "x-github-delivery": newDeliveryId(),
      "content-length": "100",
    });
    const res = await githubWebhookRouter.request(
      request,
      {},
      env as unknown as Record<string, unknown>,
    );
    expect(res.status).toBe(413);
  });

  it("accepts a signed delivery exactly at the limit", async () => {
    const prefix = '{"zen":"';
    const suffix = '"}';
    const body = `${prefix}${"z".repeat(MAX_GITHUB_WEBHOOK_BODY_BYTES - prefix.length - suffix.length)}${suffix}`;
    expect(new TextEncoder().encode(body).byteLength).toBe(MAX_GITHUB_WEBHOOK_BODY_BYTES);
    const { res } = await deliver("ping", body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
  });

  it("sits well under GitHub's own 25 MB payload cap", () => {
    expect(MAX_GITHUB_WEBHOOK_BODY_BYTES).toBe(5 * 1024 * 1024);
  });
});

// ---------------------------------------------------------------------------
// Delivery ids
// ---------------------------------------------------------------------------

describe("delivery ids", () => {
  const checkRun = { action: "completed", repository: REPOSITORY };

  it("skips a repeated delivery id after a delivery that processed", async () => {
    const env = makeEnv();
    const first = await deliver("check_run", checkRun, { env, deliveryId: "dup-1" });
    expect(await first.res.json()).toEqual({ received: true });
    const second = await deliver("check_run", checkRun, { env, deliveryId: "dup-1" });
    expect(second.res.status).toBe(200);
    expect(await second.res.json()).toEqual({ received: true, duplicate: true });
    expect(handleGitHubChecksEvent).toHaveBeenCalledTimes(1);
    expect(env.STATE.store.has("webhook_delivery:dup-1")).toBe(true);
  });

  it("skips a copy that arrives while the first is still processing", async () => {
    const env = makeEnv();
    let finish: () => void = () => {};
    vi.mocked(handleGitHubChecksEvent).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const first = deliver("check_run", checkRun, { env, deliveryId: "dup-2" });
    // Let the first delivery reach its handler and claim the id.
    await vi.waitFor(() => expect(handleGitHubChecksEvent).toHaveBeenCalledTimes(1));
    const second = await deliver("check_run", checkRun, { env, deliveryId: "dup-2" });
    expect(await second.res.json()).toEqual({ received: true, duplicate: true });
    finish();
    expect(await (await first).res.json()).toEqual({ received: true });
    expect(handleGitHubChecksEvent).toHaveBeenCalledTimes(1);
  });

  it("answers 200 to a delivery whose processing threw, records it, and lets a redelivery run", async () => {
    const env = makeEnv();
    vi.mocked(handleGitHubChecksEvent).mockRejectedValueOnce(new Error("d1 unavailable"));
    const first = await deliver("check_run", checkRun, { env, deliveryId: "retry-1" });
    expect(first.res.status).toBe(200);
    expect(await first.res.json()).toEqual({ received: true, error: "Processing error logged" });
    expect(env.STATE.store.has("webhook_delivery:retry-1")).toBe(false);

    const failures = [...env.STATE.store.entries()].filter(([key]) =>
      key.startsWith("webhook_failure:"),
    );
    expect(failures).toHaveLength(1);
    expect(JSON.parse(failures[0]?.[1] ?? "{}")).toMatchObject({
      eventType: "check_run",
      deliveryId: "retry-1",
      error: "d1 unavailable",
    });
    const counter = `webhook_failures:check_run:${new Date().toISOString().slice(0, 10)}`;
    expect(env.STATE.store.get(counter)).toBe("1");

    // GitHub keeps the delivery id on a redelivery: it now runs, and sticks.
    const again = await deliver("check_run", checkRun, { env, deliveryId: "retry-1" });
    expect(await again.res.json()).toEqual({ received: true });
    expect(handleGitHubChecksEvent).toHaveBeenCalledTimes(2);
    expect(env.STATE.store.has("webhook_delivery:retry-1")).toBe(true);
  });

  it("counts a second failure of the same event type on the same day", async () => {
    const env = makeEnv();
    vi.mocked(handleGitHubChecksEvent).mockRejectedValue("not an Error");
    await deliver("check_run", checkRun, { env });
    await deliver("check_run", checkRun, { env });
    const counter = `webhook_failures:check_run:${new Date().toISOString().slice(0, 10)}`;
    expect(env.STATE.store.get(counter)).toBe("2");
    const failure = [...env.STATE.store.entries()].find(([key]) =>
      key.startsWith("webhook_failure:"),
    );
    expect(JSON.parse(failure?.[1] ?? "{}")).toMatchObject({ error: "Unknown error" });
  });

  it("still answers 200 and records the failure when the claim cannot be released", async () => {
    const env = makeEnv();
    env.STATE.delete = vi.fn().mockRejectedValue(new Error("kv down"));
    vi.mocked(handleGitHubChecksEvent).mockRejectedValueOnce(new Error("boom"));
    const { res } = await deliver("check_run", checkRun, { env, deliveryId: "stuck-1" });
    expect(await res.json()).toEqual({ received: true, error: "Processing error logged" });
    expect(env.STATE.store.has("webhook_delivery:stuck-1")).toBe(true);
    expect([...env.STATE.store.keys()].some((key) => key.startsWith("webhook_failure:"))).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// Event routing
// ---------------------------------------------------------------------------

describe("event routing", () => {
  it("acknowledges an event type it does not handle, and does nothing with it", async () => {
    const { res } = await deliver("star", { action: "created", repository: REPOSITORY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(getProjectByGitHubRepo).not.toHaveBeenCalled();
    expect(handleGitHubChecksEvent).not.toHaveBeenCalled();
  });

  it("acknowledges a ping", async () => {
    const { res } = await deliver("ping", { zen: "Keep it logically awesome." });
    expect(await res.json()).toEqual({ received: true });
  });

  it.each(["check_run", "workflow_run"])(
    "passes a %s event to the checks handler",
    async (event) => {
      const payload = { action: "completed", repository: REPOSITORY };
      await deliver(event, payload);
      expect(handleGitHubChecksEvent).toHaveBeenCalledWith(
        expect.anything(),
        event,
        payload,
        expect.anything(),
      );
    },
  );
});

// ---------------------------------------------------------------------------
// push
// ---------------------------------------------------------------------------

describe("push", () => {
  const push = (overrides: Record<string, unknown> = {}) => ({
    repository: REPOSITORY,
    ref: "refs/heads/main",
    after: "abc1234",
    pusher: { email: "dev@example.com" },
    ...overrides,
  });

  it("enqueues a sync for a push to the default branch", async () => {
    await deliver("push", push());
    expect(queueSyncJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ branch: "main", trigger: "webhook", depth: 10 }),
    );
    expect(setSyncInProgress).toHaveBeenCalled();
    expect(createImportJob).toHaveBeenCalled();
    // The claim names the queued job, so the job can release it as its own.
    const queuedId = vi.mocked(queueSyncJob).mock.calls[0]?.[1].importId;
    expect(queuedId).toBeTruthy();
    expect(vi.mocked(setSyncInProgress).mock.calls[0]?.[4]).toBe(queuedId);
  });

  it.each([
    [42, 42],
    [0, undefined],
    [-1, undefined],
    [1.5, undefined],
    ["42", undefined],
  ])("passes installation id %p to the project lookup as %p", async (id, expected) => {
    await deliver("push", push({ installation: { id } }));
    expect(getProjectByGitHubRepo).toHaveBeenCalledWith(
      expect.anything(),
      "owner",
      "repo",
      expected,
      expect.anything(),
    );
  });

  it("does nothing for a repository no project is linked to", async () => {
    projectMissing();
    await deliver("push", push());
    expect(pushMirrorMode).not.toHaveBeenCalled();
    expect(queueSyncJob).not.toHaveBeenCalled();
  });

  it.each(["forge", "unknown"] as const)(
    "does not sync a project whose mirror mode is %s",
    async (mode) => {
      vi.mocked(pushMirrorMode).mockResolvedValue(mode);
      await deliver("push", push());
      expect(claimSync).not.toHaveBeenCalled();
      expect(queueSyncJob).not.toHaveBeenCalled();
    },
  );

  it("does not sync a push to another branch", async () => {
    await deliver("push", push({ ref: "refs/heads/feature" }));
    expect(claimSync).not.toHaveBeenCalled();
    expect(queueSyncJob).not.toHaveBeenCalled();
  });

  it("does not start a second sync while another sync holds the claim", async () => {
    vi.mocked(claimSync).mockResolvedValue("held");
    await deliver("push", push());
    expect(queueSyncJob).not.toHaveBeenCalled();
    expect(setSyncInProgress).not.toHaveBeenCalled();
  });

  it("starts a sync when the claim cannot be read", async () => {
    vi.mocked(claimSync).mockResolvedValue("unknown");
    await deliver("push", push());
    expect(queueSyncJob).toHaveBeenCalled();
  });

  it("claims for the queued job, and gives the claim back when the queue refuses it", async () => {
    vi.mocked(queueSyncJob).mockRejectedValue(new Error("queue full"));
    await deliver("push", push());
    const claimedFor = vi.mocked(claimSync).mock.calls[0]?.[3];
    expect(claimedFor).toEqual(expect.any(String));
    expect(vi.mocked(queueSyncJob).mock.calls[0]?.[1]).toMatchObject({ importId: claimedFor });
    expect(releaseSyncClaim).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.any(String),
      claimedFor,
      expect.anything(),
    );
    expect(setSyncInProgress).not.toHaveBeenCalled();
  });

  it("skips the sync when no import queue is bound", async () => {
    const env = makeEnv({ IMPORT_QUEUE: undefined });
    const { res } = await deliver("push", push(), { env });
    expect(await res.json()).toEqual({ received: true });
    expect(queueSyncJob).not.toHaveBeenCalled();
  });

  it("syncs from the project's remote when it has no source URL", async () => {
    projectFound({ ...PROJECT, sourceUrl: undefined });
    await deliver("push", push());
    expect(queueSyncJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ githubUrl: PROJECT.remote }),
    );
  });

  it("writes no sync state when the enqueue fails, and lets a redelivery try again", async () => {
    const env = makeEnv();
    vi.mocked(queueSyncJob).mockRejectedValueOnce(new Error("queue unavailable"));
    const first = await deliver("push", push(), { env, deliveryId: "push-retry" });
    expect(await first.res.json()).toEqual({ received: true, error: "Processing error logged" });
    expect(setSyncInProgress).not.toHaveBeenCalled();
    expect(createImportJob).not.toHaveBeenCalled();

    await deliver("push", push(), { env, deliveryId: "push-retry" });
    expect(queueSyncJob).toHaveBeenCalledTimes(2);
    expect(setSyncInProgress).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// pull_request
// ---------------------------------------------------------------------------

describe("pull_request", () => {
  const pullRequest = (
    action: string,
    pr: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) => ({
    action,
    number: 7,
    pull_request: {
      title: "A change",
      body: "",
      state: "open",
      html_url: "https://github.com/owner/repo/pull/7",
      head: { ref: "feature", sha: "head-sha", repo: { full_name: "owner/repo" } },
      base: { ref: "main" },
      user: { login: "dev" },
      ...pr,
    },
    repository: REPOSITORY,
    ...extra,
  });

  it("leaves a pull request on a push mirror to the mirror handler alone", async () => {
    vi.mocked(handleMirrorPullRequest).mockResolvedValue("handled");
    await deliver("pull_request", pullRequest("opened"));
    expect(getProjectByGitHubRepo).not.toHaveBeenCalled();
  });

  it.each([
    ["a fork", { full_name: "stranger/repo" }],
    ["a deleted fork", null],
    ["a head with no name", {}],
  ])("ignores a pull request from %s", async (_name, repo) => {
    await deliver(
      "pull_request",
      pullRequest("opened", { head: { ref: "feature", sha: "head-sha", repo } }),
    );
    expect(getProjectByGitHubRepo).not.toHaveBeenCalled();
    expect(recordGithubPrLink).not.toHaveBeenCalled();
  });

  it("matches the base repository case-insensitively", async () => {
    await deliver(
      "pull_request",
      pullRequest("opened", {
        head: { ref: "feature", sha: "head-sha", repo: { full_name: "Owner/Repo" } },
      }),
    );
    expect(recordGithubPrLink).toHaveBeenCalled();
  });

  it("takes a head with no repo field as the repository's own", async () => {
    await deliver("pull_request", pullRequest("opened", { head: { ref: "feature", sha: "s" } }));
    expect(recordGithubPrLink).toHaveBeenCalled();
  });

  it("does nothing for a repository no project is linked to", async () => {
    projectMissing();
    await deliver("pull_request", pullRequest("opened"));
    expect(pushMirrorMode).not.toHaveBeenCalled();
    expect(getChangeByGitHubBranch).not.toHaveBeenCalled();
  });

  it.each(["forge", "unknown"] as const)(
    "ignores a pull request for a project whose mirror mode is %s",
    async (mode) => {
      vi.mocked(pushMirrorMode).mockResolvedValue(mode);
      await deliver("pull_request", pullRequest("closed", { merged: true }));
      expect(getChangeByGitHubBranch).not.toHaveBeenCalled();
      expect(applyPullRequestClosed).not.toHaveBeenCalled();
    },
  );

  it.each(["opened", "synchronize"])(
    "records the head of a %s pull request on its change",
    async (action) => {
      await deliver("pull_request", pullRequest(action));
      expect(recordGithubPrLink).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        "chg-1",
        expect.objectContaining({ githubHeadSha: "head-sha", githubPrNumber: 7 }),
      );
    },
  );

  it("does not move a change's link to another pull request on its branch", async () => {
    await deliver("pull_request", { ...pullRequest("synchronize"), number: 99 });
    expect(recordGithubPrLink).not.toHaveBeenCalled();
  });

  it("does not create a change for a branch with no workspace", async () => {
    changeFound(null);
    vi.mocked(getWorkspace).mockResolvedValue({
      success: false,
      error: new AppError("none", "NOT_FOUND", 404),
    } as never);
    await deliver("pull_request", pullRequest("opened"));
    expect(createChange).not.toHaveBeenCalled();
  });

  it("creates a change for a workspace's pull request, with the workspace's author", async () => {
    changeFound(null);
    vi.mocked(getWorkspace).mockResolvedValue({
      success: true,
      data: { createdByUserId: "user-9" },
    } as never);
    vi.mocked(createChange).mockResolvedValue({ success: true, data: { id: "chg-new" } } as never);
    await deliver("pull_request", pullRequest("opened"));
    expect(createChange).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ workspace: "feature", createdByUserId: "user-9" }),
    );
    expect(updateChangeStatus).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "chg-new",
      "open",
      expect.objectContaining({ githubPrNumber: 7 }),
    );
  });

  it("creates a change with no author when the workspace names none", async () => {
    changeFound(null);
    vi.mocked(getWorkspace).mockResolvedValue({ success: true, data: {} } as never);
    vi.mocked(createChange).mockResolvedValue({ success: true, data: { id: "chg-new" } } as never);
    await deliver("pull_request", pullRequest("opened"));
    expect(vi.mocked(createChange).mock.calls[0]?.[2]).not.toHaveProperty("createdByUserId");
  });

  it("sets no status when the change could not be created", async () => {
    changeFound(null);
    vi.mocked(getWorkspace).mockResolvedValue({ success: true, data: {} } as never);
    vi.mocked(createChange).mockResolvedValue({
      success: false,
      error: new AppError("db", "INTERNAL_ERROR", 500),
    } as never);
    const { res } = await deliver("pull_request", pullRequest("opened"));
    expect(await res.json()).toEqual({ received: true });
    expect(updateChangeStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["ready_for_review", false],
    ["converted_to_draft", true],
  ])("records %s as the draft flag", async (action, draft) => {
    await deliver("pull_request", pullRequest(action));
    expect(recordGithubPrLink).toHaveBeenCalledWith(expect.anything(), expect.anything(), "chg-1", {
      githubPrDraft: draft,
    });
  });

  it("ignores a draft change for a branch with no change", async () => {
    changeFound(null);
    await deliver("pull_request", pullRequest("ready_for_review"));
    expect(recordGithubPrLink).not.toHaveBeenCalled();
  });

  it("ignores a draft change for another pull request on the branch", async () => {
    await deliver("pull_request", { ...pullRequest("converted_to_draft"), number: 99 });
    expect(recordGithubPrLink).not.toHaveBeenCalled();
  });

  it("ignores a close for a branch with no change", async () => {
    changeFound(null);
    await deliver("pull_request", pullRequest("closed", { merged: true }));
    expect(applyPullRequestClosed).not.toHaveBeenCalled();
  });

  it("ignores a close of another pull request on the branch", async () => {
    await deliver("pull_request", { ...pullRequest("closed", { merged: true }), number: 99 });
    expect(applyPullRequestClosed).not.toHaveBeenCalled();
  });

  it("passes a merge and its time to the close reconciler", async () => {
    await deliver(
      "pull_request",
      pullRequest("closed", { merged: true, merged_at: "2026-12-17T00:00:00Z" }),
    );
    expect(applyPullRequestClosed).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ id: "chg-1" }),
      { merged: true, mergedAt: "2026-12-17T00:00:00Z" },
      // The events queue the merge or rejection is announced on (SI-283).
      null,
    );
  });

  it("passes an unmerged close with no time", async () => {
    await deliver("pull_request", pullRequest("closed", { merged_at: null }));
    expect(applyPullRequestClosed).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { merged: false },
      // The events queue the merge or rejection is announced on (SI-283).
      null,
    );
  });

  it("acknowledges an action it does not handle", async () => {
    const { res } = await deliver("pull_request", pullRequest("labeled"));
    expect(await res.json()).toEqual({ received: true });
    expect(getChangeByGitHubBranch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// pull_request_review
// ---------------------------------------------------------------------------

describe("pull_request_review", () => {
  const review = (
    state: string,
    reviewFields: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) => ({
    action: "submitted",
    pull_request: {
      number: 7,
      head: { ref: "feature", repo: { full_name: "owner/repo" } },
    },
    review: { state, user: { login: "reviewer" }, ...reviewFields },
    repository: REPOSITORY,
    ...extra,
  });

  it("does nothing for a comment-only review", async () => {
    await deliver("pull_request_review", review("commented"));
    expect(getProjectByGitHubRepo).not.toHaveBeenCalled();
  });

  it.each([
    ["a fork", { full_name: "stranger/repo" }],
    ["a deleted fork", null],
  ])("ignores a review of a pull request from %s", async (_name, repo) => {
    await deliver("pull_request_review", {
      ...review("changes_requested"),
      pull_request: { number: 7, head: { ref: "feature", repo } },
    });
    expect(getProjectByGitHubRepo).not.toHaveBeenCalled();
  });

  it("does nothing for a repository no project is linked to", async () => {
    projectMissing();
    await deliver("pull_request_review", review("changes_requested"));
    expect(pushMirrorMode).not.toHaveBeenCalled();
  });

  it.each(["forge", "unknown"] as const)(
    "ignores a review for a project whose mirror mode is %s",
    async (mode) => {
      vi.mocked(pushMirrorMode).mockResolvedValue(mode);
      await deliver("pull_request_review", review("changes_requested"));
      expect(getChangeByGitHubBranch).not.toHaveBeenCalled();
    },
  );

  it("ignores a review on a branch with no change", async () => {
    changeFound(null);
    await deliver("pull_request_review", review("changes_requested"));
    expect(recordPrReview).not.toHaveBeenCalled();
    expect(updateChangeStatus).not.toHaveBeenCalled();
  });

  it("ignores a review of another pull request on the branch", async () => {
    await deliver("pull_request_review", {
      ...review("changes_requested"),
      pull_request: { number: 99, head: { ref: "feature", repo: { full_name: "owner/repo" } } },
    });
    expect(recordPrReview).not.toHaveBeenCalled();
  });

  it("clears a dismissed review from the changes list, keeping its id", async () => {
    await deliver(
      "pull_request_review",
      review("dismissed", { id: 555, submitted_at: "2026-12-17T01:00:00Z" }),
    );
    expect(dismissPrReview).toHaveBeenCalledWith(expect.anything(), "chg-1", {
      submittedAt: "2026-12-17T01:00:00Z",
      reviewId: 555,
    });
    expect(updateChangeStatus).not.toHaveBeenCalled();
  });

  it("treats a dismissed action as a dismissal whatever the state, and dates it now", async () => {
    await deliver(
      "pull_request_review",
      review("approved", { id: "not-a-number" }, { action: "dismissed" }),
    );
    const dismissed = vi.mocked(dismissPrReview).mock.calls[0]?.[2];
    expect(dismissed).not.toHaveProperty("reviewId");
    expect(typeof dismissed?.submittedAt).toBe("string");
    expect(recordPrReview).not.toHaveBeenCalled();
  });

  it("records an approval for the list only, without moving the change", async () => {
    await deliver("pull_request_review", review("approved", { commit_id: 42 }));
    expect(recordPrReview).toHaveBeenCalledWith(
      expect.anything(),
      "chg-1",
      expect.not.objectContaining({ commitSha: expect.anything() }),
    );
    expect(updateChangeStatus).not.toHaveBeenCalled();
  });

  it("moves a change to needs_changes on a changes-requested review", async () => {
    await deliver(
      "pull_request_review",
      review("changes_requested", { id: 1, commit_id: "c0ffee" }),
    );
    expect(recordPrReview).toHaveBeenCalledWith(
      expect.anything(),
      "chg-1",
      expect.objectContaining({ state: "changes_requested", commitSha: "c0ffee", reviewId: 1 }),
    );
    expect(updateChangeStatus).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "chg-1",
      "needs_changes",
    );
  });

  it("still moves the change when the list write fails", async () => {
    vi.mocked(recordPrReview).mockRejectedValueOnce(new Error("kv down"));
    const { res } = await deliver("pull_request_review", review("changes_requested"));
    expect(await res.json()).toEqual({ received: true });
    expect(updateChangeStatus).toHaveBeenCalled();
  });

  it("does not throw when a dismissal's list write fails with a non-Error", async () => {
    vi.mocked(dismissPrReview).mockRejectedValueOnce("kv down");
    const { res } = await deliver("pull_request_review", review("dismissed"));
    expect(await res.json()).toEqual({ received: true });
  });

  it("holds a changes-requested review for a pending evaluation", async () => {
    vi.mocked(updateChangeStatus).mockResolvedValue({
      success: false,
      error: new AppError("pending", "EVALUATION_PENDING", 409),
    } as never);
    const { res } = await deliver("pull_request_review", review("changes_requested"));
    expect(await res.json()).toEqual({ received: true });
    expect(applyExternalChangesRequested).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "chg-1",
    );
  });

  it("records a failure, and lets a redelivery retry, when the hold cannot be written", async () => {
    const env = makeEnv();
    vi.mocked(updateChangeStatus).mockResolvedValue({
      success: false,
      error: new AppError("pending", "EVALUATION_PENDING", 409),
    } as never);
    vi.mocked(applyExternalChangesRequested).mockResolvedValueOnce({
      success: false,
      error: new AppError("db", "INTERNAL_ERROR", 500),
    } as never);
    const first = await deliver("pull_request_review", review("changes_requested"), {
      env,
      deliveryId: "review-retry",
    });
    expect(await first.res.json()).toEqual({ received: true, error: "Processing error logged" });

    const again = await deliver("pull_request_review", review("changes_requested"), {
      env,
      deliveryId: "review-retry",
    });
    expect(await again.res.json()).toEqual({ received: true });
    expect(applyExternalChangesRequested).toHaveBeenCalledTimes(2);
  });

  it("logs, without failing the delivery, any other refusal to move the change", async () => {
    vi.mocked(updateChangeStatus).mockResolvedValue({
      success: false,
      error: new AppError("gone", "NOT_FOUND", 404),
    } as never);
    const { res } = await deliver("pull_request_review", review("changes_requested"));
    expect(await res.json()).toEqual({ received: true });
    expect(applyExternalChangesRequested).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// installation / installation_repositories
// ---------------------------------------------------------------------------

describe("installation events", () => {
  const installation = (action: string, extra: Record<string, unknown> = {}) => ({
    action,
    installation: { id: 77, account: { login: "acme", id: 900, type: "Organization" } },
    sender: { id: 31 },
    ...extra,
  });

  it("records a new installation with its installer", async () => {
    await deliver(
      "installation",
      installation("created", { repositories: [{ full_name: "acme/one" }, { name: "x" }] }),
    );
    expect(invalidateInstallationCache).toHaveBeenCalledWith(expect.anything(), {
      repoFullNames: ["acme/one"],
      installationId: 77,
    });
    expect(upsertInstallation).toHaveBeenCalledWith(
      expect.anything(),
      {
        installationId: 77,
        accountLogin: "acme",
        accountId: "900",
        accountType: "Organization",
        installerGithubId: "31",
      },
      expect.anything(),
    );
  });

  it("names no installer for a created event whose sender has no numeric id", async () => {
    await deliver("installation", installation("created", { sender: { id: "31" } }));
    expect(vi.mocked(upsertInstallation).mock.calls[0]?.[1]).not.toHaveProperty(
      "installerGithubId",
    );
  });

  it("removes a deleted installation", async () => {
    await deliver("installation", installation("deleted"));
    expect(deleteInstallation).toHaveBeenCalledWith(expect.anything(), 77, expect.anything());
    expect(upsertInstallation).not.toHaveBeenCalled();
  });

  it.each([
    ["suspend", true],
    ["unsuspend", false],
  ])("marks an installation on %s", async (action, suspended) => {
    await deliver("installation", installation(action));
    expect(upsertInstallation).toHaveBeenCalled();
    expect(vi.mocked(upsertInstallation).mock.calls[0]?.[1]).not.toHaveProperty(
      "installerGithubId",
    );
    expect(setInstallationSuspended).toHaveBeenCalledWith(
      expect.anything(),
      77,
      suspended,
      expect.anything(),
    );
  });

  it("records a failure when the suspension cannot be written", async () => {
    vi.mocked(setInstallationSuspended).mockResolvedValue({
      success: false,
      error: new AppError("db", "INTERNAL_ERROR", 500),
    } as never);
    const { res } = await deliver("installation", installation("suspend"));
    expect(await res.json()).toEqual({ received: true, error: "Processing error logged" });
  });

  it("records a failure when the installation cannot be written", async () => {
    vi.mocked(upsertInstallation).mockResolvedValue({
      success: false,
      error: new AppError("db", "INTERNAL_ERROR", 500),
    } as never);
    const { res } = await deliver("installation", installation("created"));
    expect(await res.json()).toEqual({ received: true, error: "Processing error logged" });
  });

  it.each([
    ["no installation", {}],
    ["an installation id that is not a number", { installation: { id: "77" } }],
    [
      "an account with no numeric id",
      { installation: { id: 77, account: { login: "acme", id: "900", type: "User" } } },
    ],
    ["no account", { installation: { id: 77 } }],
  ])("invalidates the cache but writes nothing for %s", async (_name, fields) => {
    const { res } = await deliver("installation", { action: "created", ...fields });
    expect(await res.json()).toEqual({ received: true });
    expect(invalidateInstallationCache).toHaveBeenCalledWith(expect.anything(), {
      repoFullNames: [],
    });
    expect(upsertInstallation).not.toHaveBeenCalled();
    expect(deleteInstallation).not.toHaveBeenCalled();
  });

  it("invalidates the added and removed repositories of an installation_repositories event", async () => {
    await deliver(
      "installation_repositories",
      installation("added", {
        repositories_added: [{ full_name: "acme/new" }],
        repositories_removed: [{ full_name: "acme/old" }, null],
        repositories: "not a list",
      }),
    );
    expect(invalidateInstallationCache).toHaveBeenCalledWith(expect.anything(), {
      repoFullNames: ["acme/new", "acme/old"],
      installationId: 77,
    });
    expect(upsertInstallation).toHaveBeenCalled();
    expect(vi.mocked(upsertInstallation).mock.calls[0]?.[1]).not.toHaveProperty(
      "installerGithubId",
    );
  });

  it("still writes the installation when the cache invalidation fails, then records the failure", async () => {
    vi.mocked(invalidateInstallationCache).mockRejectedValueOnce(new Error("kv down"));
    const { res } = await deliver("installation", installation("created"));
    expect(upsertInstallation).toHaveBeenCalled();
    expect(await res.json()).toEqual({ received: true, error: "Processing error logged" });
  });
});

// ---------------------------------------------------------------------------
// github_app_authorization
// ---------------------------------------------------------------------------

describe("github_app_authorization", () => {
  it("removes the connections of a person who revoked the app", async () => {
    vi.mocked(deleteConnectionsForGitHubUser).mockResolvedValue({
      success: true,
      data: 2,
    } as never);
    await deliver("github_app_authorization", { action: "revoked", sender: { id: 123 } });
    expect(deleteConnectionsForGitHubUser).toHaveBeenCalledWith(
      expect.anything(),
      "123",
      expect.anything(),
    );
  });

  it("acknowledges a revocation that removed nothing", async () => {
    const { res } = await deliver("github_app_authorization", {
      action: "revoked",
      sender: { id: 123 },
    });
    expect(await res.json()).toEqual({ received: true });
  });

  it("acknowledges a revocation whose removal failed", async () => {
    vi.mocked(deleteConnectionsForGitHubUser).mockResolvedValue({
      success: false,
      error: new AppError("db", "INTERNAL_ERROR", 500),
    } as never);
    const { res } = await deliver("github_app_authorization", {
      action: "revoked",
      sender: { id: 123 },
    });
    expect(await res.json()).toEqual({ received: true });
  });

  it.each([
    ["another action", { action: "granted", sender: { id: 123 } }],
    ["no sender", { action: "revoked" }],
    ["a null sender", { action: "revoked", sender: null }],
    ["a sender with no numeric id", { action: "revoked", sender: { id: "123" } }],
  ])("removes nothing for %s", async (_name, payload) => {
    await deliver("github_app_authorization", payload);
    expect(deleteConnectionsForGitHubUser).not.toHaveBeenCalled();
  });
});
