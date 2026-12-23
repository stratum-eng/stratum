/**
 * SI-418: repo tokens in the local Artifacts simulator, and the fake's answers
 * to the same calls (`tests/helpers/fake-artifacts-namespace.ts`).
 *
 * The simulator case creates a read token, clones with it using real `git`,
 * revokes it and requires the next clone to be refused. Then one scenario
 * (minting, scopes, Basic and Bearer auth, another repo's token, revoking by
 * plaintext and by id, token states, TTL limits) runs against the simulator
 * and against the fake, and the two answers must be the same, call for call.
 * Git requests are compared by the HTTP status of the ref advertisement
 * (`info/refs`), which is where both refuse a token. Run with
 * `npm run test:artifacts-sim`; see README.md.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ArtifactsNamespace, ArtifactsRepo } from "../../../src/types";
import { makeFakeArtifacts } from "../../helpers/fake-artifacts-namespace";
import { type Simulator, startSimulator } from "./simulator";

let sim: Simulator;

beforeAll(async () => {
  sim = await startSimulator();
}, 60_000);

afterAll(async () => {
  await sim?.dispose();
});

/** A repo handle with the token methods the binding has and `src/types.ts` does not declare. */
type TokenRepo = ArtifactsRepo & {
  listTokens(): Promise<{ total: number; tokens: { id: string; state: string }[] }>;
  revokeToken(tokenOrId: string): Promise<boolean>;
};

interface MintedToken {
  id: string;
  plaintext: string;
  scope: string;
  expiresAt: unknown;
}

/** One place to run the scenario: the simulator or the fake. */
interface Target {
  binding: ArtifactsNamespace;
  /** The HTTP status of a ref advertisement for `service`, sent with `authorization` if given. */
  status(remote: string, service: string, authorization?: string): Promise<number>;
}

const basic = (token: string) => `Basic ${btoa(`x:${token.split("?")[0]}`)}`;
const bearer = (token: string) => `Bearer ${token}`;
const UPLOAD = "git-upload-pack";
const RECEIVE = "git-receive-pack";

async function get(binding: ArtifactsNamespace, name: string): Promise<TokenRepo> {
  return (await binding.get(name)) as TokenRepo;
}

async function errorCode(action: () => Promise<unknown>): Promise<string> {
  try {
    await action();
    return "no error";
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  }
}

/** The token scenario; answers what each step observed, for comparison. */
async function scenario(target: Target, prefix: string): Promise<Record<string, unknown>> {
  const name = `${prefix}-tokens`;
  const created = await target.binding.create(name);
  const other = await target.binding.create(`${prefix}-other`);
  const repo = await get(target.binding, name);
  const read = (await repo.createToken("read", 600)) as unknown as MintedToken;
  const write = (await repo.createToken("write", 600)) as unknown as MintedToken;
  const now = Date.now();
  const seen: Record<string, unknown> = {
    createFormat: /^art_v2_x_[0-9a-f]{40}\?expires=\d+$/.test(created.token),
    tokenFormat: /^art_v2_x_[0-9a-f]{40}\?expires=\d+$/.test(read.plaintext),
    tokenKeys: Object.keys(read).sort(),
    tokenId: /^[0-9a-z]{16}$/.test(read.id),
    tokenScopes: [read.scope, write.scope],
    expiresAtType: typeof read.expiresAt,
    expiresInTenMinutes: Math.abs(Date.parse(String(read.expiresAt)) - (now + 600_000)) < 10_000,
    expiresSuffixMatches:
      Number(read.plaintext.split("?expires=")[1]) ===
      Math.floor(Date.parse(String(read.expiresAt)) / 1000),
    readFetchBasic: await target.status(created.remote, UPLOAD, basic(read.plaintext)),
    readFetchBearer: await target.status(created.remote, UPLOAD, bearer(read.plaintext)),
    readPush: await target.status(created.remote, RECEIVE, basic(read.plaintext)),
    writePush: await target.status(created.remote, RECEIVE, basic(write.plaintext)),
    otherRepoToken: await target.status(created.remote, UPLOAD, basic(other.token)),
    noToken: await target.status(created.remote, UPLOAD),
    ttlTooShort: await errorCode(() => repo.createToken("read", 59)),
    ttlTooLong: await errorCode(() => repo.createToken("read", 31_536_001)),
    revokeEmpty: await errorCode(() => repo.revokeToken("")),
  };
  seen.revokeByPlaintext = await repo.revokeToken(read.plaintext);
  seen.readFetchAfterRevoke = await target.status(created.remote, UPLOAD, basic(read.plaintext));
  seen.revokeAgain = await repo.revokeToken(read.plaintext);
  seen.revokeById = await repo.revokeToken(write.id);
  seen.writePushAfterRevoke = await target.status(created.remote, RECEIVE, basic(write.plaintext));
  seen.revokeUnknownId = await repo.revokeToken("0123456789abcdef");
  const otherRepo = await get(target.binding, `${prefix}-other`);
  const stillLive = (await repo.createToken("read", 600)) as unknown as MintedToken;
  seen.revokeFromAnotherRepo = await otherRepo.revokeToken(stillLive.plaintext);
  const listed = (await repo.listTokens()).tokens;
  seen.statesAfterRevoke = [read.id, write.id, stillLive.id].map(
    (id) => listed.find((token) => token.id === id)?.state,
  );
  return seen;
}

