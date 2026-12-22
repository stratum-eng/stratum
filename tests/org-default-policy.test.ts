/**
 * SI-388: an organization's default policy. A project in the org with no
 * policy file of its own runs it; a project with its own file ignores it; a
 * project outside any org is unchanged. It is checked with the loader's own
 * rules before it is stored, parsed again with them at every evaluation, and
 * every set, change and removal writes one audit entry with no policy text.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadPolicy } from "../src/evaluation/policy-loader";
import {
  isPolicySource,
  POLICY_SOURCE_LABELS,
  POLICY_SOURCES,
  policySourceOf,
} from "../src/evaluation/policy-source";
import {
  loadProjectPolicy,
  ORG_DEFAULT_POLICY_MAX_BYTES,
  orgDefaultPolicyCovers,
  orgDefaultPolicyReader,
  validateOrgDefaultPolicy,
  writeOrgDefaultPolicy,
} from "../src/services/org-default-policy";
import { queryAuditLog } from "../src/storage/audit";
import { readFileFromRepo } from "../src/storage/git-ops";
import {
  deleteOrgDefaultPolicy,
  getOrgDefaultPolicy,
  orgDefaultPolicyKey,
  parseOrgDefaultPolicy,
  putOrgDefaultPolicy,
} from "../src/storage/org-default-policy";
import type { Env, ProjectEntry } from "../src/types";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/storage/git-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/git-ops")>();
  return { ...actual, readFileFromRepo: vi.fn() };
});

const logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

const REMOTE = "https://acct.artifacts.cloudflare.net/git/stratum-test/project.git";

/** The base branch holds exactly these files; a path in `failing` can't be read. */
function baseFiles(files: Record<string, string>, failing: string[] = []): void {
  vi.mocked(readFileFromRepo).mockImplementation(async (_remote, _token, path) => {
    if (failing.includes(path)) return err(new AppError("clone failed", "GIT_ERROR", 502));
    const text = files[path];
    return text === undefined ? err(new AppError("no file", "FS_ERROR", 404)) : ok(text);
  });
}

const DEFAULT_YAML = `evaluators:
  - type: diff
    maxFiles: 7
  - type: llm
    advisory: true
minScore: 0.9
`;

const REPO_YAML = `evaluators:
  - type: diff
    maxFiles: 40
`;

const found = (content: string) => async () => ({ status: "found" as const, content });

beforeEach(() => {
  vi.mocked(readFileFromRepo).mockReset();
});

describe("policy sources", () => {
  it("names each source with the words every surface uses", () => {
    expect(POLICY_SOURCE_LABELS).toEqual({
      repository: "This repository's policy file",
      org_default: "Your organization's default policy",
      none: "No policy",
    });
    expect(POLICY_SOURCES.every(isPolicySource)).toBe(true);
    expect(isPolicySource("merged")).toBe(false);
    expect(isPolicySource(2)).toBe(false);
  });

  it("reads an older policy's source from its absent flag", () => {
    expect(policySourceOf({})).toBe("repository");
    expect(policySourceOf({ absent: true })).toBe("none");
    expect(policySourceOf({ source: "org_default" })).toBe("org_default");
  });
});

