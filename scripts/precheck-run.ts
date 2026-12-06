/**
 * `npm run precheck [base]`: the PR checks agents most often fail, run on the working
 * tree before pushing to a Stratum workspace (Stratum issue #79). Rules live in
 * scripts/precheck.ts.
 *
 * Compares the working tree, untracked files included, with its merge base against
 * `base` (default `origin/main`). The Docs & Changelog rules read the change
 * description from `--body-file <path>` or the PR_BODY environment variable, for its
 * `No docs needed:` / `No changelog:` lines; without one they need the docs and the
 * fragment themselves. Runs under vite-node, because the secret scanner is the
 * Worker's own module.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { scanContentForSecrets } from "../src/evaluation/secret-scanner";
import { CHANGELOG_OPT_OUT, DOCS_OPT_OUT, checkPullRequest } from "./pr-docs.ts";
import {
  type ChangedFile,
  type PrecheckFailure,
  findSecrets,
  formatReport,
  mirrorChecksNeeded,
  parseNameStatus,
  wholeFileAsAdded,
} from "./precheck.ts";
import { parseUnifiedDiff } from "./ui-review.ts";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
let bodyFile: string | undefined;
const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--body-file") bodyFile = args[++i];
  else positional.push(args[i] as string);
}
const base = positional[0] ?? "origin/main";

const git = (...gitArgs: string[]): string =>
  execFileSync("git", gitArgs, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

let mergeBase: string;
try {
  mergeBase = git("merge-base", base, "HEAD").trim();
} catch {
  console.error(
    `precheck: can't find a merge base with ${base}. Fetch it first: git fetch origin main`,
  );
  process.exit(2);
}

const untracked = git("ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean);
const files: ChangedFile[] = [
  ...parseNameStatus(git("diff", "--name-status", "-M", mergeBase)),
  ...untracked.map((path) => ({ path, status: "added" })),
];
const paths = files.map((file) => file.path);

const failures: PrecheckFailure[] = [];
const ran: string[] = [];

// Docs & Changelog, as the PR check decides it.
const body = bodyFile ? readFileSync(bodyFile, "utf8") : (process.env.PR_BODY ?? "");
const docs = checkPullRequest(files, body);
ran.push("docs & changelog");
if (!docs.changelog.satisfied) {
  failures.push({
    check: "Changelog",
    problem: `needed because of ${docs.changelog.because.join(", ")}.`,
    fix: `add a new file under changelog.d/ (see changelog.d/README.md), not an edit to CHANGELOG.md, or put "${CHANGELOG_OPT_OUT}: <why>" in the change description.`,
  });
}
if (!docs.docs.satisfied) {
  failures.push({
    check: "Public docs",
    problem: `needed because of ${docs.docs.because.join(", ")}.`,
    fix: `update the page under docs/user-guide/ or docs/api/, or put "${DOCS_OPT_OUT}: <why>" in the change description.`,
  });
}

// Docs-site mirrors, with the site's own check scripts.
const mirrors = mirrorChecksNeeded(paths);
const runMirrorCheck = (script: string, name: string, fix: string): void => {
  ran.push(name);
  const result = spawnSync(process.execPath, [script, "--check"], {
    cwd: "website",
    encoding: "utf8",
  });
  if (result.status !== 0) {
    const detail = `${result.stdout}${result.stderr}`.trim().split("\n").slice(-1)[0] ?? "";
    failures.push({ check: name, problem: detail || "out of date.", fix });
  }
};
if (mirrors.guides) {
  runMirrorCheck(
    "scripts/mirror-docs.mjs",
    "docs mirrors",
    "run `cd website && npm run sync:guides` and commit the regenerated pages under website/src/content/docs/.",
  );
}
if (mirrors.header) {
  runMirrorCheck(
    "scripts/mirror-header.mjs",
    "site header",
    "run `cd website && npm run sync:header` and commit website/src/styles/header.css.",
  );
}

// Secret scan over every added line, as the always-on evaluator will see it.
ran.push("secret scan");
const added = [
  ...parseUnifiedDiff(
    git(
      "diff",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      mergeBase,
    ),
  ),
  ...untracked.flatMap((path) => {
    try {
      return wholeFileAsAdded(path, readFileSync(path, "utf8"));
    } catch {
      return [];
    }
  }),
];
for (const finding of findSecrets(added, scanContentForSecrets)) {
  failures.push({
    check: "Secret scan",
    problem: `${finding.kind} at ${finding.file}:${finding.line}. Stratum's secret scan blocks the change and has no exemptions.`,
    fix: finding.file.startsWith("tests/")
      ? 'build the value at runtime with fakeCredential() from tests/helpers/fake-credential.ts, e.g. fakeCredential("stratum_user_", "1".repeat(32)).'
      : "remove the credential; real secrets live in .dev.vars or Wrangler secrets.",
  });
}

console.log(formatReport(failures, ran));
process.exit(failures.length > 0 ? 1 : 0);
