/**
 * Runtime feature flags behind OpenFeature (SI-264): the fallback order
 * (Flagship, then KV, then the env var), targeting, the KV cache, the sign-up
 * fail-safe, and the instance admin's flags API and page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betaGateEnabled } from "../src/beta/gate";
import { inviteOnlySignup } from "../src/beta/signup-access";
import { setFlagshipFlagValue } from "../src/flag-providers/flagship-api";
import {
  evaluateFlag,
  FLAG_DEFINITIONS,
  FLAG_NAMES,
  type FlagEnv,
  flagProviderKind,
  flags,
  resetFlagWarningsForTests,
} from "../src/flags";
import worker from "../src/index";
import { applyFlagWrite, parseFlagWrite } from "../src/routes/flags";
import { ciChecksPaused } from "../src/services/ci-executor";
import { asyncReviewMode } from "../src/services/evaluation-run";
import { createAgent } from "../src/storage/agents";
import {
  FLAG_CACHE_TTL_MS,
  flagKey,
  flagScopeKey,
  isFlagOrg,
  isFlagProject,
  listFlagOverrides,
  readFlagDocument,
  writeFlagDocument,
  writeFlagScope,
} from "../src/storage/flag-store";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

type Details = {
  value: unknown;
  reason?: string;
  variant?: string;
  errorCode?: string;
  errorMessage?: string;
};

/** A stand-in for the Flagship Workers binding: each details method answers `answer`. */
function fakeFlagship(answer: (key: string, fallback: unknown) => Details | Promise<Details>) {
  const call = vi.fn(async (key: string, fallback: unknown, _context?: unknown) =>
    answer(key, fallback),
  );
  return {
    binding: {
      getBooleanDetails: call,
      getStringDetails: call,
      getNumberDetails: call,
      getObjectDetails: call,
    } as unknown as Flagship,
    call,
  };
}

function kvEnv(vars: Partial<Record<string, string>> = {}): FlagEnv & { STATE: KVNamespace } {
  return { STATE: makeFakeKV(), ...vars } as FlagEnv & { STATE: KVNamespace };
}

/**
 * A stand-in for Flagship's REST API that keeps the flag it is given: GET
 * answers it, PUT replaces it. `afterPut` runs right after a PUT lands, as
 * another writer (the Flagship dashboard) would at that moment.
 */
function fakeFlagshipApi(initial: Record<string, unknown>, hooks: { afterPut?: () => void } = {}) {
  const state = { flag: structuredClone(initial) };
  const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
    if ((init.method ?? "GET") === "GET") {
      return Response.json({ success: true, result: structuredClone(state.flag) });
    }
    state.flag = JSON.parse(String(init.body)) as Record<string, unknown>;
    hooks.afterPut?.();
    return Response.json({ success: true, result: state.flag });
  });
  return { state, fetchImpl };
}

/**
 * Interleaves readers of `kv.get(key)`: each one has its answer in hand and
 * then waits until `count` readers do, so all of them read before any of them
 * writes. Gates `batches` rounds of `count` reads, then reads pass straight through.
 */
function gateReads(kv: KVNamespace, key: string, count: number, batches = 1): void {
  const realGet = kv.get.bind(kv) as (k: string) => Promise<string | null>;
  let waiting: Array<() => void> = [];
  let gated = 0;
  vi.spyOn(kv, "get").mockImplementation((async (k: string) => {
    const value = await realGet(k);
    if (k === key && gated < count * batches) {
      gated += 1;
      await new Promise<void>((release) => {
        waiting.push(release);
        if (waiting.length === count) {
          const go = waiting;
          waiting = [];
          for (const release of go) release();
        }
      });
    }
    return value;
  }) as unknown as KVNamespace["get"]);
}

/**
 * Holds every `kv.get(key)` with its answer in hand until `release()`: a reader
 * started before another writer finishes acts on what it read before that write.
 */
function holdReads(kv: KVNamespace, key: string): () => void {
  const realGet = kv.get.bind(kv) as (k: string) => Promise<string | null>;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(kv, "get").mockImplementation((async (k: string) => {
    const value = await realGet(k);
    if (k === key) await released;
    return value;
  }) as unknown as KVNamespace["get"]);
  return release;
}

