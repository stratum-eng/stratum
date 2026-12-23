/**
 * The one email about a paused webhook (SI-384, SI-419): it goes to the
 * webhook's creator only when their change emails are on, once per call, and
 * names the receiver's host, never its full URL or signing secret.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getChangeNotificationPrefs } from "../src/services/change-notifications";
import { emailWebhookPaused } from "../src/services/webhook-paused-email";
import { getUser } from "../src/storage/users";
import type { Env, ProjectEntry, User } from "../src/types";
import { canWriteProject } from "../src/utils/authz";
import type { Logger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";

vi.mock("../src/services/change-notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/change-notifications")>()),
  getChangeNotificationPrefs: vi.fn(),
}));
vi.mock("../src/storage/users", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/storage/users")>()),
  getUser: vi.fn(),
}));
vi.mock("../src/utils/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/authz")>()),
  canWriteProject: vi.fn(),
}));

const prefs = vi.mocked(getChangeNotificationPrefs);
const user = vi.mocked(getUser);
const canWrite = vi.mocked(canWriteProject);

const SECRET = fakeCredential("whsec_", "9f8e".repeat(8));
const URL_TOKEN = fakeCredential("tok_live_", "a1".repeat(8));
const CREATOR: User = {
  id: "user-creator",
  email: "creator@example.com",
  username: "creator",
  tokenHash: "hash",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const PROJECT: ProjectEntry = {
  id: "p1",
  name: "Widgets",
  slug: "widgets",
  namespace: "@acme",
  ownerId: "org-1",
  ownerType: "org",
  remote: "https://acct.artifacts.cloudflare.net/git/@acme/widgets.git",
  createdAt: "2026-01-01T00:00:00.000Z",
};

/** A webhook row as delivery holds it, credentials in the URL and the secret beside it. */
const WEBHOOK = {
  id: "wh-1",
  url: `https://deploy-bot:${URL_TOKEN}@hooks.example.com/ingest/acme/secret-path?token=${URL_TOKEN}#frag`,
  createdBy: CREATOR.id,
  secret: SECRET,
};

