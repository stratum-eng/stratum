/** @jsxImportSource hono/jsx */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { deploymentChangeTitles } from "../src/routes/ui";
import type { Deployment, DeploymentStatus } from "../src/storage/deployments";
import type { ProjectSecretSummary } from "../src/storage/project-secrets";
import {
  DeploymentDetailPage,
  DeploymentsPage,
  RollbackConfirmPage,
  canRollBackTo,
  deploymentStatusClass,
  deploymentStatusLabel,
  deploymentTargetLabel,
  deploymentTitle,
  formatDuration,
} from "../src/ui/pages/deployments";
import { ProjectSettingsPage } from "../src/ui/pages/project-settings";
import { createLogger } from "../src/utils/logger";

// Task 8 of the post-merge deployments feature. Three properties this suite
// exists to hold: a secret value can never reach the HTML, the Approve button
// is the approval gate's visible half (so it must not render for someone who
// cannot pass it), and a provider `reason` is attacker-influenced text.

const project = { name: "my-repo", namespace: "@alice", slug: "my-repo" };
const user = { id: "u1", email: "alice@example.com", username: "alice" };

function makeDeployment(overrides: Partial<Deployment> = {}): Deployment {
  return {
    id: "dep_1",
    projectId: "prj_1",
    project: "my-repo",
    commitSha: "abcdef1234567890abcdef1234567890abcdef12",
    name: "production",
    target: "vercel",
    attempt: 1,
    status: "succeeded",
    requestedByType: "system",
    createdAt: "2026-09-01T10:00:00.000Z",
    ...overrides,
  };
}

function renderList(deployments: Deployment[], canWrite: boolean): string {
  return renderToString(
    <DeploymentsPage project={project} deployments={deployments} canWrite={canWrite} user={user} />,
  );
}

describe("formatDuration", () => {
  it("renders an em dash when the deployment has not finished", () => {
    expect(formatDuration(undefined)).toBe("—");
  });

  it("scales from milliseconds to minutes", () => {
    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(1500)).toBe("1.5s");
    expect(formatDuration(95_000)).toBe("1m 35s");
  });
});

describe("deploymentStatusClass", () => {
  // "skipped" means nothing was configured to deploy, which is the normal state
  // of most projects — it must not borrow the failure palette.
  it("does not style skipped or superseded as failures", () => {
    expect(deploymentStatusClass("skipped")).toBe("badge-neutral");
    expect(deploymentStatusClass("superseded")).toBe("badge-neutral");
    expect(deploymentStatusClass("failed")).toBe("badge-error");
    expect(deploymentStatusClass("skipped")).not.toBe(deploymentStatusClass("failed"));
  });

  it("gives every status a class from the shared status palette", () => {
    const statuses: DeploymentStatus[] = [
      "pending_approval",
      "queued",
      "running",
      "succeeded",
      "failed",
      "superseded",
      "skipped",
    ];
    for (const status of statuses) {
      expect(deploymentStatusClass(status)).toMatch(/^badge-/);
    }
  });
});

describe("DeploymentsPage — empty state", () => {
  const html = renderList([], true);

  it("explains how to configure a deployment instead of rendering a blank table", () => {
    expect(html).not.toContain("<table");
    expect(html).toContain("No deployments yet");
    expect(html).toContain(".stratum/policy.yaml");
    expect(html).toContain("deploys:");
  });
});

