/**
 * No email address in a log line from the mail path (SI-423).
 *
 * The mail binding's error message can quote the recipient, and Workers Logs
 * keeps lines for days. So every sender logs a failed send by the error's name
 * and code only (`errorKind`), and the scheduled dispatcher logs other
 * failures with a scrubbed message (`errorLogFields`).
 *
 * The senders that can be called directly are run here with a send that fails
 * with an address in its message, and everything handed to the logger is
 * checked. The ones inside a route or queue handler, which make their own
 * logger, are held to the same rule by reading their source: each failure log
 * call must use `errorKind` and must not pass the error or its message.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { admitAndDeliverCodes } from "../src/beta/gate";
import gateSource from "../src/beta/gate.ts?raw";
import usageNotificationsSource from "../src/billing/usage-notifications.ts?raw";
import importQueueSource from "../src/queue/import-queue.ts?raw";
import agentSignupSource from "../src/routes/agent-signup.ts?raw";
import emailAuthSource from "../src/routes/email-auth.tsx?raw";
import orgInvitesSource from "../src/routes/org-invites.ts?raw";
import { emailSignupInvite } from "../src/routes/signup-invites";
import signupInvitesSource from "../src/routes/signup-invites.ts?raw";
import type { SignupInvite } from "../src/storage/signup-invites";
import type { Env } from "../src/types";
import { errorKind, errorLogFields, safeErrorMessage } from "../src/utils/error-fields";
import type { Logger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";

const ADDRESS = "invitee@example.org";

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

/** Everything any log call was handed, Error objects included with their message. */
function everythingLogged(logger: ReturnType<typeof fakeLogger>): string {
  return JSON.stringify(
    Object.values(logger).flatMap((fn) => fn.mock.calls),
    (_key, value: unknown) =>
      value instanceof Error ? { name: value.name, message: value.message } : value,
  );
}

