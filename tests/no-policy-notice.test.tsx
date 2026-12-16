/**
 * SI-228: a project with no policy file has only the secret scan and the
 * default size limits as evaluators. The project page, the change page, the GitHub
 * evaluation comment and the change API (which MCP answers carry) say so.
 */
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadPolicy } from "../src/evaluation/policy-loader";
import {
  LAYER_MODE_POLICY_LINE,
  NO_POLICY_LINE,
  POLICY_DOCS_URL,
  policyFileMissing,
} from "../src/evaluation/policy-notice";
import {
  buildEvaluationComment,
  buildEvaluationReport,
  latestEvaluationReport,
} from "../src/github/sync";
import { createChange, getChange, updateChangeStatus } from "../src/storage/changes";
import { readFileFromRepo } from "../src/storage/git-ops";
import { ChangeDetailPage } from "../src/ui/pages/change-detail";
import { RepoPage } from "../src/ui/pages/repo";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";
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

function baseFiles(files: Record<string, string>, failing: string[] = []): void {
  vi.mocked(readFileFromRepo).mockImplementation(async (_remote, _token, path) => {
    if (failing.includes(path)) return err(new AppError("clone failed", "GIT_ERROR", 502));
    const text = files[path];
    return text === undefined ? err(new AppError("no file", "FS_ERROR", 404)) : ok(text);
  });
}

beforeEach(() => {
  vi.mocked(readFileFromRepo).mockReset();
});

describe("loadPolicy marks a base branch with no policy file", () => {
  it("is absent when neither policy file is there", async () => {
    baseFiles({});
    const policy = await loadPolicy(REMOTE, "tok", logger, "main");
    expect(policy.absent).toBe(true);
    expect(policy.evaluators).toEqual([{ type: "diff" }]);
  });

  it("is not absent with a .stratum/policy.yaml or a stratum.config.json", async () => {
    baseFiles({ ".stratum/policy.yaml": "evaluators:\n  - type: diff\n" });
    expect((await loadPolicy(REMOTE, "tok", logger, "main")).absent).toBeUndefined();
    baseFiles({ "stratum.config.json": '{"evaluators":[{"type":"diff"}]}' });
    expect((await loadPolicy(REMOTE, "tok", logger, "main")).absent).toBeUndefined();
  });

  it("is not absent when a read failed, since that says nothing about the file", async () => {
    baseFiles({}, [".stratum/policy.yaml"]);
    expect((await loadPolicy(REMOTE, "tok", logger, "main")).absent).toBeUndefined();
  });
});

describe("the GitHub evaluation comment", () => {
  const runs = [
    {
      evaluatorType: "secret_scan",
      result: { score: 1, passed: true, reason: "No secrets detected" },
    },
  ];

  it("carries the no-policy line only when the policy was absent", () => {
    const absent = buildEvaluationComment(
      buildEvaluationReport({ score: 1, passed: true }, runs, true),
    );
    expect(absent).toContain(NO_POLICY_LINE);
    expect(absent).toContain(POLICY_DOCS_URL);

    const present = buildEvaluationComment(buildEvaluationReport({ score: 1, passed: true }, runs));
    expect(present).not.toContain(NO_POLICY_LINE);
  });

  it("keeps the line when the comment is rebuilt from stored runs on promotion", () => {
    const stored = [
      {
        evaluatorType: "secret_scan",
        score: 1,
        passed: true,
        reason: "No secrets detected",
        ranAt: "2026-12-16T00:00:00Z",
      },
    ];
    const rebuilt = latestEvaluationReport(
      { evalScore: 1, evalPassed: true, policyAbsent: true },
      stored,
    );
    expect(rebuilt?.policyAbsent).toBe(true);
    if (rebuilt === null) throw new Error("no report");
    expect(buildEvaluationComment(rebuilt)).toContain(NO_POLICY_LINE);
    const withPolicy = latestEvaluationReport({ evalScore: 1, evalPassed: true }, stored);
    expect(withPolicy?.policyAbsent).toBeUndefined();
  });
});