/** A copy of a fake KV's keys in a new namespace: no isolate cache, no recent writes, no metadata. */
async function copyStore(env: { STATE: KVNamespace }, vars: Partial<Record<string, string>>) {
  const fresh = kvEnv(vars);
  for (const [key, value] of (env.STATE as ReturnType<typeof makeFakeKV>).store) {
    await fresh.STATE.put(key, value);
  }
  return fresh;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("with no provider value, every flag is its env var", () => {
  const samples: Record<string, Array<string | undefined>> = {
    REPO_DO_ENABLED: [undefined, "true", "false", "TRUE"],
    GIT_PUSH_GATED_ENABLED: [undefined, "true", "1"],
    BROWSER_ANALYTICS: [undefined, "on", "ON", " on ", "off"],
    ASYNC_REVIEW: [undefined, "advisory", " ALL ", "sometimes"],
    SIGNUP_MODE: [undefined, "invite-only", "open", "INVITE-ONLY"],
    BETA_GATE: [undefined, "1", "true"],
    ENTITLEMENTS_ENFORCE: [undefined, "1", "0"],
    CI_CHECKS_PAUSED_PROJECTS: [undefined, "", "@acme/app, prj_1"],
  };

  for (const name of FLAG_NAMES) {
    const def = FLAG_DEFINITIONS[name];
    it(`${name} reads ${def.envVar} as before`, async () => {
      for (const raw of samples[def.envVar] ?? []) {
        const env = kvEnv(raw === undefined ? {} : { [def.envVar]: raw });
        const result = await evaluateFlag(env, name, { org: "acme", project: "acme/app" });
        expect(result, `${def.envVar}=${String(raw)}`).toEqual({
          value: def.fromVar(raw),
          source: "var",
        });
      }
    });
  }

  it("keeps the helpers' answers the same, with or without a STATE binding", async () => {
    expect(await inviteOnlySignup({ SIGNUP_MODE: "invite-only" } as unknown as Env)).toBe(true);
    expect(await inviteOnlySignup({ SIGNUP_MODE: "open" } as unknown as Env)).toBe(false);
    expect(
      await betaGateEnabled({ BETA_GATE: "1", REFERRAL_SERVICE_URL: "https://r.test" } as Env),
    ).toBe(true);
    expect(await betaGateEnabled({ BETA_GATE: "1" } as Env)).toBe(false);
    expect(await asyncReviewMode({ ASYNC_REVIEW: " Advisory " })).toBe("advisory");
    expect(await asyncReviewMode(kvEnv())).toBe("off");
    const project = { id: "prj_1", namespace: "@acme", slug: "app" };
    expect(await ciChecksPaused({ CI_CHECKS_PAUSED_PROJECTS: "@acme/app" }, project)).toBe(true);
    expect(await ciChecksPaused(kvEnv(), project)).toBe(false);
  });

  it("never makes DEV_LOGIN_ENABLED a flag", () => {
    expect(Object.values(FLAG_DEFINITIONS).map((def) => def.envVar)).not.toContain(
      "DEV_LOGIN_ENABLED",
    );
    expect(FLAG_NAMES).not.toContain("dev-login-enabled");
  });
});

describe("the KV provider", () => {
  it("lets a stored value override the var", async () => {
    const env = kvEnv({ REPO_DO_ENABLED: "false", ASYNC_REVIEW: "off" });
    await writeFlagDocument(env.STATE, "repo-do-enabled", { value: true });
    await writeFlagDocument(env.STATE, "async-review", { value: "all" });
    expect(await evaluateFlag(env, "repo-do-enabled")).toEqual({ value: true, source: "kv" });
    expect(await flags.getString(env, "async-review")).toBe("all");
  });

  it("applies an org override to that org alone, and a project override over it", async () => {
    const env = kvEnv({ GIT_PUSH_GATED_ENABLED: "false" });
    await writeFlagDocument(env.STATE, "git-push-gated-enabled", {
      orgs: { acme: true },
      projects: { "acme/legacy": false },
    });
    expect(await flags.getBoolean(env, "git-push-gated-enabled", { org: "@acme" })).toBe(true);
    expect(
      await flags.getBoolean(env, "git-push-gated-enabled", { org: "acme", project: "acme/app" }),
    ).toBe(true);
    expect(
      await flags.getBoolean(env, "git-push-gated-enabled", {
        org: "acme",
        project: "@acme/legacy",
      }),
    ).toBe(false);
    expect(await flags.getBoolean(env, "git-push-gated-enabled", { org: "other" })).toBe(false);
    expect(await flags.getBoolean(env, "git-push-gated-enabled")).toBe(false);
  });

  it("never reads an inherited property as an override", async () => {
    const env = kvEnv({ GIT_PUSH_GATED_ENABLED: "true" });
    await writeFlagDocument(env.STATE, "git-push-gated-enabled", { orgs: { acme: false } });
    expect(await evaluateFlag(env, "git-push-gated-enabled", { org: "constructor" })).toEqual({
      value: true,
      source: "var",
    });
  });

  it("serves a read from the isolate cache, then reads KV again once it expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
    const kv = makeFakeKV();
    const env = { STATE: kv, BETA_GATE: "0" } as FlagEnv;
    const get = vi.spyOn(kv, "get");
    kv.store.set(flagKey("entitlements-enforce"), JSON.stringify({ value: true }));
    expect(await flags.getBoolean(env, "entitlements-enforce")).toBe(true);
    // Changed behind the cache's back, as another isolate's write would be.
    kv.store.set(flagKey("entitlements-enforce"), JSON.stringify({ value: false }));
    expect(await flags.getBoolean(env, "entitlements-enforce")).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + FLAG_CACHE_TTL_MS + 1);
    expect(await flags.getBoolean(env, "entitlements-enforce")).toBe(false);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("falls back to the var on a value of the wrong type or outside the flag's choices", async () => {
    const env = kvEnv({ ASYNC_REVIEW: "advisory", REPO_DO_ENABLED: "true" });
    await writeFlagDocument(env.STATE, "async-review", { value: "sometimes" });
    await writeFlagDocument(env.STATE, "repo-do-enabled", { value: "yes" });
    expect(await evaluateFlag(env, "async-review")).toEqual({ value: "advisory", source: "var" });
    expect(await evaluateFlag(env, "repo-do-enabled")).toEqual({ value: true, source: "var" });
  });

  it("keeps both of two interleaved flips of different scopes of one flag", async () => {
    const env = kvEnv({ GIT_PUSH_GATED_ENABLED: "false" });
    // The instance flip reads the flag, then the org flip lands, then the
    // instance flip writes: under the single document that write dropped the
    // org's edit.
    const release = holdReads(env.STATE, flagKey("git-push-gated-enabled"));
    const instance = writeFlagScope(env.STATE, "git-push-gated-enabled", { kind: "default" }, true);
    await writeFlagScope(env.STATE, "git-push-gated-enabled", { kind: "org", org: "acme" }, false);
    release();
    await instance;
    const fresh = await copyStore(env, { GIT_PUSH_GATED_ENABLED: "false" });
    expect(await evaluateFlag(fresh, "git-push-gated-enabled")).toEqual({
      value: true,
      source: "kv",
    });
    expect(await evaluateFlag(fresh, "git-push-gated-enabled", { org: "acme" })).toEqual({
      value: false,
      source: "kv",
    });
  });

  it("reads a flag with at most three KV reads and never a list", async () => {
    const env = kvEnv({ GIT_PUSH_GATED_ENABLED: "false" });
    await writeFlagScope(
      env.STATE,
      "git-push-gated-enabled",
      { kind: "project", project: "acme/app" },
      true,
    );
    const fresh = kvEnv({ GIT_PUSH_GATED_ENABLED: "false" });
    for (const [key, value] of (env.STATE as ReturnType<typeof makeFakeKV>).store) {
      await fresh.STATE.put(key, value);
    }
    const get = vi.spyOn(fresh.STATE, "get");
    const list = vi.spyOn(fresh.STATE, "list");
    const scope = { org: "acme", project: "acme/app" };
    expect(await flags.getBoolean(fresh, "git-push-gated-enabled", scope)).toBe(true);
    expect(get.mock.calls.map(([key]) => key).sort()).toEqual([
      "flag:git-push-gated-enabled",
      "flag:git-push-gated-enabled:org:acme",
      "flag:git-push-gated-enabled:project:acme/app",
    ]);
    // Cached per key: a second evaluation reads nothing.
    expect(await flags.getBoolean(fresh, "git-push-gated-enabled", scope)).toBe(true);
    expect(get).toHaveBeenCalledTimes(3);
    expect(list).not.toHaveBeenCalled();
  });

  it("still reads a pre-SI-267 single document as it is", async () => {
    const env = kvEnv({ GIT_PUSH_GATED_ENABLED: "false" });
    await env.STATE.put(
      flagKey("git-push-gated-enabled"),
      JSON.stringify({ value: false, orgs: { acme: true }, projects: { "acme/legacy": false } }),
    );
    const read = (scope: { org?: string; project?: string }) =>
      flags.getBoolean(env, "git-push-gated-enabled", scope);
    expect(await read({ org: "acme" })).toBe(true);
    expect(await read({ org: "acme", project: "acme/legacy" })).toBe(false);
    expect(await read({ org: "beta" })).toBe(false);
    expect(await read({})).toBe(false);
  });

  describe("on a flag with a pre-SI-267 document", () => {
    const NAME = "git-push-gated-enabled";
    const LEGACY = {
      value: false,
      orgs: { acme: true, beta: false },
      projects: { "acme/legacy": false },
    };
    const store = (env: { STATE: KVNamespace }) =>
      (env.STATE as ReturnType<typeof makeFakeKV>).store;
    const at = (env: { STATE: KVNamespace }, key: string) =>
      JSON.parse(store(env).get(key) ?? "null");
    const legacyEnv = async () => {
      const env = kvEnv({ GIT_PUSH_GATED_ENABLED: "false" });
      await env.STATE.put(flagKey(NAME), JSON.stringify(LEGACY));
      return env;
    };

    it("keeps concurrent first writes to different scopes, and copies no legacy value", async () => {
      const env = await legacyEnv();
      // The two writes that read the flag (an unset of a scope the legacy
      // document names, and an instance flip) both read it before either
      // writes; the org and project flips land in between.
      gateReads(env.STATE, flagKey(NAME), 2);
      await Promise.all([
        writeFlagScope(env.STATE, NAME, { kind: "org", org: "acme" }, false),
        writeFlagScope(env.STATE, NAME, { kind: "project", project: "acme/legacy" }, true),
        writeFlagScope(env.STATE, NAME, { kind: "org", org: "beta" }, null),
        writeFlagScope(env.STATE, NAME, { kind: "default" }, true),
      ]);

      // Each scope key holds what its own write put there and nothing else:
      // no legacy value was copied into any key.
      expect(
        [...store(env).keys()].filter((key) => key.startsWith(`${flagKey(NAME)}:`)).sort(),
      ).toEqual([
        `${flagKey(NAME)}:org:acme`,
        `${flagKey(NAME)}:org:beta`,
        `${flagKey(NAME)}:project:acme/legacy`,
      ]);
      expect(at(env, `${flagKey(NAME)}:org:acme`)).toEqual({ value: false });
      expect(at(env, `${flagKey(NAME)}:project:acme/legacy`)).toEqual({ value: true });
      expect(at(env, `${flagKey(NAME)}:org:beta`)).toEqual({ unset: true });
      expect(at(env, flagKey(NAME))).toEqual({ ...LEGACY, value: true });

      const fresh = await copyStore(env, { GIT_PUSH_GATED_ENABLED: "false" });
      const read = (scope: { org?: string; project?: string }) =>
        flags.getBoolean(fresh, NAME, scope);
      expect(await read({ org: "acme" })).toBe(false);
      expect(await read({ org: "acme", project: "acme/legacy" })).toBe(true);
      expect(await read({ org: "beta" })).toBe(true);
      expect(await read({})).toBe(true);
    });

    it("keeps a scope the legacy document names unset after the cache expires", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
      const env = await legacyEnv();
      await writeFlagScope(env.STATE, NAME, { kind: "default" }, true);
      await writeFlagScope(env.STATE, NAME, { kind: "org", org: "acme" }, null);
      expect(at(env, `${flagKey(NAME)}:org:acme`)).toEqual({ unset: true });
      expect(await flags.getBoolean(env, NAME, { org: "acme" })).toBe(true);

      vi.setSystemTime(Date.now() + FLAG_CACHE_TTL_MS + 1);
      expect(await evaluateFlag(env, NAME, { org: "acme" })).toEqual({
        value: true,
        source: "kv",
      });
      // The legacy entry is still there, and still hidden.
      expect(at(env, flagKey(NAME)).orgs).toEqual(LEGACY.orgs);

      // Setting the scope again replaces the tombstone.
      await writeFlagScope(env.STATE, NAME, { kind: "org", org: "acme" }, false);
      expect(await flags.getBoolean(env, NAME, { org: "acme" })).toBe(false);

      // A scope the legacy document does not name is deleted, not tombstoned.
      await writeFlagScope(env.STATE, NAME, { kind: "org", org: "gamma" }, false);
      await writeFlagScope(env.STATE, NAME, { kind: "org", org: "gamma" }, null);
      expect(store(env).has(`${flagKey(NAME)}:org:gamma`)).toBe(false);
    });

    it("carries the legacy overrides through instance flips, readable after each", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
      const env = await legacyEnv();
      const read = (scope: { org?: string; project?: string }) =>
        flags.getBoolean(env, NAME, scope);

      await writeFlagScope(env.STATE, NAME, { kind: "default" }, true);
      expect(at(env, flagKey(NAME))).toEqual({ ...LEGACY, value: true });
      vi.setSystemTime(Date.now() + FLAG_CACHE_TTL_MS + 1);
      expect(await read({})).toBe(true);
      expect(await read({ org: "acme" })).toBe(true);
      expect(await read({ org: "beta" })).toBe(false);
      expect(await read({ org: "acme", project: "acme/legacy" })).toBe(false);
      expect(await read({ org: "delta" })).toBe(true);

      // Unsetting the instance-wide value keeps the legacy overrides too.
      await writeFlagScope(env.STATE, NAME, { kind: "default" }, null);
      const { value: _value, ...overrides } = LEGACY;
      expect(at(env, flagKey(NAME))).toEqual(overrides);
      vi.setSystemTime(Date.now() + FLAG_CACHE_TTL_MS + 1);
      expect(await evaluateFlag(env, NAME)).toEqual({ value: false, source: "var" });
      expect(await read({ org: "acme" })).toBe(true);
    });

    it("hides tombstones from the admin listing", async () => {
      const env = await legacyEnv();
      await writeFlagScope(env.STATE, NAME, { kind: "org", org: "gamma" }, true);
      await writeFlagScope(env.STATE, NAME, { kind: "org", org: "beta" }, null);
      await writeFlagScope(env.STATE, NAME, { kind: "project", project: "acme/legacy" }, null);
      const expected = { ok: true, orgs: { acme: true, gamma: true }, projects: {} };

      // In the isolate that wrote them (recent writes laid over the list)...
      const doc = await readFlagDocument(env.STATE, NAME, { fresh: true });
      if (!doc.ok) throw new Error("unreadable");
      expect(await listFlagOverrides(env.STATE, NAME, doc.doc)).toEqual(expected);

      // ...and in another one, from KV alone.
      const fresh = await copyStore(env, {});
      const freshDoc = await readFlagDocument(fresh.STATE, NAME);
      if (!freshDoc.ok) throw new Error("unreadable");
      expect(await listFlagOverrides(fresh.STATE, NAME, freshDoc.doc)).toEqual(expected);
    });
  });

  it("builds keys only from identifiers that cannot make two scopes share a key", () => {
    for (const org of ["acme:project", "acme/app", "Acme", "-acme", "", "a".repeat(65)]) {
      expect(isFlagOrg(org), org).toBe(false);
      expect(() => flagScopeKey("beta-gate", { kind: "org", org })).toThrow();
    }
    for (const project of ["acme/app:x", "acme/app/x", "acme:x/app", "acme", "/app", "acme/"]) {
      expect(isFlagProject(project), project).toBe(false);
      expect(() => flagScopeKey("beta-gate", { kind: "project", project })).toThrow();
    }
    expect(flagScopeKey("beta-gate", { kind: "org", org: "acme" })).toBe("flag:beta-gate:org:acme");
    expect(flagScopeKey("beta-gate", { kind: "project", project: "acme/app_1" })).toBe(
      "flag:beta-gate:project:acme/app_1",
    );
    // The scope names come from the same validators, so a flip can never name such a key.
    expect(parseFlagWrite("repo-do-enabled", { value: true, org: "acme:project" }).ok).toBe(false);
    expect(parseFlagWrite("repo-do-enabled", { value: true, project: "acme/app:x" }).ok).toBe(
      false,
    );
  });
});

