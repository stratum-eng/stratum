/**
 * The account-move scripts (SI-170, plan steps E2 and E3) run once, by hand,
 * against production data. These tests pin the parts that can lose or leak
 * data: which keys are skipped, how remotes are rewritten, that values are
 * copied byte for byte, and that tokens never reach a URL, an argument or the
 * console.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error - plain .mjs scripts run with node; no types.
import * as mirror from "../scripts/cf-migration/artifacts-mirror.mjs";
// @ts-expect-error - plain .mjs scripts run with node; no types.
import * as api from "../scripts/cf-migration/cf-api.mjs";
// @ts-expect-error - plain .mjs scripts run with node; no types.
import * as kv from "../scripts/cf-migration/kv-copy.mjs";

const OLD = "a".repeat(32);
const NEW = "b".repeat(32);
const OLD_HOST = `${OLD}.artifacts.cloudflare.net`;
const NEW_HOST = `${NEW}.artifacts.cloudflare.net`;
const SOURCE_TOKEN = "source-token-value-123";
const TARGET_TOKEN = "target-token-value-456";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe("cf-api pacing", () => {
  it("spaces requests from every client that shares a pacer", async () => {
    const times: number[] = [];
    const fetchImpl = vi.fn(async () => {
      times.push(Date.now());
      return Response.json({ success: true, result: [] });
    });
    const pacer = api.makePacer(40);
    const a = api.cfClient({ accountId: OLD, token: "t1", label: "a", pacer, fetchImpl });
    const b = api.cfClient({ accountId: NEW, token: "t2", label: "b", pacer, fetchImpl });
    await Promise.all([
      a.request("GET", "/x"),
      b.request("GET", "/x"),
      a.request("GET", "/x"),
      b.request("GET", "/x"),
    ]);
    times.sort((x, y) => x - y);
    for (let i = 1; i < times.length; i++) {
      expect((times[i] as number) - (times[i - 1] as number)).toBeGreaterThanOrEqual(35);
    }
  });

  it("keeps the interval after a timer fires late", async () => {
    // The first request holds the event loop past the second one's turn, as a
    // busy machine would. The third must still wait a full interval after the
    // second actually went, not go at a time reserved in advance.
    const times: number[] = [];
    const fetchImpl = vi.fn(async () => {
      times.push(Date.now());
      if (times.length === 1) {
        const until = Date.now() + 70;
        while (Date.now() < until) {
          // hold the event loop
        }
      }
      return Response.json({ success: true, result: [] });
    });
    const pacer = api.makePacer(40);
    const a = api.cfClient({ accountId: OLD, token: "t1", label: "a", pacer, fetchImpl });
    await Promise.all([a.request("GET", "/x"), a.request("GET", "/x"), a.request("GET", "/x")]);
    times.sort((x, y) => x - y);
    expect(times).toHaveLength(3);
    expect((times[2] as number) - (times[1] as number)).toBeGreaterThanOrEqual(35);
  });

  it("refuses a client without a shared pacer", () => {
    expect(() => api.cfClient({ accountId: OLD, token: "t", label: "a" })).toThrow(/pacer/);
  });
});

describe("kv-copy pure helpers", () => {
  it("takes the prefix before the first colon", () => {
    expect(kv.keyPrefix("project:ns:slug")).toBe("project");
    expect(kv.keyPrefix("plainkey")).toBe("plainkey");
  });

  it("skips only the short-lived caches", () => {
    expect(kv.shouldSkip("github_inst_token:42")).toBe(true);
    expect(kv.shouldSkip("oauth_state:abc")).toBe(true);
    expect(kv.shouldSkip("ratelimit:analytics:x:1")).toBe(true);
    expect(kv.shouldSkip("project:ns:slug")).toBe(false);
    expect(kv.shouldSkip("project-id:abc")).toBe(false);
    expect(kv.shouldSkip("github_installation:1")).toBe(false);
  });

  it("keeps absolute expirations and drops keys about to expire", () => {
    expect(kv.expirationToWrite(undefined, 1000)).toEqual({});
    expect(kv.expirationToWrite(2000, 1000)).toEqual({ expiration: 2000 });
    expect(kv.expirationToWrite(1059, 1000)).toBeNull();
    expect(kv.expirationToWrite(900, 1000)).toBeNull();
  });

  it("rewrites only the host of a project remote and keeps every other field", () => {
    const entry = {
      id: "p1",
      namespace: "ns",
      slug: "app",
      remote: `https://${OLD_HOST}/git/stratum-prod/p1.git`,
      nested: { remote: `https://${OLD_HOST}/x` },
    };
    const out = kv.rewriteRemote("project:ns:app", enc(JSON.stringify(entry)), OLD_HOST, NEW_HOST);
    expect(out.outcome).toBe("rewritten");
    const parsed = JSON.parse(dec(out.bytes));
    expect(parsed.remote).toBe(`https://${NEW_HOST}/git/stratum-prod/p1.git`);
    expect(parsed.nested).toEqual(entry.nested);
    expect({ ...parsed, remote: entry.remote }).toEqual(entry);
  });

  it("rewrites workspace remotes too", () => {
    const value = enc(JSON.stringify({ remote: `https://${OLD_HOST}/git/stratum-prod/ws.git` }));
    expect(kv.rewriteRemote("workspace:p1:feature", value, OLD_HOST, NEW_HOST).outcome).toBe(
      "rewritten",
    );
  });

  it("leaves other prefixes, other hosts and odd values untouched", () => {
    const bytes = enc(JSON.stringify({ remote: `https://${OLD_HOST}/git/a/b.git` }));
    expect(kv.rewriteRemote("repo_snapshot:ns:app", bytes, OLD_HOST, NEW_HOST)).toEqual({
      bytes,
      outcome: "not-applicable",
    });
    // project-id: is the id index, not a project entry.
    expect(kv.rewriteRemote("project-id:p1", bytes, OLD_HOST, NEW_HOST).outcome).toBe(
      "not-applicable",
    );
    const elsewhere = enc(JSON.stringify({ remote: "https://github.com/a/b.git" }));
    expect(kv.rewriteRemote("project:ns:a", elsewhere, OLD_HOST, NEW_HOST)).toEqual({
      bytes: elsewhere,
      outcome: "unexpected-host",
    });
    const http = enc(JSON.stringify({ remote: `http://${OLD_HOST}/git/a/b.git` }));
    expect(kv.rewriteRemote("project:ns:a", http, OLD_HOST, NEW_HOST).outcome).toBe(
      "unexpected-host",
    );
    const lookalike = enc(JSON.stringify({ remote: `https://x${OLD_HOST}/git/a/b.git` }));
    expect(kv.rewriteRemote("project:ns:a", lookalike, OLD_HOST, NEW_HOST).outcome).toBe(
      "unexpected-host",
    );
    expect(kv.rewriteRemote("project:ns:a", enc("not json"), OLD_HOST, NEW_HOST).outcome).toBe(
      "not-json",
    );
    expect(kv.rewriteRemote("project:ns:a", enc("{}"), OLD_HOST, NEW_HOST).outcome).toBe(
      "no-remote",
    );
    const done = enc(JSON.stringify({ remote: `https://${NEW_HOST}/git/a/b.git` }));
    expect(kv.rewriteRemote("project:ns:a", done, OLD_HOST, NEW_HOST).outcome).toBe("already-new");
  });

  it("refuses hosts outside Artifacts", () => {
    expect(() => kv.checkedArtifactsHost("evil.example.com", "X")).toThrow();
    expect(kv.checkedArtifactsHost(NEW_HOST, "X")).toBe(NEW_HOST);
  });
});

type Recorded = { method: string; url: string; auth: string | null; body: unknown };

function fakeCloudflare(store: {
  source: Map<string, { value: Uint8Array; expiration?: number; metadata?: unknown }>;
  target: Map<string, { value: Uint8Array; expiration?: number; metadata?: unknown }>;
}) {
  const calls: Recorded[] = [];
  const fetchImpl = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const headers = init.headers as Record<string, string>;
    const auth = headers.Authorization ?? null;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method ?? "GET", url: input, auth, body });
    const side = url.pathname.includes(`/accounts/${OLD}/`) ? "source" : "target";
    const expected = side === "source" ? SOURCE_TOKEN : TARGET_TOKEN;
    if (auth !== `Bearer ${expected}`) return new Response("{}", { status: 403 });
    const data = store[side];
    if (url.pathname.endsWith("/keys")) {
      const result = [...data.entries()].map(([name, e]) => ({
        name,
        ...(e.expiration ? { expiration: e.expiration } : {}),
        ...(e.metadata ? { metadata: e.metadata } : {}),
      }));
      return Response.json({ success: true, result, result_info: { cursor: "" } });
    }
    const valueMatch = url.pathname.match(/\/values\/(.+)$/);
    if (valueMatch) {
      const entry = data.get(decodeURIComponent(valueMatch[1] as string));
      return entry ? new Response(entry.value) : new Response("", { status: 404 });
    }
    if (url.pathname.endsWith("/bulk") && init.method === "PUT") {
      for (const pair of body as Array<Record<string, unknown>>) {
        data.set(pair.key as string, {
          value: Uint8Array.from(Buffer.from(pair.value as string, "base64")),
          expiration: pair.expiration as number | undefined,
          metadata: pair.metadata,
        });
      }
      return Response.json({
        success: true,
        result: { successful_key_count: (body as unknown[]).length, unsuccessful_keys: [] },
      });
    }
    return new Response("{}", { status: 404 });
  });
  return { fetchImpl, calls };
}

const kvEnv = {
  SOURCE_ACCOUNT_ID: OLD,
  SOURCE_CF_API_TOKEN: SOURCE_TOKEN,
  SOURCE_KV_NAMESPACE_ID: "srcns",
  TARGET_ACCOUNT_ID: NEW,
  TARGET_CF_API_TOKEN: TARGET_TOKEN,
  TARGET_KV_NAMESPACE_ID: "dstns",
};

describe("kv-copy run", () => {
  afterEach(() => vi.restoreAllMocks());

  it("copies values byte for byte, rewrites remotes, skips caches and never prints tokens", async () => {
    const binary = Uint8Array.from([0, 255, 128, 10, 0xef, 0xbf, 0xbd]);
    const later = Math.floor(Date.now() / 1000) + 3600;
    const source = new Map([
      [
        "project:ns:app",
        {
          value: enc(
            JSON.stringify({ id: "p1", remote: `https://${OLD_HOST}/git/stratum-prod/p1.git` }),
          ),
        },
      ],
      ["blob:1", { value: binary, expiration: later, metadata: { kind: "x" } }],
      ["github_inst_token:7", { value: enc("secret") }],
      ["soon:1", { value: enc("x"), expiration: Math.floor(Date.now() / 1000) + 5 }],
      ["note:1", { value: enc(`see https://${OLD_HOST}/git/a/b.git`) }],
    ]);
    const target = new Map();
    const { fetchImpl, calls } = fakeCloudflare({ source, target });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => logs.push(a.join(" ")));

    const ok = await kv.main([], kvEnv, { fetchImpl, minIntervalMs: 0 });
    expect(ok).toBe(true);

    expect([...target.keys()].sort()).toEqual(["blob:1", "note:1", "project:ns:app"]);
    expect([...(target.get("blob:1")?.value ?? [])]).toEqual([...binary]);
    expect(target.get("blob:1")?.expiration).toBe(later);
    expect(target.get("blob:1")?.metadata).toEqual({ kind: "x" });
    expect(JSON.parse(dec(target.get("project:ns:app")?.value)).remote).toBe(
      `https://${NEW_HOST}/git/stratum-prod/p1.git`,
    );
    expect(dec(target.get("note:1")?.value)).toContain(OLD_HOST);

    const output = logs.join("\n");
    expect(output).not.toContain(SOURCE_TOKEN);
    expect(output).not.toContain(TARGET_TOKEN);
    expect(output).not.toContain("secret");
    expect(output).toMatch(
      /Other values that still name the old Artifacts host[^\n]*\n {2}note: 1/,
    );
    for (const call of calls) {
      expect(call.url).not.toContain(SOURCE_TOKEN);
      expect(call.url).not.toContain(TARGET_TOKEN);
    }
    // No write ever goes to the source account.
    expect(calls.filter((c) => c.url.includes(`/accounts/${OLD}/`) && c.method !== "GET")).toEqual(
      [],
    );
  });

  it("refuses a non-empty target unless resuming, and verify then passes", async () => {
    const source = new Map([
      [
        "project:ns:app",
        { value: enc(JSON.stringify({ remote: `https://${OLD_HOST}/git/n/p.git` })) },
      ],
    ]);
    const target = new Map([["stale:1", { value: enc("x") }]]);
    const { fetchImpl } = fakeCloudflare({ source, target });
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(kv.main([], kvEnv, { fetchImpl, minIntervalMs: 0 })).rejects.toThrow(/--resume/);
    expect(await kv.main(["--resume"], kvEnv, { fetchImpl, minIntervalMs: 0 })).toBe(true);
    target.delete("stale:1");
    expect(await kv.main(["--verify"], kvEnv, { fetchImpl, minIntervalMs: 0 })).toBe(true);
  });

  it("dry run writes nothing", async () => {
    const source = new Map([["a:1", { value: enc("x") }]]);
    const target = new Map();
    const { fetchImpl, calls } = fakeCloudflare({ source, target });
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await kv.main(["--dry-run"], kvEnv, { fetchImpl, minIntervalMs: 0 })).toBe(true);
    expect(target.size).toBe(0);
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
  });

  it("refuses the same namespace as source and target", async () => {
    await expect(
      kv.main([], { ...kvEnv, TARGET_ACCOUNT_ID: OLD, TARGET_KV_NAMESPACE_ID: "srcns" }),
    ).rejects.toThrow(/same namespace/);
  });

  it("names a missing variable without printing any value", async () => {
    await expect(kv.main([], { ...kvEnv, TARGET_CF_API_TOKEN: "" })).rejects.toThrow(
      /^Missing environment variable TARGET_CF_API_TOKEN$/,
    );
  });
});

describe("artifacts-mirror helpers", () => {
  it("accepts only plain https remotes on the Artifacts host", () => {
    const ok = `https://${OLD_HOST}/git/stratum-prod/p1.git`;
    expect(mirror.checkedRemote(ok)).toBe(ok);
    for (const bad of [
      `http://${OLD_HOST}/git/x.git`,
      `https://x:t@${OLD_HOST}/git/x.git`,
      `https://${OLD_HOST}/git/x.git?token=t`,
      "https://artifacts.cloudflare.net/git/x.git",
      "https://evil.example.com/git/x.git",
      `https://${OLD_HOST}.evil.example.com/git/x.git`,
      "not a url",
    ]) {
      expect(() => mirror.checkedRemote(bad)).toThrow();
    }
  });

  it("keeps the token out of git config values and the command line", () => {
    const env = mirror.gitEnv({ PATH: "/bin", GIT_ASKPASS: "/x" }, "tok123");
    expect(env.STRATUM_MIGRATION_GIT_TOKEN).toBe("tok123");
    expect(env.GIT_ASKPASS).toBeUndefined();
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    const count = Number(env.GIT_CONFIG_COUNT);
    const config = Array.from({ length: count }, (_, i) => [
      env[`GIT_CONFIG_KEY_${i}`],
      env[`GIT_CONFIG_VALUE_${i}`],
    ]);
    expect(config).toContainEqual(["http.followRedirects", "false"]);
    expect(config[0]).toEqual(["credential.helper", ""]);
    for (const [, value] of config) expect(value).not.toContain("tok123");
  });

  it("compares refs regardless of order and whitespace", () => {
    const a = mirror.normalizeRefs("abc\trefs/heads/main\ndef\trefs/tags/v1\n");
    const b = mirror.normalizeRefs("def refs/tags/v1\nabc   refs/heads/main");
    expect(mirror.sameRefs(a, b)).toBe(true);
    expect(mirror.sameRefs(a, mirror.normalizeRefs("abc\trefs/heads/main"))).toBe(false);
  });

  it("refuses names it would not put in a path", () => {
    expect(mirror.checkedName("stratum-prod", "x")).toBe("stratum-prod");
    expect(() => mirror.checkedName("../etc", "x")).toThrow();
    expect(() => mirror.checkedName("a/b", "x")).toThrow();
  });

  it("dry run lists repos and changes nothing", async () => {
    const calls: Recorded[] = [];
    const fetchImpl = vi.fn(async (input: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      calls.push({
        method: init.method ?? "GET",
        url: input,
        auth: headers.Authorization ?? null,
        body: undefined,
      });
      if (input.includes(`/accounts/${OLD}/artifacts/namespaces/stratum-prod/repos?`)) {
        return Response.json({
          success: true,
          result: [{ name: "p1", remote: `https://${OLD_HOST}/git/stratum-prod/p1.git` }],
          result_info: { cursor: "" },
        });
      }
      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => logs.push(a.join(" ")));
    const ok = await mirror.main(
      ["--dry-run"],
      {
        SOURCE_ACCOUNT_ID: OLD,
        SOURCE_CF_API_TOKEN: SOURCE_TOKEN,
        TARGET_ACCOUNT_ID: NEW,
        TARGET_CF_API_TOKEN: TARGET_TOKEN,
        ARTIFACTS_NAMESPACE: "stratum-prod",
      },
      { fetchImpl, minIntervalMs: 0 },
    );
    expect(ok).toBe(true);
    expect(logs.join("\n")).toContain("p1: would be created");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(logs.join("\n")).not.toContain(SOURCE_TOKEN);
  });
});
