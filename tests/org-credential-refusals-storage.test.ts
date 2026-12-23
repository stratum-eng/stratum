/**
 * The KV listing behind org credential refusals (SI-439): a list that runs
 * past its page cap is reported, never returned as if complete.
 */
import { describe, expect, it, vi } from "vitest";
import {
  deleteOrgCredentialRefusals,
  listOrgCredentialRefusals,
} from "../src/storage/org-credential-refusals";
import type { Logger } from "../src/utils/logger";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

/** A KV whose list never completes: every page has one key and a cursor. */
function endlessKv() {
  let n = 0;
  const deleted: string[] = [];
  const kv = {
    list: vi.fn(async ({ prefix }: { prefix: string }) => {
      n += 1;
      return {
        keys: [{ name: `${prefix}api_token:tok_${n}`, metadata: { refusedAt: "2026-12-23" } }],
        list_complete: false,
        cursor: `c${n}`,
      };
    }),
    delete: vi.fn(async (key: string) => {
      deleted.push(key);
    }),
  } as unknown as KVNamespace;
  return { kv, deleted };
}

/** A KV with two pages, the second complete. */
function twoPageKv() {
  const deleted: string[] = [];
  const kv = {
    list: vi.fn(async ({ prefix, cursor }: { prefix: string; cursor?: string }) =>
      cursor === undefined
        ? { keys: [{ name: `${prefix}api_token:tok_1` }], list_complete: false, cursor: "c1" }
        : { keys: [{ name: `${prefix}agent:agt_1` }], list_complete: true },
    ),
    delete: vi.fn(async (key: string) => {
      deleted.push(key);
    }),
  } as unknown as KVNamespace;
  return { kv, deleted };
}

describe("listing an org's credential refusals", () => {
  it("reads every page until the list completes", async () => {
    const { kv } = twoPageKv();
    const result = await listOrgCredentialRefusals(kv, "org_1", logger);
    expect(result.success && [...result.data.keys()].sort()).toEqual([
      "agent:agt_1",
      "api_token:tok_1",
    ]);
  });

  it("is an error, not a partial list, when it runs past the page cap", async () => {
    const { kv } = endlessKv();
    const result = await listOrgCredentialRefusals(kv, "org_1", logger);
    expect(result.success).toBe(false);
  });
});

describe("deleting an org's credential refusals", () => {
  it("deletes every page", async () => {
    const { kv, deleted } = twoPageKv();
    await deleteOrgCredentialRefusals(kv, "org_1");
    expect(deleted).toHaveLength(2);
  });

  it("throws when keys are left past the page cap, so the deletion reports them", async () => {
    const { kv } = endlessKv();
    await expect(deleteOrgCredentialRefusals(kv, "org_1")).rejects.toThrow();
  });
});
