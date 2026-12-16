import { describe, expect, it, vi } from "vitest";
import { moveProjectToOrg } from "../src/services/project-move";
import {
  MOVE_CLAIM_TTL_MS,
  type MoveClaim,
  type MoveClaimStub,
  claimProjectMove,
  decideMoveClaim,
  releaseMoveClaim,
} from "../src/storage/move-claim";
import { getProjectByPath, setProject } from "../src/storage/state";
import type { CredentialBinding, Env, ProjectEntry } from "../src/types";
import { moveErrorMessage } from "../src/ui/pages/project-settings";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

const UNBOUND: CredentialBinding = { kind: "unbound" };
const ada = { userId: "usr_ada", username: "ada" };

function personalProject(): ProjectEntry {
  return {
    id: "p-api",
    name: "api",
    slug: "api",
    namespace: "@ada",
    ownerId: "usr_ada",
    ownerType: "user",
    remote: "https://acct.artifacts.cloudflare.net/git/stratum-prod/ada__api.git",
    createdAt: "2026-12-16T00:00:00.000Z",
    visibility: "public",
  };
}

/**
 * A REPO_DO binding whose objects keep their claim in memory and decide it as
 * `RepoDO.claimMove` does. `failing` makes every call throw, as an unreachable
 * object would.
 */
function fakeRepoDo(opts: { failing?: boolean } = {}) {
  const claims = new Map<string, MoveClaim>();
  const namespace = {
    idFromName: (name: string) => name,
    get: (id: string): MoveClaimStub => ({
      async claimMove(target, token) {
        if (opts.failing) throw new Error("Durable Object unreachable");
        const decision = decideMoveClaim(claims.get(id), { target, token }, Date.now());
        if ("refusedFor" in decision) return { claimed: false };
        claims.set(id, decision.claim);
        return { claimed: true };
      },
      async releaseMove(token) {
        const next = releaseMoveClaim(claims.get(id), token, Date.now());
        if (next === undefined) claims.delete(id);
        else claims.set(id, next);
      },
    }),
  };
  return { namespace, claims };
}

/** Ada (admin of acme and beta) and her project @ada/api, with a RepoDO binding. */
async function world(repoDo = fakeRepoDo()) {
  const kv = makeFakeKV();
  const { db, raw } = makeSqliteD1();
  raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run("usr_ada", "ada@example.com", "ada", "h1");
  const org = raw.prepare("INSERT INTO orgs (id, name, slug, owner_id) VALUES (?, ?, ?, ?)");
  org.run("org_acme", "Acme", "acme", "usr_ada");
  org.run("org_beta", "Beta", "beta", "usr_ada");
  const member = raw.prepare("INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)");
  member.run("org_acme", "usr_ada", "admin");
  member.run("org_beta", "usr_ada", "admin");
  raw
    .prepare(
      "INSERT INTO namespace_claims (namespace, slug, owner_id, created_at) VALUES (?, ?, ?, ?)",
    )
    .run("@ada", "api", "usr_ada", "2026-12-16T00:00:00Z");
  await setProject(kv, personalProject(), logger);
  const env = { STATE: kv, DB: db, REPO_DO: repoDo.namespace } as unknown as Env;
  return { env, kv, claims: repoDo.claims };
}

const move = (env: Env, orgSlug: string) =>
  moveProjectToOrg(env, logger, {
    project: personalProject(),
    orgSlug,
    actor: ada,
    binding: UNBOUND,
  });

describe("deciding a move claim (SI-260)", () => {
  const now = 1_000_000;
  const hold = (token: string, expiresAt = now + 1) => ({ token, expiresAt });

  it("grants a free claim for the move's TTL", () => {
    expect(decideMoveClaim(undefined, { target: "org_a", token: "t1" }, now)).toEqual({
      claim: { target: "org_a", holders: [hold("t1", now + MOVE_CLAIM_TTL_MS)] },
    });
  });

  it("refuses while another org's move holds a live claim", () => {
    const held = { target: "org_a", holders: [hold("t1")] };
    expect(decideMoveClaim(held, { target: "org_b", token: "t2" }, now)).toEqual({
      refusedFor: "org_a",
    });
  });

  it("adds a move to the same org beside the first, so a stopped move can finish", () => {
    const held = { target: "org_a", holders: [hold("t1")] };
    const decision = decideMoveClaim(held, { target: "org_a", token: "t2" }, now);
    expect("claim" in decision && decision.claim.holders.map((h) => h.token)).toEqual(["t1", "t2"]);
  });

  it("takes over a claim whose holds have all lapsed", () => {
    const lapsed = { target: "org_a", holders: [hold("t1", now)] };
    expect("claim" in decideMoveClaim(lapsed, { target: "org_b", token: "t2" }, now)).toBe(true);
  });

  it("releases only the finishing move's own hold", () => {
    const both = { target: "org_a", holders: [hold("t1"), hold("t2")] };
    const afterB = releaseMoveClaim(both, "t2", now);
    expect(afterB).toEqual({ target: "org_a", holders: [hold("t1")] });
    // Move A still holds the claim, so a move into another org is refused.
    expect(decideMoveClaim(afterB, { target: "org_b", token: "t3" }, now)).toEqual({
      refusedFor: "org_a",
    });
    expect(releaseMoveClaim(afterB, "t1", now)).toBeUndefined();
    expect(releaseMoveClaim(afterB, "unknown", now)).toEqual(afterB);
  });
});

