import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { WebhooksPage } from "../src/ui/pages/webhooks";

const project = { name: "api", namespace: "@alice", slug: "api" };

const render = (withWebhook: boolean): string =>
  renderToString(
    <WebhooksPage
      project={project}
      webhooks={
        withWebhook
          ? [
              {
                webhook: {
                  id: "wh_1",
                  project: "api",
                  projectId: "proj_alice",
                  url: "https://alice.example.com/hook",
                  events: "*",
                  active: true,
                  createdBy: "user_test",
                  createdAt: "2026-01-01T00:00:00.000Z",
                },
                deliveries: [],
              },
            ]
          : []
      }
      subscribableEvents={["change.created"]}
      user={{ id: "user_test", email: "t@x.io", username: "test" }}
      nonce="test-nonce"
    />,
  );

describe("webhooks management page — regenerate secret", () => {
  it("offers a per-webhook regenerate action guarded by a nonce'd confirm", () => {
    const html = render(true);
    expect(html).toContain('action="/api/projects/@alice/api/webhooks/wh_1/regenerate-secret"');
    expect(html).toContain("Regenerate secret");
    // The confirm is wired by a CSP-nonce'd script, not an inline handler.
    expect(html).toContain('nonce="test-nonce"');
    expect(html).toContain("webhook-regenerate-form");
    expect(html).not.toMatch(/onsubmit=/i);
  });

  it("emits a confirm script that parses and blocks the submit when declined", () => {
    // A syntax error in this script is silent: the browser drops it, no
    // listener is attached, and the secret rotates without asking.
    const match = render(true).match(/<script nonce="test-nonce">([\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();
    const source = match?.[1] ?? "";

    const listeners: Array<(event: { preventDefault: () => void }) => void> = [];
    const form = {
      addEventListener: (_type: string, fn: (event: { preventDefault: () => void }) => void) =>
        listeners.push(fn),
    };
    const document = { querySelectorAll: () => [form] };
    const confirm = () => false;
    new Function("document", "confirm", source)(document, confirm);

    expect(listeners).toHaveLength(1);
    let prevented = false;
    listeners[0]?.({
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
  });

  it("renders no confirm script when there are no webhooks", () => {
    expect(render(false)).not.toContain("webhook-regenerate-form");
  });
});

describe("webhooks management page — paused after repeated failures (SI-384)", () => {
  const hook = {
    id: "wh_1",
    project: "api",
    projectId: "proj_alice",
    url: "https://alice.example.com/hook",
    events: "*",
    active: false,
    createdBy: "user_test",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const page = (entry: { pausedAt?: string; active?: boolean }) =>
    renderToString(
      <WebhooksPage
        project={project}
        webhooks={[
          {
            webhook: { ...hook, active: entry.active ?? false },
            deliveries: [
              {
                id: "whd_1",
                webhookId: "wh_1",
                eventId: "evt_1",
                eventType: "change.merged",
                status: "failed",
                attempt: 3,
                statusCode: 503,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ],
            ...(entry.pausedAt !== undefined ? { pausedAt: entry.pausedAt } : {}),
          },
        ]}
        subscribableEvents={["change.created"]}
        user={{ id: "user_test", email: "t@x.io", username: "test" }}
        nonce="test-nonce"
      />,
    );

  it("shows the paused banner with a Resume button in place of Enable", () => {
    const html = page({ pausedAt: "2026-01-01T00:00:00.000Z" });
    expect(html).toContain("Paused after repeated failures");
    expect(html).toContain('action="/api/projects/@alice/api/webhooks/wh_1/resume"');
    expect(html).toContain("Resume");
    expect(html).not.toContain('action="/api/projects/@alice/api/webhooks/wh_1/toggle"');
    expect(html).toContain("20 events in a row failed");
  });

  it("shows a webhook turned off by hand as Disabled, with Enable", () => {
    const html = page({});
    expect(html).not.toContain("Paused after repeated failures");
    expect(html).toContain("Disabled");
    expect(html).toContain('action="/api/projects/@alice/api/webhooks/wh_1/toggle"');
    expect(html).not.toContain("/resume");
  });

  it("ignores a stale pause marker on an active webhook", () => {
    const html = page({ active: true, pausedAt: "2026-01-01T00:00:00.000Z" });
    expect(html).not.toContain("Paused after repeated failures");
    expect(html).toContain("Disable");
  });

  it("labels a retry in the delivery log with its attempt number", () => {
    expect(page({})).toContain("attempt 3 of 5");
  });
});
