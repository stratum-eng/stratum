/**
 * SI-372 review: the workspace routes' request id is minted ahead of the auth
 * chain in the real app, so a refusal answered before the workspace router
 * runs (auth, rate limiting, the moved-project check) carries `X-Request-Id`
 * too, and auth logs the refusal under that same id.
 */
import { describe, expect, it, vi } from "vitest";
import app from "../src/index";
import type { Env } from "../src/types";

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
  getUser: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));
vi.mock("../src/storage/agents", () => ({
  getAgentByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));
// Records the request id each logger was made with.
const loggedRequestIds = vi.hoisted(() => [] as string[]);
vi.mock("../src/utils/logger", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/logger")>();
  return {
    ...actual,
    createLogger: (context: Record<string, unknown> = {}) => {
      if (typeof context.requestId === "string") loggedRequestIds.push(context.requestId);
      return actual.createLogger(context);
    },
  };
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function makeEnv(): Env {
  return {
    ARTIFACTS: { get: vi.fn(), create: vi.fn() } as unknown as Env["ARTIFACTS"],
    STATE: {
      get: vi.fn(async () => null),
      put: vi.fn(async () => undefined),
    } as unknown as KVNamespace,
    DB: {} as D1Database,
  } as unknown as Env;
}

describe("request id on workspace answers refused before the router (SI-372)", () => {
  it("carries the id on auth's 401, logged under the same id", async () => {
    loggedRequestIds.length = 0;
    const res = await app.fetch(
      new Request("http://localhost/api/workspaces/@owner/repo/workspaces", {
        method: "POST",
        headers: { Authorization: "Basic abc", "Content-Type": "application/json" },
        body: "{}",
      }),
      makeEnv(),
    );
    expect(res.status).toBe(401);
    const id = res.headers.get("X-Request-Id");
    expect(id).toMatch(UUID);
    expect(loggedRequestIds).toContain(id);
  });

  it("gives each refused request its own id", async () => {
    const send = () =>
      app.fetch(
        new Request("http://localhost/api/workspaces/myws/commit", {
          method: "POST",
          headers: { Authorization: "Basic abc" },
        }),
        makeEnv(),
      );
    const a = await send();
    const b = await send();
    expect(a.status).toBe(401);
    expect(a.headers.get("X-Request-Id")).toMatch(UUID);
    expect(a.headers.get("X-Request-Id")).not.toBe(b.headers.get("X-Request-Id"));
  });

  it("leaves other API paths without the header", async () => {
    const res = await app.fetch(
      new Request("http://localhost/api/projects/@owner/repo", {
        headers: { Authorization: "Basic abc" },
      }),
      makeEnv(),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Request-Id")).toBeNull();
  });
});
