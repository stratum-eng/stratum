/**
 * SI-261: the Terms and Privacy pages, and the links to them, are off until
 * LEGAL_PAGES_ENABLED is "true". On, they render docs/legal/*.md through the
 * app's Markdown renderer and sanitizer, with the "Last updated" date from the
 * front matter.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The real privacy text, but Terms with markup the sanitizer must strip.
vi.mock("../src/ui/legal-text", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ui/legal-text")>()),
  TERMS_MARKDOWN: [
    "---",
    'title: "Terms of Service"',
    "last_updated: 2026-12-01",
    "---",
    "",
    "## Using Stratum",
    "",
    'Be kind.<script>alert(1)</script> <a href="javascript:alert(2)">bad link</a>',
    "",
  ].join("\n"),
}));

import worker from "../src/index";
import type { Env } from "../src/types";
import { legalDocument, legalPagesEnabled, parseLegalDocument } from "../src/ui/legal";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const ORIGIN = "https://stratum.test";
const TOKEN = "c".repeat(64);

let env: Env;

function makeEnv(legal: string | undefined): Env {
  const { db } = makeSqliteD1();
  return {
    DB: db,
    STATE: makeFakeKV(),
    APP_URL: ORIGIN,
    ...(legal !== undefined ? { LEGAL_PAGES_ENABLED: legal } : {}),
  } as unknown as Env;
}

async function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return await worker.fetch(
    new Request(`${ORIGIN}${path}`, { headers: { Accept: "text/html", ...headers } }),
    env,
  );
}

/** The GitHub sign-up's "choose your username" step. */
async function completeSignupPage(): Promise<string> {
  await env.STATE.put(
    `pending_signup:${TOKEN}`,
    JSON.stringify({
      provider: "github",
      email: "ada@example.test",
      github: { id: "1", login: "ada" },
      suggestedUsername: "ada",
      createdAt: Date.now(),
    }),
  );
  const res = await get("/auth/signup/complete", { Cookie: `stratum_pending_signup=${TOKEN}` });
  expect(res.status).toBe(200);
  return res.text();
}

const TERMS_LINK = 'href="/terms"';
const PRIVACY_LINK = 'href="/privacy"';

describe("with LEGAL_PAGES_ENABLED unset", () => {
  beforeEach(() => {
    env = makeEnv(undefined);
  });

  it("answers 404 for both pages", async () => {
    expect((await get("/terms")).status).toBe(404);
    expect((await get("/privacy")).status).toBe(404);
  });

  it("links to neither page from sign-up or the footer", async () => {
    const signup = await (await get("/auth/signup")).text();
    expect(signup).toContain('class="site-footer"');
    expect(signup).not.toContain(TERMS_LINK);
    expect(signup).not.toContain(PRIVACY_LINK);
    expect(signup).not.toContain("By signing up you agree");
    const complete = await completeSignupPage();
    expect(complete).not.toContain(TERMS_LINK);
  });

  it('stays off for any value but "true"', () => {
    expect(legalPagesEnabled({ LEGAL_PAGES_ENABLED: "on" })).toBe(false);
    expect(legalPagesEnabled({ LEGAL_PAGES_ENABLED: "1" })).toBe(false);
    expect(legalPagesEnabled(undefined)).toBe(false);
    expect(legalPagesEnabled({ LEGAL_PAGES_ENABLED: "true" })).toBe(true);
  });
});

describe("with LEGAL_PAGES_ENABLED set", () => {
  beforeEach(() => {
    env = makeEnv("true");
  });

  it("renders the Terms with its date, through the sanitizer", async () => {
    const res = await get("/terms");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1>Terms of Service</h1>");
    expect(html).toContain('Last updated <time datetime="2026-12-01">2026-12-01</time>');
    expect(html).toContain("Using Stratum");
    expect(html).toContain("Be kind.");
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("javascript:alert(2)");
  });

  it("renders the Privacy Policy from docs/legal/privacy.md", async () => {
    const res = await get("/privacy");
    expect(res.status).toBe(200);
    const html = await res.text();
    const doc = parseLegalDocument(
      readFileSync(new URL("../docs/legal/privacy.md", import.meta.url), "utf8"),
      "Privacy Policy",
    );
    expect(legalDocument("privacy")).toEqual(doc);
    expect(html).toContain(`<h1>${doc.title}</h1>`);
    expect(html).toContain(`Last updated <time datetime="${doc.lastUpdated}">`);
  });

  it("links to both pages under the sign-up forms and in the footer", async () => {
    const signup = await (await get("/auth/signup")).text();
    expect(signup).toContain("By signing up you agree to the");
    const footer = signup.slice(signup.indexOf('<footer class="site-footer">'));
    expect(footer).toContain(TERMS_LINK);
    expect(footer).toContain(PRIVACY_LINK);
    const complete = await completeSignupPage();
    expect(complete).toContain("By signing up you agree to the");
    expect(complete).toContain(PRIVACY_LINK);
  });
});

describe("src/ui/legal-text.ts", () => {
  it("matches docs/legal/*.md (run `npm run sync:legal` after editing them)", async () => {
    const actual =
      await vi.importActual<typeof import("../src/ui/legal-text")>("../src/ui/legal-text");
    const file = (name: string) =>
      readFileSync(new URL(`../docs/legal/${name}.md`, import.meta.url), "utf8");
    expect(actual.TERMS_MARKDOWN).toBe(file("terms"));
    expect(actual.PRIVACY_MARKDOWN).toBe(file("privacy"));
  });
});

describe("parseLegalDocument", () => {
  it("reads the title and date, and treats a file without front matter as all body", () => {
    expect(parseLegalDocument("---\ntitle: Terms\nlast_updated: soon\n---\nText", "X")).toEqual({
      title: "Terms",
      lastUpdated: null,
      body: "Text",
    });
    expect(parseLegalDocument("Just text", "Fallback")).toEqual({
      title: "Fallback",
      lastUpdated: null,
      body: "Just text",
    });
  });
});
