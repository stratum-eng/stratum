/**
 * SI-284: reading a promoted change through the API checks its pull request
 * on GitHub in the background, with the change page's throttle, so an agent
 * polling `GET /api/changes/:id` sees a merge whose webhook was lost.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/push-mirrors", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/push-mirrors")>()),
  pushMirrorMode: vi.fn(async () => "layer" as const),
}));

vi.mock("../src/github/app-auth", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/app-auth")>()),
  resolveGitHubToken: vi.fn(async () => ({ success: true, data: { token: "tok" } })),
}));

const getPullRequest = vi.fn();
vi.mock("../src/github/client", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/client")>()),
  // biome-ignore lint/complexity/useArrowFunction: Vitest 4 calls a class mock with new, which an arrow function can't take
  GitHubClient: vi.fn().mockImplementation(function () {
    return { getPullRequest };
  }),
}));

import worker from "../src/index";
import { createChange } from "../src/storage/changes";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const ORIGIN = "https://stratum.test";
const OWNER_TOKEN = fakeCredential("stratum_user_", "c".repeat(32));
const OUTSIDER_TOKEN = fakeCredential("stratum_user_", "d".repeat(32));
const PROMOTED_AT = "2026-12-01T10:00:00.000Z";

const PROJECT: ProjectEntry = {
  id: "prj_app",
  name: "app",
  slug: "app",
  namespace: "@owner",
  ownerId: "usr_owner",
  ownerType: "user",
  remote: "https://acct.artifacts.cloudflare.net/git/x/prj-app.git",
  createdAt: "2026-01-01T00:00:00.000Z",
  visibility: "private",
  sourceUrl: "https://github.com/owner/app",
  sourceProvider: "github",
};

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
/** The background work each request handed to waitUntil. */
let pending: Promise<unknown>[];

interface ChangeRead {
  change: { status: string };
}

async function read(
  id: string,
  token = OWNER_TOKEN,
): Promise<{ status: number; body: ChangeRead }> {
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/changes/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    env,
    ctx,
  );
  return { status: res.status, body: (await res.json()) as ChangeRead };
}

/** Wait for every background task started so far. */
async function settle(): Promise<void> {
  await Promise.all(pending);
}

async function change(status: "promoted" | "accepted"): Promise<string> {
  const created = await createChange(env.DB, logger, {
    project: "@owner/app",
    projectId: PROJECT.id,
    workspace: "feature",
  });
  if (!created.success) throw created.error;
  raw
    .prepare(
      "UPDATE changes SET status = ?, github_branch = ?, github_pr_number = 12, github_owner = 'owner', github_repo = 'app', github_pr_state = 'open', promoted_at = ? WHERE id = ?",
    )
    .run(status, `stratum/${created.data.id}`, PROMOTED_AT, created.data.id);
  return created.data.id;
}

beforeEach(async () => {
  vi.clearAllMocks();
  pending = [];
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = { DB: sqlite.db, STATE: makeFakeKV(), APP_URL: ORIGIN } as unknown as Env;
  for (const [id, username, token] of [
    ["usr_owner", "owner", OWNER_TOKEN],
    ["usr_outsider", "outsider", OUTSIDER_TOKEN],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(token))
      .run();
  }
  const stored = await setProject(env.STATE, PROJECT, logger);
  if (!stored.success) throw stored.error;
  getPullRequest.mockResolvedValue({
    success: true,
    data: { state: "closed", merged: true, merged_at: "2026-12-02T09:00:00Z" },
  });
});

describe("GET /api/changes/:id reconciles a promoted change (SI-284)", () => {
  it("answers with the stored status and checks GitHub in the background; the next read sees the merge", async () => {
    const id = await change("promoted");

    const first = await read(id);
    expect(first.status).toBe(200);
    expect(first.body.change.status).toBe("promoted");
    await settle();
    expect(getPullRequest).toHaveBeenCalledTimes(1);
    expect(getPullRequest).toHaveBeenCalledWith("owner", "app", 12);

    const next = await read(id);
    expect(next.body.change.status).toBe("merged");
  });

  it("asks GitHub once within the throttle, however often the change is read", async () => {
    getPullRequest.mockResolvedValue({ success: true, data: { state: "open", draft: false } });
    const id = await change("promoted");

    await read(id);
    await settle();
    await read(id);
    await read(id);
    await settle();

    expect(getPullRequest).toHaveBeenCalledTimes(1);
  });

  it("schedules nothing for a change that is not promoted", async () => {
    const id = await change("accepted");

    const res = await read(id);
    expect(res.status).toBe(200);
    await settle();

    expect(getPullRequest).not.toHaveBeenCalled();
  });

  it("checks nothing for a caller who can't read the project", async () => {
    const id = await change("promoted");

    const res = await read(id, OUTSIDER_TOKEN);
    expect(res.status).toBe(404);
    await settle();

    expect(getPullRequest).not.toHaveBeenCalled();
  });
});
