/**
 * The workshop's claim re-check (SI-338): a new issue waits an hour before the
 * foreman or the plan takes it, and an agent job checks again, through its
 * Stratum relay, that nobody outside the workshop has the issue, before the
 * agent starts and before it opens or updates a change or a pull request.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  BUILDER_CLAIMED_LABEL,
  CHANGES_PAGE,
  COMMENT_ID,
  COOLING_OFF_MINUTES,
  checkPlan,
  coolingOff,
  intake,
  isWorkshopChange,
  LIVE_CHANGE_STATUSES,
  markedIssue,
  namesIssue,
  outsideWorkOn,
  SKIPPED_FOR,
  SKIPPED_MARKER,
  STARTED_MARKER,
  skippedFor,
  startedToday,
  workshopIssueNumber,
  // @ts-expect-error - plain .mjs script the workflow runs with node; no types.
} from "../scripts/workshop.mjs";
import {
  CLAIM_GATED_TOOLS,
  callsGatedTool,
  outsideFacts,
  BUILDER_CLAIMED_LABEL as RELAY_BUILDER_CLAIMED_LABEL,
  CHANGES_PAGE as RELAY_CHANGES_PAGE,
  COMMENT_ID as RELAY_COMMENT_ID,
  LIVE_CHANGE_STATUSES as RELAY_LIVE_CHANGE_STATUSES,
  SKIPPED_FOR as RELAY_SKIPPED_FOR,
  SKIPPED_MARKER as RELAY_SKIPPED_MARKER,
  STARTED_MARKER as RELAY_STARTED_MARKER,
  markedIssue as relayMarkedIssue,
  namesIssue as relayNamesIssue,
  skippedFor as relaySkippedFor,
  restBase,
  runIssues,
  skippedLine,
  startRelay,
  takenMessage,
  workshopLineIssue,
  // @ts-expect-error - plain .mjs script the workflow runs with node; no types.
} from "../scripts/workshop-mcp-proxy.mjs";

const NOW = new Date("2026-12-21T20:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const contract = (status: string) =>
  ["Problem.", "", "## Workshop", "", `Status: ${status}`, "Priority: P2 · Size: S"].join("\n");

const ownerIssue = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  status: "open",
  title: `Issue ${number}`,
  body: contract("contracted 2026-12-21"),
  authorType: "user",
  authorId: "usr_owner",
  labels: [],
  createdAt: minutesAgo(600),
  ...extra,
});

describe("the hour a new issue waits (SI-338)", () => {
  it("is an hour, and holds an issue filed 20 minutes ago but not one filed 61", () => {
    expect(COOLING_OFF_MINUTES).toBe(60);
    expect(coolingOff({ createdAt: minutesAgo(20) }, NOW)).toBe(
      "filed 20 minutes ago; the workshop waits an hour so whoever filed it can claim it",
    );
    expect(coolingOff({ createdAt: minutesAgo(1) }, NOW)).toMatch(/^filed 1 minute ago;/);
    expect(coolingOff({ createdAt: minutesAgo(59.9) }, NOW)).toMatch(/^filed 59 minutes ago;/);
    expect(coolingOff({ createdAt: minutesAgo(60) }, NOW)).toBeNull();
    expect(coolingOff({ createdAt: minutesAgo(61) }, NOW)).toBeNull();
    // A clock a little ahead of Stratum's still holds it.
    expect(coolingOff({ createdAt: minutesAgo(-2) }, NOW)).toMatch(/^filed 0 minutes ago;/);
    // No readable time: not held, or a changed API would stop every task.
    expect(coolingOff({}, NOW)).toBeNull();
    expect(coolingOff({ createdAt: "yesterday" }, NOW)).toBeNull();
    expect(coolingOff(null, NOW)).toBeNull();
  });

  async function runIntake(issues: unknown[]) {
    const dir = mkdtempSync("/tmp/workshop-cooling-");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/api/users/me")) return Response.json({ id: "usr_owner" });
        if (url.endsWith("/api/agents")) return Response.json({ agents: [] });
        if (url.includes("/changes?")) return Response.json({ changes: [] });
        if (url.includes("/comments")) return Response.json({ comments: [] });
        if (url.includes("/issues?")) return Response.json({ issues, hasMore: false });
        return Response.json({});
      }),
    );
    vi.stubEnv("STRATUM_API_TOKEN", "t0k");
    vi.stubEnv("WORKSHOP_SCOREBOARD", "700");
    vi.stubEnv("INTAKE_FILE", `${dir}/intake.json`);
    const github = {
      rest: {
        issues: { listForRepo: vi.fn(async () => ({ data: [] })) },
        pulls: { list: vi.fn(async () => ({ data: [] })) },
      },
    };
    const summary = { addRaw: vi.fn(), write: vi.fn(async () => undefined) };
    summary.addRaw.mockReturnValue(summary);
    try {
      await intake({
        github,
        context: { repo: { owner: "stratum-eng", repo: "stratum" } },
        core: { setOutput: vi.fn(), summary, warning: vi.fn() },
      });
      return JSON.parse(readFileSync(`${dir}/intake.json`, "utf8"));
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("marks an issue filed 20 minutes ago in the foreman's intake, and not one filed 61", async () => {
    const data = await runIntake([
      ownerIssue(20, { createdAt: minutesAgo(20) }),
      ownerIssue(61, { createdAt: minutesAgo(61) }),
      ownerIssue(22, { createdAt: minutesAgo(20), labels: [BUILDER_CLAIMED_LABEL] }),
    ]);
    const outside = Object.fromEntries(
      data.stratumIssues.map((i: { number: number; outsideWork?: string[] }) => [
        i.number,
        i.outsideWork,
      ]),
    );
    expect(outside[20]).toEqual([
      "filed 20 minutes ago; the workshop waits an hour so whoever filed it can claim it",
    ]);
    expect(outside[61]).toBeUndefined();
    expect(outside[22]).toEqual([
      "filed 20 minutes ago; the workshop waits an hour so whoever filed it can claim it",
      `labelled ${BUILDER_CLAIMED_LABEL}`,
    ]);
    expect(data.outsideWorkCheck).toContain("filed under an hour ago");
  });

  async function runPlan(issues: Record<number, unknown>, assignments: unknown[]) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const posted: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith("/api/users/me")) return Response.json({ id: "usr_owner" });
        if (url.endsWith("/api/agents")) return Response.json({ agents: [] });
        if (url.includes("/changes?")) return Response.json({ changes: [] });
        if (url.includes("/issues?"))
          return Response.json({ issues: Object.values(issues), hasMore: false });
        const number = Number(url.match(/\/issues\/(\d+)$/)?.[1]);
        if ((init.method ?? "GET") === "GET" && number)
          return Response.json({ issue: issues[number] });
        posted.push(String(init.body));
        return Response.json({ ok: true });
      }),
    );
    vi.stubEnv("STRATUM_API_TOKEN", "t0k");
    vi.stubEnv("WORKSHOP_SLOTS", "3");
    vi.stubEnv("WORKSHOP_REMAINING_NEW", "3");
    vi.stubEnv("WORKSHOP_SCOREBOARD", "700");
    vi.stubEnv("FOREMAN_PLAN", JSON.stringify({ assignments, report: "" }));
    const github = { rest: { pulls: { list: vi.fn(async () => ({ data: [] })) } } };
    const summary = { addRaw: vi.fn(), write: vi.fn(async () => undefined) };
    const core = { setOutput: vi.fn(), summary, warning: vi.fn() };
    try {
      await checkPlan({
        github,
        context: { repo: { owner: "stratum-eng", repo: "stratum" } },
        core,
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
    const matrix = JSON.parse(
      String(core.setOutput.mock.calls.find((call) => call[0] === "matrix")?.[1] ?? "{}"),
    );
    return {
      kept: (matrix.include ?? []).map((a: { issue: number }) => a.issue),
      text: String(summary.addRaw.mock.calls[0]?.[0]),
      posted,
    };
  }

  it("drops a new task for an issue filed 20 minutes ago, and starts one filed 61 minutes ago", async () => {
    const result = await runPlan(
      {
        20: ownerIssue(20, { createdAt: minutesAgo(20) }),
        61: ownerIssue(61, { createdAt: minutesAgo(61) }),
      },
      [
        { issue: 20, role: "builder", kind: "new" },
        { issue: 61, role: "builder", kind: "new" },
      ],
    );
    expect(result.kept).toEqual([61]);
    expect(result.text).toContain(
      "SI-20 as builder: skipped: filed 20 minutes ago; the workshop waits an hour so whoever filed it can claim it",
    );
    expect(result.posted.filter((body) => body.includes(STARTED_MARKER))).toHaveLength(1);
    expect(result.posted.join("\n")).not.toContain(`${STARTED_MARKER} SI-20`);
  });
});

describe("a skipped task gives back its start (SI-338)", () => {
  const line = (body: string, authorId = "usr_workflow") => ({ body, authorId });

  it("cancels one started line for the same issue, by the workflow, once", () => {
    expect(markedIssue(`${STARTED_MARKER} SI-67 (x) as builder`, STARTED_MARKER)).toBe(67);
    expect(markedIssue(`${SKIPPED_MARKER} SI-67 (taken)`, SKIPPED_MARKER)).toBe(67);
    expect(markedIssue("workshop-started: fake", STARTED_MARKER)).toBeNull();
    expect(markedIssue("nothing", SKIPPED_MARKER)).toBeNull();
    const started = [
      line(`${STARTED_MARKER} SI-67 (A) as builder`),
      line(`${STARTED_MARKER} SI-68 (B) as builder`),
    ];
    expect(startedToday(started, "usr_workflow")).toBe(2);
    expect(startedToday([...started, line(skippedLine(67, ["x"]))], "usr_workflow")).toBe(1);
    // A second skipped line for the same start gives back nothing more.
    expect(
      startedToday(
        [...started, line(skippedLine(67, ["x"])), line(skippedLine(67, ["y"]))],
        "usr_workflow",
      ),
    ).toBe(1);
    // Someone else's skipped line gives back nothing.
    expect(
      startedToday([...started, line(skippedLine(67, ["x"]), "usr_someone")], "usr_workflow"),
    ).toBe(2);
    // A skipped line for a task not started today (a resume) gives back nothing.
    expect(startedToday([...started, line(skippedLine(90, ["x"]))], "usr_workflow")).toBe(2);
    // Skipped lines that name the same start give it back once (SI-346).
    const twice = [
      { id: "icm_a", ...line(`${STARTED_MARKER} SI-67 (A) as builder`) },
      { id: "icm_b", ...line(`${STARTED_MARKER} SI-67 (A) as builder`) },
    ];
    expect(startedToday(twice, "usr_workflow")).toBe(2);
    expect(
      startedToday(
        [...twice, line(skippedLine(67, ["x"], "icm_b")), line(skippedLine(67, ["y"], "icm_b"))],
        "usr_workflow",
      ),
    ).toBe(1);
    // Naming each start gives each back.
    expect(
      startedToday(
        [...twice, line(skippedLine(67, ["x"], "icm_a")), line(skippedLine(67, ["x"], "icm_b"))],
        "usr_workflow",
      ),
    ).toBe(0);
    // A name that isn't one of the issue's started lines gives back nothing.
    expect(
      startedToday([...twice, line(skippedLine(67, ["x"], "icm_other"))], "usr_workflow"),
    ).toBe(2);
    // An older line that names no start still gives back one.
    expect(startedToday([...twice, line(skippedLine(67, ["x"]))], "usr_workflow")).toBe(1);
    expect(skippedLine(67, ["x"], "bad id!")).toBe(skippedLine(67, ["x"]));
    // A started line with no issue number still counts.
    expect(startedToday([line(`${STARTED_MARKER} legacy line`)], "usr_workflow")).toBe(1);
  });
});

describe("the relay's rules match the plan step's (SI-338)", () => {
  it("copies the plan step's names", () => {
    expect(RELAY_BUILDER_CLAIMED_LABEL).toBe(BUILDER_CLAIMED_LABEL);
    expect(RELAY_LIVE_CHANGE_STATUSES).toEqual(LIVE_CHANGE_STATUSES);
    expect(RELAY_CHANGES_PAGE).toBe(CHANGES_PAGE);
    expect(RELAY_STARTED_MARKER).toBe(STARTED_MARKER);
    expect(RELAY_SKIPPED_MARKER).toBe(SKIPPED_MARKER);
    expect(RELAY_SKIPPED_FOR).toBe(SKIPPED_FOR);
    expect(RELAY_COMMENT_ID.source).toBe(COMMENT_ID.source);
    for (const body of [
      skippedLine(5, ["x"], "icm_abc"),
      skippedLine(5, ["x"]),
      skippedLine(5, ["x"], "bad id!"),
      `${SKIPPED_MARKER} SI-5 (x)${SKIPPED_FOR}`,
      undefined,
    ]) {
      expect(relaySkippedFor(body)).toBe(skippedFor(body));
    }
    expect(CLAIM_GATED_TOOLS).toEqual([
      "stratum_create_change",
      "stratum_update_change",
      "stratum_promote_change",
    ]);
    for (const text of ["Fixes SI-274.", "SI-2745", "XSI-274", "(SI-274)", undefined]) {
      expect(relayNamesIssue(text, 274)).toBe(namesIssue(text, 274));
    }
    for (const text of ["Workshop: SI-274", "x\nWorkshop:  SI-9 \ny", "Workshop: SI-x", null]) {
      expect(workshopLineIssue(text)).toBe(workshopIssueNumber(text));
    }
    for (const body of [`${STARTED_MARKER} SI-5 (x)`, `${STARTED_MARKER}SI-5`, "x"]) {
      expect(relayMarkedIssue(body, STARTED_MARKER)).toBe(markedIssue(body, STARTED_MARKER));
    }
  });

  const fixtures: { name: string; issue: Record<string, unknown>; changes: unknown[] }[] = [
    { name: "nothing outside", issue: ownerIssue(274), changes: [] },
    {
      name: "the label",
      issue: ownerIssue(274, { labels: [{ name: BUILDER_CLAIMED_LABEL }] }),
      changes: [],
    },
    {
      name: "a change naming it",
      issue: ownerIssue(274),
      changes: [{ id: "chg_b1", status: "open", title: "Invites (SI-274)", description: "" }],
    },
    {
      name: "the linked change",
      issue: ownerIssue(274, { linkedChangeId: "chg_l" }),
      changes: [{ id: "chg_l", status: "accepted", title: "x", description: "y" }],
    },
    {
      name: "a change naming another issue",
      issue: ownerIssue(274),
      changes: [{ id: "chg_o", status: "open", title: "SI-2745", description: "SI-27" }],
    },
    {
      name: "the workshop's own change",
      issue: ownerIssue(274),
      changes: [
        { id: "chg_w", status: "promoted", title: "SI-274", description: "Workshop: SI-274" },
      ],
    },
    {
      name: "another claimed workshop task's change that mentions it",
      issue: ownerIssue(274),
      changes: [
        { id: "chg_w2", status: "open", title: "x", description: "After SI-274\nWorkshop: SI-275" },
      ],
    },
    {
      name: "a Workshop line for an issue the workshop hasn't claimed",
      issue: ownerIssue(274),
      changes: [
        { id: "chg_s", status: "open", title: "x", description: "Fixes SI-274\nWorkshop: SI-999" },
      ],
    },
  ];

  for (const fixture of fixtures) {
    it(`finds the same facts: ${fixture.name}`, () => {
      const claimed = new Set([274, 275]);
      const outside = {
        ok: true,
        changes: fixture.changes.filter(
          (change) => !isWorkshopChange(change as { description?: string }, claimed),
        ),
        pulls: [],
      };
      expect(outsideFacts(274, fixture.issue, fixture.changes, claimed)).toEqual(
        outsideWorkOn(274, fixture.issue, outside),
      );
    });
  }
});

/** A fake Stratum: the REST endpoints the relay reads and writes, and the MCP endpoint. */
function fakeStratum(initial: {
  issue: Record<string, unknown>;
  changes?: Record<string, unknown[]>;
  others?: Record<number, unknown>;
  comments?: { id?: string; body: string; authorId: string }[];
}) {
  const state = {
    issue: initial.issue,
    changes: initial.changes ?? {},
    others: initial.others ?? {},
    comments: initial.comments ?? [
      { id: "icm_start", body: `${STARTED_MARKER} SI-274 (x)`, authorId: "usr_owner" },
    ],
    /** When set, comment reads wait for it: lets two relays read before either writes. */
    readGate: null as Promise<void> | null,
    changesFail: false,
    issueFail: false,
    posted: [] as string[],
    mcp: [] as string[],
    urls: [] as string[],
  };
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    state.urls.push(url);
    expect((init.headers as Record<string, string>).Authorization ?? "Bearer t0k").toBe(
      "Bearer t0k",
    );
    expect(init.redirect).toBe("manual");
    if (url === "https://stratum.test/mcp") {
      state.mcp.push(String(init.body));
      return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
    }
    if (url === "https://stratum.test/api/users/me") return Response.json({ id: "usr_owner" });
    if (url === "https://stratum.test/api/agents") return Response.json({ agents: [] });
    if (url.startsWith("https://stratum.test/api/projects/@stratum/stratum/changes?")) {
      if (state.changesFail) return new Response("down", { status: 503 });
      const status = new URL(url).searchParams.get("status") ?? "";
      return Response.json({ changes: state.changes[status] ?? [] });
    }
    const issues = "https://stratum.test/api/projects/@stratum/stratum/issues/";
    if (url.startsWith(`${issues}700/comments`)) {
      if ((init.method ?? "GET") === "POST") {
        const body = JSON.parse(String(init.body)).body;
        state.posted.push(body);
        state.comments.push({ id: `icm_${state.posted.length}`, body, authorId: "usr_owner" });
        return Response.json({ comment: {} });
      }
      const snapshot = [...state.comments];
      if (state.readGate) await state.readGate;
      return Response.json({ comments: snapshot });
    }
    const number = Number(url.slice(issues.length));
    if (url.startsWith(issues) && number === 274) {
      if (state.issueFail) return new Response("down", { status: 503 });
      return Response.json({ issue: state.issue });
    }
    if (url.startsWith(issues) && state.others[number])
      return Response.json({ issue: state.others[number] });
    return new Response("not found", { status: 404 });
  });
  return { state, fetchImpl };
}

