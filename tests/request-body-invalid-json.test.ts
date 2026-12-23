/**
 * An empty or malformed JSON body is the caller's mistake, answered `400`
 * `INVALID_BODY`, never a `500` (SI-414). `readJsonWithLimit` used to hand
 * `JSON.parse`'s throw to every route, and each route that did not catch it
 * answered `500`. These drive the whole Worker, so the auth middleware and each
 * route's own access checks run in front of the read exactly as in production.
 */
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { readJsonWithLimit } from "../src/utils/request-body";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ component: "Test" });
const ORIGIN = "https://stratum.test";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const ADMIN_TOKEN = "stratum_user_usr_admin_token";
const PROJECT_ID = "00000000-0000-4000-8000-0000000000a1";

/** Bodies a client gets wrong in how it sends JSON, before any field is read. */
const NOT_JSON: Array<[string, string]> = [
  ["an empty body", ""],
  ["whitespace only", "  \n"],
  ["a cut-off object", "{"],
  ["text that is not JSON", "not json"],
];
/** Well-formed JSON that is not the object these routes read fields from. */
const NOT_AN_OBJECT: Array<[string, string]> = [
  ["null", "null"],
  ["an array", "[]"],
  ["a number", "42"],
];

async function setup() {
  const sqlite = makeSqliteD1();
  const kv = makeFakeKV();
  const env = {
    DB: sqlite.db,
    STATE: kv,
    // Every repository call fails: a request that gets past the body read
    // reaches this and answers 502, which still proves the read let it by.
    ARTIFACTS: {
      get: async () => {
        throw new Error("Artifacts is not available in this test");
      },
    },
  } as unknown as Env;
  sqlite.raw
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .run("usr_admin", "admin@test", "admin", await hashToken(ADMIN_TOKEN));
  const org = await createOrg(env.DB, logger, "usr_admin", "Acme", "acme");
  if (!org.success) throw org.error;
  await addOrgMember(env.DB, logger, org.data.id, "usr_admin", "admin");
  kv.store.set(
    "project:@acme:app",
    JSON.stringify({
      id: PROJECT_ID,
      name: "app",
      slug: "app",
      namespace: "@acme",
      ownerId: org.data.id,
      ownerType: "org",
      visibility: "private",
      remote: "https://artifacts.test/acme-app.git",
      createdAt: new Date().toISOString(),
    }),
  );
  const session = await createSession(env.DB, "usr_admin", logger, true, {});
  if (!session.success) throw session.error;
  return { env, cookie: `stratum_session=${session.data.id}` };
}

type Auth = "token" | "session" | "none";

async function send(
  env: Env,
  auth: Auth,
  cookie: string,
  method: string,
  path: string,
  body: string,
): Promise<Response> {
  const headers = new Headers({ "Content-Type": "application/json", Origin: ORIGIN });
  if (auth === "token") headers.set("Authorization", `Bearer ${ADMIN_TOKEN}`);
  if (auth === "session") headers.set("Cookie", cookie);
  return worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body }), env, ctx);
}

async function expectInvalidBody(res: Response, sent: string): Promise<void> {
  expect(res.status).toBe(400);
  const json = (await res.json()) as { error: string; code: string };
  expect(json.code).toBe("INVALID_BODY");
  // The message is written by the server: it never quotes what was sent.
  if (sent.trim() !== "") expect(json.error).not.toContain(sent.trim());
}

/** Each route the issue names, with the credential it takes. */
const ROUTES: Array<{ name: string; method: string; path: string; auth: Auth }> = [
  { name: "POST /api/orgs", method: "POST", path: "/api/orgs", auth: "token" },
  { name: "POST /api/agents", method: "POST", path: "/api/agents", auth: "token" },
  { name: "POST /api/agent-signup", method: "POST", path: "/api/agent-signup", auth: "none" },
  { name: "POST /api/bulk-import", method: "POST", path: "/api/bulk-import", auth: "token" },
  {
    name: "POST workspace-cleanup",
    method: "POST",
    path: "/api/projects/@acme/app/workspace-cleanup",
    auth: "session",
  },
  {
    name: "POST passkey registration/verify",
    method: "POST",
    path: "/api/users/me/passkeys/registration/verify",
    auth: "session",
  },
  {
    name: "PATCH a passkey",
    method: "PATCH",
    path: "/api/users/me/passkeys/pk_missing",
    auth: "session",
  },
  {
    name: "PUT /api/orgs/:slug/security",
    method: "PUT",
    path: "/api/orgs/acme/security",
    auth: "session",
  },
  {
    name: "POST /api/workspaces/:name/commit",
    method: "POST",
    path: "/api/workspaces/ws-one/commit",
    auth: "token",
  },
  {
    name: "POST /api/workspaces/:name/commit-parts",
    method: "POST",
    path: "/api/workspaces/ws-one/commit-parts",
    auth: "token",
  },
];

describe("a body that is not JSON is a 400 INVALID_BODY, not a 500", () => {
  for (const route of ROUTES) {
    for (const [label, body] of NOT_JSON) {
      it(`${route.name}: ${label}`, async () => {
        const { env, cookie } = await setup();
        const res = await send(env, route.auth, cookie, route.method, route.path, body);
        await expectInvalidBody(res, body);
      });
    }
  }
});

describe("JSON that is not an object is a 400, not a 500", () => {
  for (const route of ROUTES) {
    for (const [label, body] of NOT_AN_OBJECT) {
      it(`${route.name}: ${label}`, async () => {
        const { env, cookie } = await setup();
        const res = await send(env, route.auth, cookie, route.method, route.path, body);
        expect(res.status).toBe(400);
      });
    }
  }
});

