/**
 * SI-253: when invite-only sign-up refuses someone, the page says which email
 * and GitHub account it checked, so a person whose GitHub or Google address
 * isn't the one they were invited under can see why. The identity is shown
 * only in the response to their own sign-up: never in a redirect URL, and
 * never in the logs.
 *
 * The whole Worker against a real SQLite D1 and a fake KV, with sign-up
 * invite-only. Every log line is captured, to check the address never reaches
 * one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const logged: string[] = [];

vi.mock("../src/utils/logger", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/logger")>();
  const record =
    (context: Record<string, unknown>) =>
    (...args: unknown[]) => {
      logged.push(
        JSON.stringify({ context, args }, (_key, value) =>
          value instanceof Error ? value.message : value,
        ),
      );
    };
  const make = (context: Record<string, unknown> = {}): ReturnType<typeof actual.createLogger> => {
    const logger = {
      trace: record(context),
      debug: record(context),
      info: record(context),
      warn: record(context),
      error: record(context),
      fatal: record(context),
      child: (more: Record<string, unknown>) => make({ ...context, ...more }),
    };
    return logger as unknown as ReturnType<typeof actual.createLogger>;
  };
  return { ...actual, createLogger: make, defaultLogger: make() };
});

import worker from "../src/index";
import { createSignupInvite } from "../src/storage/signup-invites";
import type { Env } from "../src/types";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const ORIGIN = "https://stratum.test";
const TOKEN = "b".repeat(64);

let env: Env;
let kv: ReturnType<typeof makeFakeKV>;

beforeEach(() => {
  logged.length = 0;
  const { db } = makeSqliteD1();
  kv = makeFakeKV();
  env = {
    DB: db,
    STATE: kv,
    SIGNUP_MODE: "invite-only",
    APP_URL: ORIGIN,
  } as unknown as Env;
});

/** Parks an OAuth sign-up as the GitHub or Google callback would have. */
async function park(record: Record<string, unknown>): Promise<void> {
  await kv.put(
    `pending_signup:${TOKEN}`,
    JSON.stringify({ suggestedUsername: "ada", createdAt: Date.now(), ...record }),
  );
}

async function completePage(): Promise<Response> {
  return worker.fetch(
    new Request(`${ORIGIN}/auth/signup/complete`, {
      headers: { Cookie: `stratum_pending_signup=${TOKEN}`, Accept: "text/html" },
    }),
    env,
  );
}

async function emailSignup(email: string): Promise<Response> {
  return worker.fetch(
    new Request(`${ORIGIN}/auth/email/send-signup`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "text/html",
        Origin: ORIGIN,
      },
      body: new URLSearchParams({ email, username: "ada-l" }).toString(),
    }),
    env,
  );
}

/** The page's text: tags dropped until none is left, then the one entity it uses. */
function textOf(html: string): string {
  let text = html;
  let previous: string;
  do {
    previous = text;
    text = text.replace(/<[^>]*>/g, "");
  } while (text !== previous);
  return text.replace(/&#39;/g, "'").replace(/\s+/g, " ");
}

describe("a refused sign-up says which identity was checked (SI-253)", () => {
  it("names the GitHub account and the verified email GitHub reported", async () => {
    await park({
      provider: "github",
      email: "ada@personal.example",
      github: { id: "42", login: "ada" },
    });
    const res = await completePage();
    expect(res.status).toBe(200);
    const text = textOf(await res.text());
    expect(text).toContain(
      "We checked ada@personal.example (from GitHub) and the GitHub account @ada. Neither is on the invite list.",
    );
  });

  it("names the email Google reported", async () => {
    await park({ provider: "google", email: "ada@gmail.example" });
    const text = textOf(await (await completePage()).text());
    expect(text).toContain(
      "We checked ada@gmail.example (from Google). It isn't on the invite list.",
    );
  });

  it("names no identity as refused when the invite list couldn't be read", async () => {
    const db = env.DB;
    env = {
      ...env,
      DB: new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              if (/signup_invites|org_invites/.test(sql)) throw new Error("D1 unavailable");
              return target.prepare(sql);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }),
    } as Env;
    await park({
      provider: "github",
      email: "ada@personal.example",
      github: { id: "42", login: "ada" },
    });
    const text = textOf(await (await completePage()).text());
    expect(text).toContain("We couldn't check invites just now.");
    expect(text).not.toContain("on the invite list");
    expect(text).not.toContain("ada@personal.example");
  });

  it("names the address typed into the email form, in the page rather than a redirect", async () => {
    const res = await emailSignup("Ada@Typed.example");
    expect(res.status).toBe(403);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expect(textOf(html)).toContain("We checked ada@typed.example. It isn't on the invite list.");
    // The form comes back with what they typed, to fix a typo.
    expect(html).toContain('value="ada@typed.example"');
    expect(html).toContain('value="ada-l"');
  });

  it("keeps the identity out of the logs", async () => {
    await park({
      provider: "github",
      email: "ada@personal.example",
      github: { id: "42", login: "ada-gh" },
    });
    await completePage();
    await emailSignup("ada@typed.example");
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain("ada@personal.example");
      expect(line).not.toContain("ada@typed.example");
      expect(line).not.toContain("ada-gh");
    }
  });

  it("leaves an invited sign-up as it was", async () => {
    await createSignupInvite(env.DB, { githubLogin: "ada" });
    await park({
      provider: "github",
      email: "ada@personal.example",
      github: { id: "42", login: "ada" },
    });
    const text = textOf(await (await completePage()).text());
    expect(text).toContain("Choose your username");
    expect(text).not.toContain("invite list");

    await createSignupInvite(env.DB, { email: "grace@typed.example" });
    const res = await emailSignup("grace@typed.example");
    // Past the invite check: this instance has no email set up, so it stops
    // at the next step, with a redirect as before.
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/auth/signup?error=auth_config_missing");
  });
});
