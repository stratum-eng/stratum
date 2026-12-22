import { beforeEach, describe, expect, it, vi } from "vitest";

const tokenMock = vi.hoisted(() => vi.fn());
vi.mock("../src/github/app-auth", () => ({ resolveGitHubToken: tokenMock }));

import {
  dispatchWorkshop,
  inWorkshopHours,
  MIN_GAP_MS,
  WORKSHOP_DISPATCH_KEY,
  workshopTarget,
} from "../src/services/workshop-dispatch";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;
(logger.child as ReturnType<typeof vi.fn>).mockReturnValue(logger);

// 2:30 PM Central (CST, UTC-6).
const NOW = new Date("2026-12-12T20:30:00.000Z");
const MINUTE = 60_000;

const project: ProjectEntry = {
  id: "proj_stratum",
  name: "stratum",
  slug: "stratum",
  namespace: "@stratum",
  ownerId: "org_1",
  ownerType: "org",
  remote: "https://acct.artifacts.cloudflare.net/git/stratum__stratum.git",
  createdAt: NOW.toISOString(),
  visibility: "public",
  sourceProvider: "github",
  sourceUrl: "https://github.com/stratum-eng/stratum",
};

beforeEach(() => {
  vi.clearAllMocks();
  tokenMock.mockResolvedValue({ success: true, data: { token: "tok", source: "app" } });
});

function makeEnv(overrides: Partial<Env> = {}) {
  const kv = makeFakeKV();
  kv.store.set("project:@stratum:stratum", JSON.stringify(project));
  const env = { STATE: kv, WORKSHOP_DISPATCH_PROJECT: "@stratum/stratum", ...overrides } as Env;
  return { env, kv };
}

/** A fake GitHub: the newest workshop run, and the dispatch answer. */
function fakeGitHub(
  newest?: { status: string; created_at: string; run_started_at?: string },
  dispatchStatus = 204,
) {
  const calls: Array<{ method: string; path: string; body?: string }> = [];
  const doFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({
      method: init?.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok");
    if (url.pathname.endsWith("/runs")) {
      return Response.json({ workflow_runs: newest ? [newest] : [] });
    }
    return new Response(null, { status: dispatchStatus });
  });
  return { doFetch: doFetch as unknown as typeof fetch, calls };
}

const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * MINUTE).toISOString();