describe("access checks still run before the body is read", () => {
  it("POST /api/orgs without a credential is a 401, whatever the body", async () => {
    const { env, cookie } = await setup();
    for (const [, body] of NOT_JSON) {
      const res = await send(env, "none", cookie, "POST", "/api/orgs", body);
      expect(res.status).toBe(401);
    }
  });

  it("workspace-cleanup without a session is refused before the body is read", async () => {
    const { env, cookie } = await setup();
    for (const [, body] of NOT_JSON) {
      const res = await send(
        env,
        "none",
        cookie,
        "POST",
        "/api/projects/@acme/app/workspace-cleanup",
        body,
      );
      expect([401, 404]).toContain(res.status);
    }
  });

  it("passkey registration/verify without a session is a 401", async () => {
    const { env, cookie } = await setup();
    const res = await send(
      env,
      "none",
      cookie,
      "POST",
      "/api/users/me/passkeys/registration/verify",
      "{",
    );
    expect(res.status).toBe(401);
  });

  it("PUT /api/orgs/:slug/security on an org the caller is not in is a 404", async () => {
    const { env, cookie } = await setup();
    const res = await send(env, "session", cookie, "PUT", "/api/orgs/someone-else/security", "{");
    expect(res.status).toBe(404);
  });
});

describe("a route whose body is optional still takes no body", () => {
  const PATH = "/api/workspaces/@acme/app/workspaces";

  it("creating a workspace with no body gets past the read (to the repository call)", async () => {
    const { env, cookie } = await setup();
    const res = await send(env, "token", cookie, "POST", PATH, "");
    // The stubbed repository refuses the fork: the read accepted the empty body.
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "ARTIFACTS_ERROR" });
  });

  it("but a malformed body is still a 400 there", async () => {
    const { env, cookie } = await setup();
    await expectInvalidBody(await send(env, "token", cookie, "POST", PATH, "{"), "{");
  });
});

describe("readJsonWithLimit", () => {
  const ctxFor = (body: string | null, headers: Record<string, string> = {}) => {
    const request = new Request("https://x.test/", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      ...(body === null ? {} : { body }),
    });
    return {
      req: { raw: request, header: (name: string) => request.headers.get(name) ?? undefined },
    };
  };

  async function codeOf(result: unknown): Promise<{ status: number; code: string; error: string }> {
    expect(result).toBeInstanceOf(Response);
    const res = result as Response;
    const json = (await res.json()) as { code: string; error: string };
    return { status: res.status, ...json };
  }

  it("parses a valid body", async () => {
    expect(await readJsonWithLimit(ctxFor('{"a":1}'), 1024)).toEqual({ a: 1 });
  });

  it("answers an empty body, or no body at all, with a 400 INVALID_BODY", async () => {
    for (const body of ["", "   ", null]) {
      const answer = await codeOf(await readJsonWithLimit(ctxFor(body), 1024));
      expect(answer).toMatchObject({ status: 400, code: "INVALID_BODY" });
      expect(answer.error).toBe("The request body is empty: send a JSON object");
    }
  });

  it("answers malformed JSON with a 400 INVALID_BODY whose message does not quote it", async () => {
    const answer = await codeOf(await readJsonWithLimit(ctxFor('{"secret": "hunter2'), 1024));
    expect(answer).toMatchObject({ status: 400, code: "INVALID_BODY" });
    expect(answer.error).toBe("The request body is not valid JSON");
    expect(answer.error).not.toContain("hunter2");
  });

  it("still answers an oversized body with a 413 PAYLOAD_TOO_LARGE", async () => {
    const big = JSON.stringify({ a: "x".repeat(2048) });
    const answer = await codeOf(await readJsonWithLimit(ctxFor(big), 1024));
    expect(answer).toMatchObject({ status: 413, code: "PAYLOAD_TOO_LARGE" });
  });

  it("checks the size before the JSON: an oversized malformed body is a 413", async () => {
    const answer = await codeOf(await readJsonWithLimit(ctxFor(`{${"x".repeat(2048)}`), 1024));
    expect(answer.status).toBe(413);
  });

  it("returns null, arrays and numbers as they are unless the route asks for an object", async () => {
    expect(await readJsonWithLimit(ctxFor("null"), 1024)).toBeNull();
    expect(await readJsonWithLimit(ctxFor("[1]"), 1024)).toEqual([1]);
    expect(await readJsonWithLimit(ctxFor("7"), 1024)).toBe(7);
  });

  it("with requireObject, answers null, an array, a string or a number with a 400 INVALID_BODY", async () => {
    for (const body of ["null", "[]", '"text"', "7", "true"]) {
      const answer = await codeOf(
        await readJsonWithLimit(ctxFor(body), 1024, undefined, { requireObject: true }),
      );
      expect(answer).toMatchObject({ status: 400, code: "INVALID_BODY" });
      expect(answer.error).toBe("The request body must be a JSON object");
    }
    expect(
      await readJsonWithLimit(ctxFor('{"a":1}'), 1024, undefined, { requireObject: true }),
    ).toEqual({ a: 1 });
  });

  it("with allowEmpty, reads an empty body as {} but still refuses malformed JSON", async () => {
    for (const body of ["", " \n", null]) {
      expect(await readJsonWithLimit(ctxFor(body), 1024, undefined, { allowEmpty: true })).toEqual(
        {},
      );
    }
    const answer = await codeOf(
      await readJsonWithLimit(ctxFor("{"), 1024, undefined, { allowEmpty: true }),
    );
    expect(answer).toMatchObject({ status: 400, code: "INVALID_BODY" });
    expect(
      await readJsonWithLimit(ctxFor("null"), 1024, undefined, { allowEmpty: true }),
    ).toBeNull();
  });
});