describe("DeploymentsPage — actions", () => {
  it("offers Approve only on a pending_approval row", () => {
    const pending = renderList([makeDeployment({ status: "pending_approval" })], true);
    expect(pending).toContain(">Approve<");
    expect(pending).toContain('action="/api/deployments/dep_1/approve"');

    for (const status of ["queued", "running", "succeeded", "failed", "skipped"] as const) {
      expect(renderList([makeDeployment({ status })], true)).not.toContain(">Approve<");
    }
  });

  it("hides Approve from a reader who could not pass the gate", () => {
    const html = renderList([makeDeployment({ status: "pending_approval" })], false);
    expect(html).not.toContain(">Approve<");
    expect(html).not.toContain("/approve");
  });

  it("offers Retry only on a terminal row", () => {
    for (const status of ["succeeded", "failed", "superseded", "skipped"] as const) {
      const html = renderList([makeDeployment({ status })], true);
      expect(html, status).toContain(">Retry<");
      expect(html, status).toContain('action="/api/deployments/dep_1/retry"');
    }
    // A queued, running or pending row still has a future; retrying one would
    // publish the same commit twice or route around the approval gate.
    for (const status of ["queued", "running", "pending_approval"] as const) {
      expect(renderList([makeDeployment({ status })], true), status).not.toContain(">Retry<");
    }
  });

  it("hides Retry from a non-writer", () => {
    expect(renderList([makeDeployment({ status: "failed" })], false)).not.toContain(">Retry<");
  });
});

describe("DeploymentsPage — rows", () => {
  const html = renderList(
    [makeDeployment({ status: "failed", durationMs: 2500, attempt: 2 })],
    true,
  );

  it("shows status, name, target, short commit and duration", () => {
    expect(html).toContain("badge-error");
    expect(html).toContain(">Failed<");
    expect(html).toContain("production");
    expect(html).toContain("Vercel");
    expect(html).toContain("abcdef1");
    expect(html).toContain("2.5s");
    expect(html).toContain("Attempt 2");
  });

  it("links each row to its detail view", () => {
    expect(html).toContain('href="/@alice/my-repo/deployments/dep_1"');
  });
});

describe("DeploymentDetailPage", () => {
  function renderDetail(deployment: Deployment, canWrite = true): string {
    return renderToString(
      <DeploymentDetailPage
        project={project}
        deployment={deployment}
        canWrite={canWrite}
        user={user}
      />,
    );
  }

  it("escapes a reason containing HTML rather than injecting it", () => {
    const html = renderDetail(
      makeDeployment({ status: "failed", reason: '<script>alert("xss")</script>' }),
    );
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
  });

  it("escapes a log tail containing HTML", () => {
    const html = renderDetail(
      makeDeployment({ status: "failed", logTail: "<img src=x onerror=boom>" }),
    );
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
  });

  it("renders the log tail only when the caller was served one", () => {
    // The route strips `logTail` for non-writers, so the page must render
    // correctly with the field simply absent.
    const withoutTail = renderDetail(makeDeployment({ status: "failed" }), false);
    expect(withoutTail).not.toContain("Log tail");
    expect(withoutTail).not.toContain("deploy-log");

    const withTail = renderDetail(makeDeployment({ status: "failed", logTail: "boom" }));
    expect(withTail).toContain("Log tail");
    expect(withTail).toContain("boom");
  });

  it("shows the deployment URL and the full commit", () => {
    const html = renderDetail(makeDeployment({ url: "https://example.vercel.app" }));
    expect(html).toContain("https://example.vercel.app");
    expect(html).toContain("abcdef1234567890abcdef1234567890abcdef12");
  });

  it("offers Approve on a pending row and Retry on a terminal one", () => {
    expect(renderDetail(makeDeployment({ status: "pending_approval" }))).toContain(">Approve<");
    expect(renderDetail(makeDeployment({ status: "failed" }))).toContain(">Retry<");
    expect(renderDetail(makeDeployment({ status: "running" }))).not.toContain(">Retry<");
  });
});

