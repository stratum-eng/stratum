import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types";

/**
 * SI-387: the settings page's token form and key rotation send the same
 * security notice as the JSON API, to the account's own address, and never
 * with the token in it. Storage is stubbed the way settings-tokens-ui.test.tsx
 * stubs it; the notice itself runs for real against an in-memory KV.
 */

vi.mock("../src/storage/audit", () => ({ recordAudit: vi.fn(async () => ({ success: true })) }));
vi.mock("../src/storage/api-tokens", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/storage/api-tokens")>()),
  createApiToken: vi.fn(),
  listApiTokens: vi.fn(async () => ({ success: true, data: [] })),
  revokeApiToken: vi.fn(),
}));
vi.mock("../src/storage/users", () => ({
  getUser: vi.fn(async (_db: unknown, userId: string) =>
    userId === "usr_1"
      ? {
          success: true,
          data: {
            id: "usr_1",
            email: "alice@example.com",
            username: "alice",
            tokenHash: "hash",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        }
      : { success: false, error: { message: "not found" } },
  ),
  rotateUserToken: vi.fn(),
  disableLegacyToken: vi.fn(async () => ({ success: true, data: undefined })),
}));
vi.mock("../src/storage/agents", () => ({
  listAgents: vi.fn(async () => ({ success: true, data: [] })),
  getAgent: vi.fn(),
  createAgent: vi.fn(),
  deleteAgent: vi.fn(),
}));

import { uiRouter } from "../src/routes/ui";
import { createApiToken } from "../src/storage/api-tokens";
import { rotateUserToken } from "../src/storage/users";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";

const PLAINTEXT = fakeCredential("stratum_user_", "feed1234feed1234feed1234feed1234");
const ROTATED = fakeCredential("stratum_user_", "beef5678beef5678beef5678beef5678");

interface SentEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** The n-th sent email, failing the test when there is none. */
function nth<T>(list: T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new Error(`no email at ${index}`);
  return item;
}

let sent: SentEmail[];
let send: ReturnType<typeof vi.fn>;
let env: Env;

function post(path: string, form: Record<string, string>): Promise<Response> {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", async (c, next) => {
    c.set("userId", "usr_1");
    c.set("authVia", "session");
    await next();
  });
  app.route("/", uiRouter);
  return Promise.resolve(
    app.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "CF-IPCountry": "CA",
          "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
        },
        body: new URLSearchParams(form).toString(),
      }),
      env,
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  sent = [];
  send = vi.fn(async (message: SentEmail) => {
    sent.push(message);
  });
  env = {
    DB: {},
    STATE: makeFakeKV(),
    EMAIL: { send },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
    APP_URL: "https://app.stratum.test",
  } as unknown as Env;
  vi.mocked(createApiToken).mockResolvedValue({
    success: true,
    data: {
      token: {
        id: "tok_new",
        name: "deploy",
        tokenPrefix: "stratum_user_feed1234",
        scope: "read_write",
        createdAt: "2026-12-22T00:00:00.000Z",
        expiresAt: "2027-03-22T00:00:00.000Z",
      },
      plaintext: PLAINTEXT,
    },
  } as never);
  vi.mocked(rotateUserToken).mockResolvedValue({ success: true, data: ROTATED } as never);
});

describe("POST /settings/tokens", () => {
  it("emails the owner about the new token, without the token", async () => {
    const res = await post("/settings/tokens", {
      name: "deploy",
      scope: "read_write",
      expiresInDays: "90",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(PLAINTEXT);
    expect(sent).toHaveLength(1);
    const email = nth(sent, 0);
    expect(email.to).toBe("alice@example.com");
    expect(email.text).toContain("Token name: deploy");
    expect(email.text).toContain("Expires: 2027-03-22");
    expect(email.text).toContain("Country (from the IP address): CA");
    expect(email.text).toContain("Browser: Firefox");
    expect(email.text).toContain("https://app.stratum.test/settings#tokens");
    for (const part of [email.subject, email.text, email.html]) {
      expect(part).not.toContain(PLAINTEXT);
      expect(part).not.toContain("feed1234feed1234");
    }
  });

  it("still shows the new token when the email fails", async () => {
    send.mockRejectedValue(new Error("mail service down"));
    const res = await post("/settings/tokens", { name: "deploy" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(PLAINTEXT);
  });
});

describe("POST /settings/rotate-token", () => {
  it("emails the owner that the account key was replaced, without the key", async () => {
    const res = await post("/settings/rotate-token", {});
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(nth(sent, 0).subject).toBe("Your Stratum account API key was replaced");
    expect(nth(sent, 0).text).toContain("https://app.stratum.test/settings#legacy-key");
    for (const part of [nth(sent, 0).subject, nth(sent, 0).text, nth(sent, 0).html]) {
      expect(part).not.toContain(ROTATED);
    }
  });
});