describe("the Flagship provider", () => {
  it("evaluates through the binding with the var as default and the org and project in context", async () => {
    const { binding, call } = fakeFlagship(() => ({
      value: true,
      variant: "on",
      reason: "TARGETING_MATCH",
    }));
    const env = {
      ...kvEnv({ BROWSER_ANALYTICS: "off" }),
      FLAG_PROVIDER: "flagship",
      FLAGS: binding,
    };
    expect(flagProviderKind(env)).toBe("flagship");
    expect(
      await evaluateFlag(env, "browser-analytics", { org: "@Acme", project: "acme/App" }),
    ).toEqual({ value: true, source: "flagship" });
    expect(call).toHaveBeenCalledWith(
      "browser-analytics",
      false,
      expect.objectContaining({ targetingKey: "acme", org: "acme", project: "acme/app" }),
    );
  });

  it("falls back to KV, then the var, when Flagship answers with an error code", async () => {
    const { binding } = fakeFlagship((_key, fallback) => ({
      value: fallback,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    }));
    const env = {
      ...kvEnv({ ASYNC_REVIEW: "off" }),
      FLAG_PROVIDER: "flagship",
      FLAGS: binding,
    };
    expect(await evaluateFlag(env, "async-review")).toEqual({ value: "off", source: "var" });
    await writeFlagDocument(env.STATE, "async-review", { value: "advisory" });
    expect(await evaluateFlag(env, "async-review")).toEqual({ value: "advisory", source: "kv" });
  });

  it("gives the var for a disabled flag, not Flagship's default variation", async () => {
    const { binding } = fakeFlagship(() => ({ value: true, variant: "on", reason: "DISABLED" }));
    const env = {
      ...kvEnv({ REPO_DO_ENABLED: "false" }),
      FLAG_PROVIDER: "flagship",
      FLAGS: binding,
    };
    expect(await evaluateFlag(env, "repo-do-enabled")).toEqual({ value: false, source: "var" });
  });

  it("treats a thrown binding call as no value", async () => {
    const { binding } = fakeFlagship(() => {
      throw new Error("binding unavailable");
    });
    const env = {
      ...kvEnv({ GIT_PUSH_GATED_ENABLED: "true" }),
      FLAG_PROVIDER: "flagship",
      FLAGS: binding,
    };
    expect(await evaluateFlag(env, "git-push-gated-enabled")).toEqual({
      value: true,
      source: "var",
    });
  });

  it('reads KV when FLAG_PROVIDER is "flagship" but no binding is bound, warning once', async () => {
    resetFlagWarningsForTests();
    const env = { ...kvEnv({ REPO_DO_ENABLED: "false" }), FLAG_PROVIDER: "flagship" };
    await writeFlagDocument(env.STATE, "repo-do-enabled", { value: true });
    expect(flagProviderKind(env)).toBe("kv");
    expect(await evaluateFlag(env, "repo-do-enabled")).toEqual({ value: true, source: "kv" });
  });
});