describe("loadPolicy with an organization default", () => {
  it("evaluates a project with no policy file with the default's gates", async () => {
    baseFiles({});
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, {
      orgDefault: found(DEFAULT_YAML),
    });
    expect(policy.source).toBe("org_default");
    expect(policy.absent).toBeUndefined();
    expect(policy.configError).toBeUndefined();
    expect(policy.minScore).toBe(0.9);
    expect(policy.evaluators).toEqual([
      { type: "diff", maxFiles: 7 },
      expect.objectContaining({ type: "llm", advisory: true }),
    ]);
  });

  it("ignores the default entirely for a project with its own file, without reading it", async () => {
    const orgDefault = vi.fn(found(DEFAULT_YAML));
    baseFiles({ ".stratum/policy.yaml": REPO_YAML });
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { orgDefault });
    expect(policy.source).toBe("repository");
    expect(policy.evaluators).toEqual([{ type: "diff", maxFiles: 40 }]);
    expect(policy.minScore).toBe(0.7);
    expect(orgDefault).not.toHaveBeenCalled();

    baseFiles({ "stratum.config.json": '{"evaluators":[{"type":"diff"}]}' });
    const json = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { orgDefault });
    expect(json.source).toBe("repository");
    expect(orgDefault).not.toHaveBeenCalled();
  });

  it("keeps a broken repository file broken rather than falling back to the default", async () => {
    const orgDefault = vi.fn(found(DEFAULT_YAML));
    baseFiles({ ".stratum/policy.yaml": "evaluators: [" });
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { orgDefault });
    expect(policy.configError).toContain(".stratum/policy.yaml");
    expect(policy.source).toBe("repository");
    expect(orgDefault).not.toHaveBeenCalled();
  });

  it("does not use the default when the repository could not be read", async () => {
    const orgDefault = vi.fn(found(DEFAULT_YAML));
    baseFiles({}, [".stratum/policy.yaml", "stratum.config.json"]);
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { orgDefault });
    expect(orgDefault).not.toHaveBeenCalled();
    expect(policy.source).toBeUndefined();
    expect(policy.absent).toBeUndefined();
  });

  it("leaves a project outside any org, or an org with no default, with no policy", async () => {
    baseFiles({});
    const personal = await loadPolicy(REMOTE, "tok", logger, "main");
    expect(personal.absent).toBe(true);
    expect(personal.source).toBe("none");
    const none = await loadPolicy(REMOTE, "tok", logger, "main", undefined, {
      orgDefault: async () => ({ status: "none" }),
    });
    expect(none.absent).toBe(true);
    expect(none.source).toBe("none");
    expect(none.evaluators).toEqual([{ type: "diff" }]);
  });

  it("fails the gate closed when the default can't be read or no longer parses", async () => {
    baseFiles({});
    const failed = await loadPolicy(REMOTE, "tok", logger, "main", undefined, {
      orgDefault: async () => ({ status: "failed", reason: "kv down" }),
    });
    expect(failed.configError).toContain("Your organization's default policy could not be read");
    expect(failed.source).toBe("org_default");
    expect(failed.absent).toBeUndefined();

    const threw = await loadPolicy(REMOTE, "tok", logger, "main", undefined, {
      orgDefault: async () => {
        throw new Error("boom");
      },
    });
    expect(threw.configError).toContain("could not be read");

    // Valid when saved, but the operator has since removed the provider it names.
    const stale = await loadPolicy(REMOTE, "tok", logger, "main", undefined, {
      orgDefault: found("evaluators:\n  - type: llm\n    provider: gone\n"),
    });
    expect(stale.configError).toContain("Your organization's default policy is invalid");
    expect(stale.source).toBe("org_default");
  });

  it("applies the same instance limits to a default as to a repository file", async () => {
    baseFiles({});
    const many = `evaluators:\n${"  - type: diff\n".repeat(17)}`;
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, {
      orgDefault: found(many),
    });
    expect(policy.configError).toContain("at most 16 are allowed");
  });

  it("never takes deploys from a default", async () => {
    baseFiles({});
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, {
      orgDefault: found(
        "evaluators:\n  - type: diff\ndeploys:\n  - name: prod\n    target: cloudflare-workers\n",
      ),
    });
    expect(policy.deploys).toBeUndefined();
    expect(policy.deployRejections).toBeUndefined();
  });

  it("lets a default require a step the repository's own ci.yaml declares", async () => {
    baseFiles({ ".stratum/ci.yaml": "steps:\n  - name: test\n    run: npm test\n" });
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, {
      orgDefault: found("evaluators:\n  - type: diff\nmerge:\n  requiredChecks: [test]\n"),
    });
    expect(policy.configError).toBeUndefined();
    expect(policy.merge?.requiredChecks).toEqual(["test"]);
    expect(policy.ci?.steps.map((step) => step.name)).toEqual(["test"]);
  });

  it("never lets a policy file claim where it came from", async () => {
    baseFiles({
      ".stratum/policy.yaml": "evaluators:\n  - type: diff\nabsent: true\nsource: org_default\n",
    });
    const policy = await loadPolicy(REMOTE, "tok", logger, "main");
    expect(policy.absent).toBeUndefined();
    expect(policy.source).toBe("repository");
  });
});

