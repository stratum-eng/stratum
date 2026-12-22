import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import {
  MOVE_ERROR_MESSAGES,
  moveErrorMessage,
  ProjectSettingsPage,
} from "../src/ui/pages/project-settings";

const render = (props: {
  isOwner?: boolean;
  moveTargets?: { slug: string; name: string }[];
  moveError?: string;
}) =>
  renderToString(
    <ProjectSettingsPage
      project={{ name: "api", namespace: "@ada", slug: "api", createdAt: "2026-11-01T00:00:00Z" }}
      isOwner={props.isOwner ?? true}
      {...(props.moveTargets ? { moveTargets: props.moveTargets } : {})}
      {...(props.moveError ? { moveError: props.moveError } : {})}
      user={{ id: "usr_ada", email: "ada@example.com", username: "ada" }}
    />,
  );

describe("moving a project from its settings page (SI-254)", () => {
  it("offers the organizations the owner administers and asks for the path", () => {
    const html = render({ moveTargets: [{ slug: "acme", name: "Acme" }] });
    expect(html).toContain("Move to an organization");
    expect(html).toContain('action="/api/projects/@ada/api/move"');
    expect(html).toContain('<option value="acme">Acme (@acme)</option>');
    expect(html).toContain('name="confirm"');
    expect(html).toContain("Every member of the organization can see it");
  });

  it("is left out with no organization to move into, or for someone who isn't the owner", () => {
    expect(render({ moveTargets: [] })).not.toContain("Move to an organization");
    expect(render({})).not.toContain("Move to an organization");
    expect(render({ isOwner: false, moveTargets: [{ slug: "acme", name: "Acme" }] })).not.toContain(
      "Move to an organization",
    );
  });

  it("says why the last move was refused", () => {
    const html = render({
      moveTargets: [{ slug: "acme", name: "Acme" }],
      moveError: MOVE_ERROR_MESSAGES.NOT_ORG_ADMIN,
    });
    expect(html).toContain("You need to be an admin of that organization");
  });

  it("shows only its own sentences for a refusal code from the URL", () => {
    expect(moveErrorMessage("GITHUB_NOT_LINKED")).toContain("Stratum App installation");
    expect(moveErrorMessage("<script>alert(1)</script>")).toBe(
      "The project couldn't be moved. Try again.",
    );
    for (const code of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(moveErrorMessage(code)).toBe("The project couldn't be moved. Try again.");
    }
    expect(moveErrorMessage(undefined)).toBeUndefined();
    expect(moveErrorMessage("")).toBeUndefined();
  });
});