/** A send that fails the way a mail binding might: with the recipient in its message. */
function failingSend() {
  return vi.fn(async (_message: unknown) => {
    throw Object.assign(new Error(`destination address ${ADDRESS} is not verified`), {
      code: "E_DESTINATION_NOT_VERIFIED",
    });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("safeErrorMessage with a value that can't be read", () => {
  it("gives a placeholder instead of throwing", () => {
    const hostile = {
      toString() {
        throw new Error("no");
      },
    };
    const withGetter = new Error("x");
    Object.defineProperty(withGetter, "message", {
      get() {
        throw new Error("no");
      },
    });
    expect(safeErrorMessage(hostile)).toBe("(message could not be read)");
    expect(safeErrorMessage(withGetter)).toBe("(message could not be read)");
    expect(errorLogFields(hostile).errorMessage).toBe("(message could not be read)");
    const badCode = new Error("x");
    Object.defineProperty(badCode, "code", {
      get() {
        throw new Error("no");
      },
    });
    expect(errorKind(badCode)).toEqual({ errorName: "Error" });
  });

  it("gives a fixed name and placeholder for a revoked proxy, whose every read throws (SI-426)", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => proxy instanceof Error).toThrow();
    expect(errorKind(proxy)).toEqual({ errorName: "Error" });
    expect(errorLogFields(proxy)).toEqual({
      errorName: "Error",
      errorMessage: "(message could not be read)",
    });

    const trapped = new Proxy(new Error("x"), {
      getPrototypeOf() {
        throw new Error("no");
      },
    });
    expect(errorKind(trapped)).toEqual({ errorName: "Error" });
  });
});

describe("errorKind", () => {
  it("drops a code or name shaped like a hash, key or token", () => {
    const withCode = (code: string, name = "Error") =>
      Object.assign(new Error("boom"), { code, name });
    const hex = "ab12".repeat(16);
    const keyLike = ["AKIA", "Q7".repeat(8)].join("");
    expect(errorKind(withCode(hex))).toEqual({ errorName: "Error" });
    expect(errorKind(withCode(keyLike))).toEqual({ errorName: "Error" });
    expect(errorKind(withCode("ENOTFOUND", hex))).toEqual({
      errorName: "Error",
      errorCode: "ENOTFOUND",
    });
    expect(errorKind(withCode("ERR_INVALID_URL", "TypeError"))).toEqual({
      errorName: "TypeError",
      errorCode: "ERR_INVALID_URL",
    });
    expect(errorKind(withCode("SQLITE_BUSY"))).toEqual({
      errorName: "Error",
      errorCode: "SQLITE_BUSY",
    });
    expect(errorKind(withCode("E_ROUTE", "ArtifactsRepoNotFoundError"))).toEqual({
      errorName: "ArtifactsRepoNotFoundError",
      errorCode: "E_ROUTE",
    });
  });

  it("keeps an Error's name and code, never its message", () => {
    const error = Object.assign(new TypeError(`no route to ${ADDRESS}`), { code: "E_ROUTE" });
    expect(errorKind(error)).toEqual({ errorName: "TypeError", errorCode: "E_ROUTE" });
  });

  it("keeps a numeric code as text", () => {
    expect(errorKind(Object.assign(new Error("x"), { code: 550 }))).toEqual({
      errorName: "Error",
      errorCode: "550",
    });
  });

  it("drops a name or code that is not shaped like one", () => {
    const error = Object.assign(new Error("x"), { code: `bounced ${ADDRESS}` });
    error.name = `Failed for ${ADDRESS}`;
    expect(errorKind(error)).toEqual({ errorName: "Error" });
  });

  it("names a thrown non-Error by its type only", () => {
    expect(errorKind(`refused ${ADDRESS}`)).toEqual({ errorName: "string" });
    expect(errorKind(undefined)).toEqual({ errorName: "undefined" });
  });
});

describe("safeErrorMessage", () => {
  it("takes out email addresses", () => {
    expect(safeErrorMessage(new Error(`refused <${ADDRESS}>, cc ops@acme.example.com`))).toBe(
      "refused <[email]>, cc [email]",
    );
  });

  it("takes out URL credentials and query strings", () => {
    expect(
      safeErrorMessage(
        new Error("fetch https://bot:hunter2@api.example.net/v1/x?token=abc#f failed"),
      ),
    ).toBe("fetch https://api.example.net/v1/x failed");
  });

  it("takes out a secret-shaped value", () => {
    const token = fakeCredential("ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    const message = safeErrorMessage(new Error(`GitHub refused ${token}`));
    expect(message).not.toContain(token);
    expect(message).toContain("[redacted]");
  });

  it("cuts a long message short", () => {
    const message = safeErrorMessage(new Error("x".repeat(1000)));
    expect(message.length).toBe(300);
    expect(message.endsWith("…")).toBe(true);
  });

  it("reads a thrown non-Error as text", () => {
    expect(safeErrorMessage(`D1 down for ${ADDRESS}`)).toBe("D1 down for [email]");
  });

  it("goes with the name and code in errorLogFields", () => {
    expect(errorLogFields(new RangeError(`bad ${ADDRESS}`))).toEqual({
      errorName: "RangeError",
      errorMessage: "bad [email]",
    });
  });
});

describe("a sign-up invite email that fails to send", () => {
  const INVITE: SignupInvite = {
    id: "inv_1",
    email: ADDRESS,
    githubLogin: null,
    note: null,
    invitedBy: "usr_admin",
    createdAt: "2026-12-01T00:00:00.000Z",
    acceptedAt: null,
    acceptedUserId: null,
  };

  it("is logged by the error's name and code, with no address", async () => {
    const send = failingSend();
    const logger = fakeLogger();
    const env = {
      EMAIL: { send },
      EMAIL_FROM_ADDRESS: "noreply@stratum.test",
      APP_URL: "https://app.stratum.test",
    } as unknown as Pick<Env, "EMAIL" | "EMAIL_FROM_ADDRESS" | "APP_URL">;

    const outcome = await emailSignupInvite(
      env,
      INVITE,
      "https://app.stratum.test/admin",
      logger as unknown as Logger,
    );

    expect(outcome).toBe("failed");
    expect(send).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith("Could not email a sign-up invite", undefined, {
      inviteId: "inv_1",
      errorName: "Error",
      errorCode: "E_DESTINATION_NOT_VERIFIED",
    });
    expect(everythingLogged(logger)).not.toContain(ADDRESS);
    expect(everythingLogged(logger)).not.toContain("not verified");
  });
});

describe("invite codes that fail to send after admission", () => {
  it("are logged by the error's name and code, with no address", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ codes: ["ABC123"], referrerUserId: null })),
    );
    const send = failingSend();
    const logger = fakeLogger();
    const env = {
      EMAIL: { send },
      EMAIL_FROM_ADDRESS: "noreply@stratum.test",
      REFERRAL_SERVICE_URL: "https://referral.stratum.test",
    } as unknown as Env;

    await admitAndDeliverCodes(
      env,
      { userId: "usr_1", email: ADDRESS, inviteCode: "invite", source: "magic-link" },
      logger as unknown as Logger,
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith("Failed to deliver invite codes", undefined, {
      userId: "usr_1",
      errorName: "Error",
      errorCode: "E_DESTINATION_NOT_VERIFIED",
    });
    expect(everythingLogged(logger)).not.toContain(ADDRESS);
  });
});

/**
 * The failure log calls of senders inside a handler, read from source. Each
 * entry is a file and the message of a log call in a `catch` that covers a
 * send.
 */
const HANDLER_SEND_FAILURES: [string, string, string][] = [
  ["src/routes/email-auth.tsx", emailAuthSource, "Failed to send signup magic link"],
  ["src/routes/email-auth.tsx", emailAuthSource, "Failed to send login magic link"],
  ["src/routes/email-auth.tsx", emailAuthSource, "Failed to send legacy magic link"],
  ["src/routes/agent-signup.ts", agentSignupSource, "Failed to send agent signup email"],
  ["src/routes/org-invites.ts", orgInvitesSource, "Could not send an org invite email"],
  ["src/routes/signup-invites.ts", signupInvitesSource, "Could not email a sign-up invite"],
  ["src/queue/import-queue.ts", importQueueSource, "Failed to send failure notification"],
  [
    "src/billing/usage-notifications.ts",
    usageNotificationsSource,
    "Usage threshold notice failed for one meter",
  ],
  ["src/beta/gate.ts", gateSource, "Failed to deliver invite codes"],
];

describe("send failures logged inside a handler", () => {
  it.each(HANDLER_SEND_FAILURES)("%s logs %s by name and code only", (_file, source, message) => {
    const at = source.indexOf(`"${message}"`);
    expect(at, "log call not found").toBeGreaterThan(-1);
    // The call's arguments: up to the statement's end.
    const call = source.slice(at, source.indexOf(");", at));
    expect(call).toContain("errorKind(");
    expect(call).not.toMatch(/\.message\b/);
    expect(call).not.toMatch(/instanceof Error \?/);
    // The Error object itself is not the second argument.
    expect(call).toMatch(new RegExp(`^"${message}",\\s*(undefined|\\{)`));
  });
});
