import { beforeEach, describe, expect, it, vi } from "vitest";

const tokenMock = vi.hoisted(() => vi.fn());
vi.mock("../src/github/app-auth", () => ({ resolveGitHubToken: tokenMock }));

import {
  DEPLOYED_NOTES_KEY,
  DEPLOYED_NOTE_PREFIX,
  MAX_COMPARE_PAGES,
  MAX_NOTES_PER_TICK,
  changesMergedAt,
  deployedNote,
  noteDeployedChanges,
} from "../src/services/deployed-notes";
import { addComment, addCommentUnlessPrefixed, listComments } from "../src/storage/change-reviews";
import { createChange, updateChangeStatus } from "../src/storage/changes";
import { insertEvent } from "../src/storage/events";
import { SYSTEM_AUTHOR_ID } from "../src/storage/issues";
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

const PREVIOUS = "a".repeat(40);
const CURRENT = "c".repeat(40);
const sha = (n: number) => `${n}`.padStart(40, "b");

const project: ProjectEntry = {
  id: "proj_stratum",
  name: "stratum",
  slug: "stratum",
  namespace: "@stratum",
  ownerId: "org_1",
  ownerType: "org",
  remote: "https://acct.artifacts.cloudflare.net/git/stratum__stratum.git",
  createdAt: "2026-12-17T00:00:00.000Z",
  visibility: "public",
  sourceProvider: "github",
  sourceUrl: "https://github.com/stratum-eng/stratum",
};

beforeEach(() => {
  vi.clearAllMocks();
  tokenMock.mockResolvedValue({ success: true, data: { token: "tok", source: "app" } });
});

function makeEnv(overrides: Partial<Env> = {}, lastSeen: string | null = PREVIOUS) {
  const { db } = makeSqliteD1();
  const kv = makeFakeKV();
  kv.store.set("project:@stratum:stratum", JSON.stringify(project));
  if (lastSeen) kv.store.set(DEPLOYED_NOTES_KEY, lastSeen);
  const env = {
    DB: db,
    STATE: kv,
    DEPLOY_LAG_PROJECT: "@stratum/stratum",
    ...overrides,
  } as unknown as Env;
  return { env, kv };
}

/** A fake GitHub answering the compare call, recording the paths asked for. */
function fakeGitHub(compare: { status: number; body?: unknown }, repoStatus = 404) {
  const calls: string[] = [];
  const doFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok");
    if (url.pathname.includes("/compare/")) {
      return new Response(JSON.stringify(compare.body ?? {}), { status: compare.status });
    }
    if (url.pathname === "/repos/stratum-eng/stratum") {
      return new Response(JSON.stringify({ full_name: "stratum-eng/stratum" }), {
        status: repoStatus,
      });
    }
    return new Response("not found", { status: 404 });
  });
  return { doFetch: doFetch as unknown as typeof fetch, calls };
}

/** A fake GitHub compare that pages `shas` 100 at a time, as GitHub does. */
function pagedGitHub(shas: string[]) {
  const calls: string[] = [];
  const doFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    const page = Number(url.searchParams.get("page"));
    const per = Number(url.searchParams.get("per_page"));
    const commits = shas.slice((page - 1) * per, page * per).map((s) => ({ sha: s }));
    return new Response(JSON.stringify({ status: "ahead", total_commits: shas.length, commits }), {
      status: 200,
    });
  });
  return { doFetch: doFetch as unknown as typeof fetch, calls };
}

const ahead = (shas: string[]) => ({
  status: 200,
  body: { status: "ahead", ahead_by: shas.length, commits: shas.map((s) => ({ sha: s })) },
});

/** A change merged in Stratum at `commit`, with its `change.merged` event. */
async function mergedChange(env: Env, commit: string, status: "merged" | "reverted" = "merged") {
  const created = await createChange(env.DB, logger, {
    project: project.name,
    projectId: project.id,
    workspace: `ws-${commit.slice(0, 6)}`,
  });
  if (!created.success) throw created.error;
  const id = created.data.id;
  await updateChangeStatus(env.DB, logger, id, status);
  await insertEvent(env.DB, logger, {
    type: "change.merged",
    project: project.name,
    projectId: project.id,
    actorType: "user",
    actorId: "usr_1",
    payload: { changeId: id, commit },
  });
  return id;
}

