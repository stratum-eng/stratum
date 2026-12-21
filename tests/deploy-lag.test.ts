import { beforeEach, describe, expect, it, vi } from "vitest";

const tokenMock = vi.hoisted(() => vi.fn());
vi.mock("../src/github/app-auth", () => ({ resolveGitHubToken: tokenMock }));

import {
  DEPLOY_LAG_ALERT_KEY,
  DEPLOY_LAG_ALERT_TITLE,
  checkDeployLag,
  checkMirrorLag,
  deployLagMinutes,
  mirrorLagAlertTitle,
  mirrorLagKey,
} from "../src/services/deploy-lag";
import { listIssues } from "../src/storage/issues";
import { upsertPushMirror } from "../src/storage/push-mirrors";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;
(logger.child as ReturnType<typeof vi.fn>).mockReturnValue(logger);

const NOW = new Date("2026-12-11T18:00:00.000Z");
const MINUTE = 60_000;
const DEPLOYED = "a".repeat(40);
const HEAD = "c".repeat(40);

const project: ProjectEntry = {
  id: "proj_stratum",
  name: "stratum",
  slug: "stratum",
  namespace: "@stratum",
  ownerId: "org_1",
  ownerType: "org",
  remote: "https://acct.artifacts.cloudflare.net/git/stratum__stratum.git",
  createdAt: NOW.toISOString(),
  visibility: "public",
  sourceProvider: "github",
  sourceUrl: "https://github.com/stratum-eng/stratum",
};

beforeEach(() => {
  vi.clearAllMocks();
  tokenMock.mockResolvedValue({ success: true, data: { token: "tok", source: "app" } });
});

function makeEnv(overrides: Partial<Env> = {}) {
  const { db } = makeSqliteD1();
  const kv = makeFakeKV();
  kv.store.set("project:@stratum:stratum", JSON.stringify(project));
  const env = {
    DB: db,
    STATE: kv,
    OPS_ALERT_PROJECT: "@stratum/stratum",
    DEPLOY_LAG_PROJECT: "@stratum/stratum",
    ...overrides,
  } as unknown as Env;
  return { env, kv };
}

const openAlerts = async (env: Env) => {
  const listed = await listIssues(env.DB, logger, project.name, "open", { projectId: project.id });
  return listed.success ? listed.data.filter((i) => i.title === DEPLOY_LAG_ALERT_TITLE) : [];
};

interface GitHubScript {
  compare?: { status: number; body?: unknown };
  queued?: number;
  inProgress?: number;
  runsStatus?: number;
}

/** A fake GitHub answering the compare and workflow-runs calls, recording the paths asked for. */
function fakeGitHub(script: GitHubScript) {
  const calls: string[] = [];
  const doFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok");
    if (url.pathname.includes("/compare/")) {
      const answer = script.compare ?? { status: 200, body: { status: "identical", commits: [] } };
      return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status });
    }
    if (url.pathname.endsWith("/actions/runs")) {
      if (script.runsStatus && script.runsStatus !== 200) {
        return new Response("{}", { status: script.runsStatus });
      }
      const status = url.searchParams.get("status");
      const total = status === "queued" ? (script.queued ?? 0) : (script.inProgress ?? 0);
      return new Response(JSON.stringify({ total_count: total, workflow_runs: [] }));
    }
    return new Response("not found", { status: 404 });
  });
  return { doFetch: doFetch as unknown as typeof fetch, calls };
}

/** A compare answer: production is `count` commits behind, the oldest committed `minutesAgo` ago. */
function behind(count: number, minutesAgo: number) {
  const commits = Array.from({ length: count }, (_, i) => ({
    sha: i === count - 1 ? HEAD : `${i}`.padStart(40, "b"),
    commit: {
      committer: { date: new Date(NOW.getTime() - (minutesAgo - i) * MINUTE).toISOString() },
    },
  }));
  return { status: 200, body: { status: "ahead", ahead_by: count, commits } };
}

const run = (env: Env, github: ReturnType<typeof fakeGitHub>, commit: string | null = DEPLOYED) =>
  checkDeployLag(env, logger, { commit, fetch: github.doFetch, now: () => NOW });