describe("the change page", () => {
  const change = {
    id: "chg_1",
    project: "@ada/api",
    workspace: "fix",
    status: "accepted",
    evalScore: 1,
    evalPassed: true,
    createdAt: "2026-12-01T00:00:00Z",
  };
  const render = (policyAbsent?: boolean) =>
    renderToString(
      <ChangeDetailPage
        change={{ ...change, ...(policyAbsent ? { policyAbsent } : {}) }}
        evalRuns={[]}
        provenance={null}
        canReview={true}
        user={null}
      />,
    );

  it("shows the line under the verdict only when the policy was absent", () => {
    expect(render(true)).toContain("its only evaluators were");
    expect(render(true)).toContain(POLICY_DOCS_URL);
    expect(render()).not.toContain("its only evaluators were");
  });
});

describe("the project page", () => {
  const project = {
    name: "api",
    namespace: "@ada",
    slug: "api",
    remote: REMOTE,
    createdAt: "2026-12-01T00:00:00Z",
  };
  const props = {
    files: ["README.md"],
    log: [],
    readme: null,
    user: null,
    importProgress: null,
    syncStatus: null,
    nonce: "n",
    project,
  };

  it("shows the notice with the starter policy to copy", () => {
    const html = renderToString(<RepoPage {...props} policyAbsent />);
    expect(html).toContain("No policy file");
    expect(html).toContain("type: llm");
    expect(html).toContain(POLICY_DOCS_URL);
    expect(renderToString(<RepoPage {...props} />)).not.toContain("No policy file");
  });

  it("says where the file goes in layer mode, for a project imported from GitHub only (SI-277)", () => {
    const line = LAYER_MODE_POLICY_LINE.replaceAll("'", "&#39;");
    expect(LAYER_MODE_POLICY_LINE).toContain("GitHub repository's default branch");
    expect(LAYER_MODE_POLICY_LINE).toContain("syncs into Stratum");
    const imported = renderToString(<RepoPage {...props} policyAbsent importedFromGitHub />);
    expect(imported).toContain("No policy file");
    expect(imported).toContain(line);
    // A project made on Stratum, or imported from elsewhere, has no layer mode.
    expect(renderToString(<RepoPage {...props} policyAbsent />)).not.toContain(line);
    expect(
      renderToString(<RepoPage {...props} policyAbsent importedFromGitHub={false} />),
    ).not.toContain(line);
    // The line belongs to the notice: no notice, no line.
    expect(renderToString(<RepoPage {...props} importedFromGitHub />)).not.toContain(line);
  });

  it("stays quiet while the view is behind the branch, which may have a policy since", () => {
    const html = renderToString(<RepoPage {...props} policyAbsent behindAt={"a".repeat(40)} />);
    expect(html).not.toContain("No policy file");
  });

  it("decides from the default branch's file list, and never on a partial one", () => {
    expect(policyFileMissing(["README.md"], false, true, true)).toBe(true);
    expect(policyFileMissing(["README.md", ".stratum/policy.yaml"], false, true, true)).toBe(false);
    expect(policyFileMissing(["README.md", "stratum.config.json"], false, true, true)).toBe(false);
    // Readers can't add one; another branch, a failed or empty listing says nothing.
    expect(policyFileMissing(["README.md"], false, true, false)).toBe(false);
    expect(policyFileMissing(["README.md"], false, false, true)).toBe(false);
    expect(policyFileMissing([], true, true, true)).toBe(false);
    expect(policyFileMissing([], false, true, true)).toBe(false);
    // A listing whose status is unknown is treated as unavailable, not as complete.
    expect(policyFileMissing(["README.md"], undefined, true, true)).toBe(false);
    expect(policyFileMissing(["README.md"], true, true, true)).toBe(false);
  });
});

describe("the change record", () => {
  it("keeps policyAbsent from the last evaluation, and only when true", async () => {
    const { db } = makeSqliteD1();
    const created = await createChange(db, logger, { project: "@ada/api", workspace: "fix" });
    if (!created.success) throw created.error;
    const id = created.data.id;

    await updateChangeStatus(db, logger, id, "accepted", { policyAbsent: true });
    const absent = await getChange(db, logger, id);
    if (!absent.success) throw absent.error;
    expect(absent.data.policyAbsent).toBe(true);

    await updateChangeStatus(db, logger, id, "accepted", { policyAbsent: false });
    const present = await getChange(db, logger, id);
    if (!present.success) throw present.error;
    expect(present.data.policyAbsent).toBeUndefined();
  });
});