describe("dispatchWorkshop", () => {
  it("does nothing unless WORKSHOP_DISPATCH_PROJECT is set", async () => {
    const { env } = makeEnv({ WORKSHOP_DISPATCH_PROJECT: undefined });
    const { doFetch } = fakeGitHub();
    expect(await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => NOW })).toEqual({
      status: "skipped",
      why: "WORKSHOP_DISPATCH_PROJECT is not set",
    });
    expect(doFetch).not.toHaveBeenCalled();
    expect(tokenMock).not.toHaveBeenCalled();
  });

  it("keeps to 8 AM to 8 PM Central", async () => {
    expect(inWorkshopHours(new Date("2026-12-12T13:59:00Z"))).toBe(false); // 7:59 AM CST
    expect(inWorkshopHours(new Date("2026-12-12T14:00:00Z"))).toBe(true); // 8:00 AM
    expect(inWorkshopHours(new Date("2026-12-13T02:59:00Z"))).toBe(true); // 8:59 PM
    expect(inWorkshopHours(new Date("2026-12-13T03:00:00Z"))).toBe(false); // 9:00 PM
    expect(inWorkshopHours(new Date("2026-07-01T13:00:00Z"))).toBe(true); // 8:00 AM CDT
    const { env } = makeEnv();
    const { doFetch } = fakeGitHub();
    const night = new Date("2026-12-13T05:30:00Z");
    expect(await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => night })).toEqual({
      status: "skipped",
      why: "outside working hours",
    });
    expect(doFetch).not.toHaveBeenCalled();
  });

  it("dispatches workshop.yml on main with a token limited to Actions on that repo", async () => {
    const { env, kv } = makeEnv();
    const { doFetch, calls } = fakeGitHub({ status: "completed", created_at: at(90) });
    const outcome = await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => NOW });
    expect(outcome).toEqual({ status: "dispatched", at: NOW.toISOString() });
    expect(calls).toEqual([
      {
        method: "GET",
        path: "/repos/stratum-eng/stratum/actions/workflows/workshop.yml/runs?per_page=1",
        body: undefined,
      },
      {
        method: "POST",
        path: "/repos/stratum-eng/stratum/actions/workflows/workshop.yml/dispatches",
        body: JSON.stringify({ ref: "main" }),
      },
    ]);
    expect(tokenMock).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        owner: "stratum-eng",
        repo: "stratum",
        repoScope: { permissions: { actions: "write" } },
      }),
      logger,
    );
    expect(kv.store.get(WORKSHOP_DISPATCH_KEY)).toBe(NOW.toISOString());
    // The token is never logged.
    expect(JSON.stringify((logger.info as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(
      "tok",
    );
  });

  it("dispatches the configured workflow file and branch (SI-234)", async () => {
    const { env } = makeEnv({
      WORKSHOP_DISPATCH_WORKFLOW: "agents.yaml",
      WORKSHOP_DISPATCH_REF: "release/next",
    });
    const { doFetch, calls } = fakeGitHub({ status: "completed", created_at: at(90) });
    const outcome = await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => NOW });
    expect(outcome.status).toBe("dispatched");
    expect(calls.map((c) => c.path)).toEqual([
      "/repos/stratum-eng/stratum/actions/workflows/agents.yaml/runs?per_page=1",
      "/repos/stratum-eng/stratum/actions/workflows/agents.yaml/dispatches",
    ]);
    expect(calls[1]?.body).toBe(JSON.stringify({ ref: "release/next" }));
  });

  it("refuses a workflow or branch that isn't a plain name, before any request", async () => {
    expect(workshopTarget({})).toEqual({ workflow: "workshop.yml", ref: "main" });
    expect(workshopTarget({ WORKSHOP_DISPATCH_WORKFLOW: " ", WORKSHOP_DISPATCH_REF: "" })).toEqual({
      workflow: "workshop.yml",
      ref: "main",
    });
    for (const bad of [
      { WORKSHOP_DISPATCH_WORKFLOW: "../../pulls" },
      { WORKSHOP_DISPATCH_WORKFLOW: "dir/workshop.yml" },
      { WORKSHOP_DISPATCH_WORKFLOW: "workshop.json" },
      { WORKSHOP_DISPATCH_WORKFLOW: "workshop.yml?x=1" },
      { WORKSHOP_DISPATCH_REF: "../main" },
      { WORKSHOP_DISPATCH_REF: "/main" },
      { WORKSHOP_DISPATCH_REF: "main/" },
      { WORKSHOP_DISPATCH_REF: "a..b" },
      { WORKSHOP_DISPATCH_REF: "main branch" },
    ]) {
      expect(workshopTarget(bad), JSON.stringify(bad)).toBeNull();
    }
    const { env } = makeEnv({ WORKSHOP_DISPATCH_WORKFLOW: "../../pulls" });
    const { doFetch } = fakeGitHub();
    const outcome = await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => NOW });
    expect(outcome.status).toBe("skipped");
    expect(doFetch).not.toHaveBeenCalled();
    expect(tokenMock).not.toHaveBeenCalled();
  });

  it("does nothing on an instance without the configured project, as a copied wrangler.toml would", async () => {
    const { env, kv } = makeEnv();
    kv.store.delete("project:@stratum:stratum");
    const { doFetch } = fakeGitHub();
    const outcome = await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => NOW });
    expect(outcome.status).toBe("skipped");
    expect(doFetch).not.toHaveBeenCalled();
    expect(tokenMock).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("dispatches when the workflow has never run", async () => {
    const { env } = makeEnv();
    const { doFetch } = fakeGitHub();
    expect((await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => NOW })).status).toBe(
      "dispatched",
    );
  });

  it("skips while a run is going, or one started under 45 minutes ago", async () => {
    for (const [newest, why] of [
      [{ status: "in_progress", created_at: at(120) }, "a workshop run is still queued or running"],
      [{ status: "queued", created_at: at(1) }, "a workshop run is still queued or running"],
      [
        { status: "completed", created_at: at(44) },
        "a workshop run started less than 45 minutes ago",
      ],
      [
        // Waited in the queue: created long ago, but began work 20 minutes ago.
        { status: "completed", created_at: at(80), run_started_at: at(20) },
        "a workshop run started less than 45 minutes ago",
      ],
    ] as const) {
      const { env } = makeEnv();
      const { doFetch, calls } = fakeGitHub(newest);
      expect(await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => NOW })).toEqual({
        status: "skipped",
        why,
      });
      expect(calls.some((call) => call.method === "POST")).toBe(false);
    }
  });

  it("dispatches at most once in 45 minutes, even if the tick comes twice", async () => {
    const { env, kv } = makeEnv();
    kv.store.set(
      WORKSHOP_DISPATCH_KEY,
      new Date(NOW.getTime() - MIN_GAP_MS + MINUTE).toISOString(),
    );
    const { doFetch } = fakeGitHub();
    expect(await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => NOW })).toEqual({
      status: "skipped",
      why: "dispatched less than 45 minutes ago",
    });
    expect(doFetch).not.toHaveBeenCalled();
  });

  it("reports a refused dispatch or a missing credential as skipped, never throwing", async () => {
    const { env } = makeEnv();
    const { doFetch } = fakeGitHub(undefined, 403);
    expect(await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => NOW })).toEqual({
      status: "skipped",
      why: "GitHub dispatch answered 403",
    });

    tokenMock.mockResolvedValueOnce({ success: false, error: new Error("App not installed") });
    const second = makeEnv();
    expect(await dispatchWorkshop(second.env, logger, { fetch: doFetch, now: () => NOW })).toEqual({
      status: "skipped",
      why: "no GitHub credential: App not installed",
    });

    const third = makeEnv();
    const broken = vi.fn(async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch;
    expect(await dispatchWorkshop(third.env, logger, { fetch: broken, now: () => NOW })).toEqual({
      status: "skipped",
      why: "dispatch failed",
    });
  });

  it("skips a project it can't find", async () => {
    const { env } = makeEnv({ WORKSHOP_DISPATCH_PROJECT: "@stratum/missing" });
    const { doFetch } = fakeGitHub();
    expect(await dispatchWorkshop(env, logger, { fetch: doFetch, now: () => NOW })).toEqual({
      status: "skipped",
      why: "@stratum/missing was not found",
    });
  });
});