describe("repo tokens in the simulator, and the fake's answers (SI-418)", () => {
  it("a read token clones; once revoked, the next clone is refused", async () => {
    const tree = await sim.workTree("tokens-push");
    const created = await sim.artifacts.create("clone-tokens");
    tree.write("README.md", "# Tokens\n");
    await tree.commit("Initial commit");
    await tree.push(created.remote, created.token);

    const repo = await get(sim.artifacts, "clone-tokens");
    const read = await repo.createToken("read", 600);
    await tree.clone(created.remote, read.plaintext, "tokens-clone-1");
    expect(await repo.revokeToken(read.plaintext)).toBe(true);
    await expect(tree.clone(created.remote, read.plaintext, "tokens-clone-2")).rejects.toThrow(
      /exited 128/,
    );
    // A fresh token still clones: the refusal was the revocation, not the repo.
    const fresh = await repo.createToken("read", 600);
    await tree.clone(created.remote, fresh.plaintext, "tokens-clone-3");
  });

  it("the fake answers every token call as the simulator does", async () => {
    const fake = makeFakeArtifacts(() => undefined);
    const simulated = await scenario(
      {
        binding: sim.artifacts,
        async status(remote, service, authorization) {
          const response = await fetch(`${remote}/info/refs?service=${service}`, {
            headers: authorization ? { Authorization: authorization } : {},
          });
          await response.arrayBuffer();
          return response.status;
        },
      },
      "sim",
    );
    const faked = await scenario(
      {
        binding: fake.binding,
        async status(remote, service, authorization) {
          const response = await fake.serve(new URL(`${remote}/info/refs?service=${service}`), {
            headers: authorization ? { Authorization: authorization } : {},
          });
          if (!response) throw new Error(`the fake does not serve ${remote}`);
          return response.status;
        },
      },
      "fake",
    );
    // The simulator's own answers, so a change in the simulator shows up here
    // and not only as a mismatch.
    expect(simulated).toMatchObject({
      createFormat: true,
      tokenFormat: true,
      tokenKeys: ["expiresAt", "id", "plaintext", "scope"],
      expiresAtType: "string",
      readFetchBasic: 200,
      readFetchBearer: 200,
      readPush: 403,
      writePush: 200,
      otherRepoToken: 401,
      revokeByPlaintext: true,
      readFetchAfterRevoke: 401,
      revokeAgain: false,
      revokeById: true,
      revokeUnknownId: false,
      revokeFromAnotherRepo: false,
      ttlTooShort: "INVALID_TTL",
      revokeEmpty: "INVALID_INPUT",
      statesAfterRevoke: ["revoked", "revoked", "active"],
    });
    expect(faked).toEqual(simulated);
  });
});
