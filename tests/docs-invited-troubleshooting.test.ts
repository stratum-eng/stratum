/**
 * The troubleshooting guide's "Invited teams" entries quote what Stratum says
 * (SI-241). Each quoted message must still appear in the code, so rewording one
 * in `src/` fails here until the guide says the same.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");

/**
 * Every message the "Invited teams" section quotes, with the file that says it,
 * so a reworded message fails here even if another file has the old words.
 */
const INVITED_TEAM_MESSAGES: ReadonlyArray<readonly [message: string, file: string]> = [
  // Sign-up refused: the OAuth page and the email form.
  ["Invite-only for now", "src/routes/oauth-signup.tsx"],
  ["Neither is on the invite list.", "src/routes/signup.tsx"],
  ["It isn't on the invite list.", "src/routes/signup.tsx"],
  [
    "You can also sign up with the email link sent to the invited address.",
    "src/routes/oauth-signup.tsx",
  ],
  // The project page when no GitHub App installation covers the repository.
  ["Connect GitHub so Stratum can open pull requests.", "src/ui/pages/repo.tsx"],
  // Importing a private repository.
  ["This GitHub repository is private, or Stratum can't see it.", "src/github/private-source.ts"],
  [
    "Install the Stratum GitHub App on it, link the installation at /github/app/setup, then import again.",
    "src/github/private-source.ts",
  ],
  [
    "This GitHub repository is private, so its project has to be private too.",
    "src/routes/projects.ts",
  ],
  // A policy file that doesn't parse (the path and reason are filled in).
  ["Policy file ", "src/evaluation/policy-loader.ts"],
  [" is present but invalid (", "src/evaluation/policy-loader.ts"],
  ["); merges are blocked until it is fixed.", "src/evaluation/policy-loader.ts"],
  // No policy file on the default branch.
  [
    "so its only evaluators were the secret scan and the default size limits.",
    "src/evaluation/policy-notice.ts",
  ],
  ["No policy file", "src/ui/pages/repo.tsx"],
];

const guide = readFileSync(join(ROOT, "docs/user-guide/troubleshooting.md"), "utf8");
const section = guide.slice(guide.indexOf("## Invited teams"), guide.indexOf("## Authentication"));

describe("the troubleshooting guide's Invited teams section", () => {
  it("exists, ahead of the other sections", () => {
    expect(guide.indexOf("## Invited teams")).toBeGreaterThan(-1);
    expect(guide.indexOf("## Invited teams")).toBeLessThan(guide.indexOf("## Authentication"));
  });

  it.each(INVITED_TEAM_MESSAGES)("quotes %j, which %s still says", (message, file) => {
    // JSX splits text around a `{...}`; compare with whitespace collapsed.
    const flat = (text: string) => text.replace(/\s+/g, " ");
    expect(flat(readFileSync(join(ROOT, file), "utf8"))).toContain(flat(message));
    expect(flat(section)).toContain(flat(message));
  });
});