describe("one move of a project at a time (SI-260)", () => {
  it("refuses a move into another org while a move holds the claim", async () => {
    const repoDo = fakeRepoDo();
    const { env, kv } = await world(repoDo);
    const first = await claimProjectMove(env, "p-api", "org_acme", logger);
    expect(first.status).toBe("claimed");

    const run = await move(env, "beta");
    expect(run.success).toBe(false);
    if (!run.success) {
      expect(run.error.code).toBe("MOVE_IN_PROGRESS");
      expect(run.error.statusCode).toBe(409);
    }
    const still = await getProjectByPath(kv, "@ada", "api", logger);
    expect(still.success && still.data.ownerType).toBe("user");
    expect((await getProjectByPath(kv, "@beta", "api", logger)).success).toBe(false);

    if (first.status === "claimed") await first.release();
    expect((await move(env, "beta")).success).toBe(true);
  });

  it("keeps the claim while a second move into the same org finishes first", async () => {
    const repoDo = fakeRepoDo();
    const { env } = await world(repoDo);
    const first = await claimProjectMove(env, "p-api", "org_acme", logger);
    const second = await claimProjectMove(env, "p-api", "org_acme", logger);
    expect([first.status, second.status]).toEqual(["claimed", "claimed"]);
    if (second.status === "claimed") await second.release();
    const run = await move(env, "beta");
    expect(run.success).toBe(false);
    if (!run.success) expect(run.error.code).toBe("MOVE_IN_PROGRESS");
    if (first.status === "claimed") await first.release();
    expect(repoDo.claims.size).toBe(0);
  });

  it("releases the claim when the move finishes", async () => {
    const { env, claims } = await world();
    expect((await move(env, "acme")).success).toBe(true);
    expect(claims.size).toBe(0);
  });

  it("refuses a second move from a stale copy once the first has finished", async () => {
    const { env, kv } = await world();
    expect((await move(env, "acme")).success).toBe(true);
    // The caller still holds the personal record it read before the first move.
    const run = await move(env, "beta");
    expect(run.success).toBe(false);
    if (!run.success) expect(run.error.code).toBe("ALREADY_IN_ORG");
    expect((await getProjectByPath(kv, "@beta", "api", logger)).success).toBe(false);
    const moved = await getProjectByPath(kv, "@acme", "api", logger);
    expect(moved.success && moved.data.id).toBe("p-api");
  });

  it("runs only one of two moves started together into different orgs", async () => {
    const { env, kv } = await world();
    const [a, b] = await Promise.all([move(env, "acme"), move(env, "beta")]);
    expect([a.success, b.success].filter(Boolean)).toHaveLength(1);
    const loser = a.success ? b : a;
    if (!loser.success) expect(["MOVE_IN_PROGRESS", "ALREADY_IN_ORG"]).toContain(loser.error.code);
    const atAcme = (await getProjectByPath(kv, "@acme", "api", logger)).success;
    const atBeta = (await getProjectByPath(kv, "@beta", "api", logger)).success;
    expect(atAcme !== atBeta).toBe(true);
  });

  it("refuses the move when the Durable Object can't be reached", async () => {
    const { env, kv } = await world(fakeRepoDo({ failing: true }));
    const run = await move(env, "acme");
    expect(run.success).toBe(false);
    if (!run.success) {
      expect(run.error.code).toBe("MOVE_UNAVAILABLE");
      expect(run.error.statusCode).toBe(503);
    }
    expect((await getProjectByPath(kv, "@acme", "api", logger)).success).toBe(false);
  });

  it("explains both refusals on the settings page", () => {
    expect(moveErrorMessage("MOVE_IN_PROGRESS")).toContain("already being moved");
    expect(moveErrorMessage("MOVE_UNAVAILABLE")).toContain("Try again");
  });
});
