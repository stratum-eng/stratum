/**
 * SI-277: the "Gates on this project" card in project settings lists the gates
 * a change will meet, from the policy the evaluator itself loads: in order,
 * blocking or advisory, the review model and named review checks; the
 * defaults and the starter policy when there is no file; and the evaluator's
 * own error when the file is broken. It shows secret names, never values.
 */
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LLMEvaluator } from "../src/evaluation/llm-evaluator";
import { loadPolicy, parsePolicyContent } from "../src/evaluation/policy-loader";
import {
  LAYER_MODE_POLICY_LINE,
  POLICY_DOCS_URL,
  STARTER_POLICY,
} from "../src/evaluation/policy-notice";
import type { EvalPolicy } from "../src/evaluation/types";
import worker from "../src/index";
import { freshRepoToken, readFileFromRepo } from "../src/storage/git-ops";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { ProjectSettingsPage } from "../src/ui/pages/project-settings";
import {
  type ProjectGatesView,
  policyErrorForDisplay,
  projectGatesView,
} from "../src/ui/project-gates";
import { hashToken } from "../src/utils/crypto";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/storage/git-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/git-ops")>();
  return { ...actual, readFileFromRepo: vi.fn(), freshRepoToken: vi.fn() };
});

const logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

const REMOTE = "https://acct.artifacts.cloudflare.net/git/stratum-test/project.git";

/** The base branch holds exactly these files. */
function baseFiles(files: Record<string, string>): void {
  vi.mocked(readFileFromRepo).mockImplementation(async (_remote, _token, path) => {
    const text = files[path];
    return text === undefined ? err(new AppError("no file", "FS_ERROR", 404)) : ok(text);
  });
}

beforeEach(() => {
  vi.mocked(readFileFromRepo).mockReset();
  vi.mocked(freshRepoToken).mockReset();
  vi.mocked(freshRepoToken).mockResolvedValue(ok("read-token"));
});

function render(gates: ProjectGatesView, importedFromGitHub = false): string {
  return renderToString(
    <ProjectSettingsPage
      project={{ name: "api", namespace: "@ana", slug: "api", createdAt: "2026-11-01T00:00:00Z" }}
      isOwner={true}
      gates={gates}
      importedFromGitHub={importedFromGitHub}
      user={{ id: "usr_1", email: "ana@example.com", username: "ana" }}
    />,
  );
}

/** The card's own HTML, so assertions don't match text elsewhere on the page. */
function card(html: string): string {
  const start = html.indexOf('id="gates"');
  expect(start).toBeGreaterThan(-1);
  const end = html.indexOf('<div class="card', start);
  return html.slice(start, end === -1 ? undefined : end);
}

const POLICY_YAML = `evaluators:
  - type: diff
    maxFiles: 40
  - type: sandbox
  - type: llm
    model: "@cf/meta/llama-4-scout-17b-16e-instruct"
review:
  checks:
    - name: no-console
      mode: error
      instructions: Fail when the change adds a console.log call.
    - name: docs-updated
      mode: warning
      instructions: Warn when user-facing behaviour changes without docs.
`;

