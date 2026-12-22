/**
 * SI-388: the three places that say which policy a project's changes meet —
 * the change page, the project's "Gates on this project" card and the policy
 * check (SI-229) — each in the same words: "This repository's policy file",
 * "Your organization's default policy" or "No policy". The change keeps the
 * source in the existing `policy_absent` column, so there is no migration.
 */
import { Hono } from "hono";
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parsePolicyContent } from "../src/evaluation/policy-loader";
import { POLICY_SOURCE_LABELS, type PolicySource } from "../src/evaluation/policy-source";
import type { EvalPolicy } from "../src/evaluation/types";
import { loadMergePolicyCached } from "../src/routes/changes";
import { policyCheckRouter } from "../src/routes/policy-check";
import { beginEvaluationRun, finalizeEvaluationRun } from "../src/storage/change-evaluation";
import { createChange, getChange, updateChangeStatus } from "../src/storage/changes";
import { policyAbsentColumn, policySourceFromColumn } from "../src/storage/policy-source-column";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { ChangeDetailPage } from "../src/ui/pages/change-detail";
import { ProjectSettingsPage } from "../src/ui/pages/project-settings";
import { projectGatesView } from "../src/ui/project-gates";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/routes/changes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/routes/changes")>();
  return { ...actual, loadMergePolicyCached: vi.fn() };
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

function policy(yaml: string, source?: PolicySource): EvalPolicy {
  const parsed = parsePolicyContent(yaml, "yaml");
  if (parsed.status !== "ok") throw new Error(parsed.reason);
  return { ...parsed.policy, ...(source !== undefined ? { source } : {}) };
}

describe("the change record", () => {
  it("stores the source in policy_absent: 0, 1 and 2, and reads it back", async () => {
    const { db, raw } = makeSqliteD1();
    const created = await createChange(db, logger, { project: "@acme/api", workspace: "fix" });
    if (!created.success) throw created.error;
    const id = created.data.id;
    const column = () =>
      (
        raw.prepare("SELECT policy_absent FROM changes WHERE id = ?").get(id) as {
          policy_absent: number | null;
        }
      ).policy_absent;

    const unevaluated = await getChange(db, logger, id);
    if (!unevaluated.success) throw unevaluated.error;
    expect(unevaluated.data.policySource).toBeUndefined();

    for (const [source, stored] of [
      ["org_default", 2],
      ["none", 1],
      ["repository", 0],
    ] as const) {
      await updateChangeStatus(db, logger, id, "accepted", {
        policyAbsent: source === "none",
        policySource: source,
      });
      expect(column()).toBe(stored);
      const read = await getChange(db, logger, id);
      if (!read.success) throw read.error;
      expect(read.data.policySource).toBe(source);
      // The SI-228 flag still means "no policy at all", never "the org default".
      expect(read.data.policyAbsent).toBe(source === "none" ? true : undefined);
    }
  });

  it("is written by an evaluation run's verdict too", async () => {
    const { db } = makeSqliteD1();
    const created = await createChange(db, logger, { project: "@acme/api", workspace: "fix" });
    if (!created.success) throw created.error;
    const id = created.data.id;
    const begun = await beginEvaluationRun(db, logger, { changeId: id, runId: "run_1" });
    if (!begun.success) throw begun.error;
    const done = await finalizeEvaluationRun(db, logger, {
      changeId: id,
      runId: "run_1",
      status: "accepted",
      opts: { evalScore: 1, evalPassed: true, policyAbsent: false, policySource: "org_default" },
      evalRuns: [],
      dismissApprovals: false,
    });
    if (!done.success) throw done.error;
    const read = await getChange(db, logger, id);
    if (!read.success) throw read.error;
    expect(read.data.policySource).toBe("org_default");
  });

  it("keeps the older flag-only writers working", () => {
    expect(policyAbsentColumn({})).toBeUndefined();
    expect(policyAbsentColumn({ policyAbsent: true })).toBe(1);
    expect(policyAbsentColumn({ policyAbsent: false })).toBe(0);
    expect(policyAbsentColumn({ policyAbsent: false, policySource: "org_default" })).toBe(2);
    expect(policySourceFromColumn(null)).toBeUndefined();
    expect(policySourceFromColumn(undefined)).toBeUndefined();
    expect(policySourceFromColumn(7)).toBeUndefined();
  });
});