describe("deploy pipelines in the UI (#416)", () => {
  const renderDetail = (deployment: Deployment, canWrite: boolean): string =>
    renderToString(
      <DeploymentDetailPage
        project={project}
        deployment={deployment}
        canWrite={canWrite}
        user={user}
      />,
    );

  it("shows the recorded version in the list and on the detail page", () => {
    const deployment = makeDeployment({
      target: "pipeline",
      version: "0f1e2d3c-aaaa-bbbb-cccc-000000000000",
    });
    expect(renderList([deployment], false)).toContain("0f1e2d3c-aaa");
    expect(renderDetail(deployment, false)).toContain("0f1e2d3c-aaaa-bbbb-cccc-000000000000");
  });

  it("marks a rollback, and links it to the deployment it put back", () => {
    const rollback = makeDeployment({ id: "dep_2", target: "pipeline", rollbackOf: "dep_1" });
    expect(renderList([rollback], false)).toContain(">Rollback<");
    expect(renderDetail(rollback, false)).toContain('href="/@alice/my-repo/deployments/dep_1"');
  });

  it("offers a rollback only for a deployment that was live, and only to a writer", () => {
    const link = 'href="/@alice/my-repo/deployments/dep_1/rollback"';
    expect(renderDetail(makeDeployment({ status: "succeeded" }), true)).toContain(link);
    expect(renderDetail(makeDeployment({ status: "succeeded" }), false)).not.toContain(link);
    for (const status of ["failed", "running", "queued", "pending_approval", "superseded"]) {
      const html = renderDetail(makeDeployment({ status: status as DeploymentStatus }), true);
      expect(html, status).not.toContain(link);
    }
    expect(canRollBackTo(makeDeployment({ status: "succeeded", target: "unresolved" }))).toBe(
      false,
    );
  });

  it("the rollback control is a link to a confirmation page, not a button that acts", () => {
    const html = renderDetail(makeDeployment({ status: "succeeded" }), true);
    // Nothing on the detail page posts to the rollback route.
    expect(html).not.toContain('action="/api/deployments/dep_1/rollback"');
    expect(html).not.toContain("<script");
  });

  it("offers the full log for a pipeline deployment, to a writer", () => {
    const pipeline = makeDeployment({ target: "pipeline", status: "failed" });
    expect(renderDetail(pipeline, true)).toContain('href="/api/deployments/dep_1/log"');
    expect(renderDetail(pipeline, false)).not.toContain("/api/deployments/dep_1/log");
    expect(renderDetail(makeDeployment({ status: "failed" }), true)).not.toContain(
      "/api/deployments/dep_1/log",
    );
  });

  it("explains pipelines in the empty state", () => {
    const html = renderList([], true);
    expect(html).toContain(".stratum/ci.yaml");
    expect(html).toContain("requiresApproval: true");
  });

  describe("the rollback confirmation page", () => {
    const html = renderToString(
      <RollbackConfirmPage
        project={project}
        deployment={makeDeployment({
          target: "pipeline",
          version: "ver-a",
          completedAt: "2026-09-01T10:05:00.000Z",
        })}
        user={user}
      />,
    );

    it("is a plain form that posts the confirmation to the rollback route: no JavaScript", () => {
      expect(html).toContain('method="post"');
      expect(html).toContain('action="/api/deployments/dep_1/rollback"');
      expect(html).toContain('name="confirm"');
      expect(html).toContain('value="yes"');
      expect(html).toContain('type="submit"');
      expect(html).not.toContain("<script");
      expect(html).not.toContain("onclick");
    });

    it("says what will be put back", () => {
      expect(html).toContain("abcdef1234567890abcdef1234567890abcdef12");
      expect(html).toContain("ver-a");
    });

    it("says plainly that migrations are not undone", () => {
      expect(html).toContain("Database migrations are not undone.");
      expect(html).toContain("forward-only");
    });

    it("offers a way out that does nothing", () => {
      expect(html).toContain('href="/@alice/my-repo/deployments/dep_1"');
      expect(html).toContain("Cancel");
    });
  });
});