const notes = async (env: Env, changeId: string) => {
  const listed = await listComments(env.DB, logger, changeId);
  if (!listed.success) throw listed.error;
  return listed.data.filter((c) => c.body.startsWith(DEPLOYED_NOTE_PREFIX));
};

const run = (env: Env, github: ReturnType<typeof fakeGitHub>, commit: string | null = CURRENT) =>
  noteDeployedChanges(env, logger, { commit, fetch: github.doFetch });

describe("deployedNote", () => {
  it("names the commit, links it, and says when it went live when that is known", () => {
    expect(deployedNote({ commit: CURRENT, owner: "o", repo: "r" })).toBe(
      `${DEPLOYED_NOTE_PREFIX} in commit [\`ccccccc\`](https://github.com/o/r/commit/${CURRENT}).`,
    );
    expect(
      deployedNote({ commit: CURRENT, owner: "o", repo: "r", deployedAt: "2026-12-17T04:00:00Z" }),
    ).toContain("It went live at 2026-12-17T04:00:00Z.");
  });
});

describe("noteDeployedChanges (SI-296)", () => {
  it("does nothing, and calls nobody, when DEPLOY_LAG_PROJECT is unset", async () => {
    const { env, kv } = makeEnv({ DEPLOY_LAG_PROJECT: undefined });
    const github = fakeGitHub(ahead([]));
    expect((await run(env, github)).status).toBe("skipped");
    expect(github.calls).toEqual([]);
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(PREVIOUS);
  });

  it("skips a build that does not know its commit", async () => {
    const { env } = makeEnv();
    const github = fakeGitHub(ahead([]));
    expect(await run(env, github, null)).toEqual({
      status: "skipped",
      why: "this build does not know its commit",
    });
    expect(await run(env, github, "not-a-sha")).toMatchObject({ status: "skipped" });
    expect(github.calls).toEqual([]);
  });

  it("only records the commit on its first run, with nothing to measure from", async () => {
    const { env, kv } = makeEnv({}, null);
    const id = await mergedChange(env, CURRENT);
    const github = fakeGitHub(ahead([CURRENT]));
    expect(await run(env, github)).toEqual({ status: "recorded", commit: CURRENT });
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(CURRENT);
    expect(github.calls).toEqual([]);
    expect(await notes(env, id)).toEqual([]);
  });

  it("calls nobody while the build is the one it saw last", async () => {
    const { env } = makeEnv({}, CURRENT);
    const github = fakeGitHub(ahead([]));
    expect(await run(env, github)).toEqual({ status: "unchanged", commit: CURRENT });
    expect(github.calls).toEqual([]);
    expect(tokenMock).not.toHaveBeenCalled();
  });

  it("notes every change merged in the new range once, and none outside it", async () => {
    const { env, kv } = makeEnv({
      CF_VERSION_METADATA: { id: "v1", tag: "", timestamp: "2026-12-17T04:00:00Z" },
    });
    const first = await mergedChange(env, sha(1));
    const second = await mergedChange(env, CURRENT);
    const older = await mergedChange(env, PREVIOUS);
    const github = fakeGitHub(ahead([sha(1), sha(2), CURRENT]));

    const outcome = await run(env, github);
    expect(outcome).toMatchObject({ status: "noted", previous: PREVIOUS, remaining: 0 });
    expect(outcome.status === "noted" && [...outcome.noted].sort()).toEqual([first, second].sort());
    expect(github.calls).toEqual([
      `/repos/stratum-eng/stratum/compare/${PREVIOUS}...${CURRENT}?per_page=100&page=1`,
    ]);
    for (const id of [first, second]) {
      const posted = await notes(env, id);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({ authorType: "agent", authorId: SYSTEM_AUTHOR_ID });
      expect(posted[0]?.body).toContain(`commit/${CURRENT}`);
      expect(posted[0]?.body).toContain("It went live at 2026-12-17T04:00:00Z.");
    }
    expect(await notes(env, older)).toEqual([]);
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(CURRENT);

    // The same range again (the key put back) posts nothing twice.
    kv.store.set(DEPLOYED_NOTES_KEY, PREVIOUS);
    const again = await run(env, github);
    expect(again).toMatchObject({ status: "noted", noted: [] });
    expect(await notes(env, first)).toHaveLength(1);
  });

  it("reads every page of a long range, and matches more commits than one query binds", async () => {
    const { env, kv } = makeEnv();
    const shas = Array.from({ length: 250 }, (_, i) => sha(i + 1));
    const early = await mergedChange(env, shas[3] as string);
    const late = await mergedChange(env, shas[245] as string);
    const github = pagedGitHub([...shas, CURRENT]);
    const outcome = await run(env, github);
    expect(outcome.status === "noted" && [...outcome.noted].sort()).toEqual([early, late].sort());
    expect(github.calls.map((c) => new URLSearchParams(c.split("?")[1]).get("page"))).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(CURRENT);
  });

  it("stops at the page cap and warns, noting what it read", async () => {
    const { env } = makeEnv();
    const shas = Array.from({ length: MAX_COMPARE_PAGES * 100 + 5 }, (_, i) => sha(i + 1));
    const first = await mergedChange(env, shas[0] as string);
    const beyond = await mergedChange(env, shas.at(-1) as string);
    const github = pagedGitHub(shas);
    const outcome = await run(env, github);
    expect(outcome).toMatchObject({ status: "noted", noted: [first] });
    expect(github.calls).toHaveLength(MAX_COMPARE_PAGES);
    expect(await notes(env, beyond)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "Deployed-change notes read only part of a long range",
      expect.objectContaining({ listed: MAX_COMPARE_PAGES * 100 }),
    );
  });

  it("does nothing on a change.merged event outside the range", async () => {
    const { env } = makeEnv();
    const github = pagedGitHub([CURRENT]);
    expect(await run(env, github)).toMatchObject({ status: "noted", noted: [], remaining: 0 });
  });

  it("does not note a change reverted after its merge", async () => {
    const { env } = makeEnv();
    const reverted = await mergedChange(env, sha(1), "reverted");
    const github = fakeGitHub(ahead([sha(1), CURRENT]));
    expect(await run(env, github)).toMatchObject({ status: "noted", noted: [] });
    expect(await notes(env, reverted)).toEqual([]);
  });

  it("notes nothing on a rollback, and measures the next deploy from it", async () => {
    const { env, kv } = makeEnv({}, CURRENT);
    const id = await mergedChange(env, CURRENT);
    const github = fakeGitHub({ status: 200, body: { status: "behind", commits: [] } });
    expect(await run(env, github, PREVIOUS)).toEqual({
      status: "rolled-back",
      commit: PREVIOUS,
      previous: CURRENT,
    });
    expect(await notes(env, id)).toEqual([]);
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(PREVIOUS);
  });

  it("moves past a stored commit GitHub can't compare when it can still read the repository", async () => {
    for (const status of [404, 422]) {
      vi.mocked(logger.warn).mockClear();
      const { env, kv } = makeEnv();
      const id = await mergedChange(env, CURRENT);
      const github = fakeGitHub({ status }, 200);
      expect(await run(env, github)).toEqual({
        status: "rebased",
        commit: CURRENT,
        previous: PREVIOUS,
      });
      expect(github.calls.at(-1)).toBe("/repos/stratum-eng/stratum");
      expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(CURRENT);
      expect(await notes(env, id)).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        "Deployed-change notes moved past a range GitHub can't compare",
        expect.objectContaining({ status }),
      );
    }
  });

  it("keeps the stored commit on a 404 when the repository can't be read either", async () => {
    const { env, kv } = makeEnv();
    const github = fakeGitHub({ status: 404 }, 404);
    expect(await run(env, github)).toEqual({
      status: "skipped",
      why: "GitHub compare answered 404",
    });
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(PREVIOUS);
    expect(logger.warn).toHaveBeenCalledWith(
      "Deployed-change notes could not compare; retrying next tick",
      expect.objectContaining({ status: 404 }),
    );
  });

  it("keeps the stored commit when a change can't be read, so the next tick retries it", async () => {
    const { env, kv } = makeEnv();
    await mergedChange(env, CURRENT);
    const github = fakeGitHub(ahead([CURRENT]));
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((query: string) => {
      if (query.startsWith("SELECT * FROM changes WHERE id")) throw new Error("D1 down");
      return prepare(query);
    });
    expect(await run(env, github)).toEqual({ status: "skipped", why: "the check failed" });
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(PREVIOUS);
  });

  it("keeps the last commit when GitHub's compare fails, so the next tick retries", async () => {
    const { env, kv } = makeEnv();
    await mergedChange(env, CURRENT);
    const github = fakeGitHub({ status: 502 });
    expect(await run(env, github)).toEqual({
      status: "skipped",
      why: "GitHub compare answered 502",
    });
    expect(github.calls).toHaveLength(1);
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(PREVIOUS);
  });

  it("skips with no GitHub credential, a missing project, or one not linked to GitHub", async () => {
    tokenMock.mockResolvedValueOnce({ success: false, error: new Error("no app") });
    const { env } = makeEnv();
    const github = fakeGitHub(ahead([CURRENT]));
    expect(await run(env, github)).toEqual({
      status: "skipped",
      why: "no GitHub credential: no app",
    });

    const missing = makeEnv({ DEPLOY_LAG_PROJECT: "@nobody/nothing" });
    expect(await run(missing.env, github)).toEqual({
      status: "skipped",
      why: "@nobody/nothing was not found",
    });

    const unlinked = makeEnv();
    unlinked.kv.store.set(
      "project:@stratum:stratum",
      JSON.stringify({ ...project, sourceProvider: undefined, sourceUrl: undefined }),
    );
    expect(await run(unlinked.env, github)).toEqual({
      status: "skipped",
      why: "@stratum/stratum is not linked to GitHub",
    });
    expect(github.calls).toEqual([]);
  });

  it("notes at most a tick's worth and keeps the last commit until the rest are noted", async () => {
    const { env, kv } = makeEnv();
    const shas = Array.from({ length: MAX_NOTES_PER_TICK + 2 }, (_, i) => sha(i + 1));
    for (const s of shas) await mergedChange(env, s);
    const github = fakeGitHub(ahead([...shas, CURRENT]));

    const first = await run(env, github);
    expect(first).toMatchObject({ status: "noted", remaining: 2 });
    expect(first.status === "noted" && first.noted).toHaveLength(MAX_NOTES_PER_TICK);
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(PREVIOUS);

    const second = await run(env, github);
    expect(second).toMatchObject({ status: "noted", remaining: 0 });
    expect(second.status === "noted" && second.noted).toHaveLength(2);
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(CURRENT);
  });

  it("leaves a change alone that a system note already marks deployed", async () => {
    const { env } = makeEnv();
    const id = await mergedChange(env, CURRENT);
    await addComment(env.DB, logger, {
      changeId: id,
      authorType: "agent",
      authorId: SYSTEM_AUTHOR_ID,
      body: `${DEPLOYED_NOTE_PREFIX} in commit earlier.`,
    });
    const github = fakeGitHub(ahead([CURRENT]));
    expect(await run(env, github)).toMatchObject({ status: "noted", noted: [] });
    expect(await notes(env, id)).toHaveLength(1);
  });

  it("does not note a change of another project, or one that no longer exists", async () => {
    const { env } = makeEnv();
    const created = await createChange(env.DB, logger, {
      project: "other",
      projectId: "proj_other",
      workspace: "ws-other",
    });
    if (!created.success) throw created.error;
    await updateChangeStatus(env.DB, logger, created.data.id, "merged");
    for (const changeId of [created.data.id, "chg_gone"]) {
      await insertEvent(env.DB, logger, {
        type: "change.merged",
        project: project.name,
        projectId: project.id,
        actorType: "user",
        payload: { changeId, commit: CURRENT },
      });
    }
    const github = fakeGitHub(ahead([CURRENT]));
    expect(await run(env, github)).toMatchObject({ status: "noted", noted: [], remaining: 0 });
    expect(await notes(env, created.data.id)).toEqual([]);
  });

  it("does not take a person's comment for the note", async () => {
    const { env } = makeEnv();
    const id = await mergedChange(env, CURRENT);
    await addComment(env.DB, logger, {
      changeId: id,
      authorType: "user",
      authorId: "usr_1",
      body: `${DEPLOYED_NOTE_PREFIX}? Not yet, I think.`,
    });
    const github = fakeGitHub(ahead([CURRENT]));
    expect(await run(env, github)).toMatchObject({ status: "noted", noted: [id] });
  });

  it("reports skipped, and keeps the last commit, when storage fails part way", async () => {
    const { env, kv } = makeEnv();
    await mergedChange(env, CURRENT);
    const github = fakeGitHub(ahead([CURRENT]));
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((query: string) => {
      if (query.startsWith("INSERT INTO change_comments")) throw new Error("D1 down");
      return prepare(query);
    });
    expect(await run(env, github)).toEqual({ status: "skipped", why: "the check failed" });
    expect(kv.store.get(DEPLOYED_NOTES_KEY)).toBe(PREVIOUS);
  });
});