describe("a project with a policy file", () => {
  it("lists every evaluator in order, the secret scan first, with blocking or advisory", async () => {
    baseFiles({ ".stratum/policy.yaml": POLICY_YAML });
    const policy = await loadPolicy(REMOTE, "tok", logger, "main");
    expect(policy.configError).toBeUndefined();
    const view = projectGatesView(policy);
    if (view.state !== "read") throw new Error("not read");
    expect(view.absent).toBe(false);
    expect(view.gates.map((gate) => [gate.name, gate.blocking])).toEqual([
      ["Secret scan", true],
      ["Diff check", true],
      ["Tests", true],
      ["AI review", true],
    ]);
    expect(view.gates[1]?.details[0]).toBe("At most 40 files and 500 changed lines.");
    expect(view.gates[3]?.checks).toEqual([
      { name: "no-console", blocking: true },
      { name: "docs-updated", blocking: false },
    ]);

    const html = card(render(view));
    expect(html).toContain("Gates on this project");
    expect(html).toContain("in this order");
    const order = ["Secret scan", "Diff check", "Tests", "AI review"].map((name) =>
      html.indexOf(`<strong>${name}</strong>`),
    );
    expect(order.every((at) => at > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain("Model: @cf/meta/llama-4-scout-17b-16e-instruct.");
    expect(html).toContain("<code>no-console</code>");
    expect(html).toContain("Blocking");
    expect(html).toContain("Advisory");
    expect(html).not.toContain(STARTER_POLICY.split("\n")[1] ?? "type: diff");
  });

  it("names the default model when the policy names none, and an advisory review as advisory", () => {
    const parsed = parsePolicyContent(
      "evaluators:\n  - type: llm\n    advisory: true\nreview:\n  checks:\n    - name: tests-added\n      mode: error\n      instructions: Fail when new code has no test.\n",
      "yaml",
      logger,
    );
    if (parsed.status !== "ok") throw new Error(parsed.reason);
    const view = projectGatesView(parsed.policy);
    if (view.state !== "read") throw new Error("not read");
    const review = view.gates[1];
    expect(review?.name).toBe("AI review");
    expect(review?.blocking).toBe(false);
    // Advisory review: even an `error` check can't stop the change.
    expect(review?.checks).toEqual([{ name: "tests-added", blocking: false }]);
    expect(review?.details[0]).toBe(`Model: the default model, ${LLMEvaluator.DEFAULT_MODEL}.`);
    expect(card(render(view))).toContain(`the default model, ${LLMEvaluator.DEFAULT_MODEL}`);
  });

  it("says when requireAll is off, since any one gate then passes the change", () => {
    const view = projectGatesView({ evaluators: [{ type: "diff" }], requireAll: false });
    expect(card(render(view))).toContain("a change passes when any one gate");
  });
});

describe("a project with no policy file", () => {
  it("lists the defaults that run and offers the starter policy", async () => {
    baseFiles({});
    const policy = await loadPolicy(REMOTE, "tok", logger, "main");
    const view = projectGatesView(policy);
    if (view.state !== "read") throw new Error("not read");
    expect(view.absent).toBe(true);
    expect(view.gates.map((gate) => gate.name)).toEqual(["Secret scan", "Diff check"]);

    const html = card(render(view));
    expect(html).toContain("There is no policy file on the default branch");
    expect(html).toContain("At most 20 files and 500 changed lines.");
    expect(html).toContain("The starter policy adds an advisory AI review");
    expect(html).toContain("type: llm");
    expect(html).toContain("advisory: true");
    expect(html).toContain(POLICY_DOCS_URL);
    expect(html).not.toContain("layer mode");
  });

  it("says where the file goes in layer mode for a project imported from GitHub", async () => {
    baseFiles({});
    const view = projectGatesView(await loadPolicy(REMOTE, "tok", logger, "main"));
    const html = card(render(view, true));
    expect(html).toContain(LAYER_MODE_POLICY_LINE.replaceAll("'", "&#39;"));
  });
});

describe("a project whose policy file is broken", () => {
  it("shows that it failed, with the evaluator's own error, as text", async () => {
    // An unterminated quote, on a line carrying markup. The parser's message
    // quotes the line; the card leaves that quote out, and escapes the rest.
    baseFiles({
      ".stratum/policy.yaml":
        'evaluators:\n  - type: diff\n    note: "<img src=x onerror=alert(1)>\n',
    });
    const policy = await loadPolicy(REMOTE, "tok", logger, "main");
    const error = policy.configError;
    if (error === undefined) throw new Error("expected a config error");
    expect(error).toContain("Policy file .stratum/policy.yaml is present but invalid");

    const view = projectGatesView(policy);
    if (view.state !== "read") throw new Error("not read");
    // The evaluator's own words, less the source lines its parser quoted.
    expect(view.error).toBe(policyErrorForDisplay(error));
    expect(view.error).toMatch(/at line \d+, column \d+\); merges are blocked/);
    expect(view.error).not.toContain("onerror");

    const page = render(view);
    expect(page).toContain('<div class="card card-error" id="gates">');
    const html = card(page);
    expect(html).toContain("The policy failed to load");
    // Escaped exactly as JSX escapes text: the evaluator's words, never markup.
    const escaped = (view.error ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
    expect(html).toContain(escaped);
    expect(html).not.toContain("<img");
    // What still runs: the defaults, with merges blocked.
    expect(html).toContain("Until it is fixed, changes are evaluated with these gates");
    expect(html).not.toContain("The starter policy adds");
  });

  it("shows a parse error without a secret the broken line holds", async () => {
    const secret = `whsec_${crypto.randomUUID().replaceAll("-", "")}`;
    baseFiles({
      ".stratum/policy.yaml": `evaluators:\n  - type: webhook\n    url: https://hooks.example.com/verdict\n    secret: "${secret}\n`,
    });
    const policy = await loadPolicy(REMOTE, "tok", logger, "main");
    // The evaluator's error quotes the line, secret and all.
    expect(policy.configError).toContain(secret);

    const view = projectGatesView(policy);
    if (view.state !== "read") throw new Error("not read");
    expect(view.error).toContain("Policy file .stratum/policy.yaml is present but invalid");
    expect(view.error).toMatch(/Missing closing "quote at line \d+, column \d+\)/);
    expect(view.error).not.toContain(secret);
    expect(view.error).not.toContain("whsec_");
    const html = card(render(view));
    expect(html).toContain("The policy failed to load");
    expect(html).toContain("Missing closing");
    expect(html).not.toContain(secret);
  });

  it("leaves no secret in a JSON parse error's quoted source, or one the scanner knows", () => {
    const secret = `whsec_${crypto.randomUUID().replaceAll("-", "")}`;
    const json = parsePolicyContent(`{"evaluators": [], "secret": ${secret}}`, "json", logger);
    if (json.status !== "malformed") throw new Error("expected malformed");
    expect(json.reason).toContain("whsec_");
    const shown = policyErrorForDisplay(
      `Policy file .stratum/policy.json is present but invalid (${json.reason}); merges are blocked until it is fixed.`,
    );
    expect(shown).toContain("Unexpected token");
    expect(shown).toContain("is not valid JSON");
    expect(shown).not.toContain("whsec_");

    const token = `ghp_${crypto.randomUUID().replaceAll("-", "").slice(0, 32)}abcd`;
    const keyed = policyErrorForDisplay(`bad value apiKey: ${secret} and ${token}`);
    expect(keyed).not.toContain(secret);
    expect(keyed).not.toContain(token);
    expect(keyed).toContain("[redacted]");
  });

  it("says so, and nothing more, when the policy could not be read", () => {
    const html = card(render({ state: "unavailable" }));
    expect(html).toContain("could not be read just now");
    expect(html).not.toContain("Secret scan");
  });
});

describe("secrets on the card", () => {
  it("names the secrets a policy uses and never shows a value", () => {
    const literalKey = crypto.randomUUID();
    const urlToken = crypto.randomUUID();
    const userInfo = crypto.randomUUID();
    const policy: EvalPolicy = {
      evaluators: [
        {
          type: "webhook",
          url: `https://hook-user:${userInfo}@hooks.example.com/verdict?token=${urlToken}`,
          secret: literalKey,
        },
        {
          type: "webhook",
          url: "https://second.example.com/verdict",
          secretRef: "VERDICT_HMAC",
        },
        {
          type: "checks",
          url: `https://ci.example.com/dispatch?key=${urlToken}`,
          secretRef: "CI_CALLBACK_KEY",
          checks: ["build", "e2e"],
        },
        { type: "sandbox", command: `API_KEY=${literalKey} npm test` },
        { type: "llm", provider: "anthropic", model: "claude-sonnet" },
      ],
      merge: { requiredChecks: ["build"] },
    };
    const view = projectGatesView(policy);
    if (view.state !== "read") throw new Error("not read");
    const html = card(render(view));

    expect(html).toContain("hooks.example.com");
    expect(html).toContain("Signed with a key written in the policy file.");
    expect(html).toContain("Signed with the project secret VERDICT_HMAC.");
    expect(html).toContain("Signed with the project secret CI_CALLBACK_KEY.");
    expect(html).toContain("stored as the project secret ANTHROPIC_API_KEY");
    // A required CI check blocks the merge; one nothing requires only reports.
    const checks = view.gates.find((gate) => gate.name === "CI checks")?.checks;
    expect(checks).toEqual([
      { name: "build", blocking: true },
      { name: "e2e", blocking: false },
    ]);

    for (const value of [literalKey, urlToken, userInfo]) {
      expect(html).not.toContain(value);
      expect(JSON.stringify(view)).not.toContain(value);
    }
    expect(html).not.toContain("token=");
    expect(html).not.toContain("/verdict");
  });
});

describe("who sees the card", () => {
  const ORIGIN = "https://stratum.test";
  const PROJECT_ID = "prj_gates";
  const ctx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  let env: Env;
  const cookies = { writer: "", reader: "" };

  async function session(userId: string): Promise<string> {
    const s = await createSession(env.DB, userId, logger, true, {});
    if (!s.success) throw s.error;
    return `stratum_session=${s.data.id}`;
  }

  async function page(cookie: string): Promise<Response> {
    const headers = new Headers({ Cookie: cookie, Origin: ORIGIN });
    return worker.fetch(new Request(`${ORIGIN}/@ana/api/settings`, { headers }), env, ctx);
  }

  beforeEach(async () => {
    const sqlite = makeSqliteD1();
    env = { DB: sqlite.db, STATE: makeFakeKV() } as unknown as Env;
    for (const [id, username] of [
      ["usr_writer", "ana"],
      ["usr_reader", "reader"],
    ] as const) {
      await env.DB.prepare(
        "INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)",
      )
        .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
        .run();
    }
    // A public project: anyone signed in can read it, only its owner can write.
    await env.STATE.put(
      "project:@ana:api",
      JSON.stringify({
        id: PROJECT_ID,
        name: "api",
        slug: "api",
        namespace: "@ana",
        ownerId: "usr_writer",
        ownerType: "user",
        visibility: "public",
        remote: REMOTE,
        createdAt: "2026-11-01T00:00:00.000Z",
      }),
    );
    cookies.writer = await session("usr_writer");
    cookies.reader = await session("usr_reader");
    baseFiles({ ".stratum/policy.yaml": POLICY_YAML });
  });

  it("shows a writer the project's gates, from one policy load", async () => {
    const res = await page(cookies.writer);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Gates on this project");
    expect(html).toContain("<code>no-console</code>");
    // One read token for the one policy load: nothing beyond the evaluator's loader.
    expect(vi.mocked(freshRepoToken)).toHaveBeenCalledTimes(1);
    const paths = vi.mocked(readFileFromRepo).mock.calls.map((call) => call[2]);
    expect(paths.filter((path) => path === ".stratum/policy.yaml")).toHaveLength(1);
  });

  it("shows that the policy can't be read when the load fails, without failing the page", async () => {
    vi.mocked(freshRepoToken).mockResolvedValue(
      err(new AppError("artifacts unavailable", "GIT_ERROR", 502)),
    );
    const res = await page(cookies.writer);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("could not be read just now, so its gates are not shown");
    expect(html).not.toContain("artifacts unavailable");
  });

  it("shows a reader without write access no settings, and reads no policy for them", async () => {
    // Project settings are for writers; readers get the same 404 as a missing
    // project, so the card goes no further than the page it is on.
    const res = await page(cookies.reader);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).not.toContain("Gates on this project");
    expect(vi.mocked(freshRepoToken)).not.toHaveBeenCalled();
    expect(vi.mocked(readFileFromRepo)).not.toHaveBeenCalled();
  });
});
