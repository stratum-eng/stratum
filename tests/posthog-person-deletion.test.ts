/**
 * SI-185: deleting an account asks PostHog to delete the account's person and
 * events, when a personal key and project id are configured.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { deletePostHogPerson } from "../src/analytics/posthog-person";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const configured = {
  POSTHOG_PERSONAL_API_KEY: "phx_test",
  POSTHOG_PROJECT_ID: "12345",
  POSTHOG_HOST: "https://eu.posthog.com/",
};

afterEach(() => vi.unstubAllGlobals());

describe("deletePostHogPerson", () => {
  it("does nothing without a personal key and a project id", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await deletePostHogPerson({}, "usr_1", logger)).toBe("skipped");
    expect(await deletePostHogPerson({ POSTHOG_PERSONAL_API_KEY: "k" }, "usr_1", logger)).toBe(
      "skipped",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks PostHog to delete the person and its events", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await deletePostHogPerson(configured, "usr_1", logger)).toBe("queued");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://eu.posthog.com/api/projects/12345/persons/bulk_delete/");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer phx_test");
    expect(JSON.parse(init.body as string)).toEqual({
      distinct_ids: ["usr_1"],
      delete_events: true,
    });
  });

  it("calls a rate limit or timeout failed, so the re-drive asks again", async () => {
    for (const status of [408, 429]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("later", { status })),
      );
      expect(await deletePostHogPerson(configured, "usr_1", logger)).toBe("failed");
    }
  });

  it("bounds the request with a timeout and calls a timeout failed", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await deletePostHogPerson(configured, "usr_1", logger)).toBe("failed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("calls a 4xx refused and a 5xx or network error failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 403 })),
    );
    expect(await deletePostHogPerson(configured, "usr_1", logger)).toBe("refused");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 503 })),
    );
    expect(await deletePostHogPerson(configured, "usr_1", logger)).toBe("failed");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network");
      }),
    );
    expect(await deletePostHogPerson(configured, "usr_1", logger)).toBe("failed");
  });

  it("refuses a project id that is not a number, without a request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await deletePostHogPerson(
      { ...configured, POSTHOG_PROJECT_ID: "1/../../users" },
      "usr_1",
      logger,
    );
    expect(result).toBe("refused");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