describe("the change page", () => {
  const change = {
    id: "chg_1",
    project: "@acme/api",
    workspace: "fix",
    status: "accepted",
    evalScore: 1,
    evalPassed: true,
    createdAt: "2026-12-01T00:00:00Z",
  };
  const render = (policySource?: PolicySource) =>
    renderToString(
      <ChangeDetailPage
        change={{ ...change, ...(policySource !== undefined ? { policySource } : {}) }}
        evalRuns={[]}
        provenance={null}
        canReview={true}
        user={null}
      />,
    );

  it("names the policy the last evaluation ran, in the shared words", () => {
    for (const source of ["repository", "org_default", "none"] as const) {
      const html = render(source);
      const label = POLICY_SOURCE_LABELS[source].replaceAll("'", "&#39;");
      expect(html).toContain(`<dd class="change-policy-source">${label}</dd>`);
      for (const other of ["repository", "org_default", "none"] as const) {
        if (other === source) continue;
        expect(html).not.toContain(POLICY_SOURCE_LABELS[other].replaceAll("'", "&#39;"));
      }
    }
  });

  it("says nothing about a change never evaluated", () => {
    expect(render()).not.toContain("change-policy-source");
  });
});

describe("the Gates on this project card", () => {
  function card(p: EvalPolicy): string {
    const html = renderToString(
      <ProjectSettingsPage
        project={{
          name: "api",
          namespace: "@acme",
          slug: "api",
          createdAt: "2026-11-01T00:00:00Z",
        }}
        isOwner={true}
        gates={projectGatesView(p)}
        importedFromGitHub={false}
        user={{ id: "usr_1", email: "ana@example.com", username: "ana" }}
      />,
    );
    const start = html.indexOf('id="gates"');
    const end = html.indexOf('<div class="card', start);
    return html.slice(start, end === -1 ? undefined : end);
  }

  it("says the org default applies, and that a repository file would replace it", () => {
    const view = projectGatesView(policy("evaluators:\n  - type: diff\n", "org_default"));
    expect(view.state === "read" && view.source).toBe("org_default");
    const html = card(policy("evaluators:\n  - type: diff\n", "org_default"));
    expect(html).toContain("Your organization&#39;s default policy");
    expect(html).toContain("replace it entirely");
    // No starter policy: this project has a policy.
    expect(html).not.toContain("The starter policy adds");
  });

  it("names the repository's file and no policy too", () => {
    expect(card(policy("evaluators:\n  - type: diff\n", "repository"))).toContain(
      "This repository&#39;s policy file",
    );
    const none: EvalPolicy = { evaluators: [{ type: "diff" }], absent: true, source: "none" };
    const html = card(none);
    expect(html).toContain("<strong>No policy</strong>");
    expect(html).toContain("The starter policy adds");
  });
});

describe("the policy check", () => {
  const project: ProjectEntry = {
    id: "prj_api",
    name: "api",
    slug: "api",
    namespace: "@ada",
    ownerId: "usr_ada",
    ownerType: "user",
    remote: "https://artifacts.example.com/repos/api",
    createdAt: "2026-12-01T00:00:00.000Z",
    visibility: "private",
  };

  async function check(): Promise<Record<string, unknown>> {
    const kv = makeFakeKV();
    await setProject(kv, project, logger);
    const app = new Hono<{ Bindings: Env; Variables: { userId?: string } }>();
    app.use("*", async (c, next) => {
      c.set("userId", "usr_ada");
      await next();
    });
    app.route("/api/projects", policyCheckRouter);
    const res = await app.fetch(
      new Request("https://stratum.test/api/projects/@ada/api/policy/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "evaluators:\n  - type: diff\n" }),
      }),
      { STATE: kv, DB: {} } as unknown as Env,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  beforeEach(() => {
    vi.mocked(loadMergePolicyCached).mockReset();
  });

  it("says which policy the project's changes meet now", async () => {
    for (const source of ["repository", "org_default", "none"] as const) {
      vi.mocked(loadMergePolicyCached).mockResolvedValueOnce(
        policy("evaluators:\n  - type: diff\n", source),
      );
      expect(await check()).toEqual({
        valid: true,
        errors: [],
        evaluators: ["diff"],
        policySource: source,
        policySourceLabel: POLICY_SOURCE_LABELS[source],
      });
    }
  });

  it("names no source when the policy that would apply can't be used", async () => {
    vi.mocked(loadMergePolicyCached).mockResolvedValueOnce({
      ...policy("evaluators:\n  - type: diff\n", "org_default"),
      configError: "The organization's default policy could not be read",
    });
    expect(await check()).toEqual({ valid: true, errors: [], evaluators: ["diff"] });
  });

  it("still answers the check when the project's policy can't be read", async () => {
    vi.mocked(loadMergePolicyCached).mockRejectedValueOnce(new Error("no token"));
    expect(await check()).toEqual({ valid: true, errors: [], evaluators: ["diff"] });
  });
});
