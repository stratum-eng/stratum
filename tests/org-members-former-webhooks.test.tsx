/**
 * The org members page's list of webhooks created by people who are no longer
 * active members (SI-428): shown only when there is one, each with its
 * project, URL, creator and state in the project webhooks page's words.
 */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { type OrgFormerMemberWebhookRow, OrgMembersPage } from "../src/ui/pages/org-members";

const render = (rows?: OrgFormerMemberWebhookRow[]): string =>
  renderToString(
    <OrgMembersPage
      user={{ id: "usr_ada", email: "ada@example.com", username: "ada" }}
      org={{ slug: "acme", name: "Acme", ownerId: "usr_olive" }}
      members={[
        { userId: "usr_ada", username: "ada", role: "admin", joinedAt: "2026-12-01T00:00:00Z" },
      ]}
      teams={[]}
      {...(rows !== undefined ? { formerMemberWebhooks: rows } : {})}
    />,
  );

const row = (overrides: Partial<OrgFormerMemberWebhookRow>): OrgFormerMemberWebhookRow => ({
  id: "wh_1",
  project: "@acme/app",
  url: "https://hooks.example.com/one",
  creator: "max",
  creatorState: "former",
  state: "active",
  ...overrides,
});

describe("the members page's webhooks from former members", () => {
  it("is left out when there are none", () => {
    expect(render()).not.toContain("Webhooks from former members");
    expect(render([])).not.toContain("Webhooks from former members");
  });

  it("lists each webhook with its project, creator and state", () => {
    const html = render([
      row({}),
      row({
        id: "wh_2",
        url: "https://hooks.example.com/two",
        creator: "dee",
        creatorState: "deactivated",
        state: "paused",
      }),
      row({ id: "wh_3", url: "https://hooks.example.com/three", creator: null, state: "disabled" }),
    ]);
    expect(html).toContain("Webhooks from former members");
    expect(html).toContain('<code class="webhook-url">https://hooks.example.com/one</code>');
    expect(html).toContain('href="/@acme/app/webhooks"');
    expect(html).toContain("@max");
    expect(html).toContain("(no longer a member)");
    expect(html).toContain("@dee");
    expect(html).toContain("(deactivated)");
    expect(html).toContain("A deleted account");
    expect(html).toContain("Active");
    expect(html).toContain("Paused after repeated failures");
    expect(html).toContain("Disabled");
  });
});
