/**
 * The troubleshooting guide's "Invited teams" entries quote what Stratum says
 * (SI-241). Each quoted message must still appear in the code, so rewording one
 * in `src/` fails here until the guide says the same.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");

/** Every message the "Invited teams" section quotes, exactly as the code has it. */
const INVITED_TEAM_MESSAGES = [
  // Sign-up refused: the OAuth page and the email form.
  "Invite-only for now",
  "hasn't been invited to Stratum.",
  "This address hasn't been invited. Sign-up is invite-only for now.",
  // The project page when no GitHub App installation covers the repository.
  "Connect GitHub so Stratum can open pull requests.",
  // Importing a private repository.
  "This GitHub repository is private, or Stratum can't see it.",
  "Install the Stratum GitHub App on it, link the installation at /github/app/setup, then import again.",
  "This GitHub repository is private, so its project has to be private too.",
  // A policy file that doesn't parse (the path and reason are filled in).
  "is present but invalid (",
  "); merges are blocked until it is fixed.",
  // No policy file on the default branch.
  "so its only evaluators were the secret scan and the default size limits.",
  "No policy file",
] as const;

function sourceText(dir: string): string {
  let text = "";
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) text += sourceText(path);
    else if (/\.(ts|tsx)$/.test(entry.name)) text += `${readFileSync(path, "utf8")}\n`;
  }
  return text;
}

const src = sourceText(join(ROOT, "src"));
const guide = readFileSync(join(ROOT, "docs/user-guide/troubleshooting.md"), "utf8");
const section = guide.slice(guide.indexOf("## Invited teams"), guide.indexOf("## Authentication"));

describe("the troubleshooting guide's Invited teams section", () => {
  it("exists, ahead of the other sections", () => {
    expect(guide.indexOf("## Invited teams")).toBeGreaterThan(-1);
    expect(guide.indexOf("## Invited teams")).toBeLessThan(guide.indexOf("## Authentication"));
  });

  it.each(INVITED_TEAM_MESSAGES)("quotes %j, which the code still says", (message) => {
    // JSX splits text around a `{...}`; compare with whitespace collapsed.
    const flat = (text: string) => text.replace(/\s+/g, " ");
    expect(flat(src)).toContain(flat(message));
    expect(flat(section)).toContain(flat(message));
  });
});
