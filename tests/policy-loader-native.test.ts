/**
 * `loadPolicy` reading the base branch's policy files through the Artifacts
 * binding's native reads, with the clone path (`readFileFromRepo`) only as a
 * fallback.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadPolicy } from "../src/evaluation/policy-loader";
import { readFileFromRepo } from "../src/storage/git-ops";
import type { ArtifactsNamespace, ArtifactsRepo } from "../src/types";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";

vi.mock("../src/storage/git-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/git-ops")>();
  return { ...actual, readFileFromRepo: vi.fn() };
});

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

const REMOTE = "https://acct.artifacts.cloudflare.net/git/stratum-test/project.git";
const HEAD = "c".repeat(40);

const POLICY_YAML = `evaluators:
  - type: diff
requireAll: true
minScore: 0.5
`;

const CI_YAML = `steps:
  - name: lint
    run: npm run lint
  - name: test
    run: npm test
`;

function binding(
  files: Record<string, string>,
  options: { log?: () => Promise<unknown[]>; readFile?: () => Promise<Blob | null> } = {},
) {
  const reads: { ref: string; path: string }[] = [];
  const repo = {
    info: async () => ({ name: "project", remote: REMOTE, defaultBranch: "main" }),
    log: options.log ?? (async () => [{ hash: HEAD, treeHash: "t".repeat(40), parents: [] }]),
    readFile: async (args: { ref: string; path: string }) => {
      reads.push(args);
      if (options.readFile) return options.readFile();
      const text = files[args.path];
      return text === undefined ? null : new Blob([text]);
    },
  } as unknown as ArtifactsRepo;
  const artifacts = { get: async () => repo } as unknown as ArtifactsNamespace;
  return { artifacts, reads };
}

beforeEach(() => {
  vi.mocked(readFileFromRepo).mockReset();
  vi.mocked(readFileFromRepo).mockResolvedValue(
    err(new AppError("Failed to read file", "FS_ERROR", 404)),
  );
});

describe("loadPolicy with native reads", () => {
  it("reads the policy natively, every file at the same commit, with no clone", async () => {
    const { artifacts, reads } = binding({ ".stratum/policy.yaml": POLICY_YAML });
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { artifacts });
    expect(policy.minScore).toBe(0.5);
    expect(policy.configError).toBeUndefined();
    expect(readFileFromRepo).not.toHaveBeenCalled();
    expect(new Set(reads.map((read) => read.ref))).toEqual(new Set([HEAD]));
  });

  it("answers the same as the clone path for the same files", async () => {
    const files = { ".stratum/policy.yaml": POLICY_YAML };
    const { artifacts } = binding(files);
    const native = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { artifacts });
    vi.mocked(readFileFromRepo).mockImplementation(async (_remote, _token, path) => {
      const text = files[path as keyof typeof files];
      return text === undefined
        ? err(new AppError("Failed to read file", "FS_ERROR", 404))
        : ok(text);
    });
    const cloned = await loadPolicy(REMOTE, "tok", logger, "main");
    expect(native).toEqual(cloned);
  });

  it("reads a valid .stratum/ci.yaml natively, as the clone path does (SI-49)", async () => {
    const files = {
      ".stratum/policy.yaml": POLICY_YAML,
      ".stratum/ci.yaml": CI_YAML,
    };
    const { artifacts } = binding(files);
    const native = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { artifacts });
    expect(native.configError).toBeUndefined();
    expect(native.ci?.steps.map((step) => step.name)).toEqual(["lint", "test"]);
    expect(readFileFromRepo).not.toHaveBeenCalled();

    vi.mocked(readFileFromRepo).mockImplementation(async (_remote, _token, path) => {
      const text = files[path as keyof typeof files];
      return text === undefined
        ? err(new AppError("Failed to read file", "FS_ERROR", 404))
        : ok(text);
    });
    const cloned = await loadPolicy(REMOTE, "tok", logger, "main");
    expect(native.ci).toEqual(cloned.ci);
  });

  it("fails closed on a malformed .stratum/ci.yaml read natively (SI-49)", async () => {
    const { artifacts } = binding({
      ".stratum/policy.yaml": POLICY_YAML,
      ".stratum/ci.yaml": "steps:\n  - { name: lint, run: x, optinal: true }\n",
    });
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { artifacts });
    expect(policy.ci).toBeUndefined();
    expect(policy.configError).toMatch(/\.stratum\/ci\.yaml is present but invalid/);
    expect(readFileFromRepo).not.toHaveBeenCalled();
  });

  it("falls back to stratum.config.json when there is no policy.yaml", async () => {
    const { artifacts } = binding({
      "stratum.config.json": JSON.stringify({ evaluators: [{ type: "diff" }], minScore: 0.9 }),
    });
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { artifacts });
    expect(policy.minScore).toBe(0.9);
    expect(readFileFromRepo).not.toHaveBeenCalled();
  });

  it("treats files the binding does not find as absent: the default policy", async () => {
    const { artifacts } = binding({});
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { artifacts });
    expect(policy.evaluators).toEqual([{ type: "diff" }]);
    expect(policy.ciUnverified).toBeUndefined();
    expect(policy.configError).toBeUndefined();
    expect(readFileFromRepo).not.toHaveBeenCalled();
  });

  it("clones instead when the binding fails", async () => {
    const { artifacts } = binding(
      {},
      {
        readFile: async () => {
          throw new Error("readFile is not supported");
        },
      },
    );
    vi.mocked(readFileFromRepo).mockImplementation(async (_remote, _token, path) =>
      path === ".stratum/policy.yaml"
        ? ok(POLICY_YAML)
        : err(new AppError("Failed to read file", "FS_ERROR", 404)),
    );
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { artifacts });
    expect(policy.minScore).toBe(0.5);
    expect(readFileFromRepo).toHaveBeenCalled();
  });

  it("clones instead when the branch has no commits, keeping the clone path's verdict", async () => {
    // An empty log could be an empty repository; the clone path is the one
    // that knows how to tell (ciUnverified), so it decides.
    const { artifacts } = binding({}, { log: async () => [] });
    vi.mocked(readFileFromRepo).mockResolvedValue(
      err(new AppError("Clone failed", "EXTERNAL_SERVICE_ERROR", 502)),
    );
    const policy = await loadPolicy(REMOTE, "tok", logger, "main", undefined, { artifacts });
    expect(readFileFromRepo).toHaveBeenCalled();
    expect(policy.ciUnverified).toBe(true);
  });
});