function fakeLogger() {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

function makeEnv(overrides: Partial<Env> = {}) {
  const send = vi.fn(async (_message: unknown) => ({}));
  const env = {
    DB: {},
    STATE: {},
    EMAIL: { send },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
    APP_URL: "https://app.stratum.test/some/path",
    ...overrides,
  } as unknown as Env;
  return { env, send };
}

interface SentMail {
  to: string;
  from: { email: string; name: string };
  subject: string;
  text: string;
  html: string;
}

beforeEach(() => {
  vi.clearAllMocks();
  prefs.mockResolvedValue({ reviewBlocking: true, merged: false });
  user.mockResolvedValue({ success: true, data: CREATOR });
  canWrite.mockResolvedValue(true);
});

describe("emailWebhookPaused", () => {
  it("sends one email to the creator when their change emails are on", async () => {
    const { env, send } = makeEnv();
    const logger = fakeLogger();

    await emailWebhookPaused(env, WEBHOOK, PROJECT, 12, logger as unknown as Logger);

    expect(send).toHaveBeenCalledTimes(1);
    const mail = send.mock.calls[0]?.[0] as SentMail;
    expect(mail.to).toBe(CREATOR.email);
    expect(mail.from).toEqual({ email: "noreply@stratum.test", name: "Stratum" });
    expect(mail.subject).toBe("Webhook paused after repeated failures: @acme/widgets");
    expect(mail.text).toContain("12 events in a row");
    expect(mail.text).toContain("https://app.stratum.test/@acme/widgets/webhooks");
    expect(mail.text).toContain("https://app.stratum.test/settings#notifications");
    expect(prefs).toHaveBeenCalledWith(env, CREATOR.id, logger);
    expect(user).toHaveBeenCalledWith(env.DB, CREATOR.id, logger);
    expect(logger.child).toHaveBeenCalledWith({ webhookId: "wh-1" });
    expect(logger.info).toHaveBeenCalledWith("Webhook pause email sent");
  });

  it("sends it when only the merged opt-in is on", async () => {
    prefs.mockResolvedValue({ reviewBlocking: false, merged: true });
    const { env, send } = makeEnv();
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 3, fakeLogger() as unknown as Logger);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("names the receiver's host only, never its full URL, credentials or the secret", async () => {
    const { env, send } = makeEnv();
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, fakeLogger() as unknown as Logger);

    const mail = send.mock.calls[0]?.[0] as SentMail;
    const everything = [mail.to, mail.subject, mail.text, mail.html].join("\n");
    expect(mail.text).toContain("the webhook to hooks.example.com in @acme/widgets");
    expect(mail.html).toContain("Webhook paused: hooks.example.com");
    for (const leaked of [
      SECRET,
      URL_TOKEN,
      "deploy-bot",
      "/ingest",
      "secret-path",
      "token=",
      "#frag",
    ]) {
      expect(everything).not.toContain(leaked);
    }
  });

  it("sends nothing when the creator's change emails are off", async () => {
    prefs.mockResolvedValue({ reviewBlocking: false, merged: false });
    const { env, send } = makeEnv();
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, fakeLogger() as unknown as Logger);
    expect(send).not.toHaveBeenCalled();
    expect(user).not.toHaveBeenCalled();
  });

  it("sends nothing when the creator's settings cannot be read", async () => {
    prefs.mockResolvedValue(null);
    const { env, send } = makeEnv();
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, fakeLogger() as unknown as Logger);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["no email binding", { EMAIL: undefined }],
    ["no from address", { EMAIL_FROM_ADDRESS: undefined }],
  ] as const)("does nothing with %s", async (_label, overrides) => {
    const { env, send } = makeEnv(overrides as Partial<Env>);
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, fakeLogger() as unknown as Logger);
    expect(send).not.toHaveBeenCalled();
    expect(prefs).not.toHaveBeenCalled();
  });

  it("does nothing when the project is gone", async () => {
    const { env, send } = makeEnv();
    await emailWebhookPaused(env, WEBHOOK, null, 5, fakeLogger() as unknown as Logger);
    expect(send).not.toHaveBeenCalled();
    expect(prefs).not.toHaveBeenCalled();
  });

  it("sends nothing when the creator's account is gone", async () => {
    user.mockResolvedValue({ success: false, error: new Error("not found") } as never);
    const { env, send } = makeEnv();
    const logger = fakeLogger();
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, logger as unknown as Logger);
    expect(send).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      "Webhook pause email not sent: no verified address for the creator",
    );
  });

  it("sends nothing to a creator whose account is being deleted", async () => {
    user.mockResolvedValue({
      success: true,
      data: { ...CREATOR, deletingAt: "2026-12-01T00:00:00Z" },
    });
    const { env, send } = makeEnv();
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, fakeLogger() as unknown as Logger);
    expect(send).not.toHaveBeenCalled();
  });

  it("sends nothing to a creator who can no longer write the project", async () => {
    canWrite.mockResolvedValue(false);
    const { env, send } = makeEnv();
    const logger = fakeLogger();
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, logger as unknown as Logger);
    expect(send).not.toHaveBeenCalled();
    expect(canWrite).toHaveBeenCalledWith(env.DB, PROJECT, expect.anything(), CREATOR.id);
    expect(logger.info).toHaveBeenCalledWith(
      "Webhook pause email not sent: the creator can no longer write the project",
    );
  });

  it("sends nothing when APP_URL is not set", async () => {
    const { env, send } = makeEnv({ APP_URL: undefined } as Partial<Env>);
    const logger = fakeLogger();
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, logger as unknown as Logger);
    expect(send).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "Webhook pause email not sent: APP_URL is not set or the URL has no host",
    );
  });

  it.each([
    ["is not a URL", "not a url at all"],
    ["has no host", "mailto:ops@example.com"],
  ])("sends nothing when the webhook URL %s", async (_label, url) => {
    const { env, send } = makeEnv();
    const logger = fakeLogger();
    await emailWebhookPaused(env, { ...WEBHOOK, url }, PROJECT, 5, logger as unknown as Logger);
    expect(send).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("logs a failed send by its name and code, and does not throw", async () => {
    const { env, send } = makeEnv();
    send.mockRejectedValue(
      Object.assign(new Error("Email Routing refused the message"), { code: "E_REFUSED" }),
    );
    const logger = fakeLogger();

    await expect(
      emailWebhookPaused(env, WEBHOOK, PROJECT, 5, logger as unknown as Logger),
    ).resolves.toBeUndefined();

    expect(send).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith("Webhook pause email failed", undefined, {
      errorName: "Error",
      errorCode: "E_REFUSED",
    });
  });

  it("never logs the address when the send error's message quotes it (SI-423)", async () => {
    const { env, send } = makeEnv();
    send.mockRejectedValue(
      new TypeError(`destination address ${CREATOR.email} is not a verified recipient`),
    );
    const logger = fakeLogger();

    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, logger as unknown as Logger);

    expect(logger.error).toHaveBeenCalledWith("Webhook pause email failed", undefined, {
      errorName: "TypeError",
    });
    // Everything any log call was handed, the child's context included.
    const logged = JSON.stringify(
      [logger.child, logger.info, logger.warn, logger.error, logger.debug].flatMap(
        (fn) => fn.mock.calls,
      ),
    );
    expect(logged).not.toContain(CREATOR.email);
    expect(logged).not.toContain("example.com");
    expect(logged).not.toContain("verified recipient");
  });

  it("logs a non-Error failure by its type only", async () => {
    prefs.mockRejectedValue("D1 unavailable for creator@example.com");
    const { env, send } = makeEnv();
    const logger = fakeLogger();
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, logger as unknown as Logger);
    expect(send).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith("Webhook pause email failed", undefined, {
      errorName: "string",
    });
  });

  it("uses the logger as it is when it cannot make a child", async () => {
    const { env, send } = makeEnv();
    const logger = { ...fakeLogger(), child: undefined };
    await emailWebhookPaused(env, WEBHOOK, PROJECT, 5, logger as unknown as Logger);
    expect(send).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith("Webhook pause email sent");
  });
});