describe("changesMergedAt", () => {
  it("matches commits case-blind, newest merge first, each change once, ignoring bad rows", async () => {
    const { env } = makeEnv();
    const a = await mergedChange(env, sha(1));
    await insertEvent(env.DB, logger, {
      type: "change.merged",
      project: project.name,
      projectId: project.id,
      actorType: "user",
      payload: { changeId: a, commit: sha(1).toUpperCase() },
    });
    await insertEvent(env.DB, logger, {
      type: "change.merged",
      project: project.name,
      projectId: project.id,
      actorType: "user",
      payload: { changeId: 7, commit: sha(1) },
    });
    await env.DB.prepare(
      "INSERT INTO events (id, type, project, project_id, actor_type, payload, status, attempts, created_at) VALUES ('evt_bad', 'change.merged', 'stratum', 'proj_stratum', 'user', 'not json', 'processed', 0, '2026-12-17T00:00:00Z')",
    ).run();
    await env.DB.prepare(
      "INSERT INTO events (id, type, project, project_id, actor_type, payload, status, attempts, created_at) VALUES ('evt_null', 'change.merged', 'stratum', 'proj_stratum', 'user', 'null', 'processed', 0, '2026-12-17T00:00:00Z')",
    ).run();
    await insertEvent(env.DB, logger, {
      type: "change.merged",
      project: "other",
      projectId: "proj_other",
      actorType: "user",
      payload: { changeId: "chg_other", commit: sha(1) },
    });
    expect(await changesMergedAt(env.DB, project.id, new Set([sha(1)]))).toEqual([
      { changeId: a, commit: sha(1) },
    ]);
  });
});

