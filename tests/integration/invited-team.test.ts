/**
 * The invited-team path, end to end (SI-231): what `docs/user-guide/quick-start.md`
 * walks a new team through, run in order as that team would.
 *
 *   1. An admin invites an email; an uninvited one is refused at sign-up.
 *   2. The invited email signs up with a magic link and picks a username.
 *   3. It imports a public GitHub repository; the import completes.
 *   4. The quick start's starter policy lands on the default branch.
 *   5. Over MCP: a workspace, a commit, and a change with the starter's gates.
 *   6. Promotion opens a GitHub pull request carrying the verdict.
 *
 * Each step uses what the one before it produced: the account the sign-up
 * created, the project the import created, the policy the sync brought in.
 *
 * The whole Worker runs (`src/index.ts`, its `fetch` and `queue` handlers) over
 * real SQLite with the production migrations. Only the edges are fakes:
 *
 * - Artifacts binding: `helpers/fake-artifacts-namespace.ts`, real git
 *   repositories in memory, served over smart HTTP behind `fetch`.
 * - GitHub: its REST API and git endpoints, answered behind `fetch` by
 *   {@link fakeGitHub}; the repository itself is a real git repository.
 * - Workers AI binding (the starter policy's `llm` entry names no provider):
 *   a fake `AI.run` that records the prompt and answers.
 * - Email binding: records each message, which is where the magic link is read.
 * - Queues: messages are recorded and handed to the Worker's own `queue`
 *   handler, as the Queues runtime would.
 * - KV and the magic-link rate limiter Durable Object: the shared in-memory
 *   fakes in `tests/helpers/`.
 *
 * One hand-off is written rather than driven: linking the GitHub App
 * installation to the new account (quick start step 2), whose GitHub sign-in
 * round trip has suites of its own. The installation itself is recorded by
 * the real `installation` webhook.
 */
import git from "isomorphic-git";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import quickStart from "../../docs/user-guide/quick-start.md?raw";
import worker from "../../src/index";
import { linkInstallation } from "../../src/storage/github-installations";
import type { Env, Message, MessageBatch } from "../../src/types";
import type { Logger } from "../../src/utils/logger";
import {
  commitFiles,
  type FakeArtifacts,
  makeFakeArtifacts,
} from "../helpers/fake-artifacts-namespace";
import { fakeCredential, pemBlock } from "../helpers/fake-credential";
import { FakeGitRemote } from "../helpers/fake-git-server";
import { makeFakeKV } from "../helpers/fake-kv";
import { makeMagicLinkLimiters } from "../helpers/magic-link-limiter";
import { makeSqliteD1 } from "../helpers/sqlite-d1";

const ORIGIN = "https://stratum.test";
const ADMIN_KEY = fakeCredential("admin-key-", crypto.randomUUID());
const WEBHOOK_SECRET = fakeCredential("whsec-", crypto.randomUUID());
const WAITLIST = "https://usestratum.dev/waitlist";
const INVITED = "dev@team.example";
const UNINVITED = "stranger@elsewhere.example";
const USERNAME = "teamdev";
/** The team's repository on GitHub, and the GitHub App installed on its account. */
const GH_OWNER = "team-gh";
const GH_REPO = "service";
const GH_ACCOUNT_ID = 4242;
const INSTALLATION_ID = 9001;
const INSTALLATION_TOKEN = fakeCredential("ghs_", "installationtoken0000000000000001");
const PR_NUMBER = 17;
const REDIRECT = "http://127.0.0.1:9876/callback";
const VERIFIER = "v".repeat(64);

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let mail: Array<{ to: string; subject: string; text: string }>;
let pending: Promise<unknown>[];
/** Messages each queue was sent, by binding, until they are delivered. */
let queued: Map<string, unknown[]>;
let artifacts: FakeArtifacts;
/** The team's repository, as GitHub serves it. */
let github: FakeGitRemote;
/** Every call to GitHub's REST API, in order. */
let githubApi: Array<{ method: string; path: string; body: unknown; auth: string | null }>;
/** Prompts the model was sent. */
let prompts: string[];
let models: string[];
let privatePem = "";
let appPublicKey: CryptoKey;