describe("ProjectSettingsPage — deploy secrets", () => {
  const secrets: ProjectSecretSummary[] = [
    {
      name: "VERCEL_TOKEN",
      createdBy: "u1",
      updatedBy: "u1",
      createdAt: "2026-09-01T10:00:00.000Z",
      updatedAt: "2026-09-02T10:00:00.000Z",
    },
  ];
  const settingsProject = { ...project, createdAt: "2026-01-01T00:00:00.000Z" };

  function renderSettings(canManageSecrets: boolean): string {
    return renderToString(
      <ProjectSettingsPage
        project={settingsProject}
        isOwner={true}
        secrets={secrets}
        canManageSecrets={canManageSecrets}
        user={user}
      />,
    );
  }

  it("lists names and metadata but never a value", () => {
    const html = renderSettings(true);
    expect(html).toContain("VERCEL_TOKEN");
    expect(html).toContain("2026-09-02T10:00:00.000Z");
    // The add form's value field is write-only: no `value=` attribute anywhere
    // on it, because nothing in the codebase can read a stored secret back.
    expect(html).toContain('type="password"');
    expect(html).not.toMatch(/name="value"[^>]*\svalue=/);
  });

  it("offers add and delete, and nothing that could reveal a value", () => {
    const html = renderSettings(true);
    expect(html).toContain('action="/api/projects/@alice/my-repo/secrets"');
    expect(html).toContain('action="/api/projects/@alice/my-repo/secrets/VERCEL_TOKEN/delete"');
    expect(html).not.toContain("Reveal");
    expect(html).not.toContain("Show value");
  });

  it("hides the whole section from someone who may not manage secrets", () => {
    const html = renderSettings(false);
    expect(html).not.toContain("Deploy secrets");
    expect(html).not.toContain("VERCEL_TOKEN");
  });

  it("links to the deployments page", () => {
    expect(renderSettings(true)).toContain('href="/@alice/my-repo/deployments"');
  });

  it("surfaces a failed add without echoing anything the caller supplied", () => {
    const html = renderToString(
      <ProjectSettingsPage
        project={settingsProject}
        isOwner={true}
        secrets={[]}
        canManageSecrets={true}
        secretError="A secret value is required."
        user={user}
      />,
    );
    expect(html).toContain("A secret value is required.");
  });

  // A failed listing rendered as "no secrets" reads as "you have none" when the
  // truth is "we could not tell" — an admin acting on it would re-paste
  // credentials that are already stored.
  it("distinguishes a failed secret listing from an empty one", () => {
    const html = renderToString(
      <ProjectSettingsPage
        project={settingsProject}
        isOwner={true}
        secrets={[]}
        secretsUnavailable={true}
        canManageSecrets={true}
        user={user}
      />,
    );

    expect(html).not.toContain("No deploy secrets stored for this project.");
    expect(html).toContain("Could not load this project");
    expect(html).toContain("settings-help-error");
  });

  it("still says 'none stored' when the listing succeeded and was empty", () => {
    const html = renderToString(
      <ProjectSettingsPage
        project={settingsProject}
        isOwner={true}
        secrets={[]}
        canManageSecrets={true}
        user={user}
      />,
    );

    expect(html).toContain("No deploy secrets stored for this project.");
    expect(html).not.toContain("Could not load this project");
  });

  it("prefers the stored names over the error state when the listing worked", () => {
    const html = renderToString(
      <ProjectSettingsPage
        project={settingsProject}
        isOwner={true}
        secrets={secrets}
        secretsUnavailable={false}
        canManageSecrets={true}
        user={user}
      />,
    );

    expect(html).toContain("VERCEL_TOKEN");
    expect(html).not.toContain("Could not load this project");
  });
});