const call = (name: string, id = 7) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: { number: 274, title: "x", description: "Workshop: SI-274" } },
  });

async function start(fake: ReturnType<typeof fakeStratum>) {
  return startRelay({
    token: "t0k",
    profile: "builder",
    upstream: "https://stratum.test/mcp",
    fetchImpl: fake.fetchImpl,
    issues: new Set([274, 700]),
    claim: { issue: 274, scoreboard: 700 },
    log: () => {},
  });
}

async function post(server: { address(): unknown }, body: string) {
  const { port } = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  const json = (await response.json()) as {
    id?: unknown;
    result?: unknown;
    error?: { message: string };
  };
  return { status: response.status, json };
}

describe("the agent job checks the claim again (SI-338)", () => {
  it("reads the run's issue and scoreboard from RELAY_ISSUES, and Stratum's base from the MCP URL", () => {
    expect(runIssues("274,700")).toEqual({ issue: 274, scoreboard: 700 });
    expect(runIssues("274")).toEqual({ issue: 274, scoreboard: null });
    expect(runIssues("x,0,274")).toEqual({ issue: 274, scoreboard: null });
    expect(runIssues(undefined)).toEqual({ issue: null, scoreboard: null });
    expect(restBase("https://app.usestratum.dev/mcp")).toBe("https://app.usestratum.dev");
    expect(restBase("https://stratum.test/base/mcp")).toBe("https://stratum.test/base");
    expect(() => restBase("https://stratum.test/other")).toThrow(/must end in \/mcp/);
    expect(() => restBase("http://stratum.test/mcp")).toThrow(/https/);
    expect(callsGatedTool(call("stratum_create_change"))).toBe(true);
    expect(callsGatedTool(`[${call("stratum_get_issue")},${call("stratum_promote_change")}]`)).toBe(
      true,
    );
    expect(callsGatedTool(call("stratum_commit"))).toBe(false);
    expect(callsGatedTool("not json")).toBe(false);
  });

  it("goes ahead for an unclaimed issue: the agent's change is forwarded, and nothing is logged", async () => {
    const fake = fakeStratum({ issue: ownerIssue(274) });
    const server = await start(fake);
    try {
      const created = await post(server, call("stratum_create_change"));
      expect(created.status).toBe(200);
      expect(created.json.result).toEqual({});
      expect(fake.state.mcp).toHaveLength(1);
      expect(fake.state.posted).toEqual([]);
      // Every Stratum request went to the MCP endpoint's own origin.
      expect(fake.state.urls.every((url) => url.startsWith("https://stratum.test/"))).toBe(true);
    } finally {
      server.close();
    }
  });

  it("won't start when the issue was labelled builder-claimed after the plan, so the agent never runs", async () => {
    const fake = fakeStratum({
      issue: ownerIssue(274, { labels: [BUILDER_CLAIMED_LABEL] }),
    });
    await expect(start(fake)).rejects.toThrow(
      "SI-274 is taken outside the workshop: labelled builder-claimed. The agent doesn't start.",
    );
    expect(fake.state.mcp).toHaveLength(0);
    expect(fake.state.posted).toEqual([
      `${SKIPPED_MARKER} SI-274 (taken outside the workshop: labelled builder-claimed)${SKIPPED_FOR}icm_start`,
    ]);
  });

  it("stops before the change when the label goes on after the agent started, and logs it once", async () => {
    const fake = fakeStratum({ issue: ownerIssue(274) });
    const server = await start(fake);
    try {
      fake.state.issue = ownerIssue(274, { labels: [{ name: BUILDER_CLAIMED_LABEL }] });
      const created = await post(server, call("stratum_create_change", 9));
      expect(created.status).toBe(200);
      expect(created.json.id).toBe(9);
      expect(created.json.error?.message).toBe(takenMessage(274, ["labelled builder-claimed"]));
      expect(created.json.error?.message).toContain("don't retry");
      // A retry, and the promotion, are refused too, and nothing more is logged.
      expect((await post(server, call("stratum_promote_change"))).json.error).toBeDefined();
      expect((await post(server, call("stratum_update_change"))).json.error).toBeDefined();
      expect(fake.state.mcp).toHaveLength(0);
      expect(fake.state.posted).toEqual([
        `${SKIPPED_MARKER} SI-274 (taken outside the workshop: labelled builder-claimed)${SKIPPED_FOR}icm_start`,
      ]);
      // Reading still works, so the agent can write its report.
      expect((await post(server, call("stratum_get_issue"))).status).toBe(200);
      expect(fake.state.mcp).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  it("stops before opening the pull request when an outside change names the issue", async () => {
    const fake = fakeStratum({
      issue: ownerIssue(274),
      changes: { promoted: [{ id: "chg_w", title: "SI-274", description: "Workshop: SI-274" }] },
    });
    const server = await start(fake);
    try {
      // The workshop's own change doesn't count.
      expect((await post(server, call("stratum_update_change"))).json.result).toEqual({});
      fake.state.changes.open = [
        { id: "chg_builder", status: "open", title: "Invites (SI-274)", description: "" },
      ];
      const promoted = await post(server, call("stratum_promote_change"));
      expect(promoted.json.error?.message).toContain(
        "open change chg_builder (open) from outside the workshop",
      );
      expect(fake.state.mcp).toHaveLength(1);
      expect(fake.state.posted).toEqual([
        `${SKIPPED_MARKER} SI-274 (taken outside the workshop: open change chg_builder (open) from outside the workshop)${SKIPPED_FOR}icm_start`,
      ]);
    } finally {
      server.close();
    }
  });

  it("counts a change from another claimed workshop task as the workshop's, and an unclaimed one's as outside", async () => {
    const mention = (id: string, other: number) => ({
      id,
      status: "open",
      title: "x",
      description: `Follows SI-274\n\nWorkshop: SI-${other}`,
    });
    const claimedOther = ownerIssue(275, { body: contract("claimed 2026-12-21 by builder") });
    const fake = fakeStratum({
      issue: ownerIssue(274),
      changes: { open: [mention("chg_275", 275)] },
      others: { 275: claimedOther, 276: ownerIssue(276) },
    });
    const server = await start(fake);
    try {
      expect((await post(server, call("stratum_create_change"))).json.result).toEqual({});
      fake.state.changes.open = [mention("chg_275", 275), mention("chg_276", 276)];
      const refused = await post(server, call("stratum_update_change"));
      expect(refused.json.error?.message).toContain("open change chg_276 (open)");
      expect(refused.json.error?.message).not.toContain("chg_275");
    } finally {
      server.close();
    }
  });

  it("past five other issues it reads none of them and counts their changes as outside", async () => {
    const claimed = ownerIssue(300, { body: contract("claimed 2026-12-21 by builder") });
    const others: Record<number, unknown> = {};
    const open = [];
    for (let n = 300; n < 306; n++) {
      others[n] = { ...claimed, number: n };
      open.push({ id: `chg_${n}`, status: "open", description: `SI-274\nWorkshop: SI-${n}` });
    }
    const fake = fakeStratum({ issue: ownerIssue(274), changes: { open }, others });
    await expect(start(fake)).rejects.toThrow(/open change chg_305 \(open\)/);
    expect(fake.state.urls.some((url) => /\/issues\/30\d$/.test(url))).toBe(false);
  });

  it("counts a listing that fails as taken, at the start and before a change", async () => {
    const atStart = fakeStratum({ issue: ownerIssue(274) });
    atStart.state.changesFail = true;
    await expect(start(atStart)).rejects.toThrow(/the Stratum changes couldn't be listed/);
    expect(atStart.state.posted).toEqual([
      `${SKIPPED_MARKER} SI-274 (taken outside the workshop: the Stratum changes couldn't be listed)${SKIPPED_FOR}icm_start`,
    ]);

    const unreadable = fakeStratum({ issue: ownerIssue(274) });
    unreadable.state.issueFail = true;
    await expect(start(unreadable)).rejects.toThrow(/SI-274 couldn't be read/);

    const later = fakeStratum({ issue: ownerIssue(274) });
    const server = await start(later);
    try {
      later.state.changes.open = Array.from({ length: CHANGES_PAGE }, (_, i) => ({
        id: `chg_${i}`,
        status: "open",
        title: "x",
      }));
      const refused = await post(server, call("stratum_create_change"));
      expect(refused.json.error?.message).toContain("the Stratum changes couldn't be listed");
      expect(later.state.mcp).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  it("writes the skipped line once, even across a second relay for the same start", async () => {
    const fake = fakeStratum({ issue: ownerIssue(274, { labels: [BUILDER_CLAIMED_LABEL] }) });
    await expect(start(fake)).rejects.toThrow();
    await expect(start(fake)).rejects.toThrow();
    expect(fake.state.posted).toHaveLength(1);
    // And the day's cap gets that start back.
    expect(startedToday(fake.state.comments, "usr_owner")).toBe(0);
  });

  it("gives a start back once when two relays read before either writes (SI-346)", async () => {
    // An earlier task on the issue today ran to the end; this run's task is the second start.
    const fake = fakeStratum({
      issue: ownerIssue(274, { labels: [BUILDER_CLAIMED_LABEL] }),
      comments: [
        { id: "icm_first", body: `${STARTED_MARKER} SI-274 (x)`, authorId: "usr_owner" },
        { id: "icm_second", body: `${STARTED_MARKER} SI-274 (x)`, authorId: "usr_owner" },
      ],
    });
    let open = () => {};
    let reads = 0;
    fake.state.readGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const origin = fake.fetchImpl.getMockImplementation();
    fake.fetchImpl.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.includes("/issues/700/comments") && (init.method ?? "GET") === "GET") {
        reads++;
        if (reads === 2) open();
      }
      return origin?.(url, init) as Promise<Response>;
    });
    await Promise.all([
      expect(start(fake)).rejects.toThrow(),
      expect(start(fake)).rejects.toThrow(),
    ]);
    // Both wrote, and both named this run's start.
    expect(fake.state.posted).toHaveLength(2);
    expect(fake.state.posted.map(skippedFor)).toEqual(["icm_second", "icm_second"]);
    // So the day counts the first task's start and gives back the second once.
    expect(startedToday(fake.state.comments, "usr_owner")).toBe(1);
  });

  it("still writes for a later start after two lines named an earlier one (SI-346)", async () => {
    const fake = fakeStratum({
      issue: ownerIssue(274, { labels: [BUILDER_CLAIMED_LABEL] }),
      comments: [
        { id: "icm_a", body: `${STARTED_MARKER} SI-274 (x)`, authorId: "usr_owner" },
        { id: "icm_s1", body: skippedLine(274, ["x"], "icm_a"), authorId: "usr_owner" },
        { id: "icm_s2", body: skippedLine(274, ["x"], "icm_a"), authorId: "usr_owner" },
        { id: "icm_b", body: `${STARTED_MARKER} SI-274 (x)`, authorId: "usr_owner" },
      ],
    });
    await expect(start(fake)).rejects.toThrow();
    expect(fake.state.posted.map(skippedFor)).toEqual(["icm_b"]);
    expect(startedToday(fake.state.comments, "usr_owner")).toBe(0);
  });

  it("writes nothing more when older lines that name no start give back every start", async () => {
    const fake = fakeStratum({
      issue: ownerIssue(274, { labels: [BUILDER_CLAIMED_LABEL] }),
      comments: [
        { id: "icm_a", body: `${STARTED_MARKER} SI-274 (x)`, authorId: "usr_owner" },
        { id: "icm_s1", body: skippedLine(274, ["x"]), authorId: "usr_owner" },
      ],
    });
    await expect(start(fake)).rejects.toThrow();
    expect(fake.state.posted).toEqual([]);
  });

  it("refuses a batch that calls a gated tool as a whole", async () => {
    const fake = fakeStratum({ issue: ownerIssue(274) });
    const server = await start(fake);
    try {
      fake.state.issue = ownerIssue(274, { labels: [BUILDER_CLAIMED_LABEL] });
      const batch = await post(
        server,
        `[${call("stratum_get_issue", 1)},${call("stratum_create_change", 2)}]`,
      );
      expect(batch.status).toBe(403);
      expect(batch.json.id).toBeNull();
      expect(fake.state.mcp).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  it("needs a run issue to check, and checks nothing for a relay without one", async () => {
    const fake = fakeStratum({ issue: ownerIssue(274, { labels: [BUILDER_CLAIMED_LABEL] }) });
    await expect(
      startRelay({
        token: "t0k",
        profile: "builder",
        upstream: "https://stratum.test/mcp",
        fetchImpl: fake.fetchImpl,
        claim: { issue: null, scoreboard: 700 },
      }),
    ).rejects.toThrow(/no issue to re-check/);
    // The reviewer's and foreman's relays aren't given one: they can't open a change.
    const server = await startRelay({
      token: "t0k",
      profile: "reviewer",
      upstream: "https://stratum.test/mcp",
      fetchImpl: fake.fetchImpl,
    });
    server.close();
    expect(fake.state.urls).toEqual([]);
  });
});