function project(overrides: Partial<ProjectEntry>): ProjectEntry {
  return {
    id: "prj_api",
    name: "api",
    slug: "api",
    namespace: "@acme",
    ownerId: "org_a",
    ownerType: "org",
    remote: REMOTE,
    visibility: "private",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as ProjectEntry;
}

describe("loadProjectPolicy", () => {
  async function envWithDefaults(defaults: Record<string, string>) {
    const kv = makeFakeKV();
    for (const [orgId, content] of Object.entries(defaults)) {
      await putOrgDefaultPolicy(kv, orgId, {
        content,
        setBy: "usr_a",
        setAt: "2026-12-22T00:00:00Z",
      });
    }
    return { STATE: kv } as unknown as Env;
  }

  it("applies a default only to its own org's projects", async () => {
    baseFiles({});
    const env = await envWithDefaults({ org_a: DEFAULT_YAML });
    const inA = await loadProjectPolicy(env, project({}), "tok", logger);
    expect(inA.source).toBe("org_default");
    expect(inA.minScore).toBe(0.9);

    // Another org's project, even one with the same namespace text.
    const inB = await loadProjectPolicy(env, project({ ownerId: "org_b" }), "tok", logger);
    expect(inB.source).toBe("none");
    expect(inB.absent).toBe(true);
  });

  it("leaves a personal-namespace project unchanged, reading no default", async () => {
    baseFiles({});
    const env = await envWithDefaults({ usr_ada: DEFAULT_YAML });
    const get = vi.spyOn(env.STATE, "get");
    const personal = await loadProjectPolicy(
      env,
      project({ ownerType: "user", ownerId: "usr_ada", namespace: "@ada" }),
      "tok",
      logger,
    );
    expect(personal.source).toBe("none");
    expect(get).not.toHaveBeenCalledWith(orgDefaultPolicyKey("usr_ada"));
    expect(orgDefaultPolicyReader(env, { ownerType: "agent", ownerId: "agt_1" }, logger)).toBe(
      undefined,
    );
  });

  it("reads a stored record it can't parse as a failed read, which fails closed", async () => {
    baseFiles({});
    const kv = makeFakeKV();
    await kv.put(orgDefaultPolicyKey("org_a"), "not json");
    const policy = await loadProjectPolicy(
      { STATE: kv } as unknown as Env,
      project({}),
      "t",
      logger,
    );
    expect(policy.configError).toContain("could not be read");
  });

  it("tells the project page whether a default covers a project with no file", async () => {
    const env = await envWithDefaults({ org_a: DEFAULT_YAML });
    expect(await orgDefaultPolicyCovers(env, project({}), logger)).toBe(true);
    expect(await orgDefaultPolicyCovers(env, project({ ownerId: "org_b" }), logger)).toBe(false);
    expect(
      await orgDefaultPolicyCovers(env, project({ ownerType: "user", ownerId: "org_a" }), logger),
    ).toBe(false);
    const broken = { STATE: { get: async () => Promise.reject(new Error("down")) } };
    expect(await orgDefaultPolicyCovers(broken as unknown as Env, project({}), logger)).toBe(true);
  });
});

describe("the stored record", () => {
  it("round-trips, and refuses a value this code did not write", async () => {
    const kv = makeFakeKV();
    expect(await getOrgDefaultPolicy(kv, "org_a", logger)).toEqual({ success: true, data: null });
    const record = { content: DEFAULT_YAML, setBy: "usr_a", setAt: "2026-12-22T00:00:00Z" };
    await putOrgDefaultPolicy(kv, "org_a", record);
    expect(await getOrgDefaultPolicy(kv, "org_a", logger)).toEqual({ success: true, data: record });
    await deleteOrgDefaultPolicy(kv, "org_a");
    expect(kv.store.has(orgDefaultPolicyKey("org_a"))).toBe(false);

    expect(parseOrgDefaultPolicy({ content: 1, setBy: "u", setAt: "t" })).toBeNull();
    expect(parseOrgDefaultPolicy([])).toBeNull();
    expect(parseOrgDefaultPolicy("x")).toBeNull();
    await kv.put(orgDefaultPolicyKey("org_a"), JSON.stringify({ content: "x" }));
    expect((await getOrgDefaultPolicy(kv, "org_a", logger)).success).toBe(false);
    const down = { get: async () => Promise.reject(new Error("down")) } as unknown as KVNamespace;
    expect((await getOrgDefaultPolicy(down, "org_a", logger)).success).toBe(false);
  });
});

describe("validateOrgDefaultPolicy", () => {
  const env = {} as Env;

  it("accepts what a repository file may say, and lists its evaluators", () => {
    expect(validateOrgDefaultPolicy(DEFAULT_YAML, env)).toEqual({
      valid: true,
      evaluators: ["diff", "llm"],
    });
  });

  it("refuses what the loader refuses, in the loader's words", () => {
    const bad = validateOrgDefaultPolicy("evaluators:\n  - type: nope\n", env);
    expect(bad.valid).toBe(false);
    if (bad.valid) throw new Error("valid");
    expect(bad.message).toContain("line 2");
    expect(bad.message).toContain("Unknown evaluator type 'nope'");

    const two = validateOrgDefaultPolicy("evaluators:\n  - type: llm\n  - type: llm\n", env);
    expect(two.valid).toBe(false);
    if (two.valid) throw new Error("valid");
    expect(two.message).toContain("'llm' entries");

    expect(validateOrgDefaultPolicy("", env).valid).toBe(false);
    expect(validateOrgDefaultPolicy("evaluators: [", env).valid).toBe(false);
  });

  it("refuses a text over the size limit before parsing it", () => {
    const big = `evaluators:\n  - type: diff\n#${"x".repeat(ORG_DEFAULT_POLICY_MAX_BYTES)}\n`;
    const result = validateOrgDefaultPolicy(big, env);
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error("valid");
    expect(result.message).toContain(`at most ${ORG_DEFAULT_POLICY_MAX_BYTES} bytes`);
  });

  it("refuses deploys, which belong to one repository", () => {
    const result = validateOrgDefaultPolicy(
      "evaluators:\n  - type: diff\ndeploys:\n  - name: prod\n    target: vercel\n",
      env,
    );
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error("valid");
    expect(result.message).toContain("'deploys'");
  });
});

describe("writeOrgDefaultPolicy", () => {
  let env: Env;
  const org = { id: "org_a", slug: "acme" };

  beforeEach(() => {
    env = { DB: makeSqliteD1().db, STATE: makeFakeKV() } as unknown as Env;
  });

  async function audit() {
    const page = await queryAuditLog(env.DB, logger, {
      orgId: org.id,
      action: "org.default_policy_changed",
    });
    if (!page.success) throw page.error;
    return page.data.entries;
  }

  it("writes one audit entry for each set, change and removal, and none for a no-op", async () => {
    const now = new Date("2026-12-22T10:00:00.000Z");
    const set = await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_a",
      content: DEFAULT_YAML,
      via: "api",
      now,
    });
    expect(set).toEqual({
      outcome: "set",
      policy: { content: DEFAULT_YAML, setBy: "usr_a", setAt: now.toISOString() },
    });
    expect(await audit()).toHaveLength(1);

    const same = await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_b",
      content: DEFAULT_YAML,
      via: "page",
    });
    expect(same.outcome).toBe("unchanged");
    expect(await audit()).toHaveLength(1);

    const changed = await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_b",
      content: REPO_YAML,
      via: "page",
    });
    expect(changed.outcome).toBe("replaced");
    const afterChange = await audit();
    expect(afterChange).toHaveLength(2);
    expect(afterChange[0]).toMatchObject({
      action: "org.default_policy_changed",
      actorType: "user",
      actorId: "usr_b",
      subject: org.id,
      orgId: org.id,
      detail: { change: "changed", slug: "acme", via: "page", evaluators: ["diff"] },
    });
    expect(afterChange[0]?.detail.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(afterChange[0]?.detail.bytes).toBe(new TextEncoder().encode(REPO_YAML).byteLength);
    expect((await getOrgDefaultPolicy(env.STATE, org.id, logger)).success).toBe(true);

    const removed = await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_a",
      content: null,
      via: "api",
    });
    expect(removed).toEqual({ outcome: "removed" });
    expect(await getOrgDefaultPolicy(env.STATE, org.id, logger)).toEqual({
      success: true,
      data: null,
    });
    const entries = await audit();
    expect(entries).toHaveLength(3);
    // A removal describes what was removed, like a set, and never holds its text.
    expect(entries[0]?.detail).toEqual({
      change: "removed",
      slug: "acme",
      via: "api",
      sha256: afterChange[0]?.detail.sha256,
      bytes: new TextEncoder().encode(REPO_YAML).byteLength,
      evaluators: ["diff"],
    });
    expect(JSON.stringify(entries[0]?.detail)).not.toContain(REPO_YAML.trim().slice(0, 20));

    const again = await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_a",
      content: null,
      via: "api",
    });
    expect(again).toEqual({ outcome: "unchanged", policy: null });
    expect(await audit()).toHaveLength(3);
  });

  it("puts no policy text in the audit trail", async () => {
    const secretish = `${DEFAULT_YAML}# owner: platform-team-7f3a\n`;
    await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_a",
      content: secretish,
      via: "api",
    });
    const [entry] = await audit();
    expect(JSON.stringify(entry)).not.toContain("platform-team-7f3a");
    expect(JSON.stringify(entry)).not.toContain("maxFiles");
  });

  it("stores nothing and audits nothing for an invalid policy", async () => {
    const result = await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_a",
      content: "evaluators:\n  - type: nope\n",
      via: "api",
    });
    expect(result.outcome).toBe("invalid");
    expect((env.STATE as unknown as { store: Map<string, string> }).store.size).toBe(0);
    expect(await audit()).toHaveLength(0);
  });

  it("replaces or removes an unreadable record, which is how it gets fixed", async () => {
    await env.STATE.put(orgDefaultPolicyKey(org.id), "not json");
    const replaced = await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_a",
      content: DEFAULT_YAML,
      via: "api",
    });
    expect(replaced.outcome).toBe("replaced");
    await env.STATE.put(orgDefaultPolicyKey(org.id), "not json");
    const removed = await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_a",
      content: null,
      via: "api",
    });
    expect(removed.outcome).toBe("removed");
  });

  it("reports a storage failure without auditing it", async () => {
    const failing = makeFakeKV();
    failing.put = async () => Promise.reject(new Error("down"));
    failing.delete = async () => Promise.reject(new Error("down"));
    env = { DB: env.DB, STATE: failing } as unknown as Env;
    const put = await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_a",
      content: DEFAULT_YAML,
      via: "api",
    });
    expect(put.outcome).toBe("failed");
    failing.store.set(
      orgDefaultPolicyKey(org.id),
      JSON.stringify({ content: "a", setBy: "u", setAt: "t" }),
    );
    const removed = await writeOrgDefaultPolicy(env, logger, {
      org,
      actorId: "usr_a",
      content: null,
      via: "api",
    });
    expect(removed.outcome).toBe("failed");
    expect(await audit()).toHaveLength(0);
  });
});
