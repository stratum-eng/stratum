/** @jsxImportSource hono/jsx */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import type { EventRecord } from "../src/storage/events";
import { ActivityPage, describeEvent, foldActivity } from "../src/ui/pages/activity";

function makeEvent(overrides: Partial<EventRecord>): EventRecord {
  return {
    id: "evt_1",
    type: "change.created",
    project: "my-project",
    actorType: "user",
    payload: {},
    status: "processed",
    attempts: 1,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const project = { name: "my-project", namespace: "@user", slug: "my-project" };

describe("describeEvent", () => {
  it("describes change lifecycle events verb first", () => {
    expect(
      describeEvent(
        makeEvent({ type: "change.created", payload: { changeId: "chg_1", workspace: "ws-1" } }),
      ),
    ).toBe("Opened chg_1 from workspace ws-1");
    expect(
      describeEvent(
        makeEvent({
          type: "change.evaluated",
          payload: { changeId: "chg_1", score: 0.91, passed: true },
        }),
      ),
    ).toBe("Gates passed on chg_1 (score 0.91)");
    expect(
      describeEvent(
        makeEvent({
          type: "change.merged",
          payload: { changeId: "chg_1", commit: "abcdef1234567" },
        }),
      ),
    ).toBe("Merged chg_1 as abcdef1");
    expect(
      describeEvent(makeEvent({ type: "change.rejected", payload: { changeId: "chg_1" } })),
    ).toBe("Rejected chg_1");
  });

  it("describes a promotion and posted review findings (SI-393)", () => {
    expect(
      describeEvent(
        makeEvent({
          type: "change.promoted",
          payload: {
            changeId: "chg_1",
            pullRequestNumber: 12,
            pullRequestUrl: "https://github.com/a/b/pull/12",
          },
        }),
      ),
    ).toBe("Promoted chg_1 to GitHub as pull request #12");
    expect(
      describeEvent(makeEvent({ type: "change.promoted", payload: { changeId: "chg_1" } })),
    ).toBe("Promoted chg_1 to GitHub");
    expect(
      describeEvent(
        makeEvent({
          type: "review.findings_posted",
          payload: { changeId: "chg_1", pullRequestNumber: 12, count: 3 },
        }),
      ),
    ).toBe("Posted 3 review findings on chg_1 (pull request #12)");
    expect(
      describeEvent(
        makeEvent({ type: "review.findings_posted", payload: { changeId: "chg_1", count: 1 } }),
      ),
    ).toBe("Posted 1 review finding on chg_1");
    expect(
      describeEvent(
        makeEvent({ type: "review.findings_posted", payload: { changeId: "chg_1", count: "x" } }),
      ),
    ).toBe("Posted review findings on chg_1");
  });

  it("names a change by its title when the page knows it", () => {
    const ctx = { changeTitles: { chg_1: "Fix the login redirect" } };
    expect(
      describeEvent(makeEvent({ type: "change.rejected", payload: { changeId: "chg_1" } }), ctx),
    ).toBe("Rejected Fix the login redirect");
  });

  it("describes project and workspace events", () => {
    expect(describeEvent(makeEvent({ type: "project.created" }))).toBe("Created the project");
    expect(
      describeEvent(
        makeEvent({ type: "project.imported", payload: { sourceUrl: "https://github.com/a/b" } }),
      ),
    ).toBe("Imported from github.com/a/b");
    expect(
      describeEvent(makeEvent({ type: "workspace.created", payload: { workspace: "ws-1" } })),
    ).toBe("Created workspace ws-1");
    expect(
      describeEvent(makeEvent({ type: "sync.completed", payload: { commit: "abcdef1234567" } })),
    ).toBe("Synced from upstream at abcdef1");
  });

  it("puts an unknown event type in words, never dotted", () => {
    expect(describeEvent(makeEvent({ type: "something.else" }))).toBe("Something else");
  });

  it("tolerates missing payload fields", () => {
    expect(describeEvent(makeEvent({ type: "change.merged", payload: {} }))).toBe(
      "Merged a change",
    );
    expect(describeEvent(makeEvent({ type: "sync.completed", payload: {} }))).toBe(
      "Synced from upstream",
    );
  });
});

describe("foldActivity", () => {
  it("folds a run of identical system events and leaves people's events alone", () => {
    const rows = foldActivity([
      makeEvent({ id: "s1", type: "sync.completed", actorType: "system" }),
      makeEvent({ id: "s2", type: "sync.completed", actorType: "system" }),
      makeEvent({ id: "s3", type: "sync.completed", actorType: "system" }),
      makeEvent({ id: "u1", type: "change.merged", actorType: "user", actorId: "usr_1" }),
      makeEvent({ id: "u2", type: "change.merged", actorType: "user", actorId: "usr_1" }),
      makeEvent({ id: "s4", type: "sync.completed", actorType: "system" }),
    ]);
    expect(rows.map((r) => [r.event.id, r.count])).toEqual([
      ["s1", 3],
      ["u1", 1],
      ["u2", 1],
      ["s4", 1],
    ]);
  });

  it("keeps system events with different payloads apart, except syncs", () => {
    const rows = foldActivity([
      makeEvent({ id: "m1", type: "mirror.failed", actorType: "system", payload: { repo: "a" } }),
      makeEvent({ id: "m2", type: "mirror.failed", actorType: "system", payload: { repo: "b" } }),
      makeEvent({ id: "m3", type: "mirror.failed", actorType: "system", payload: { repo: "b" } }),
      makeEvent({
        id: "s1",
        type: "sync.completed",
        actorType: "system",
        payload: { commit: "aaaaaaa1" },
      }),
      makeEvent({
        id: "s2",
        type: "sync.completed",
        actorType: "system",
        payload: { commit: "bbbbbbb2" },
      }),
    ]);
    expect(rows.map((r) => [r.event.id, r.count])).toEqual([
      ["m1", 1],
      ["m2", 2],
      ["s1", 2],
    ]);
  });
});

describe("ActivityPage actors", () => {
  it("never credits the system with a person's or an agent's event", () => {
    const html = renderToString(
      <ActivityPage
        project={project}
        events={[
          makeEvent({ id: "e1", type: "project.created", actorType: "user" }),
          makeEvent({
            id: "e2",
            type: "workspace.created",
            actorType: "agent",
            payload: { workspace: "w" },
          }),
        ]}
        user={null}
      />,
    );
    expect(html).toContain("Unknown user");
    expect(html).toContain("Unknown agent");
    expect(html).not.toContain(">System<");
  });

  it("lists every folded sync's commit on the count", () => {
    const html = renderToString(
      <ActivityPage
        project={project}
        events={[
          makeEvent({
            id: "s1",
            type: "sync.completed",
            actorType: "system",
            payload: { commit: "aaaaaaa1" },
          }),
          makeEvent({
            id: "s2",
            type: "sync.completed",
            actorType: "system",
            payload: { commit: "bbbbbbb2" },
          }),
        ]}
        user={null}
      />,
    );
    expect(html).toContain('title="2 times in a row: aaaaaaa, bbbbbbb"');
  });
});

describe("ActivityPage", () => {
  it("renders an empty state when there are no events", () => {
    const html = renderToString(<ActivityPage project={project} events={[]} user={null} />);
    expect(html).toContain("No activity yet");
  });

  it("names who did it, links the change by title, and links issues", () => {
    const events = [
      makeEvent({
        id: "evt_1",
        type: "change.merged",
        actorType: "user",
        actorId: "usr_1",
        payload: { changeId: "chg_42", commit: "abcdef1234" },
      }),
      makeEvent({
        id: "evt_2",
        type: "workspace.created",
        actorType: "agent",
        actorId: "agt_1",
        payload: { workspace: "ws-9" },
      }),
      makeEvent({
        id: "evt_3",
        type: "issue.opened",
        actorType: "user",
        actorId: "usr_1",
        payload: { issueNumber: 7, title: "Dark mode" },
      }),
      makeEvent({ id: "evt_4", type: "sync.completed", actorType: "system" }),
      makeEvent({ id: "evt_5", type: "sync.completed", actorType: "system" }),
    ];
    const html = renderToString(
      <ActivityPage
        project={project}
        events={events}
        user={null}
        actors={{ users: { usr_1: "alice" }, agents: { agt_1: "builder" } }}
        changeTitles={{ chg_42: "Fix the login redirect" }}
      />,
    );

    expect(html).toContain("@alice");
    expect(html).toMatch(
      /builder<\/span>\s*<span class="activity-actor activity-actor-agent">agent<\/span>/,
    );
    expect(html).toContain('<span class="activity-system">System</span>');
    expect(html).toContain(
      'Merged <a href="/changes/chg_42">Fix the login redirect</a> as abcdef1',
    );
    expect(html).toContain('Opened issue <a href="/@user/my-project/issues/7">#7 Dark mode</a>');
    expect(html).toContain("Created workspace ws-9");
    // Two syncs in a row read as one row with a count.
    expect(html.match(/Synced from upstream/g)).toHaveLength(1);
    expect(html).toContain("×2");
    // No raw actor enum badges any more.
    expect(html).not.toContain("activity-actor-user");
  });

  it("dates each event with the shared relative format, absolute UTC on hover", () => {
    const createdAt = "2026-01-02T03:04:05.000Z";
    const html = renderToString(
      <ActivityPage project={project} events={[makeEvent({ createdAt })]} user={null} />,
    );
    // Older than a week: the written date, never the locale's "1/2/2026".
    expect(html).toContain(
      `<time datetime="${createdAt}" title="Jan 2, 2026, 03:04 UTC">Jan 2, 2026</time>`,
    );
    expect(html).not.toContain("1/2/2026");
  });

  it("escapes untrusted payload content", () => {
    const events = [
      makeEvent({
        type: "workspace.created",
        payload: { workspace: '<script>alert("xss")</script>' },
      }),
    ];
    const html = renderToString(<ActivityPage project={project} events={events} user={null} />);
    expect(html).not.toContain("<script>alert");
  });
});
