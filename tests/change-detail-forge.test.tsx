/**
 * The change page in forge mode (SI-317): a project linked to GitHub that
 * mirrors to it merges changes here, so the page offers no Promote (every
 * promote would be refused with PUSH_MIRROR_ENABLED) and says where the change
 * merges. In layer mode it is unchanged.
 */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { ChangeDetailPage } from "../src/ui/pages/change-detail";

const change = {
  id: "chg_forge1",
  project: "@acme/app",
  workspace: "fix-bug",
  status: "accepted",
  evalPassed: true,
  createdAt: "2026-12-01T02:00:00.000Z",
};

function render(props: { layerMode?: boolean; mergesInStratum?: boolean; status?: string }) {
  return renderToString(
    <ChangeDetailPage
      change={{ ...change, status: props.status ?? change.status }}
      evalRuns={[]}
      provenance={null}
      canReview
      user={null}
      {...(props.layerMode !== undefined ? { layerMode: props.layerMode } : {})}
      {...(props.mergesInStratum !== undefined ? { mergesInStratum: props.mergesInStratum } : {})}
    />,
  );
}

describe("ChangeDetailPage in forge mode (SI-317)", () => {
  it("offers no Promote and says the change merges in Stratum when the mirror is on", () => {
    const html = render({ layerMode: false, mergesInStratum: true });
    expect(html).not.toContain("Promote to GitHub");
    expect(html).not.toContain("/github-pr");
    expect(html).toContain("data-merges-in-stratum");
    expect(html).toContain("this change merges here in Stratum");
    expect(html).toContain("Merge change");
  });

  it("is unchanged in layer mode: Promote is offered and nothing says it merges here", () => {
    const html = render({ layerMode: true, mergesInStratum: false });
    expect(html).toContain("Promote to GitHub");
    expect(html).not.toContain("data-merges-in-stratum");
  });

  it("offers no Promote for a project with no GitHub repository, and says nothing about a mirror", () => {
    const html = render({});
    expect(html).not.toContain("Promote to GitHub");
    expect(html).not.toContain("data-merges-in-stratum");
  });

  it("drops the line once the change is closed", () => {
    const html = render({ layerMode: false, mergesInStratum: true, status: "merged" });
    expect(html).not.toContain("data-merges-in-stratum");
  });
});