describe("changesMergedAt and merges made on GitHub (SI-283)", () => {
  it("leaves out a change whose pull request merged on GitHub", async () => {
    const { env } = makeEnv();
    const created = await createChange(env.DB, logger, {
      project: project.name,
      projectId: project.id,
      workspace: "ws-github",
    });
    if (!created.success) throw created.error;
    const onGitHub = created.data.id;
    await updateChangeStatus(env.DB, logger, onGitHub, "merged");
    const inserted = await insertEvent(env.DB, logger, {
      type: "change.merged",
      project: project.name,
      projectId: project.id,
      actorType: "system",
      payload: { changeId: onGitHub, commit: sha(2), via: "github" },
    });
    expect(inserted.success).toBe(true);
    expect(await changesMergedAt(env.DB, project.id, new Set([sha(2)]))).toEqual([]);
  });
});

describe("addCommentUnlessPrefixed", () => {
  it("adds once per author and prefix, even when called twice at the same time", async () => {
    const { env } = makeEnv();
    const id = await mergedChange(env, CURRENT);
    const opts = {
      changeId: id,
      authorType: "agent" as const,
      authorId: SYSTEM_AUTHOR_ID,
      body: `${DEPLOYED_NOTE_PREFIX} in commit x.`,
      prefix: DEPLOYED_NOTE_PREFIX,
    };
    const [a, b] = await Promise.all([
      addCommentUnlessPrefixed(env.DB, logger, opts),
      addCommentUnlessPrefixed(env.DB, logger, opts),
    ]);
    expect([a.success && a.data, b.success && b.data].sort()).toEqual([false, true]);
    expect(await notes(env, id)).toHaveLength(1);
    const other = await addCommentUnlessPrefixed(env.DB, logger, { ...opts, authorId: "usr_1" });
    expect(other.success && other.data).toBe(true);
    const sameIdAsUser = await addCommentUnlessPrefixed(env.DB, logger, {
      ...opts,
      authorType: "user",
    });
    expect(sameIdAsUser.success && sameIdAsUser.data).toBe(true);
  });

  it("returns the storage error", async () => {
    const { env } = makeEnv();
    vi.spyOn(env.DB, "prepare").mockImplementation(() => {
      throw new Error("D1 down");
    });
    const result = await addCommentUnlessPrefixed(env.DB, logger, {
      changeId: "chg_x",
      authorType: "agent",
      authorId: SYSTEM_AUTHOR_ID,
      body: "b",
      prefix: "b",
    });
    expect(result.success).toBe(false);
  });
});
