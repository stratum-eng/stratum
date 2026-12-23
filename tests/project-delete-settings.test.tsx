/**
 * The settings page's delete form follows the delete route (SI-427): the
 * project's owner, or an admin of the org that owns it, sees it; a writer
 * doesn't.
 */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { ProjectSettingsPage } from "../src/ui/pages/project-settings";

const render = (props: { isOwner: boolean; canDelete?: boolean }) =>
  renderToString(
    <ProjectSettingsPage
      project={{ name: "app", namespace: "@acme", slug: "app", createdAt: "2026-11-01T00:00:00Z" }}
      isOwner={props.isOwner}
      {...(props.canDelete !== undefined ? { canDelete: props.canDelete } : {})}
      user={{ id: "usr_ada", email: "ada@example.com", username: "ada" }}
    />,
  );

describe("the settings page's delete form", () => {
  it("is shown to an org admin of an org project, with the typed confirmation", () => {
    const html = render({ isOwner: false, canDelete: true });
    expect(html).toContain("Danger zone");
    expect(html).toContain('action="/api/projects/@acme/app/delete"');
    expect(html).toContain('name="confirm"');
  });

  it("is left out for someone who can't delete the project", () => {
    expect(render({ isOwner: false, canDelete: false })).not.toContain("Danger zone");
    expect(render({ isOwner: false })).not.toContain("Danger zone");
  });

  it("is shown to a personal project's owner when the page doesn't say otherwise", () => {
    expect(render({ isOwner: true })).toContain("Danger zone");
  });
});