// SI-26: dates, titles, words for every status and target, a list that fits a
// phone, and names in place of ids.
describe("deployments read like the rest of the product (SI-26)", () => {
  const user = { users: { u1: "alice", u2: "bob" }, agents: { agt_1: "Release bot" } };

  it("puts every status in sentence case, never the wire value", () => {
    expect(deploymentStatusLabel("pending_approval")).toBe("Pending approval");
    expect(deploymentStatusLabel("superseded")).toBe("Superseded");
    const html = renderList([makeDeployment({ status: "pending_approval" })], true);
    expect(html).toContain(">Pending approval<");
    expect(html).not.toContain("pending_approval<");
    expect(html).not.toContain("pending approval");
  });

  it("names targets in words", () => {
    expect(deploymentTargetLabel("cloudflare-workers")).toBe("Cloudflare Workers");
    expect(deploymentTargetLabel("pipeline")).toBe("CI pipeline");
    expect(deploymentTargetLabel("unresolved")).toBe("No target");
    expect(deploymentTargetLabel("fly_io")).toBe("Fly io");
  });

  it("titles a deployment by what it is, and heads the page with its name", () => {
    expect(deploymentTitle({ name: "worker", target: "cloudflare-workers" })).toBe(
      "Deploy of worker to Cloudflare Workers",
    );
    expect(deploymentTitle({ name: "production", target: "pipeline" })).toBe(
      "Deploy of production through the CI pipeline",
    );
    expect(deploymentTitle({ name: "site", target: "unresolved" })).toBe("Deploy of site");
    const html = renderToString(
      <DeploymentDetailPage
        project={project}
        deployment={makeDeployment({
          name: "worker",
          target: "cloudflare-workers",
          status: "failed",
        })}
        canWrite={false}
        user={null}
      />,
    );
    expect(html).toContain(
      "<title>Deploy of worker to Cloudflare Workers — my-repo — Stratum</title>",
    );
    expect(html).toMatch(
      /<h1[^>]*><span>worker deploy<\/span><span class="badge badge-error">Failed<\/span><\/h1>/,
    );
  });

  it("shows dates in the shared format with the exact time on hover, never raw ISO", () => {
    const createdAt = "2026-09-01T10:00:00.000Z";
    const completedAt = "2026-09-01T10:01:00.000Z";
    const deployment = makeDeployment({ createdAt, completedAt });
    for (const html of [
      renderList([deployment], true),
      renderToString(
        <DeploymentDetailPage
          project={project}
          deployment={deployment}
          canWrite={true}
          user={null}
        />,
      ),
      renderToString(<RollbackConfirmPage project={project} deployment={deployment} user={null} />),
    ]) {
      expect(html).toMatch(/<time datetime="2026-09-01T10:0[01]:00\.000Z"/);
      expect(html).toContain("Sep 1, 2026");
      expect(html).toContain('title="Sep 1, 2026, 10:0');
      expect(html).not.toMatch(/>2026-09-01T/);
    }
  });

  it("lays the list out as rows that stack on a phone, not a table that runs off it", () => {
    const html = renderList([makeDeployment(), makeDeployment({ id: "dep_2" })], true);
    expect(html).not.toContain("<table");
    expect(html).toContain('class="deploy-list"');
    expect(html.match(/class="deploy-row"/g)).toHaveLength(2);
    expect(renderList([makeDeployment()], false)).toContain("deploy-list-readonly");
  });

  it("names the linked change by its title, in the list and on the detail page", () => {
    const deployment = makeDeployment({ changeId: "chg_1" });
    const list = renderToString(
      <DeploymentsPage
        project={project}
        deployments={[deployment]}
        canWrite={false}
        user={null}
        changeTitles={{ chg_1: "Move the worker to the new queue" }}
      />,
    );
    expect(list).toContain("Move the worker to the new queue");
    const detail = renderToString(
      <DeploymentDetailPage
        project={project}
        deployment={deployment}
        canWrite={false}
        user={null}
        changeTitle="Move the worker to the new queue"
      />,
    );
    expect(detail).toContain('<a href="/changes/chg_1">Move the worker to the new queue</a>');
    expect(detail).not.toContain(">chg_1<");
    // A title that could not be read still links, but never shows the id.
    const untitled = renderToString(
      <DeploymentDetailPage
        project={project}
        deployment={deployment}
        canWrite={false}
        user={null}
      />,
    );
    expect(untitled).toContain('<a href="/changes/chg_1">View the change</a>');
  });

  it("names who started and approved it, never an id or 'system'", () => {
    const merged = renderToString(
      <DeploymentDetailPage
        project={project}
        deployment={makeDeployment({ changeId: "chg_1" })}
        canWrite={false}
        user={null}
      />,
    );
    expect(merged).toContain("Automatic, after merge");
    expect(merged).not.toContain(">system<");

    const retried = renderToString(
      <DeploymentDetailPage
        project={project}
        deployment={makeDeployment({
          requestedByType: "user",
          requestedById: "u1",
          approvedBy: "u2",
        })}
        canWrite={false}
        user={null}
        names={user}
      />,
    );
    expect(retried).toContain("@alice");
    expect(retried).toContain("@bob");
    expect(retried).not.toContain(">u1<");

    const byAgent = renderToString(
      <DeploymentDetailPage
        project={project}
        deployment={makeDeployment({ requestedByType: "agent", requestedById: "agt_1" })}
        canWrite={false}
        user={null}
        names={user}
      />,
    );
    expect(byAgent).toContain("Release bot");

    const unknown = renderToString(
      <DeploymentDetailPage
        project={project}
        deployment={makeDeployment({ requestedByType: "user", requestedById: "u9" })}
        canWrite={false}
        user={null}
        names={user}
      />,
    );
    expect(unknown).toContain("unknown user");
    expect(unknown).not.toContain("u9");
  });

  it("has no inline styles", () => {
    const html = renderToString(
      <DeploymentDetailPage
        project={project}
        deployment={makeDeployment({ logTail: "boom" })}
        canWrite={true}
        user={null}
      />,
    );
    expect(html).not.toContain("style=");
  });
});