describe("deployLagMinutes", () => {
  it("defaults to 15 and takes a positive number", () => {
    expect(deployLagMinutes(undefined)).toBe(15);
    expect(deployLagMinutes("")).toBe(15);
    expect(deployLagMinutes("0")).toBe(15);
    expect(deployLagMinutes("-5")).toBe(15);
    expect(deployLagMinutes("soon")).toBe(15);
    expect(deployLagMinutes("30")).toBe(30);
  });
});

describe("checkDeployLag (SI-81)", () => {
  it("does nothing, and calls nobody, when DEPLOY_LAG_PROJECT is unset", async () => {
    const { env } = makeEnv({ DEPLOY_LAG_PROJECT: undefined });
    const github = fakeGitHub({});
    expect((await run(env, github)).status).toBe("skipped");
    expect(github.calls).toEqual([]);
    expect(tokenMock).not.toHaveBeenCalled();
  });

  it("skips a build that does not know its commit", async () => {
    const { env } = makeEnv();
    const github = fakeGitHub({});
    expect(await run(env, github, null)).toEqual({
      status: "skipped",
      why: "this build does not know its commit",
    });
    expect(await run(env, github, "not-a-sha")).toMatchObject({ status: "skipped" });
    expect(github.calls).toEqual([]);
  });

  it("refuses a branch name that would change the URL", async () => {
    for (const branch of ["main?x=1", "../../evil", "-rf", "a b"]) {
      const { env } = makeEnv({ DEPLOY_LAG_BRANCH: branch });
      const github = fakeGitHub({});
      expect(await run(env, github)).toMatchObject({ status: "skipped" });
      expect(github.calls).toEqual([]);
    }
  });

  it("skips a project that is missing or has no GitHub link", async () => {
    const missing = makeEnv({ DEPLOY_LAG_PROJECT: "@stratum/nope" });
    expect(await run(missing.env, fakeGitHub({}))).toMatchObject({ status: "skipped" });

    const { env, kv } = makeEnv();
    const { sourceUrl: _url, sourceProvider: _provider, ...unlinked } = project;
    kv.store.set("project:@stratum:stratum", JSON.stringify(unlinked));
    expect(await run(env, fakeGitHub({}))).toMatchObject({
      status: "skipped",
      why: "@stratum/stratum is not linked to GitHub",
    });
  });

  it("reads with the project's own credential, and skips without one", async () => {
    const { env } = makeEnv();
    await run(env, fakeGitHub({}));
    expect(tokenMock).toHaveBeenCalledWith(
      env,
      { owner: "stratum-eng", repo: "stratum", principal: { type: "org", id: "org_1" } },
      logger,
    );

    tokenMock.mockResolvedValueOnce({ success: false, error: new Error("no installation") });
    const github = fakeGitHub({});
    expect(await run(env, github)).toMatchObject({ status: "skipped" });
    expect(github.calls).toEqual([]);
  });

  it("is current when production is on main's head, with one call", async () => {
    const { env } = makeEnv();
    const github = fakeGitHub({});
    expect(await run(env, github)).toEqual({ status: "current", commit: DEPLOYED });
    expect(github.calls).toEqual([`/repos/stratum-eng/stratum/compare/${DEPLOYED}...main`]);
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("stays quiet while the lag is under the threshold", async () => {
    const { env } = makeEnv();
    const github = fakeGitHub({ compare: behind(2, 14) });
    expect(await run(env, github)).toMatchObject({ status: "behind", behindBy: 2, lagMinutes: 14 });
    expect(github.calls).toHaveLength(1);
    expect(await openAlerts(env)).toHaveLength(0);
  });

  it("waits until the lag is longer than the threshold, not equal to it", async () => {
    const { env } = makeEnv();
    expect(await run(env, fakeGitHub({ compare: behind(1, 15) }))).toMatchObject({
      status: "behind",
      lagMinutes: 15,
    });
    // A fractional setting counts in milliseconds: 0.5 minutes, 45 seconds old.
    const half = makeEnv({ DEPLOY_LAG_MINUTES: "0.5" });
    const page = behind(1, 1);
    const [first] = page.body.commits;
    if (first) first.commit.committer.date = new Date(NOW.getTime() - 45_000).toISOString();
    expect(await run(half.env, fakeGitHub({ compare: page }))).toMatchObject({
      status: "alerted",
      lagMinutes: 0,
    });
  });

  it("measures the lag from the oldest missing commit, not the newest", async () => {
    const { env } = makeEnv();
    // Oldest 40 minutes ago, newest 38 minutes later: two minutes old.
    const github = fakeGitHub({ compare: behind(39, 40), queued: 1 });
    expect(await run(env, github)).toMatchObject({ status: "deploying", behindBy: 39 });
  });

  it("waits for a queued or running push run on main before alerting", async () => {
    for (const script of [{ queued: 1 }, { inProgress: 1 }]) {
      const { env } = makeEnv();
      const github = fakeGitHub({ compare: behind(3, 30), ...script });
      expect(await run(env, github)).toMatchObject({ status: "deploying", head: HEAD });
      expect(await openAlerts(env)).toHaveLength(0);
      expect(github.calls.filter((c) => c.includes("/actions/runs"))[0]).toContain(
        "branch=main&event=push&status=queued",
      );
    }
  });

  it("alerts when production has trailed past the threshold with nothing on its way", async () => {
    const { env, kv } = makeEnv();
    const github = fakeGitHub({ compare: behind(3, 30) });
    expect(await run(env, github)).toEqual({
      status: "alerted",
      commit: DEPLOYED,
      head: HEAD,
      behindBy: 3,
      lagMinutes: 30,
    });
    const alerts = await openAlerts(env);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.body).toContain(
      "Production runs aaaaaaa, 3 commits behind main on stratum-eng/stratum (at ccccccc).",
    );
    expect(alerts[0]?.body).toContain("waited 30 minutes");
    expect(kv.store.get(DEPLOY_LAG_ALERT_KEY)).toBe(NOW.toISOString());
  });

  it("names the branch, not a commit, when GitHub lists only part of the range", async () => {
    const { env, kv } = makeEnv();
    const put = vi.spyOn(kv, "put");
    // 300 behind, one page of 250 listed: the last listed is not the head.
    const page = behind(250, 600);
    const github = fakeGitHub({ compare: { ...page, body: { ...page.body, ahead_by: 300 } } });
    expect(await run(env, github)).toMatchObject({
      status: "alerted",
      head: "main",
      behindBy: 300,
      lagMinutes: 600,
    });
    const [alert] = await openAlerts(env);
    expect(alert?.body).toContain(
      "Production runs aaaaaaa, 300 commits behind main on stratum-eng/stratum.",
    );
    expect(alert?.body).not.toContain("ccccccc");
    // The marker that closes the issue later does not expire.
    expect(put).toHaveBeenCalledWith(DEPLOY_LAG_ALERT_KEY, NOW.toISOString());
  });

  it("honours DEPLOY_LAG_MINUTES and DEPLOY_LAG_BRANCH", async () => {
    const { env } = makeEnv({ DEPLOY_LAG_MINUTES: "60", DEPLOY_LAG_BRANCH: "release/1.x" });
    const github = fakeGitHub({ compare: behind(1, 45) });
    expect(await run(env, github)).toMatchObject({ status: "behind", lagMinutes: 45 });
    expect(github.calls[0]).toBe(`/repos/stratum-eng/stratum/compare/${DEPLOYED}...release/1.x`);
  });

  it("raises again at most once an hour while the lag lasts", async () => {
    const { env, kv } = makeEnv();
    const github = fakeGitHub({ compare: behind(1, 30) });
    expect((await run(env, github)).status).toBe("alerted");
    const errorsAfterFirst = (logger.error as ReturnType<typeof vi.fn>).mock.calls.length;

    kv.store.set(DEPLOY_LAG_ALERT_KEY, new Date(NOW.getTime() - 59 * MINUTE).toISOString());
    expect((await run(env, github)).status).toBe("still-alerted");
    expect((logger.error as ReturnType<typeof vi.fn>).mock.calls.length).toBe(errorsAfterFirst);

    kv.store.set(DEPLOY_LAG_ALERT_KEY, new Date(NOW.getTime() - 61 * MINUTE).toISOString());
    expect((await run(env, github)).status).toBe("alerted");
    expect(await openAlerts(env)).toHaveLength(1);
  });

  it("claims the hourly marker before raising, and raises nothing if it cannot", async () => {
    const { env, kv } = makeEnv();
    const put = vi.spyOn(kv, "put");
    await run(env, fakeGitHub({ compare: behind(1, 30) }));
    // The marker is written before the alert is logged and filed.
    const errorCall = (logger.error as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(put.mock.invocationCallOrder[0]).toBeLessThan(errorCall ?? 0);

    const failing = makeEnv();
    vi.spyOn(failing.kv, "put").mockRejectedValueOnce(new Error("KV unavailable"));
    expect(await run(failing.env, fakeGitHub({ compare: behind(1, 30) }))).toEqual({
      status: "skipped",
      why: "the check failed",
    });
    expect(await openAlerts(failing.env)).toHaveLength(0);
  });

  it("closes its alert once production catches up", async () => {
    const { env, kv } = makeEnv();
    await run(env, fakeGitHub({ compare: behind(2, 30) }));
    expect(await openAlerts(env)).toHaveLength(1);

    expect((await run(env, fakeGitHub({}))).status).toBe("current");
    expect(await openAlerts(env)).toHaveLength(0);
    expect(kv.store.has(DEPLOY_LAG_ALERT_KEY)).toBe(false);
  });

  it("counts production ahead of the branch as current", async () => {
    const { env } = makeEnv();
    const github = fakeGitHub({
      compare: { status: 200, body: { status: "behind", commits: [] } },
    });
    expect((await run(env, github)).status).toBe("current");
  });

  it("never alerts on a GitHub error", async () => {
    for (const script of [
      { compare: { status: 404 } },
      { compare: { status: 500 } },
      { compare: behind(2, 30), runsStatus: 502 },
      { compare: { status: 200, body: { status: "ahead", ahead_by: 1, commits: [{}] } } },
    ]) {
      const { env } = makeEnv();
      expect(await run(env, fakeGitHub(script))).toMatchObject({ status: "skipped" });
      expect(await openAlerts(env)).toHaveLength(0);
    }
  });

  it("does not throw when fetch itself fails", async () => {
    const { env } = makeEnv();
    const failing = vi.fn(async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch;
    await expect(
      checkDeployLag(env, logger, { commit: DEPLOYED, fetch: failing, now: () => NOW }),
    ).resolves.toEqual({ status: "skipped", why: "the check failed" });
    expect(logger.warn).toHaveBeenCalledWith("Deploy lag check could not run", {
      error: "network down",
    });
  });
});

describe("checkMirrorLag: GitHub behind Stratum in forge mode (SI-332)", () => {
  const PUSHED = "d".repeat(40);
  const STRATUM_HEAD = "e".repeat(40);
  const TITLE = mirrorLagAlertTitle(project);

  async function withMirror(
    overrides: Partial<Env> = {},
    row: { state?: string; lastPushedSha?: string; lastPushedAt?: string; enabled?: boolean } = {},
  ) {
    const made = makeEnv(overrides);
    const saved = await upsertPushMirror(made.env.DB, logger, {
      projectId: project.id,
      namespace: project.namespace,
      slug: project.slug,
      repoOwner: "stratum-eng",
      repoName: "stratum",
      enabled: row.enabled ?? true,
      configuredBy: "usr_1",
    });
    if (!saved.success) throw saved.error;
    await made.env.DB.prepare(
      "UPDATE push_mirrors SET state = ?, last_pushed_sha = ?, last_pushed_at = ? WHERE project_id = ?",
    )
      .bind(
        row.state ?? "ok",
        row.lastPushedSha ?? PUSHED,
        row.lastPushedAt ?? new Date(NOW.getTime() - 60 * MINUTE).toISOString(),
        project.id,
      )
      .run();
    return made;
  }

  const lagAlerts = async (env: Env) => {
    const listed = await listIssues(env.DB, logger, project.name, "open", {
      projectId: project.id,
    });
    return listed.success ? listed.data.filter((i) => i.title === TITLE) : [];
  };

  const at = (minutes: number) => () => new Date(NOW.getTime() + minutes * MINUTE);
  const check = (env: Env, head: string | null, minutes = 0) =>
    checkMirrorLag(env, logger, project, { now: at(minutes), readHead: async () => head });

  it("leaves a project without a mirror alone, reading nothing", async () => {
    const { env, kv } = makeEnv();
    const readHead = vi.fn(async () => STRATUM_HEAD);
    expect(await checkMirrorLag(env, logger, project, { now: () => NOW, readHead })).toEqual({
      status: "no-mirror",
    });
    expect(readHead).not.toHaveBeenCalled();
    expect(kv.store.has(mirrorLagKey(project.id))).toBe(false);
  });

  it("leaves a disabled mirror alone", async () => {
    const { env } = await withMirror({}, { enabled: false });
    expect((await check(env, STRATUM_HEAD)).status).toBe("no-mirror");
  });

  it("raises nothing when GitHub is on Stratum's head", async () => {
    const { env, kv } = await withMirror({}, { lastPushedSha: STRATUM_HEAD });
    expect(await check(env, STRATUM_HEAD, 60)).toEqual({ status: "in-step", head: STRATUM_HEAD });
    expect(await lagAlerts(env)).toHaveLength(0);
    expect(kv.store.has(mirrorLagKey(project.id))).toBe(false);
  });

  it("stays quiet within the threshold, then raises one alert past it", async () => {
    const { env } = await withMirror();
    expect((await check(env, STRATUM_HEAD, 0)).status).toBe("behind");
    expect((await check(env, STRATUM_HEAD, 15)).status).toBe("behind");
    const raised = await check(env, STRATUM_HEAD, 16);
    expect(raised).toMatchObject({ status: "alerted", head: STRATUM_HEAD, pushed: PUSHED });
    const open = await lagAlerts(env);
    expect(open).toHaveLength(1);
    expect(open[0]?.body).toContain(STRATUM_HEAD.slice(0, 7));
    expect(open[0]?.body).toContain(PUSHED.slice(0, 7));
    expect(open[0]?.body).toContain("stratum-eng/stratum");

    // Within the hour it is left as it is; after it, raised again on the same issue.
    expect((await check(env, STRATUM_HEAD, 30)).status).toBe("still-alerted");
    expect((await check(env, STRATUM_HEAD, 80)).status).toBe("alerted");
    expect(await lagAlerts(env)).toHaveLength(1);
  });

  it("honours DEPLOY_LAG_MINUTES", async () => {
    const { env } = await withMirror({ DEPLOY_LAG_MINUTES: "5" } as Partial<Env>);
    await check(env, STRATUM_HEAD, 0);
    expect((await check(env, STRATUM_HEAD, 6)).status).toBe("alerted");
  });

  it("starts the count again when the mirror pushes, so a busy mirror never alerts", async () => {
    const { env } = await withMirror();
    await check(env, STRATUM_HEAD, 0);
    // The mirror pushes at +10, and Stratum has moved on again by then.
    await env.DB.prepare("UPDATE push_mirrors SET last_pushed_sha = ?, last_pushed_at = ?")
      .bind(STRATUM_HEAD, at(10)().toISOString())
      .run();
    const newer = "f".repeat(40);
    expect((await check(env, newer, 20)).status).toBe("behind");
    expect((await check(env, newer, 30)).status).toBe("behind");
    expect((await check(env, newer, 36)).status).toBe("alerted");
  });

  it("closes its alert once GitHub is on Stratum's head", async () => {
    const { env, kv } = await withMirror();
    await check(env, STRATUM_HEAD, 0);
    await check(env, STRATUM_HEAD, 20);
    expect(await lagAlerts(env)).toHaveLength(1);

    await env.DB.prepare("UPDATE push_mirrors SET last_pushed_sha = ?, last_pushed_at = ?")
      .bind(STRATUM_HEAD, at(25)().toISOString())
      .run();
    expect((await check(env, STRATUM_HEAD, 30)).status).toBe("in-step");
    expect(await lagAlerts(env)).toHaveLength(0);
    expect(kv.store.has(mirrorLagKey(project.id))).toBe(false);
  });

  it("leaves a failed or diverged mirror to the mirror's own alert", async () => {
    for (const state of ["failed", "diverged"]) {
      const { env } = await withMirror({}, { state });
      expect(await check(env, STRATUM_HEAD, 60)).toEqual({ status: "stopped", state });
      expect(await lagAlerts(env)).toHaveLength(0);
    }
  });

  it("closes its own alert when the mirror then fails, leaving the mirror's alert to speak", async () => {
    const { env, kv } = await withMirror();
    await check(env, STRATUM_HEAD, 0);
    await check(env, STRATUM_HEAD, 20);
    expect(await lagAlerts(env)).toHaveLength(1);

    await env.DB.prepare("UPDATE push_mirrors SET state = 'failed'").run();
    expect((await check(env, STRATUM_HEAD, 25)).status).toBe("stopped");
    expect(await lagAlerts(env)).toHaveLength(0);
    expect(kv.store.has(mirrorLagKey(project.id))).toBe(false);
  });

  it("drops a marker that raised nothing when the mirror stops", async () => {
    const { env, kv } = await withMirror();
    await check(env, STRATUM_HEAD, 0);
    expect(kv.store.has(mirrorLagKey(project.id))).toBe(true);
    await env.DB.prepare("UPDATE push_mirrors SET state = 'diverged'").run();
    expect((await check(env, STRATUM_HEAD, 5)).status).toBe("stopped");
    expect(kv.store.has(mirrorLagKey(project.id))).toBe(false);
  });

  it("closes its alert when the mirror is then disabled", async () => {
    const { env, kv } = await withMirror();
    await check(env, STRATUM_HEAD, 0);
    await check(env, STRATUM_HEAD, 20);
    expect(await lagAlerts(env)).toHaveLength(1);

    await env.DB.prepare("UPDATE push_mirrors SET enabled = 0").run();
    expect((await check(env, STRATUM_HEAD, 25)).status).toBe("no-mirror");
    expect(await lagAlerts(env)).toHaveLength(0);
    expect(kv.store.has(mirrorLagKey(project.id))).toBe(false);
  });

  it("still runs on a build that does not know its commit", async () => {
    const { env } = await withMirror();
    const readHead = vi.fn(async () => STRATUM_HEAD);
    const tick = (minutes: number) =>
      checkDeployLag(env, logger, {
        commit: null,
        fetch: fakeGitHub({}).doFetch,
        now: at(minutes),
        readHead,
      });
    expect((await tick(0)).status).toBe("skipped");
    expect((await tick(20)).status).toBe("skipped");
    expect(readHead).toHaveBeenCalledTimes(2);
    expect(await lagAlerts(env)).toHaveLength(1);
  });

  it("skips, raising nothing, when Stratum's head cannot be read", async () => {
    const { env } = await withMirror();
    expect((await check(env, null, 60)).status).toBe("skipped");
    expect(await lagAlerts(env)).toHaveLength(0);
  });

  it("never throws when the marker cannot be written", async () => {
    const { env, kv } = await withMirror();
    kv.put = vi.fn(async () => {
      throw new Error("kv down");
    }) as typeof kv.put;
    expect(await check(env, STRATUM_HEAD, 60)).toEqual({
      status: "skipped",
      why: "the check failed",
    });
    expect(await lagAlerts(env)).toHaveLength(0);
  });

  it("runs from the deploy-lag tick alongside the production check", async () => {
    const { env } = await withMirror();
    const readHead = vi.fn(async () => STRATUM_HEAD);
    const tick = (minutes: number) =>
      checkDeployLag(env, logger, {
        commit: DEPLOYED,
        fetch: fakeGitHub({}).doFetch,
        now: at(minutes),
        readHead,
      });
    // Production matches GitHub, yet GitHub trails Stratum.
    expect((await tick(0)).status).toBe("current");
    expect((await tick(20)).status).toBe("current");
    expect(readHead).toHaveBeenCalledTimes(2);
    expect(await lagAlerts(env)).toHaveLength(1);
    expect(await openAlerts(env)).toHaveLength(0);
  });
});