describe("a provider error never opens sign-up wider than the var", () => {
  const throwingKv = () =>
    ({
      get: vi.fn(async () => {
        throw new Error("KV down");
      }),
    }) as unknown as KVNamespace;

  it("under KV: a failed or malformed read keeps the var", async () => {
    const down = {
      STATE: throwingKv(),
      SIGNUP_MODE: "invite-only",
      BETA_GATE: "1",
      REFERRAL_SERVICE_URL: "https://r.test",
    } as unknown as Env;
    expect(await inviteOnlySignup(down)).toBe(true);
    expect(await betaGateEnabled(down)).toBe(true);

    const kv = makeFakeKV();
    kv.store.set(flagKey("signup-mode"), "{not json");
    kv.store.set(flagKey("beta-gate"), JSON.stringify({ value: "off" }));
    const garbled = {
      STATE: kv,
      SIGNUP_MODE: "invite-only",
      BETA_GATE: "1",
      REFERRAL_SERVICE_URL: "https://r.test",
    } as unknown as Env;
    expect(await inviteOnlySignup(garbled)).toBe(true);
    expect(await betaGateEnabled(garbled)).toBe(true);
  });

  it("under Flagship: an error goes straight to the var, skipping a more open KV value", async () => {
    const { binding } = fakeFlagship((_key, fallback) => ({
      value: fallback,
      reason: "ERROR",
      errorCode: "GENERAL",
    }));
    const env = {
      STATE: makeFakeKV(),
      FLAG_PROVIDER: "flagship",
      FLAGS: binding,
      SIGNUP_MODE: "invite-only",
      BETA_GATE: "1",
      REFERRAL_SERVICE_URL: "https://r.test",
    } as unknown as Env;
    await writeFlagDocument(env.STATE, "signup-mode", { value: "open" });
    await writeFlagDocument(env.STATE, "beta-gate", { value: false });
    expect(await inviteOnlySignup(env)).toBe(true);
    expect(await betaGateEnabled(env)).toBe(true);
    // A non-guarded flag in the same state does take the KV value.
    await writeFlagDocument(env.STATE, "repo-do-enabled", { value: true });
    expect(await flags.getBoolean(env, "repo-do-enabled")).toBe(true);
  });

  it("under Flagship: a value it cannot accept is an error too", async () => {
    const { binding } = fakeFlagship(() => ({ value: "everyone", reason: "STATIC" }));
    const env = {
      STATE: makeFakeKV(),
      FLAG_PROVIDER: "flagship",
      FLAGS: binding,
      SIGNUP_MODE: "invite-only",
    } as unknown as Env;
    await writeFlagDocument(env.STATE, "signup-mode", { value: "open" });
    expect(await evaluateFlag(env, "signup-mode")).toEqual({ value: "invite-only", source: "var" });
  });

  it("a successful read may open sign-up", async () => {
    const { binding } = fakeFlagship(() => ({ value: "open", reason: "STATIC", variant: "open" }));
    const env = {
      STATE: makeFakeKV(),
      FLAG_PROVIDER: "flagship",
      FLAGS: binding,
      SIGNUP_MODE: "invite-only",
    } as unknown as Env;
    expect(await inviteOnlySignup(env)).toBe(false);
  });
});