const ctx = {
  waitUntil: (promise: Promise<unknown>) => {
    pending.push(promise.catch(() => {}));
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

/** Everything handed to `waitUntil` so far, settled. */
async function settle(): Promise<void> {
  while (pending.length > 0) await Promise.all(pending.splice(0));
}

/** A queue binding that records what it is sent, for {@link deliver} to hand over. */
function queue(name: string): Queue {
  const messages: unknown[] = [];
  queued.set(name, messages);
  return {
    send: async (body: unknown) => {
      messages.push(body);
    },
    sendBatch: async (batch: Array<{ body: unknown }>) => {
      for (const item of batch) messages.push(item.body);
    },
  } as unknown as Queue;
}

/**
 * Hands every message sent to `binding` to the Worker's own queue handler, in
 * order, as the Queues runtime would deliver it to the consumer `queueName`.
 */
async function deliver(binding: string, queueName: string): Promise<number> {
  const messages = queued.get(binding) ?? [];
  let delivered = 0;
  while (messages.length > 0) {
    const body = messages.shift();
    const message = {
      id: crypto.randomUUID(),
      body,
      attempts: 1,
      timestamp: new Date(),
      ack: () => {},
      retry: () => {},
    } as unknown as Message<unknown>;
    await worker.queue(
      {
        queue: queueName,
        messages: [message],
        ackAll: () => {},
        retryAll: () => {},
      } as unknown as MessageBatch<unknown>,
      env,
      ctx,
    );
    delivered++;
  }
  await settle();
  return delivered;
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

/** A tree on GitHub's `main`-side repository, as `GET /git/trees/{ref}` lists it. */
async function githubTree(
  ref: string,
  recursive: boolean,
): Promise<Array<{ path: string; mode: string; type: string; sha: string; size?: number }>> {
  const { fs, dir } = github.repo;
  const commit = await git.resolveRef({ fs, dir, ref });
  const out: Array<{ path: string; mode: string; type: string; sha: string; size?: number }> = [];
  const walk = async (oid: string, prefix: string): Promise<void> => {
    const { tree } = await git.readTree({ fs, dir, oid });
    for (const entry of tree) {
      const path = `${prefix}${entry.path}`;
      if (entry.type === "blob") {
        const { blob } = await git.readBlob({ fs, dir, oid: entry.oid });
        out.push({ path, mode: entry.mode, type: "blob", sha: entry.oid, size: blob.byteLength });
      } else {
        out.push({ path, mode: entry.mode, type: entry.type, sha: entry.oid });
        if (recursive && entry.type === "tree") await walk(entry.oid, `${path}/`);
      }
    }
  };
  await walk(commit, "");
  return out;
}

/**
 * GitHub, behind `fetch`: the REST API calls Stratum makes for a public
 * repository with the App installed, and the repository's git endpoints.
 * Anything else is answered 404 and recorded, so an unexpected call shows up
 * in {@link githubApi}.
 */
async function fakeGitHub(url: URL, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  const auth = new Headers(init?.headers).get("Authorization");

  if (url.host === "github.com") {
    // Git clients may name the repository with or without `.git`, as GitHub allows.
    if (new RegExp(`^/${GH_OWNER}/${GH_REPO}(\\.git)?/`).test(url.pathname)) {
      // A public repository: anyone may read it; only the App's installation
      // token may push to it.
      const push =
        url.pathname.endsWith("/git-receive-pack") ||
        url.searchParams.get("service") === "git-receive-pack";
      if (push && auth !== `Basic ${btoa(`x-access-token:${INSTALLATION_TOKEN}`)}`) {
        return new Response("auth required", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="GitHub"' },
        });
      }
      return github.serve(url, init);
    }
    return new Response("not found", { status: 404 });
  }

  let body: unknown = null;
  if (typeof init?.body === "string") {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  }
  const path = `${url.pathname}${url.search}`;
  githubApi.push({ method, path, body, auth });
  const repoPath = `/repos/${GH_OWNER}/${GH_REPO}`;

  if (method === "GET" && url.pathname === repoPath) {
    return jsonResponse({
      name: GH_REPO,
      full_name: `${GH_OWNER}/${GH_REPO}`,
      description: null,
      private: false,
      visibility: "public",
      default_branch: "main",
      clone_url: `https://github.com/${GH_OWNER}/${GH_REPO}.git`,
      ssh_url: `git@github.com:${GH_OWNER}/${GH_REPO}.git`,
      html_url: `https://github.com/${GH_OWNER}/${GH_REPO}`,
      stargazers_count: 0,
      forks_count: 0,
      updated_at: "2026-12-01T00:00:00Z",
      size: 12,
    });
  }
  if (method === "GET" && url.pathname.startsWith(`${repoPath}/git/trees/`)) {
    const ref = decodeURIComponent(url.pathname.slice(`${repoPath}/git/trees/`.length));
    const tree = await githubTree(ref, url.searchParams.get("recursive") === "1");
    return jsonResponse({
      sha: await github.repo.ref(`refs/heads/${ref}`),
      tree,
      truncated: false,
    });
  }
  if (method === "GET" && url.pathname.startsWith(`${repoPath}/commits/`)) {
    const ref = decodeURIComponent(url.pathname.slice(`${repoPath}/commits/`.length));
    const sha = await git.resolveRef({ fs: github.repo.fs, dir: github.repo.dir, ref });
    const { commit } = await git.readCommit({ fs: github.repo.fs, dir: github.repo.dir, oid: sha });
    return jsonResponse({
      sha,
      commit: {
        message: commit.message,
        author: {
          name: commit.author.name,
          email: commit.author.email,
          date: new Date(commit.author.timestamp * 1000).toISOString(),
        },
      },
      html_url: `https://github.com/${GH_OWNER}/${GH_REPO}/commit/${sha}`,
    });
  }
  if (method === "GET" && url.pathname === `${repoPath}/installation`) {
    if (!(await isAppJwt(auth))) return jsonResponse({ message: "Bad credentials" }, 401);
    return jsonResponse({ id: INSTALLATION_ID, account: { login: GH_OWNER, id: GH_ACCOUNT_ID } });
  }
  if (method === "POST" && url.pathname === `/app/installations/${INSTALLATION_ID}/access_tokens`) {
    // GitHub swaps an installation token only for the App's own signed JWT.
    if (!(await isAppJwt(auth))) return jsonResponse({ message: "Bad credentials" }, 401);
    return jsonResponse(
      { token: INSTALLATION_TOKEN, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      201,
    );
  }
  if (method === "GET" && url.pathname === `${repoPath}/pulls`) return jsonResponse([]);
  if (method === "POST" && url.pathname === `${repoPath}/pulls`) {
    const request = body as { head: string; base: string; title: string; draft?: boolean };
    const head = await github.repo.ref(`refs/heads/${request.head}`);
    // GitHub refuses a pull request whose head branch it does not have yet.
    if (head === undefined) {
      return jsonResponse(
        { message: "Validation Failed", errors: [{ field: "head", code: "invalid" }] },
        422,
      );
    }
    return jsonResponse(
      {
        number: PR_NUMBER,
        html_url: `https://github.com/${GH_OWNER}/${GH_REPO}/pull/${PR_NUMBER}`,
        state: "open",
        draft: request.draft ?? false,
        node_id: "PR_node",
        title: request.title,
        head: { ref: request.head, sha: head },
        base: { ref: request.base },
      },
      201,
    );
  }
  if (method === "POST" && url.pathname.startsWith(`${repoPath}/statuses/`)) {
    return jsonResponse({ id: 1, ...(body as object) }, 201);
  }
  if (method === "GET" && url.pathname === `${repoPath}/issues/comments/555`) {
    return jsonResponse({ id: 555, user: { login: "stratum-app[bot]", type: "Bot" } });
  }
  if (url.pathname === `${repoPath}/issues/${PR_NUMBER}/comments`) {
    return method === "POST"
      ? jsonResponse({ id: 555, html_url: "https://github.com/c/555" }, 201)
      : jsonResponse([]);
  }
  return jsonResponse({ message: "Not Found" }, 404);
}

/** The network: GitHub, and the Artifacts git remotes. */
async function network(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const fromArtifacts = artifacts.serve(url, init);
  if (fromArtifacts) return fromArtifacts;
  if (url.host === "github.com" || url.host === "api.github.com") return fakeGitHub(url, init);
  return new Response("no network in this test", { status: 599 });
}

/** One browser: keeps its cookies across requests, and sends its own Origin. */
class Browser {
  private cookies = new Map<string, string>();

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) {
      headers.set(
        "Cookie",
        [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    }
    if (init.method && init.method !== "GET") headers.set("Origin", ORIGIN);
    const response = await worker.fetch(
      new Request(`${ORIGIN}${path}`, { ...init, headers }),
      env,
      ctx,
    );
    const setCookies = (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
    for (const line of setCookies) {
      const [pair = "", ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "";
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  form(path: string, fields: Record<string, string>): Promise<Response> {
    return this.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });
  }

  json(path: string, body: unknown): Promise<Response> {
    return this.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** Follows same-origin redirects from `first`, as a browser would. */
  async follow(first: Response): Promise<Response> {
    let response = first;
    for (let hop = 0; hop < 5 && response.status >= 300 && response.status < 400; hop++) {
      const url = new URL(response.headers.get("Location") ?? "", ORIGIN);
      if (url.origin !== ORIGIN) return response;
      response = await this.fetch(url.pathname + url.search);
    }
    return response;
  }
}

/** The verify token in the newest magic-link email to `to`. */
function magicLinkTokenFor(to: string): string {
  const text = mail.filter((m) => m.to === to).at(-1)?.text ?? "";
  const match = /\/auth\/email\/verify\?token=([0-9a-f]{64})/.exec(text);
  if (!match?.[1]) throw new Error(`No magic link mailed to ${to}`);
  return match[1];
}

async function admin(method: string, body?: unknown): Promise<Response> {
  return worker.fetch(
    new Request(`${ORIGIN}/api/admin/signup-invites`, {
      method,
      headers: { "Content-Type": "application/json", "X-Admin-API-Key": ADMIN_KEY },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    ctx,
  );
}

/** A webhook delivery from GitHub, signed with the App's webhook secret. */
async function webhook(event: string, payload: unknown): Promise<Response> {
  const text = JSON.stringify(payload);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  const signature = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return worker.fetch(
    new Request(`${ORIGIN}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": crypto.randomUUID(),
        "X-Hub-Signature-256": `sha256=${signature}`,
      },
      body: text,
    }),
    env,
    ctx,
  );
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

interface RpcReply {
  result?: { content?: Array<{ text: string }>; isError?: boolean };
  error?: { code: number; message: string };
}

/** A tool call to `POST /mcp`, as an MCP client sends it. */
async function mcp<T>(token: string, name: string, args: unknown): Promise<T> {
  const response = await worker.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    env,
    ctx,
  );
  await settle();
  const reply = (await response.json()) as RpcReply;
  expect(reply.error, name).toBeUndefined();
  const text = reply.result?.content?.map((part) => part.text).join("\n") ?? "";
  if (reply.result?.isError) throw new Error(`${name} failed: ${text}`);
  return JSON.parse(text) as T;
}

/** The starter policy, exactly as the quick start prints it. */
function starterPolicy(): string {
  const match = /```yaml\n(# \.stratum\/policy\.yaml\n[\s\S]*?)```/.exec(quickStart);
  if (!match?.[1]) throw new Error("The quick start no longer shows a starter policy");
  return match[1];
}

/**
 * Whether `auth` is `Bearer <JWT>` signed with the fixture App's key, issued
 * by its App id and not expired, as GitHub requires for the App's own calls.
 */
async function isAppJwt(auth: string | null): Promise<boolean> {
  const jwt = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
  const [header, payload, signature] = jwt.split(".");
  if (!header || !payload || !signature || jwt.split(".").length !== 3) return false;
  const decode = (part: string) =>
    Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const signed = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    appPublicKey,
    decode(signature),
    new TextEncoder().encode(`${header}.${payload}`),
  );
  if (!signed) return false;
  const claims = JSON.parse(new TextDecoder().decode(decode(payload))) as {
    iss?: unknown;
    exp?: unknown;
  };
  return (
    String(claims.iss) === "12345" &&
    typeof claims.exp === "number" &&
    claims.exp > Math.floor(Date.now() / 1000)
  );
}

beforeAll(async () => {
  // The GitHub App's private key, made here so no key sits in the source.
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  appPublicKey = pair.publicKey;
  const der = (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer;
  let binary = "";
  for (const byte of new Uint8Array(der)) binary += String.fromCharCode(byte);
  privatePem = pemBlock("PRIVATE KEY", (btoa(binary).match(/.{1,64}/g) ?? []).join("\n"));
});

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  mail = [];
  pending = [];
  queued = new Map();
  githubApi = [];
  prompts = [];
  models = [];

  github = new FakeGitRemote();
  await github.init();
  await commitFiles(
    github,
    {
      "README.md": "# service\n",
      "src/greeting.ts":
        "export function greeting(name: string): string {\n  return `Hello, ${name}`;\n}\n",
    },
    "Initial commit",
  );
  artifacts = makeFakeArtifacts((url) =>
    url.replace(/\.git$/, "") === `https://github.com/${GH_OWNER}/${GH_REPO}` ? github : undefined,
  );

  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    ARTIFACTS: artifacts.binding,
    IMPORT_QUEUE: queue("IMPORT_QUEUE"),
    ADMIN_API_KEY: ADMIN_KEY,
    SIGNUP_MODE: "invite-only",
    SIGNUP_WAITLIST_URL: WAITLIST,
    MAGIC_LINK_LIMITER: makeMagicLinkLimiters().namespace,
    // The Email binding: each message is kept, and read like an inbox.
    EMAIL: {
      send: vi.fn(async (message: { to: string; subject: string; text: string }) => {
        mail.push({ to: message.to, subject: message.subject, text: message.text });
        return { messageId: `m${mail.length}` };
      }),
    },
    EMAIL_FROM_ADDRESS: "noreply@stratum.test",
    APP_URL: ORIGIN,
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: privatePem,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    // The AI binding, which the starter policy's `llm` entry uses: it names
    // no provider and no model, so it reviews with the default (SI-256),
    // GPT-5.6 Luna through AI Gateway, which takes OpenAI's Responses request.
    // The answer is a clean review.
    AI: {
      run: vi.fn(
        async (
          model: string,
          input: { instructions?: string; input: Array<{ content: string }> },
        ) => {
          models.push(model);
          prompts.push(
            [input.instructions ?? "", ...input.input.map((m) => m.content)].join("\n---\n"),
          );
          return {
            output_text: JSON.stringify({
              score: 0.9,
              passed: true,
              reason: "Small, focused change; the new parameter has a sensible default.",
              issues: [],
            }),
            usage: { input_tokens: 300, output_tokens: 30 },
          };
        },
      ),
    },
  } as unknown as Env;

  vi.stubGlobal("fetch", vi.fn(network));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("an invited team, from invite to a verdict on a GitHub pull request (SI-231)", () => {
  it("invites, signs up, imports, adds the starter policy, opens a change and promotes it", async () => {
    // 1. The admin invites an email; an uninvited one is refused
    const invited = await admin("POST", { email: INVITED });
    expect(invited.status).toBe(201);
    expect(((await invited.json()) as { emailed: string }).emailed).toBe("sent");
    expect(mail.at(-1)).toMatchObject({ to: INVITED, subject: "You're invited to Stratum" });

    const stranger = new Browser();
    const refused = await stranger.form("/auth/email/send-signup", {
      email: UNINVITED,
      username: "stranger",
    });
    // The refusal is answered in place and names the address it checked
    // (SI-253), so the address never travels in a URL.
    expect(refused.status).toBe(403);
    expect(refused.headers.get("Location")).toBeNull();
    const refusedPage = await refused.text();
    expect(refusedPage).toContain(`We checked <strong>${UNINVITED}</strong>.`);
    expect(refusedPage).toContain(`href="${WAITLIST}"`);
    expect(refusedPage).toContain("join the waitlist");
    expect(mail.some((m) => m.to === UNINVITED)).toBe(false);

    // 2. The invited email signs up and picks a username
    const browser = new Browser();
    const sent = await browser.form("/auth/email/send-signup", {
      email: INVITED,
      username: USERNAME,
      rememberMe: "true",
    });
    expect(sent.headers.get("Location")).toBe("/auth/signup?success=email_sent");
    const token = magicLinkTokenFor(INVITED);
    expect((await browser.fetch(`/auth/email/verify?token=${token}`)).status).toBe(200);
    const verified = await browser.form("/auth/email/verify", { token });
    expect(verified.status).toBe(302);
    expect(verified.headers.get("Location")).toBe("/");

    const me = await browser.fetch("/api/users/me");
    expect(me.status).toBe(200);
    const account = (await me.json()) as { id: string; username: string; email: string };
    expect(account).toMatchObject({ username: USERNAME, email: INVITED });
    // The invite admitted this account and no other.
    const invite = raw
      .prepare("SELECT accepted_user_id FROM signup_invites WHERE email = ?")
      .get(INVITED) as { accepted_user_id: string | null };
    expect(invite.accepted_user_id).toBe(account.id);

    // 3. Import the public GitHub repository
    // Quick start step 2: the App is installed on the repository's account
    // (GitHub tells Stratum with an `installation` webhook) and the person
    // links that installation to their account on /github/app/setup. The link
    // is written here directly: its GitHub sign-in round trip has its own
    // suites (github-app-routes, github-app-link-current-access).
    const installed = await webhook("installation", {
      action: "created",
      installation: {
        id: INSTALLATION_ID,
        account: { login: GH_OWNER, id: GH_ACCOUNT_ID, type: "User" },
      },
      repositories: [{ full_name: `${GH_OWNER}/${GH_REPO}` }],
      sender: { id: GH_ACCOUNT_ID },
    });
    expect(installed.status).toBe(200);
    const linked = await linkInstallation(
      env.DB,
      INSTALLATION_ID,
      { type: "user", id: account.id },
      account.id,
      logger,
    );
    if (!linked.success) throw linked.error;

    const namespace = `@${account.username}`;
    const importing = await browser.json(`/api/projects/${namespace}/${GH_REPO}/import`, {
      url: `https://github.com/${GH_OWNER}/${GH_REPO}`,
    });
    expect([200, 201, 202]).toContain(importing.status);
    expect(await deliver("IMPORT_QUEUE", "stratum-imports")).toBe(1);

    const status = await browser.fetch(`/api/projects/${namespace}/${GH_REPO}/import/status`);
    const progress = (await status.json()) as { status: string };
    expect(progress.status).toBe("completed");
    const projectRes = await browser.fetch(`/api/projects/${namespace}/${GH_REPO}`);
    expect(projectRes.status).toBe(200);
    const project = (await projectRes.json()) as { id: string; remote: string };
    const stored = artifacts.repoAt(project.remote);
    if (!stored) throw new Error("the import left no repository in Artifacts");
    expect(await stored.repo.tip()).toBe(await github.repo.tip());

    // 4. The starter policy lands on the default branch
    // As the quick start says: commit it on GitHub's default branch. GitHub's
    // push webhook brings it into Stratum.
    const policy = starterPolicy();
    const policySha = await commitFiles(
      github,
      { ".stratum/policy.yaml": policy },
      "Add the Stratum starter policy",
      1_700_000_100,
    );
    const pushed = await webhook("push", {
      ref: "refs/heads/main",
      after: policySha,
      repository: { owner: { login: GH_OWNER }, name: GH_REPO },
      pusher: { email: "owner@example.com" },
      installation: { id: INSTALLATION_ID },
    });
    expect(pushed.status).toBe(200);
    expect(await deliver("IMPORT_QUEUE", "stratum-imports")).toBe(1);
    expect(await stored.repo.tip()).toBe(policySha);
    const onMain = await browser.fetch(
      `/api/projects/${namespace}/${GH_REPO}/content?path=${encodeURIComponent(".stratum/policy.yaml")}`,
    );
    expect(onMain.status).toBe(200);
    expect(((await onMain.json()) as { value?: string }).value).toBe(policy);

    // 5. Over MCP: workspace, commit, change
    // Connecting the agent: it registers, the person approves it in the
    // browser they signed up in, and the agent redeems the code (PKCE).
    const registered = await worker.fetch(
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [REDIRECT] }),
      }),
      env,
      ctx,
    );
    expect(registered.status).toBe(201);
    const clientId = ((await registered.json()) as { client_id: string }).client_id;
    const challenge = await pkceChallenge(VERIFIER);
    const authorize = {
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: "mcp:read mcp:write",
      state: "st-1",
      code_challenge: challenge,
    };
    const consentPage = await browser.fetch(
      `/oauth/authorize?${new URLSearchParams({ ...authorize, response_type: "code", code_challenge_method: "S256" })}`,
    );
    expect(consentPage.status).toBe(200);
    expect(await consentPage.text()).toContain("Claude Code");
    const approved = await browser.form("/oauth/authorize", { ...authorize, decision: "allow" });
    const code = new URL(approved.headers.get("Location") ?? "").searchParams.get("code");
    if (!code) throw new Error(`consent did not return a code (${approved.status})`);
    const exchanged = await worker.fetch(
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: VERIFIER,
          redirect_uri: REDIRECT,
          client_id: clientId,
        }).toString(),
      }),
      env,
      ctx,
    );
    expect(exchanged.status).toBe(200);
    const accessToken = ((await exchanged.json()) as { access_token: string }).access_token;
    // The connection acts as the account the sign-up created.
    const whoami = await mcp<{ id: string; username: string }>(accessToken, "stratum_whoami", {});
    expect(whoami).toMatchObject({ id: account.id, username: USERNAME });

    const projectRef = `${namespace}/${GH_REPO}`;
    const workspace = await mcp<{ workspace: string; namespace: string; slug: string }>(
      accessToken,
      "stratum_create_workspace",
      { project: projectRef, name: "greeting-default" },
    );
    expect(workspace).toMatchObject({ namespace, slug: GH_REPO });
    // The workspace is a fork of the project as the sync left it: policy included.
    const fork = artifacts.repos.get(workspace.workspace);
    expect(await fork?.repo.tip()).toBe(policySha);

    const newGreeting =
      'export function greeting(name = "world"): string {\n  return `Hello, ${name}`;\n}\n';
    const committed = await mcp<{
      commit: string;
      landed: { paths: Array<{ path: string; change: string }> };
    }>(accessToken, "stratum_commit", {
      workspace: workspace.workspace,
      project_id: project.id,
      message: "Greet the world by default",
      files: { "src/greeting.ts": newGreeting },
    });
    expect(committed.landed.paths).toEqual([
      expect.objectContaining({ path: "src/greeting.ts", change: "modified" }),
    ]);

    const opened = await mcp<{
      change: { id: string; status: string; baseSha: string; evaluatedSha: string };
      evalRuns: Array<{
        evaluatorType: string;
        passed: boolean;
        reason: string;
        outcome?: { advisory?: boolean };
      }>;
    }>(accessToken, "stratum_create_change", {
      project: projectRef,
      workspace: workspace.workspace,
      title: "Greet the world by default",
      description: "`greeting()` with no name now says hello to the world.",
    });
    const change = opened.change;
    expect(change.status).toBe("accepted");
    expect(change.baseSha).toBe(policySha);
    expect(change.evaluatedSha).toBe(committed.commit);
    // The verdict lists what the starter policy asks for, and the secret scan
    // that always runs. The AI review only runs because the policy names it.
    const byType = new Map(opened.evalRuns.map((run) => [run.evaluatorType, run]));
    expect([...byType.keys()].sort()).toEqual(["diff", "llm", "secret_scan"]);
    expect(byType.get("diff")).toMatchObject({ passed: true });
    expect(byType.get("secret_scan")).toMatchObject({ passed: true });
    expect(byType.get("llm")?.outcome?.advisory).toBe(true);
    expect(byType.get("llm")?.reason).toContain("Advisory");
    // The model was asked once, about this change's diff.
    expect(prompts).toHaveLength(1);
    expect(models).toEqual(["openai/gpt-5.6-luna"]);
    expect(prompts[0]).toContain('name = "world"');

    // 6. Promote: a pull request on GitHub, with the verdict on it
    githubApi.length = 0;
    const promoted = await mcp<{ github: Record<string, unknown> }>(
      accessToken,
      "stratum_promote_change",
      { change_id: change.id },
    );
    const branch = `stratum/${change.id}`;
    expect(promoted.github).toMatchObject({
      owner: GH_OWNER,
      repo: GH_REPO,
      branch,
      pullRequestNumber: PR_NUMBER,
      // An OAuth connection opens a draft; a person marks it ready.
      readyForReview: false,
    });
    // The evaluated revision is what reached GitHub, on its own branch.
    expect(await github.repo.ref(`refs/heads/${branch}`)).toBe(change.evaluatedSha);
    expect(await github.repo.tip()).toBe(policySha);

    const posted = githubApi.filter((call) => call.method === "POST");
    const pull = posted.find((call) => call.path === `/repos/${GH_OWNER}/${GH_REPO}/pulls`);
    expect(pull?.body).toMatchObject({
      head: branch,
      base: "main",
      draft: true,
      title: "Greet the world by default",
    });
    const commitStatus = posted.find((call) =>
      call.path.startsWith(`/repos/${GH_OWNER}/${GH_REPO}/statuses/`),
    );
    expect(commitStatus?.path).toBe(
      `/repos/${GH_OWNER}/${GH_REPO}/statuses/${change.evaluatedSha}`,
    );
    expect(commitStatus?.body).toMatchObject({ context: "stratum/evaluation", state: "success" });
    const comment = posted.find(
      (call) => call.path === `/repos/${GH_OWNER}/${GH_REPO}/issues/${PR_NUMBER}/comments`,
    );
    const verdict = (comment?.body as { body?: string } | undefined)?.body ?? "";
    expect(verdict).toContain("Stratum Evaluation Results");
    for (const gate of ["| secret_scan |", "| diff |", "| llm |"]) expect(verdict).toContain(gate);
    expect(verdict).toContain("advisory");
    // Every call went out as the App installation the team linked.
    expect(githubApi.every((call) => call.auth === `Bearer ${INSTALLATION_TOKEN}`)).toBe(true);
  });
});
