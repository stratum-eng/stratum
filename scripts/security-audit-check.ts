/**
 * Runs the "Dependency audit" check. See scripts/security-audit.ts for the rules.
 *
 *   node --experimental-strip-types scripts/security-audit-check.ts
 *
 * Audits every package in the repository from its lockfile alone (no install
 * needed), dev dependencies included: test and build tooling runs in CI next
 * to deploy credentials, so a hole there is a hole in the pipeline. Fails on
 * any high or critical advisory that .github/audit-allowlist.json does not
 * accept, and on allowlist entries that are malformed or past their date.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import {
  type Advisory,
  type AuditResult,
  advisoriesFromReport,
  evaluateAudit,
  mergeAdvisories,
} from "./security-audit.ts";

/** Every directory with its own package-lock.json. Keep in step with dependabot.yml. */
const DIRS = [".", "cli", "agent", "ci-executor", "website"];
const ALLOWLIST = ".github/audit-allowlist.json";

function audit(dir: string): Advisory[] {
  let stdout: string;
  try {
    stdout = execFileSync("npm", ["audit", "--json", "--package-lock-only"], {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    // npm audit exits 1 when it finds anything; the report is still on stdout.
    const out = (error as { stdout?: unknown }).stdout;
    if (typeof out !== "string" || out.trim() === "") {
      const reason = error instanceof Error ? error.message : String(error);
      console.log(`::error::npm audit could not run in ${dir}: ${reason}`);
      process.exit(2);
    }
    stdout = out;
  }
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    console.log(`::error::npm audit in ${dir} did not return JSON`);
    process.exit(2);
  }
  const error = (report as { error?: { summary?: string } }).error;
  if (error) {
    // An audit that could not reach the registry has looked at nothing.
    console.log(`::error::npm audit in ${dir} failed: ${error.summary ?? "unknown error"}`);
    process.exit(2);
  }
  return advisoriesFromReport(report, dir);
}

function readAllowlist(): unknown[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(ALLOWLIST, "utf8"));
    const entries = (parsed as { advisories?: unknown }).advisories;
    if (!Array.isArray(entries)) throw new Error('expected {"advisories": [...]}');
    return entries;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.log(`::error::Could not read ${ALLOWLIST}: ${reason}`);
    process.exit(2);
  }
}

/** Advisory text comes from the registry: show it as inert code. */
const code = (text: string): string => `\`${text.replace(/[`|\r\n]/g, "'")}\``;
const where = (dirs: string[]): string => dirs.map((d) => (d === "." ? "root" : d)).join(", ");
const row = (a: Advisory): string =>
  `| ${a.severity} | ${code(a.name)} | [${a.id}](${a.url}) ${code(a.title)} | ${where(a.dirs)} |`;

function summarize(result: AuditResult): string {
  const lines = ["## Dependency audit", ""];
  /** One blank line between sections, never two. */
  const gap = (): void => {
    if (lines[lines.length - 1] !== "") lines.push("");
  };
  const header = ["| Severity | Package | Advisory | Where |", "| --- | --- | --- | --- |"];
  if (result.failing.length > 0) {
    lines.push(
      `**${result.failing.length} high or critical advisories need a fix.** Upgrade the package (\`npm audit fix\` in that directory, or bump the parent that pulls it in). If it truly does not affect us, add an entry to \`${ALLOWLIST}\` with the reason and a date to look again.`,
      "",
      ...header,
      ...result.failing.map(row),
    );
  } else {
    lines.push("No high or critical advisory needs a fix.");
  }
  gap();
  for (const { entry, problem } of result.invalid)
    lines.push(`- **Invalid allowlist entry** (${problem}): ${code(JSON.stringify(entry))}`);
  for (const entry of result.expired)
    lines.push(
      `- **Expired allowlist entry:** ${entry.id} (${code(entry.package)}) ran out on ${entry.expires}. Fix the package, or look again and set a new date.`,
    );
  if (result.allowed.length > 0) {
    gap();
    lines.push("Accepted for now (see the allowlist for why):", "", ...header);
    lines.push(...result.allowed.map(({ advisory }) => row(advisory)));
  }
  if (result.unused.length > 0) {
    gap();
    lines.push(
      `No longer needed, can be deleted from the allowlist: ${result.unused.map((e) => `${e.id} (${code(e.package)})`).join(", ")}`,
    );
  }
  if (result.reported.length > 0) {
    gap();
    lines.push(
      `Also found, not blocking: ${result.reported.length} moderate or low advisories (${[...new Set(result.reported.map((a) => a.name))].map(code).join(", ")}).`,
    );
  }
  return lines.join("\n").trimEnd();
}

const advisories = mergeAdvisories(DIRS.map(audit));
const today = new Date().toISOString().slice(0, 10);
const result = evaluateAudit(advisories, readAllowlist(), today);
const summary = summarize(result);
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);

if (!result.ok) {
  console.log("::error::Dependency audit failed. The summary above says what to fix.");
  process.exit(1);
}