describe("deploymentChangeTitles", () => {
  const logger = createLogger({ path: "/test" });
  function dbWith(rows: Record<string, unknown>[]) {
    const calls: unknown[][] = [];
    const db = {
      prepare: () => ({
        bind: (...args: unknown[]) => {
          calls.push(args);
          return { all: async () => ({ results: rows }) };
        },
      }),
    } as unknown as D1Database;
    return { db, calls };
  }
  const row = (o: Record<string, unknown>) => ({
    id: "chg_1",
    project: "my-repo",
    project_id: "prj_1",
    workspace: "ws-queue",
    status: "merged",
    agent_id: null,
    base_sha: null,
    created_at: "2026-09-01T10:00:00.000Z",
    title: "Move the worker to the new queue",
    ...o,
  });

  it("looks the titles up in one query, once per change", async () => {
    const { db, calls } = dbWith([row({})]);
    const titles = await deploymentChangeTitles(db, logger, { id: "prj_1", name: "my-repo" }, [
      { changeId: "chg_1" },
      { changeId: "chg_1" },
      {},
    ]);
    expect(titles).toEqual({ chg_1: "Move the worker to the new queue" });
    expect(calls).toEqual([["chg_1"]]);
  });

  it("falls back to the workspace name for an untitled change", async () => {
    const { db } = dbWith([row({ title: null })]);
    expect(
      await deploymentChangeTitles(db, logger, { id: "prj_1", name: "my-repo" }, [
        { changeId: "chg_1" },
      ]),
    ).toEqual({ chg_1: "ws-queue" });
  });

  it("never names another project's change", async () => {
    const { db } = dbWith([
      row({ project_id: "prj_other" }),
      row({ id: "chg_2", project_id: null, project: "someone-else" }),
    ]);
    expect(
      await deploymentChangeTitles(db, logger, { id: "prj_1", name: "my-repo" }, [
        { changeId: "chg_1" },
        { changeId: "chg_2" },
      ]),
    ).toEqual({});
  });

  it("makes no query when nothing links a change, and survives a failed one", async () => {
    const { db, calls } = dbWith([]);
    expect(
      await deploymentChangeTitles(db, logger, { id: "prj_1", name: "my-repo" }, [{}]),
    ).toEqual({});
    expect(calls).toEqual([]);
    const broken = {
      prepare: () => {
        throw new Error("d1 down");
      },
    } as unknown as D1Database;
    expect(
      await deploymentChangeTitles(broken, logger, { id: "prj_1", name: "my-repo" }, [
        { changeId: "chg_1" },
      ]),
    ).toEqual({});
  });
});