describe("the Flagship REST seam", () => {
  const config = {
    accountId: "a".repeat(32),
    appId: "app-1",
    token: fakeCredential("cf-", "f".repeat(40)),
  };

  it("serves an existing variation by default, keeping the rules", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown; auth?: string }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
        auth: headers.get("Authorization") ?? "",
      });
      return api.fetchImpl(url, init);
    });
    const api = fakeFlagshipApi({
      key: "beta-gate",
      enabled: false,
      default_variation: "off",
      variations: { off: false, on: true },
      rules: [{ id: "r1" }],
    });
    expect(await setFlagshipFlagValue(config, "beta-gate", true, fetchImpl)).toEqual({ ok: true });
    const flagUrl = `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/flagship/apps/app-1/flags/beta-gate`;
    // Read, write, then read back to check nothing else changed it meanwhile.
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${flagUrl}`,
      `PUT ${flagUrl}`,
      `GET ${flagUrl}`,
    ]);
    expect(calls[1]?.body).toMatchObject({
      key: "beta-gate",
      enabled: true,
      default_variation: "on",
      variations: { off: false, on: true },
      rules: [{ id: "r1" }],
    });
    expect(calls[0]?.auth).toBe(`Bearer ${config.token}`);
  });

  it("warns when the rules change in Flagship while a flip is saved, and keeps that edit", async () => {
    // The dashboard adds a targeting rule just as this write lands: the rule
    // is kept, this write's default is served, and the administrator is told
    // the rules changed while the flip was saved.
    const dashboardRule = { id: "r2", serve: "on", conditions: { clauses: [] } };
    const api = fakeFlagshipApi(
      {
        key: "beta-gate",
        enabled: true,
        default_variation: "off",
        variations: { off: false, on: true },
        rules: [{ id: "r1" }],
      },
      {
        afterPut: () => {
          const rules = api.state.flag.rules as unknown[];
          api.state.flag = { ...api.state.flag, rules: [...rules, dashboardRule] };
        },
      },
    );
    const result = await setFlagshipFlagValue(config, "beta-gate", true, api.fetchImpl);
    expect(result).toMatchObject({ ok: true, warning: { kind: "rules-changed" } });
    expect(result.ok && result.warning?.message).toContain("Check them in the Flagship dashboard");
    expect(api.state.flag).toMatchObject({
      default_variation: "on",
      rules: [{ id: "r1" }, dashboardRule],
    });
  });

  it("warns when a dashboard save made from an older copy replaces the flipped default", async () => {
    const api = fakeFlagshipApi(
      {
        key: "async-review",
        enabled: true,
        default_variation: "off",
        variations: { off: "off", all: "all" },
        rules: [],
      },
      {
        afterPut: () => {
          // A dashboard tab opened before the flip saves a rule over it, with
          // the default it had read: the flip is no longer live.
          api.state.flag = {
            ...api.state.flag,
            default_variation: "off",
            rules: [{ id: "late" }],
          };
        },
      },
    );
    const result = await setFlagshipFlagValue(config, "async-review", "all", api.fetchImpl);
    expect(result).toMatchObject({ ok: true, warning: { kind: "value-replaced" } });
    // The dashboard's rule is not lost.
    expect(api.state.flag.rules).toEqual([{ id: "late" }]);
  });

  it("says so when the flag cannot be read back, without failing the write", async () => {
    let gets = 0;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      if ((init.method ?? "GET") !== "GET") return Response.json({ success: true, result: {} });
      gets += 1;
      if (gets > 1) return new Response("", { status: 503 });
      return Response.json({
        success: true,
        result: {
          key: "beta-gate",
          enabled: true,
          default_variation: "off",
          variations: { off: false, on: true },
          rules: [],
        },
      });
    });
    expect(await setFlagshipFlagValue(config, "beta-gate", true, fetchImpl)).toMatchObject({
      ok: true,
      warning: { kind: "unverified" },
    });
  });

  it("creates the flag when Flagship has none, and never echoes the token", async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) =>
      init.method === "GET" ? new Response("", { status: 404 }) : new Response("", { status: 500 }),
    );
    const result = await setFlagshipFlagValue(config, "signup-mode", "invite-only", fetchImpl);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(config.token);
    expect(fetchImpl.mock.calls[1]?.[0]).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/flagship/apps/app-1/flags`,
    );
  });

  it("refuses ids that are not ids before calling anything", async () => {
    const fetchImpl = vi.fn();
    const result = await setFlagshipFlagValue(
      { ...config, accountId: "../../evil" },
      "beta-gate",
      true,
      fetchImpl,
    );
    expect(result.ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

// --- The admin API and page -------------------------------------------------

const logger = createLogger({ component: "Test" });
const ORIGIN = "https://stratum.test";
const ADMIN_EMAIL = "admin@stratum.test";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

describe("the flags API and page", () => {
  let env: Env;
  let raw: ReturnType<typeof makeSqliteD1>["raw"];
  let kv: ReturnType<typeof makeFakeKV>;
  const cookies = { admin: "", member: "" };
  const adminToken = fakeCredential("stratum_user_", "a".repeat(32));

  async function session(userId: string): Promise<string> {
    const s = await createSession(env.DB, userId, logger, true, {});
    if (!s.success) throw s.error;
    return `stratum_session=${s.data.id}`;
  }

  function request(
    method: string,
    path: string,
    opts: { cookie?: string; bearer?: string; json?: unknown; form?: Record<string, string> } = {},
  ): Promise<Response> {
    const headers = new Headers({ Origin: ORIGIN });
    if (opts.cookie) headers.set("Cookie", opts.cookie);
    if (opts.bearer) headers.set("Authorization", `Bearer ${opts.bearer}`);
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(opts.json);
    } else if (opts.form !== undefined) {
      headers.set("Content-Type", "application/x-www-form-urlencoded");
      headers.set("Accept", "text/html");
      body = new URLSearchParams(opts.form).toString();
    } else {
      headers.set("Accept", path.startsWith("/api/") ? "application/json" : "text/html");
    }
    return Promise.resolve(
      worker.fetch(
        new Request(`${ORIGIN}${path}`, {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          redirect: "manual",
        }),
        env,
        ctx,
      ),
    );
  }

  function audits(): Array<{ actor_id: string; subject: string; detail: string }> {
    return raw
      .prepare(
        "SELECT actor_id, subject, detail FROM audit_log WHERE action = 'flag.changed' ORDER BY rowid",
      )
      .all() as Array<{ actor_id: string; subject: string; detail: string }>;
  }

  beforeEach(async () => {
    const sqlite = makeSqliteD1();
    raw = sqlite.raw;
    kv = makeFakeKV();
    env = {
      DB: sqlite.db,
      STATE: kv,
      ADMIN_EMAIL,
      SIGNUP_MODE: "invite-only",
      REPO_OBJECTS: {} as R2Bucket,
    } as unknown as Env;
    for (const [id, username, email, token] of [
      ["usr_admin", "boss", ADMIN_EMAIL, adminToken],
      [
        "usr_member",
        "member",
        "member@stratum.test",
        fakeCredential("stratum_user_", "b".repeat(32)),
      ],
    ] as const) {
      await env.DB.prepare(
        "INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)",
      )
        .bind(id, email, username, await hashToken(token))
        .run();
    }
    cookies.admin = await session("usr_admin");
    cookies.member = await session("usr_member");
  });

  it("lets only the instance admin read and flip", async () => {
    const list = await request("GET", "/api/admin/flags", { cookie: cookies.admin });
    expect(list.status).toBe(200);
    const body = (await list.json()) as {
      provider: string;
      flags: Array<{ name: string; value: unknown; source: string }>;
    };
    expect(body.provider).toBe("kv");
    expect(body.flags.map((flag) => flag.name)).toEqual(FLAG_NAMES);
    expect(body.flags.find((flag) => flag.name === "signup-mode")).toMatchObject({
      value: "invite-only",
      source: "var",
    });

    for (const cookie of ["", cookies.member]) {
      expect((await request("GET", "/api/admin/flags", { cookie })).status).toBe(403);
      expect(
        (
          await request("PUT", "/api/admin/flags/repo-do-enabled", {
            cookie,
            json: { value: true },
          })
        ).status,
      ).toBe(403);
      expect((await request("GET", "/admin/flags", { cookie })).status).toBe(404);
      expect(
        (
          await request("POST", "/admin/flags/repo-do-enabled", {
            cookie,
            form: { value: "on", scope: "default" },
          })
        ).status,
      ).toBe(404);
    }
    expect(kv.store.has(flagKey("repo-do-enabled"))).toBe(false);
    expect(audits()).toEqual([]);
  });

  it("refuses agent credentials, the admin's own API token and the admin API key", async () => {
    const agent = await createAgent(env.DB, "usr_admin", "bot", logger);
    if (!agent.success) throw agent.error;
    env.ADMIN_API_KEY = fakeCredential("admin-key-", "k".repeat(24));
    // The token does authenticate the admin: the invites API takes it.
    expect((await request("GET", "/api/admin/signup-invites", { bearer: adminToken })).status).toBe(
      200,
    );
    for (const bearer of [agent.data.plaintext, adminToken]) {
      const read = await request("GET", "/api/admin/flags", { bearer });
      expect([401, 403]).toContain(read.status);
      const write = await request("PUT", "/api/admin/flags/repo-do-enabled", {
        bearer,
        json: { value: true },
      });
      expect([401, 403]).toContain(write.status);
    }
    const keyed = await worker.fetch(
      new Request(`${ORIGIN}/api/admin/flags/repo-do-enabled`, {
        method: "PUT",
        headers: {
          "X-Admin-API-Key": env.ADMIN_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ value: true }),
      }),
      env,
      ctx,
    );
    expect([401, 403]).toContain(keyed.status);
    expect(kv.store.has(flagKey("repo-do-enabled"))).toBe(false);
    expect(audits()).toEqual([]);
  });

  it("audits each flip with its provider, scope and both values", async () => {
    const res = await request("PUT", "/api/admin/flags/git-push-gated-enabled", {
      cookie: cookies.admin,
      json: { value: true, org: "@Acme" },
    });
    expect(res.status).toBe(200);
    expect(
      JSON.parse(
        kv.store.get(flagScopeKey("git-push-gated-enabled", { kind: "org", org: "acme" })) ?? "{}",
      ),
    ).toEqual({ value: true });
    expect(kv.store.has(flagKey("git-push-gated-enabled"))).toBe(false);
    const [row] = audits();
    expect(row?.actor_id).toBe("usr_admin");
    expect(row?.subject).toBe("git-push-gated-enabled");
    expect(JSON.parse(row?.detail ?? "{}")).toEqual({
      flag: "git-push-gated-enabled",
      old: false,
      oldSource: "var",
      new: true,
      scope: "org:acme",
      provider: "kv",
      via: "api",
    });
    expect(await flags.getBoolean(env, "git-push-gated-enabled", { org: "acme" })).toBe(true);
  });

  it("keeps both of two simultaneous admin flips of one flag, auditing each", async () => {
    // Both flips read the flag's value before either writes (an org flip
    // reads nothing more; the instance flip reads the flag once more, fresh).
    gateReads(kv, flagKey("entitlements-enforce"), 2);
    const flip = (input: { value: boolean; org?: string }) => {
      const parsed = parseFlagWrite("entitlements-enforce", input);
      if (!parsed.ok) throw new Error(parsed.refusal.message);
      return applyFlagWrite(env, parsed.write, { id: "usr_admin", via: "api" }, logger);
    };
    const results = await Promise.all([flip({ value: true }), flip({ value: false, org: "acme" })]);
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(JSON.parse(kv.store.get(flagKey("entitlements-enforce")) ?? "{}")).toEqual({
      value: true,
    });
    expect(JSON.parse(kv.store.get("flag:entitlements-enforce:org:acme") ?? "{}")).toEqual({
      value: false,
    });
    expect(
      audits()
        .map((row) => JSON.parse(row.detail).scope)
        .sort(),
    ).toEqual(["default", "org:acme"]);

    const list = await request("GET", "/api/admin/flags/entitlements-enforce", {
      cookie: cookies.admin,
    });
    expect(((await list.json()) as { flag: unknown }).flag).toMatchObject({
      kvValue: true,
      overrides: [{ scope: "org", target: "acme", value: false }],
    });
  });

  it("lists overrides from a pre-SI-267 document alongside per-scope keys", async () => {
    await kv.put(
      flagKey("async-review"),
      JSON.stringify({ value: "advisory", orgs: { acme: "all" }, projects: { "zeta/app": "off" } }),
    );
    const res = await request("PUT", "/api/admin/flags/async-review", {
      cookie: cookies.admin,
      json: { value: "off", org: "beta" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { flag: unknown }).flag).toMatchObject({
      kvValue: "advisory",
      overrides: [
        { scope: "org", target: "acme", value: "all" },
        { scope: "org", target: "beta", value: "off" },
        { scope: "project", target: "zeta/app", value: "off" },
      ],
    });
    expect(await flags.getString(env, "async-review", { org: "acme" })).toBe("all");
    expect(await flags.getString(env, "async-review", { org: "beta" })).toBe("off");
    expect(await flags.getString(env, "async-review")).toBe("advisory");
  });

  it("refuses values of the wrong type, unknown flags and bad scopes", async () => {
    const cases: Array<[string, unknown, number]> = [
      ["/api/admin/flags/repo-do-enabled", { value: "true" }, 400],
      ["/api/admin/flags/async-review", { value: "sometimes" }, 400],
      ["/api/admin/flags/ci-checks-paused-projects", { value: "a/b; rm -rf" }, 400],
      ["/api/admin/flags/repo-do-enabled", { value: true, org: "../../x" }, 400],
      ["/api/admin/flags/repo-do-enabled", { value: true, org: "" }, 400],
      ["/api/admin/flags/repo-do-enabled", { value: true, project: "nope" }, 400],
      ["/api/admin/flags/dev-login-enabled", { value: true }, 404],
      ["/api/admin/flags/__proto__", { value: true }, 404],
    ];
    for (const [path, json, status] of cases) {
      const res = await request("PUT", path, { cookie: cookies.admin, json });
      expect(res.status, `${path} ${JSON.stringify(json)}`).toBe(status);
    }
    expect([...kv.store.keys()].filter((key) => key.startsWith("flag:"))).toEqual([]);
  });

  it("will not switch the merge fast path on without its bucket", async () => {
    env.REPO_OBJECTS = undefined;
    const res = await request("PUT", "/api/admin/flags/repo-do-enabled", {
      cookie: cookies.admin,
      json: { value: true },
    });
    expect(res.status).toBe(409);
    expect(kv.store.has(flagKey("repo-do-enabled"))).toBe(false);
  });

  it("needs the guarded flag's name typed to change it", async () => {
    for (const confirm of [undefined, "SIGNUP_MODE", "signup"]) {
      const res = await request("PUT", "/api/admin/flags/signup-mode", {
        cookie: cookies.admin,
        json: { value: "open", ...(confirm !== undefined ? { confirm } : {}) },
      });
      expect(res.status).toBe(400);
    }
    const page = await request("POST", "/admin/flags/beta-gate", {
      cookie: cookies.admin,
      form: { value: "on", scope: "default" },
    });
    expect(page.status).toBe(400);
    expect(await page.text()).toContain("Type the flag&#39;s name");
    expect(kv.store.has(flagKey("signup-mode"))).toBe(false);
    expect(kv.store.has(flagKey("beta-gate"))).toBe(false);

    const ok = await request("PUT", "/api/admin/flags/signup-mode", {
      cookie: cookies.admin,
      json: { value: "open", confirm: "signup-mode" },
    });
    expect(ok.status).toBe(200);
    expect(await inviteOnlySignup(env)).toBe(false);
    expect(JSON.parse(audits()[0]?.detail ?? "{}")).toMatchObject({
      flag: "signup-mode",
      old: "invite-only",
      new: "open",
    });
  });

  it("flips from the page, and unsets back to the var", async () => {
    const page = await request("GET", "/admin/flags", { cookie: cookies.admin });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Feature flags");
    expect(html).toContain('action="/admin/flags/repo-do-enabled"');

    const flip = await request("POST", "/admin/flags/repo-do-enabled", {
      cookie: cookies.admin,
      form: { value: "on", scope: "project", target: "@acme/app" },
    });
    expect(flip.status).toBe(303);
    expect(flip.headers.get("Location")).toContain("/admin/flags?changed=repo-do-enabled");
    expect(
      await flags.getBoolean(env, "repo-do-enabled", { org: "acme", project: "acme/app" }),
    ).toBe(true);
    expect(await flags.getBoolean(env, "repo-do-enabled", { org: "acme" })).toBe(false);

    const empty = await request("POST", "/admin/flags/repo-do-enabled", {
      cookie: cookies.admin,
      form: { value: "on", scope: "org", target: "" },
    });
    expect(empty.status).toBe(400);

    const unknownScope = await request("POST", "/admin/flags/repo-do-enabled", {
      cookie: cookies.admin,
      form: { value: "on", scope: "team", target: "acme" },
    });
    expect(unknownScope.status).toBe(400);
    expect(await flags.getBoolean(env, "repo-do-enabled", { org: "zeta" })).toBe(false);

    const unset = await request("POST", "/admin/flags/repo-do-enabled", {
      cookie: cookies.admin,
      form: { value: "", scope: "project", target: "acme/app" },
    });
    expect(unset.status).toBe(303);
    expect(kv.store.has(flagKey("repo-do-enabled"))).toBe(false);
    expect(audits().map((row) => JSON.parse(row.detail).via)).toEqual(["page", "page"]);
  });

  it("is read-only under Flagship without a token, naming the Flagship dashboard", async () => {
    const { binding } = fakeFlagship((_key, fallback) => ({ value: fallback, reason: "DEFAULT" }));
    env.FLAG_PROVIDER = "flagship";
    env.FLAGS = binding;
    const page = await request("GET", "/admin/flags", { cookie: cookies.admin });
    const html = await page.text();
    expect(html).toContain("change in the Flagship dashboard");
    expect(html).not.toContain('action="/admin/flags/');
    const res = await request("PUT", "/api/admin/flags/repo-do-enabled", {
      cookie: cookies.admin,
      json: { value: true },
    });
    expect(res.status).toBe(409);
    expect(kv.store.has(flagKey("repo-do-enabled"))).toBe(false);
    expect(audits()).toEqual([]);
  });

  it("under Flagship with a token, sets the value through the Flagship API and mirrors it to KV", async () => {
    const { binding } = fakeFlagship((_key, fallback) => ({ value: fallback, reason: "DEFAULT" }));
    const token = fakeCredential("cf-", "t".repeat(40));
    env.FLAG_PROVIDER = "flagship";
    env.FLAGS = binding;
    env.FLAGSHIP_API_TOKEN = token;
    env.CLOUDFLARE_ACCOUNT_ID = "b".repeat(32);
    env.FLAGSHIP_APP_ID = "stratum-prod";
    const realFetch = globalThis.fetch;
    const api = fakeFlagshipApi({
      key: "entitlements-enforce",
      enabled: true,
      default_variation: "off",
      variations: { off: false, on: true },
      rules: [],
    });
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://api.cloudflare.com/")) return realFetch(input, init);
      return api.fetchImpl(url, init ?? {});
    });
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const refused = await request("PUT", "/api/admin/flags/entitlements-enforce", {
        cookie: cookies.admin,
        json: { value: true, org: "acme" },
      });
      expect(refused.status).toBe(409);

      const res = await request("PUT", "/api/admin/flags/entitlements-enforce", {
        cookie: cookies.admin,
        json: { value: true },
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { warning?: string }).warning).toBeUndefined();
      const writes = fetchSpy.mock.calls.filter(([, init]) => init?.method === "PUT");
      expect(writes).toHaveLength(1);
      expect(String(writes[0]?.[0])).toBe(
        `https://api.cloudflare.com/client/v4/accounts/${"b".repeat(32)}/flagship/apps/stratum-prod/flags/entitlements-enforce`,
      );
      expect(JSON.parse(kv.store.get(flagKey("entitlements-enforce")) ?? "{}")).toEqual({
        value: true,
      });
      expect(JSON.parse(audits()[0]?.detail ?? "{}")).toMatchObject({
        flag: "entitlements-enforce",
        provider: "flagship",
        new: true,
      });
      const page = await (await request("GET", "/admin/flags", { cookie: cookies.admin })).text();
      expect(page).not.toContain(token);

      // Flagship takes the value but the KV copy can't be written: the admin
      // is told to save again, and the flip that did happen is audited.
      const put = vi.spyOn(env.STATE, "put").mockRejectedValue(new Error("kv down"));
      const mirrorFailed = await request("PUT", "/api/admin/flags/entitlements-enforce", {
        cookie: cookies.admin,
        json: { value: false },
      });
      put.mockRestore();
      expect(mirrorFailed.status).toBe(502);
      expect(await mirrorFailed.text()).toContain("Save the same value again");
      expect(JSON.parse(audits().at(-1)?.detail ?? "{}")).toMatchObject({
        flag: "entitlements-enforce",
        provider: "flagship",
        new: false,
        kvMirror: "failed",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("under Flagship, tells the admin when the flag's rules changed while a flip was saved", async () => {
    const { binding } = fakeFlagship((_key, fallback) => ({ value: fallback, reason: "DEFAULT" }));
    env.FLAG_PROVIDER = "flagship";
    env.FLAGS = binding;
    env.FLAGSHIP_API_TOKEN = fakeCredential("cf-", "w".repeat(40));
    env.CLOUDFLARE_ACCOUNT_ID = "c".repeat(32);
    env.FLAGSHIP_APP_ID = "stratum-prod";
    const api = fakeFlagshipApi(
      {
        key: "repo-do-enabled",
        enabled: true,
        default_variation: "off",
        variations: { off: false, on: true },
        rules: [],
      },
      {
        afterPut: () => {
          const rules = api.state.flag.rules as unknown[];
          api.state.flag = {
            ...api.state.flag,
            rules: [...rules, { id: `added-in-dashboard-${rules.length + 1}` }],
          };
        },
      },
    );
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (!url.startsWith("https://api.cloudflare.com/")) return realFetch(input, init);
        return api.fetchImpl(url, init ?? {});
      }),
    );
    try {
      const page = await request("POST", "/admin/flags/repo-do-enabled", {
        cookie: cookies.admin,
        form: { value: "on", scope: "default" },
      });
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("Changed repo-do-enabled for everyone.");
      expect(html).toContain("targeting rules there changed while it was being saved");
      expect(api.state.flag.rules).toEqual([{ id: "added-in-dashboard-1" }]);
      expect(JSON.parse(audits()[0]?.detail ?? "{}")).toMatchObject({
        flag: "repo-do-enabled",
        provider: "flagship",
        new: true,
        flagshipCheck: "rules-changed",
      });

      api.state.flag = { ...api.state.flag, default_variation: "off" };
      const viaApi = await request("PUT", "/api/admin/flags/repo-do-enabled", {
        cookie: cookies.admin,
        json: { value: true },
      });
      expect(viaApi.status).toBe(200);
      expect(((await viaApi.json()) as { warning?: string }).warning).toContain(
        "targeting rules there changed",
      );
      expect(audits()).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
